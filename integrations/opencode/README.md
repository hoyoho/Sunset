# OpenCode V2 + Sunset 记忆闭环插件接入指南

本目录提供与 **OpenCode V2（`@opencode/plugin`）** 及 Sunset 记忆子系统 v2 配套的记忆闭环插件源码，打通 **冷启动读 → 压缩自动镜像 Checkpoint → 压缩后确定性恢复 → 长链路写入脉冲** 四步闭环。

## 工作原理

1. **全新会话冷启动（`context` 钩子）**
   - 在未压缩会话的首条 user 消息稳定附着 `[SUNSET_MEMORY_INIT]`，引导模型先调 `get_context_brief` 恢复红线与现场（前缀恒定，不破坏 Prompt Cache）。
2. **压缩自动镜像 Checkpoint（`compaction` + `context` 钩子）**
   - 识别 OpenCode 压缩生成的结构化摘要（`Objective / Completed / Active / Blocked / Next Move / Relevant Files`），后台异步（`2.5s` 超时、永不阻塞主请求）调用 Sunset `save_checkpoint`（`taskKey="auto-compaction"`），即使模型工作期间未手动写 checkpoint 也不会丢失现场。
3. **压缩后确定性恢复（`context` 钩子）**
   - 在首条压缩摘要消息上稳定附着 `[SUNSET_MEMORY_RECOVERY]`，触发模型自动调用 `get_context_brief`，并提醒将摘要中的关键决策与踩坑通过 `save_memory` 持久化。
4. **长链路写入脉冲（Write Pulse）**
   - 统计自上次调用 `save_memory` / `save_checkpoint` 以来经过的工具调用次数，每满 `pulseInterval`（默认 `15` 次）注入一次轻量提醒 `[SUNSET_MEMORY_SYNC]`；一旦写入记忆或 checkpoint 立即清零计数。

---

## 独立接入原则与必需文件

本插件源码采用**零第三方运行时依赖**设计（仅通过 `peerDependencies` 依赖 OpenCode 宿主提供的 `@opencode/plugin`）。

> **重要**：在目标机器或业务工程中接入时，**不要直接引用 Sunset 本仓库目录的绝对路径**。请将插件源码复制到目标系统级目录或业务工程目录，并在对应的 `opencode.jsonc` 中使用相对路径加载，确保环境迁移、团队共享与清理 Sunset 源码目录后插件依然独立可用。

需要复制的文件仅包含以下 3 个（无需复制 `src/inject.test.ts`）：

```text
sunset-memory-compaction/
├── package.json
└── src/
    ├── index.ts
    └── inject.ts
```

---

## 接入方式

### 方式一：全局 / 系统级接入（推荐用于本机所有工程）

