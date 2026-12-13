# OpenCode V2 + Sunset 记忆闭环插件

本目录提供与 **OpenCode V2 (`@opencode/plugin`)** 和 Sunset 记忆子系统 v2 配套的记忆闭环插件，完整打通 **冷启动读 → 压缩自动镜像 Checkpoint → 压缩后确定性恢复 → 长链路写入脉冲** 四步闭环。

## 工作原理

1. **全新会话冷启动（`context` 钩子）**
   - 在未压缩会话的首条 user 消息稳定附着 `[SUNSET_MEMORY_INIT]`，引导模型先调 `get_context_brief` 恢复红线与现场（前缀恒定，不破坏 Prompt Cache）。
2. **压缩自动镜像 Checkpoint（`compaction` + `context` 钩子）**
   - 识别 OpenCode 压缩生成的结构化摘要（`Objective / Completed / Active / Blocked / Next Move / Relevant Files`），后台异步（2.5s 超时、永不阻塞主请求）调用 Sunset `save_checkpoint`（`taskKey="auto-compaction"`），即使模型干活期间忘了手动写 checkpoint 也不会丢现场。
3. **压缩后确定性恢复（`context` 钩子）**
   - 在首条压缩摘要消息上稳定附着 `[SUNSET_MEMORY_RECOVERY]`，触发模型自动调用 `get_context_brief`，并顺手把摘要里的关键决策/踩坑用 `save_memory` 持久化。
4. **长链路写入脉冲（Write Pulse）**
   - 统计自上次调用 `save_memory` / `save_checkpoint` 以来经过的工具调用次数，每满 `pulseInterval`（默认 `15` 次）轻提示一次 `[SUNSET_MEMORY_SYNC]`，调用写入后立即清零，不啰嗦。

## 配置项

在 `~/.config/opencode/opencode.jsonc` 或项目级 `opencode.jsonc` 中配置：

```jsonc
{
  "plugins": [
    {
      "package": "/home/hezeyao/Sunset/integrations/opencode",
      "options": {
        // 可选：指定默认角色（省略则 auto-compaction 落 shared）
        // "role": "DEV",
        // 可选：Sunset MCP 地址（默认 http://127.0.0.1:3927/mcp）
        // "sunsetUrl": "http://127.0.0.1:3927/mcp",
        // 可选：关闭压缩自动镜像 checkpoint（默认 true）
        // "autoCheckpoint": true,
        // 可选：关闭首轮冷启动提示（默认 true）
        // "coldStart": true,
        // 可选：写入脉冲步数阈值（默认 15，0 表示关闭）
        // "pulseInterval": 15
      }
    }
  ]
}
```

修改后执行 `opencode reload`，再用 `opencode plugin list` 确认 `sunset-memory-compaction` 已加载。
