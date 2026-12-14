# OpenCode V2 + Sunset 记忆插件安装与部署

将 Sunset 记忆闭环插件（冷启动恢复、压缩自动镜像 Checkpoint、长链路写入脉冲）编译并安装到 OpenCode。

## 1. 一键编译并安装

在 Sunset 仓库根目录执行：

```bash
# 1) 编译为单文件 ESM 产物（integrations/opencode/dist/index.mjs）
npm run opencode:build

# 2) 安装到当前用户的 OpenCode 全局目录（自动写入 ~/.config/opencode/opencode.jsonc）
npm run opencode:install
```

或按需安装到指定范围 / 带入参数：

```bash
# 全局安装并指定默认角色与 Sunset MCP 地址
node integrations/opencode/bin/install.mjs --global --role DEV --url http://127.0.0.1:3927/mcp

# 安装到指定业务工程目录（写入 <目标工程>/.opencode/plugins/ 并更新工程的 opencode.jsonc）
node integrations/opencode/bin/install.mjs --project <目标工程目录> --role DEV
```

安装完成后完全独立，不依赖 Sunset 仓库路径。全局安装后，压缩自动镜像会**自动优先读取当前业务工程** `opencode.json` / `opencode.jsonc` 中的 `mcp.sunset` 端口与鉴权信息（无需为每个工程重装插件），解析顺序：工程目录 `mcp.sunset` → `SUNSET_MCP_URL` 环境变量 → 插件 `options.sunsetUrl` → 全局 `mcp.sunset` → `http://127.0.0.1:3927/mcp`。

## 2. 离线打包分发（跨机器部署）

1. 在开发环境编译并打包：

   ```bash
   npm run opencode:build
   cd integrations/opencode && npm pack
   ```

2. 将生成的 `.tgz` 复制到目标机器，安装并执行 CLI：

   ```bash
   npm install -g ./opencode-sunset-memory-compaction-1.0.0.tgz
   sunset-opencode-plugin --global --role DEV
   ```

## 3. 常用参数与卸载

| 参数 | 说明 |
| --- | --- |
| `--global` / `--project <dir>` | 安装到全局配置目录（默认）或指定业务工程 |
| `--role <name>` | 设置默认角色（如 `DEV` / `ARCH` / `TEST`） |
| `--url <sunsetUrl>` | 设置 Sunset MCP 地址（默认 `http://127.0.0.1:3927/mcp`） |
| `--token <authToken>` | 设置 Bearer Token（仅远端监听鉴权时需要） |
| `--pulse-interval <n>` | 写入脉冲步数阈值（默认 `15`，`0` 关闭） |
| `--no-auto-checkpoint` | 关闭压缩时自动调用 `save_checkpoint` |
| `--no-cold-start` | 关闭新会话首轮冷启动提示 |
| `--no-config` | 仅复制插件文件，不改写 `opencode.jsonc` |
| `--uninstall` | 删除已安装插件文件并移除配置项 |

## 4. 验证生效

执行以下 OpenCode 命令确认 `sunset-memory-compaction` 已加载：

```bash
opencode reload
opencode plugin list
```
