import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COLD_START_TAG,
  RECOVERY_TAG,
  WRITE_PULSE_TAG,
  countToolsSinceLastMemoryWrite,
  injectColdStartNotice,
  injectCompactionDirective,
  injectPostCompactionContext,
  injectWritePulse,
  isCompactionSummaryMessage,
  parseCompactionSummary,
} from "./inject.ts";
import {
  DEFAULT_SUNSET_MCP_URL,
  resolveSunsetEndpoint,
} from "./endpoint.ts";

const SAMPLE_SUMMARY = `## Objective
- Fix payment gateway retry backoff and verify sandbox v2.

## Work State
### Completed
- Upgraded SDK to v2.4 with keepAlive=true.

### Active
- Running canary-smoke against sandbox-v2.

### Blocked
- Waiting for TEST load script confirmation.

## Next Move
1. Run canary-smoke and report to TEST.

## Relevant Files
- src/payment/gateway.ts

## Important Context
- Timeout <= 3000ms.`;

test("OpenCode 插件：解析结构化压缩摘要为 Sunset Checkpoint", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: SAMPLE_SUMMARY }] },
  ];
  const parsed = parseCompactionSummary(messages);
  assert.ok(parsed);
  assert.ok(parsed.goal.includes("Fix payment gateway"));
  assert.ok(parsed.completed.includes("SDK to v2.4"));
  assert.ok(parsed.currentState.includes("canary-smoke"));
  assert.ok(parsed.blockers.includes("Waiting for TEST"));
  assert.ok(parsed.nextSteps.includes("Run canary-smoke"));
  assert.ok(parsed.openFiles.includes("src/payment/gateway.ts"));
});

test("OpenCode 插件：全新会话首轮冷启动注入且不干扰已压缩会话", () => {
  const fresh = [{ role: "user", content: [{ type: "text", text: "帮我查支付超时" }] }];
  assert.equal(injectColdStartNotice(fresh), true);
  assert.equal(injectColdStartNotice(fresh), false);
  assert.ok(JSON.stringify(fresh).includes(COLD_START_TAG));

  const compacted = [{ role: "user", content: [{ type: "text", text: SAMPLE_SUMMARY }] }];
  assert.equal(injectColdStartNotice(compacted), false);
});

test("OpenCode 插件：压缩后确定性向摘要消息注入恢复提示", () => {
  const compacted = [
    { role: "user", content: [{ type: "text", text: SAMPLE_SUMMARY }] },
    { role: "user", content: [{ type: "text", text: "继续灰度发布" }] },
  ];
  assert.equal(injectPostCompactionContext(compacted), true);
  assert.equal(injectPostCompactionContext(compacted), false);
  assert.ok(JSON.stringify(compacted[0]).includes(RECOVERY_TAG));
});

test("OpenCode 插件：长链路工具计数与写入脉冲提醒", () => {
  const msgs = [
    {
      role: "tool",
      content: [
        { type: "tool-result", toolName: "read_file" },
        { type: "tool-result", toolName: "sunset_save_checkpoint" },
        { type: "tool-result", toolName: "run_command" },
        { type: "tool-result", toolName: "edit_file" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "继续" }] },
  ];
  assert.equal(countToolsSinceLastMemoryWrite(msgs), 2);
  assert.equal(injectWritePulse(msgs), true);
  assert.equal(injectWritePulse(msgs), false);
  assert.ok(JSON.stringify(msgs[1]).includes(WRITE_PULSE_TAG));
});

test("OpenCode 插件：压缩指令仅检查最后一条 user 消息避免被历史误短路", () => {
  const msgs = [
    { role: "user", content: [{ type: "text", text: `${RECOVERY_TAG} old turn` }] },
    { role: "user", content: [{ type: "text", text: "Summarize this conversation" }] },
  ];
  assert.equal(injectCompactionDirective(msgs), true);
  assert.equal(injectCompactionDirective(msgs), false);
  assert.ok(JSON.stringify(msgs[1]).includes(RECOVERY_TAG));
});

test("OpenCode 插件：压缩摘要开头保留 RECOVERY_TAG 时仍能正确解析并镜像 Checkpoint", () => {
  const msgs = [
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: [
            `${RECOVERY_TAG} 会话上下文已压缩。`,
            "## Objective",
            "- 验证退款接口限额与回调验签",
            "",
            "## Work State",
            "### Completed",
            "- 记录了 mem-58550a76 踩坑记忆",
            "### Active",
            "- 正在核对自动退款限额",
            "",
            "## Next Move",
            "1. 检查单笔 500 元限额红线",
          ].join("\n"),
        },
      ],
    },
  ];
  const parsed = parseCompactionSummary(msgs);
  assert.ok(parsed);
  assert.match(parsed.goal, /退款接口限额/);
  assert.match(parsed.completed, /mem-58550a76/);
  assert.match(parsed.currentState, /自动退款限额/);
  assert.match(parsed.nextSteps, /500 元限额/);
});