1. 将插件文件复制到 OpenCode 全局配置目录下的 `plugins/sunset-memory-compaction/`：
   - macOS / Linux：`~/.config/opencode/plugins/sunset-memory-compaction/`
   - Windows：`%USERPROFILE%\.config\opencode\plugins\sunset-memory-compaction\`

   示例命令（在 Sunset 仓库根目录执行）：

   ```bash
   # macOS / Linux
   PLUGIN_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/sunset-memory-compaction"
   mkdir -p "$PLUGIN_DIR/src"
   cp integrations/opencode/package.json "$PLUGIN_DIR/"
   cp integrations/opencode/src/index.ts integrations/opencode/src/inject.ts "$PLUGIN_DIR/src/"
   ```

   ```powershell
   # Windows PowerShell
   $pluginDir = Join-Path $env:USERPROFILE ".config\opencode\plugins\sunset-memory-compaction"
   New-Item -ItemType Directory -Force -Path (Join-Path $pluginDir "src") | Out-Null
   Copy-Item integrations\opencode\package.json $pluginDir
   Copy-Item integrations\opencode\src\index.ts, integrations\opencode\src\inject.ts (Join-Path $pluginDir "src")
   ```

2. 在全局 `opencode.jsonc`（位于 `~/.config/opencode/opencode.jsonc` 或 `%USERPROFILE%\.config\opencode\opencode.jsonc`）中使用相对路径启用：

   ```jsonc
   {
     "plugins": [
       {
         "package": "./plugins/sunset-memory-compaction",
         "options": {
           // "role": "DEV",
           // "sunsetUrl": "http://127.0.0.1:3927/mcp"
         }
       }
     ]
   }
   ```

### 方式二：工程级接入（推荐用于团队共享或单项目隔离配置）

1. 将插件文件复制到目标业务工程内的 `.opencode/plugins/sunset-memory-compaction/`（可随工程代码一并提交 Git）：

   ```bash
   # macOS / Linux（<TARGET_REPO> 为业务工程根目录）
   mkdir -p "<TARGET_REPO>/.opencode/plugins/sunset-memory-compaction/src"
   cp integrations/opencode/package.json "<TARGET_REPO>/.opencode/plugins/sunset-memory-compaction/"
   cp integrations/opencode/src/index.ts integrations/opencode/src/inject.ts "<TARGET_REPO>/.opencode/plugins/sunset-memory-compaction/src/"
   ```

   ```powershell
   # Windows PowerShell（<TARGET_REPO> 为业务工程根目录）
   $targetPlugin = "<TARGET_REPO>\.opencode\plugins\sunset-memory-compaction"
   New-Item -ItemType Directory -Force -Path (Join-Path $targetPlugin "src") | Out-Null
   Copy-Item integrations\opencode\package.json $targetPlugin
   Copy-Item integrations\opencode\src\index.ts, integrations\opencode\src\inject.ts (Join-Path $targetPlugin "src")
   ```

2. 在业务工程根目录的 `opencode.jsonc` 中使用相对路径启用：

   ```jsonc
   {
     "plugins": [
       {
         "package": "./.opencode/plugins/sunset-memory-compaction",
         "options": {
           // 可按工程约定固定角色，例如 DEV / ARCH / TEST
           // "role": "DEV"
         }
       }
     ]
   }
   ```

---

## 配置项说明

以下配置项均对应 `src/index.ts` 中的 `Options` 接口：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `role` | `string` | `"shared"` | 可选默认角色名（如 `DEV`、`ARCH`、`TEST`）。配置后冷启动与压缩恢复提示会引导指定角色恢复；未配置时自动镜像 checkpoint 写入 `shared`。 |
| `sunsetUrl` | `string` | `"http://127.0.0.1:3927/mcp"` | Sunset MCP 服务地址，用于压缩后后台异步调用 `save_checkpoint`。若 Sunset 监听自定义端口或远端地址，请同步修改此处。 |
| `authToken` | `string` | `""` | Sunset MCP Bearer Token；仅当 Sunset 监听非本机环回地址并开启鉴权时需要配置（会附带 `Authorization: Bearer <token>`）。 |
| `autoCheckpoint` | `boolean` | `true` | 设为 `false` 可关闭压缩时结构化摘要自动异步镜像到 `save_checkpoint`。 |
| `coldStart` | `boolean` | `true` | 设为 `false` 可关闭新会话首轮 `[SUNSET_MEMORY_INIT]` 冷启动提示注入。 |
| `pulseInterval` | `number` | `15` | 连续未调用 `save_memory` / `save_checkpoint` 的工具调用步数阈值；设为 `0` 关闭写入脉冲提醒。 |
| `directive` | `string` | 内置恢复文案 | 自定义压缩后注入的恢复提示内容（传入非空字符串时覆盖默认及基于 `role` 生成的恢复文案）。 |

---

## Agent 自动接入指引

当由 AI Agent 为当前系统或目标工程集成该插件时，请按以下顺序操作：

1. **确定安装范围**：优先询问或根据任务上下文判断使用「全局接入（`~/.config/opencode/plugins/sunset-memory-compaction`）」还是「工程级接入（`<项目根目录>/.opencode/plugins/sunset-memory-compaction`）」。
2. **复制独立源码**：仅复制 `package.json`、`src/index.ts`、`src/inject.ts` 到目标插件目录；切勿保留指向 Sunset 源仓库的路径引用。
3. **合并 `opencode.jsonc`**：保留用户现有配置（尤其是 MCP Server 配置与其余插件），在 `plugins` 数组中添加 `"package": "./plugins/sunset-memory-compaction"`（全局）或 `"package": "./.opencode/plugins/sunset-memory-compaction"`（工程级）。
4. **对齐 MCP 地址与鉴权**：若用户的 `opencode.jsonc` 中已配置非默认端口的 Sunset MCP 地址或 Bearer Token，确保 `options.sunsetUrl` 与 `options.authToken` 与之一致。
5. **重载并验证**：执行检查确认插件已就绪。

---

## 加载与验证

1. 修改配置后执行重载，确认 `sunset-memory-compaction` 已成功加载：

   ```bash
   opencode reload
   opencode plugin list
   ```

2. 若需在插件目录本地运行注入逻辑单元测试（需在包含 `inject.test.ts` 的完整源码目录中执行）：

   ```bash
   node --test
   ```
