# OpenCode V2 + Sunset 记忆插件安装与部署

将 Sunset 记忆闭环插件（冷启动恢复、压缩自动镜像 Checkpoint、双层 JSONL 会话归档、超长工具输出截断、Rewind 同步与长链路写入脉冲）编译并安装到 OpenCode。

## 前置要求

- **Node.js >= 20**
- **Sunset 桌面端（最新版）**：需包含 `13_会话历史`（`archive_session`）与 `get_info` / 附件支持，并开启 MCP 服务（默认 `http://127.0.0.1:3927/mcp`）。

---

## 方式一：从 Sunset 源码编译并安装

### A. 推荐方式（编译为单文件，跳过 ~110MB Electron 二进制下载）

在 Sunset 仓库根目录执行（`ELECTRON_SKIP_BINARY_DOWNLOAD` 可避免安装无需使用的 Electron 桌面壳二进制）：

- **Windows (PowerShell)**：

  ```powershell
  $env:ELECTRON_SKIP_BINARY_DOWNLOAD="1"
  npm install
  npm run opencode:build
  npm run opencode:install
  ```

- **macOS / Linux (bash / zsh)**：

  ```bash
  ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install
  npm run opencode:build
  npm run opencode:install
  ```

### B. 极速零依赖兜底（无需 `npm install`，适用于断网或内网克隆环境）

如果只想把插件源码装进 OpenCode 而不安装 Sunset 仓库的 `node_modules`，可直接在仓库根目录运行：

```powershell
npm run opencode:install
```

当未检测到 `dist/index.mjs` 且本机没有 `esbuild` 时，安装器会自动将完整 TypeScript 源码（`index.ts`、`inject.ts`、`endpoint.ts`、`archive.ts`、`archive-types.ts`、`attachments.ts`、`host-adapter.ts`、`redact.ts`）复制到插件目录，OpenCode V2（Bun 运行时）可直接加载执行。

按需安装到指定范围或覆盖默认参数：

```powershell
# 全局安装并指定默认角色与 Sunset MCP 地址
node integrations/opencode/bin/install.mjs --global --role DEV --url http://127.0.0.1:3927/mcp

# 仅安装到指定业务工程目录（写入 <目标工程>/.opencode/plugins/ 并更新工程的 opencode.jsonc）
node integrations/opencode/bin/install.mjs --project <目标工程目录> --role DEV
```

> 全局安装后插件完全独立，不依赖 Sunset 仓库路径；不同工程可通过各自根目录的 `opencode.json` / `opencode.jsonc` 使用不同 Sunset MCP 端口或开启/停用插件，无需重复安装。

---

## 方式二：离线打包分发（跨机器部署）

1. **在开发机编译并打包 `.tgz`**（在 Sunset 仓库根目录执行）：

   ```powershell
   npm install
   npm run opencode:build
   cd integrations/opencode
   npm pack
   ```

   会生成自包含离线包 `opencode-sunset-memory-compaction-1.0.0.tgz`（已将 `@opencode/plugin` 标记为可选运行时依赖，无需外网安装 peerDependencies）。

2. **将 `.tgz` 复制到目标机器，全局安装 CLI 并部署插件**：

   ```powershell
   npm install -g ./opencode-sunset-memory-compaction-1.0.0.tgz
   sunset-opencode-plugin --global
   ```

   - 如需指定默认角色或仅装到某业务工程，可改用：
     `sunset-opencode-plugin --global --role DEV`
     或 `sunset-opencode-plugin --project <目标工程目录>`

---

## 配置 Sunset MCP（新环境必配）

在业务工程根目录（推荐）或全局 `~/.config/opencode/` 的 `opencode.json` / `opencode.jsonc` 中配置 Sunset MCP：

```json
{
  "mcp": {
    "servers": {
      "sunset": {
        "type": "remote",
        "url": "http://127.0.0.1:3927/mcp",
        "enabled": true
      }
    }
  }
}
```