test("OpenCode 插件：多行摘要段落完整保留且普通 <details><summary> 不误触发压缩识别", () => {
  const multilineSummary = [
    "## Objective",
    "- 目标第一行",
    "- 目标第二行",
    "",
    "## Work State",
    "### Completed",
    "- 完成项 A",
    "- 完成项 B",
    "### Active",
    "- 进行中 1",
    "- 进行中 2",
    "",
    "## Next Move",
    "1. 第一步",
    "2. 第二步",
    "",
    "## Relevant Files",
    "- src/a.ts",
    "- src/b.ts",
  ].join("\n");

  const parsed = parseCompactionSummary([
    { role: "assistant", content: [{ type: "text", text: multilineSummary }] },
  ]);
  assert.ok(parsed);
  assert.ok(parsed.goal.includes("目标第二行"));
  assert.ok(parsed.completed.includes("完成项 B"));
  assert.ok(parsed.currentState.includes("进行中 2"));
  assert.ok(parsed.nextSteps.includes("2. 第二步"));
  assert.ok(parsed.openFiles.includes("src/b.ts"));

  const normalUserMsg = {
    role: "user",
    content: [{ type: "text", text: "<details><summary>展开日志</summary>\nlog\n</details>" }],
  };
  assert.equal(isCompactionSummaryMessage(normalUserMsg), false);
});

test("OpenCode 插件：工程目录 MCP 配置优先覆盖全局端口并隔离 Bearer Token", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sunset-endpoint-"));
  try {
    const globalDir = path.join(tmpRoot, "global-opencode");
    const repoDir = path.join(tmpRoot, "project-a");
    const subDir = path.join(repoDir, "packages", "web");
    const outsideDir = path.join(tmpRoot, "project-no-cfg");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(
      path.join(globalDir, "opencode.jsonc"),
      JSON.stringify({
        mcp: {
          sunset: {
            url: "http://192.168.1.10:3927/mcp",
            headers: { Authorization: "Bearer global-secret" },
          },
        },
      }),
      "utf8"
    );

    fs.writeFileSync(
      path.join(repoDir, "opencode.jsonc"),
      `{
        // 工程独立端口
        "mcp": {
          "sunset": {
            "type": "remote",
            "url": "http://127.0.0.1:3928/mcp",
            "enabled": true,
          }
        }
      }`,
      "utf8"
    );

    // 1. 子目录向上查找到工程 opencode.jsonc，并覆盖全局 URL / 不泄露全局 Token
    const fromSub = resolveSunsetEndpoint({
      projectDir: subDir,
      options: {
        sunsetUrl: "http://127.0.0.1:3999/mcp",
        authToken: "global-opt-token",
      },
      env: { SUNSET_MCP_URL: "http://127.0.0.1:4001/mcp" },
      globalConfigDir: globalDir,
    });
    assert.equal(fromSub.source, "project");
    assert.equal(fromSub.url, "http://127.0.0.1:3928/mcp");
    assert.equal(fromSub.authToken, "");

    // 2. .opencode/opencode.jsonc 中的 Bearer Token 被正确提取，且禁用项被忽略
    const repoB = path.join(tmpRoot, "project-b");
    fs.mkdirSync(path.join(repoB, ".opencode"), { recursive: true });
    fs.writeFileSync(
      path.join(repoB, ".opencode", "opencode.jsonc"),
      JSON.stringify({
        mcp: {
          sunset_disabled: { url: "http://127.0.0.1:5000/mcp", enabled: false },
          sunset: {
            url: "http://10.0.0.5:3930/mcp",
            headers: { authorization: "Bearer proj-b-token" },
          },
        },
      }),
      "utf8"
    );
    const fromRepoB = resolveSunsetEndpoint({
      projectDir: repoB,
      globalConfigDir: globalDir,
    });
    assert.equal(fromRepoB.source, "project");
    assert.equal(fromRepoB.url, "http://10.0.0.5:3930/mcp");
    assert.equal(fromRepoB.authToken, "proj-b-token");

    // 3. 无工程配置时按 环境变量 -> options -> 全局配置 -> 默认 顺序回退
    const fromEnv = resolveSunsetEndpoint({
      projectDir: outsideDir,
      options: { sunsetUrl: "http://127.0.0.1:3999/mcp" },
      env: { SUNSET_MCP_URL: "http://127.0.0.1:4001/mcp", SUNSET_MCP_TOKEN: "env-tok" },
      globalConfigDir: globalDir,
    });
    assert.equal(fromEnv.source, "env");
    assert.equal(fromEnv.url, "http://127.0.0.1:4001/mcp");
    assert.equal(fromEnv.authToken, "env-tok");

    const fromGlobal = resolveSunsetEndpoint({
      projectDir: outsideDir,
      env: {},
      globalConfigDir: globalDir,
    });
    assert.equal(fromGlobal.source, "global");
    assert.equal(fromGlobal.url, "http://192.168.1.10:3927/mcp");
    assert.equal(fromGlobal.authToken, "global-secret");

    const fromDefault = resolveSunsetEndpoint({
      projectDir: outsideDir,
      env: {},
      globalConfigDir: path.join(tmpRoot, "empty-global"),
    });
    assert.equal(fromDefault.source, "default");
    assert.equal(fromDefault.url, DEFAULT_SUNSET_MCP_URL);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