- **端点解析顺序**：当前工程 `mcp.servers.sunset` / `mcp.sunset` → `SUNSET_MCP_URL` 环境变量 → 插件 `options.sunsetUrl` → 全局 `mcp.servers.sunset` / `mcp.sunset` → 默认本地端口（仅在会话中检测到 Sunset MCP 工具且未显式禁用时回退）。
- **工程级端点与局域网 / VPN 安全边界**：为防止打开不可信仓库时静默外泄上下文，工程级 `opencode.json` / `opencode.jsonc` 默认仅放行**本机环回与局域网/VPN 私网地址**（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`、`fc00::/7`，排除云元数据地址且路径须以 `/mcp` 结尾），拦截工程级公网地址。若确需在工程配置中连接公网远端地址，可显式设置环境变量 `SUNSET_ALLOW_REMOTE_PROJECT_MCP=1`，或改用全局安装 `--global --url`。
- **环境变量占位符**：配置中的 `{env:...}` 仅允许展开 `SUNSET_MCP_TOKEN` 与 `SUNSET_MCP_URL`（不会展开宿主任意密钥环境变量）。跨机/局域网工程配置推荐写成 `"headers": { "Authorization": "Bearer {env:SUNSET_MCP_TOKEN}" }`，避免把明文密钥提交到代码仓库。
- **静默保护**：若当前工程与全局均未配置 Sunset MCP、Sunset MCP 被设为 `"enabled": false` 或 Sunset MCP 服务离线不可达，插件会自动完全静默，不注入任何提示，也不截断或归档任何消息。
- **插件可选项**：默认开启 `archiveSession`、`outputTruncateChars: 16000`、`foldOldOutputs`、`autoBrief`、`ambientRecall` 与 `autoConsolidate`；后台被动提炼长期记忆 `autoMemory` **默认关闭**（与 agy 行为一致，由模型主动调用 `save_memory` 沉淀；如需开启可在 `opencode.jsonc` 设 `"autoMemory": true`、安装时传 `--auto-memory` 或设环境变量 `SUNSET_AUTO_MEMORY=1`）。后台整理 `autoConsolidate` 可独立通过 `"autoConsolidate": false` / `--no-auto-consolidate` / `SUNSET_AUTO_CONSOLIDATE=0` 关闭。

---

## 常用参数与卸载

| 参数 | 说明 |
| --- | --- |
| `--global` / `--project <dir>` | 安装到全局配置目录（默认）或指定业务工程 |
| `--role <name>` | 设置默认角色（如 `DEV` / `ARCH` / `TEST`） |
| `--url <sunsetUrl>` | 设置 Sunset MCP 地址（默认 `http://127.0.0.1:3927/mcp`） |
| `--token <authToken>` | 设置 Bearer Token（仅远端/局域网鉴权时需要；`--project` 场景推荐配合 `{env:SUNSET_MCP_TOKEN}` 避免明文入库） |
| `--pulse-interval <n>` | 写入脉冲步数阈值（默认 `15`，`0` 关闭） |
| `--no-auto-checkpoint` | 关闭压缩时自动调用 `save_checkpoint` |
| `--no-cold-start` | 关闭新会话首轮冷启动提示 |
| `--auto-memory` / `--no-auto-memory` | 开启或关闭后台被动提炼长期记忆（默认关闭，与 agy 一致；也支持环境变量 `SUNSET_AUTO_MEMORY=1/0`） |
| `--auto-consolidate` / `--no-auto-consolidate` | 开启或关闭后台自动整理记忆（默认开启，与 `autoMemory` 独立；也支持 `SUNSET_AUTO_CONSOLIDATE=1/0`） |
| `--enable` / `--disable` | 快捷启用或停用插件（写入 `options.enabled` 而保留文件） |
| `--no-config` | 仅复制插件文件，不改写 `opencode.jsonc` |
| `--uninstall` | 删除已安装插件文件并移除配置项 |

---

## 验证生效

- **OpenCode CLI 环境**：

  ```powershell
  opencode reload
  opencode plugin list
  ```

- **OpenCode 桌面端（无 `opencode` CLI 时）**：完全重启 OpenCode 客户端，打开设置中的「扩展 → 插件」，确认列表中已加载 `sunset-memory-compaction`；并在目标工程新开会话，确认上下文能正常调通 Sunset MCP 工具与 `13_会话历史` 双层 JSONL 归档。
