import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { extractSingleImageAttachment } from "./attachments.ts";
import {
  collectToolBlocksFromMessage,
  detectToolDiscoveryText,
  isSunsetRecallToolOutput,
  normalizeContextMessages,
  registerToolCallLabels,
} from "./host-adapter.ts";
import type { ToolCallDescriptor } from "./archive-types.ts";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_1X1_BUF = Buffer.from(PNG_1X1_BASE64, "base64");

test("host-adapter: 兼容 OpenCode V2 ctx.session.context 多形态包装与 info/parts 归一化", () => {
  const rawArr = [{ role: "user", content: "hello" }];
  assert.deepEqual(normalizeContextMessages(rawArr), rawArr);

  const wrappedMessages = {
    messages: [
      {
        info: {
          role: "user",
          files: [{ type: "media", media: { source: PNG_1X1_BUF, mediaType: "image/png" } }],
        },
        parts: [{ type: "text", text: "看下截图" }],
      },
    ],
  };
  const norm1 = normalizeContextMessages(wrappedMessages) as Array<Record<string, unknown>>;
  assert.equal(norm1.length, 1);
  assert.equal(norm1[0].role, "user");
  assert.equal((norm1[0].parts as unknown), undefined);
  assert.equal((norm1[0].content as unknown[]).length, 1);
  assert.equal((norm1[0].files as unknown[]).length, 1);

  const wrappedDataMessages = {
    data: {
      messages: [
        {
          info: {
            role: "assistant",
            attachments: [{ type: "image", mime: "image/png", data: PNG_1X1_BASE64 }],
          },
          parts: [{ type: "text", text: "收到" }],
        },
      ],
    },
  };
  const norm2 = normalizeContextMessages(wrappedDataMessages) as Array<Record<string, unknown>>;
  assert.equal(norm2.length, 1);
  assert.equal(norm2[0].role, "assistant");
  assert.equal((norm2[0].attachments as unknown[]).length, 1);

  const wrappedDataArr = {
    data: [{ role: "user", content: "hi" }],
  };
  assert.equal((normalizeContextMessages(wrappedDataArr) as unknown[]).length, 1);
  assert.equal(normalizeContextMessages({ empty: true }), null);
});

test("host-adapter & attachments: OpenCode V2 media / read uri / URL / Anthropic image 夹具与伪扩展防护", () => {
  // 1a. Cross-realm Uint8Array (vm context) inside OpenCode V2 file part
  const crossRealmBytes = vm.runInNewContext(
    `new Uint8Array([${Array.from(PNG_1X1_BUF).join(",")}])`
  );
  const v2FileRes = extractSingleImageAttachment({
    type: "file",
    mediaType: "image/png",
    filename: "paste.png",
    data: crossRealmBytes,
  });
  assert.ok(v2FileRes?.assetItem);
  assert.equal(v2FileRes?.meta.mime, "image/png");
  assert.match(v2FileRes?.meta.asset || "", /^img-[0-9a-f]{16}\.png$/);

  // 1b. OpenCode V2 user pasted media nested source object
  const v2MediaRes = extractSingleImageAttachment({
    type: "media",
    filename: "paste.png",
    media: {
      mediaType: "image/png",
      kind: "image",
      source: { type: "base64", data: PNG_1X1_BASE64 },
    },
  });
  assert.ok(v2MediaRes?.assetItem);
  assert.equal(v2MediaRes?.meta.asset, v2FileRes?.meta.asset);

  // 2. OpenCode V2 read tool URL object with data:image/png;base64,...
  const v2ReadUrl = new URL(`data:image/png;base64,${PNG_1X1_BASE64}`);
  const v2UrlRes = extractSingleImageAttachment({
    type: "image",
    uri: v2ReadUrl,
  });
  assert.ok(v2UrlRes?.assetItem);
  assert.equal(v2UrlRes?.meta.asset, v2MediaRes?.meta.asset);

  // 3. Anthropic content-block image
  const anthropicRes = extractSingleImageAttachment({
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: PNG_1X1_BASE64,
    },
  });
  assert.ok(anthropicRes?.assetItem);
  assert.equal(anthropicRes?.meta.mime, "image/png");

  // 4. Text attachment mentioning "<svg" must NOT be misidentified as SVG image
  const textWithSvgSnippet = Buffer.from("<svg><rect/></svg>\nplain text note", "utf8");
  const txtRes = extractSingleImageAttachment({
    type: "media",
    media: textWithSvgSnippet,
    filename: "notes.txt",
  });
  assert.equal(txtRes, null);
});

test("host-adapter: AI SDK v5 tool-result、OpenAI role=tool 与 execute 嵌套工具回填保留同级媒体", () => {
  const labels = new Map<string, ToolCallDescriptor>();

  const assistantCallMsg = {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "call_exec_1",
        toolName: "execute",
        input: {
          code: 'await search({ namespace: "sunset" }); await tools.sunset.read_source({ category: "04_架构设计" });',
        },
      },
      {
        type: "tool_use",
        id: "call_openai_2",
        name: "read_file",
        input: { path: "README.md" },
      },
    ],
  };

  const mediaSibling = { type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" };
  const v5ContentResultMsg = {
    role: "user",
    content: [
      {
        type: "tool-result",
        toolCallId: "call_exec_1",
        output: {
          type: "content",
          value: [
            { type: "text", text: "line one" },
            mediaSibling,
            { type: "text", text: "line two" },
          ],
        },
      },
    ],
  };

  const v5JsonResultMsg = {
    role: "user",
    content: [
      {
        type: "tool-result",
        toolCallId: "call_json_3",
        toolName: "custom_json",
        output: { type: "json", value: { ok: true, count: 2 } },
      },
    ],
  };

  const openAiToolMsg = {
    role: "tool",
    tool_call_id: "call_openai_2",
    content: "file contents here",
  };

  registerToolCallLabels([assistantCallMsg], labels);
  assert.deepEqual(labels.get("call_exec_1"), {
    name: "execute",
    tools: ["sunset.read_source", "search(sunset)"],
  });

  const blocks = collectToolBlocksFromMessage(v5ContentResultMsg, labels);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].label, "execute");
  assert.equal(blocks[0].getRaw(), "line one\nline two");
  blocks[0].setText("replaced text");
  const updatedValue = ((v5ContentResultMsg.content[0] as Record<string, unknown>).output as {
    value: unknown[];
  }).value;
  assert.deepEqual(updatedValue, [{ type: "text", text: "replaced text" }, mediaSibling]);

  const jsonBlocks = collectToolBlocksFromMessage(v5JsonResultMsg, labels);
  assert.equal(jsonBlocks.length, 1);
  assert.equal(jsonBlocks[0].label, "custom_json");
  jsonBlocks[0].setText("trimmed json");
  assert.deepEqual((v5JsonResultMsg.content[0] as Record<string, unknown>).output, {
    type: "text",
    value: "trimmed json",
  });

  const openAiBlocks = collectToolBlocksFromMessage(openAiToolMsg, labels);
  assert.equal(openAiBlocks.length, 1);
  assert.equal(openAiBlocks[0].label, "read_file");
  openAiBlocks[0].setText("stubbed");
  assert.equal(openAiToolMsg.content, "stubbed");
});

test("host-adapter: 识别工具发现输出与 Sunset 回读白名单", () => {
  const discoveryJson = JSON.stringify([
    { path: "tools.sunset.read_source", signature: "(args) => ..." },
    { path: "tools.sunset.search_source", signature: "(args) => ..." },
  ]);
  assert.deepEqual(detectToolDiscoveryText(discoveryJson), {
    isDiscovery: true,
    count: 2,
  });
  assert.equal(isSunsetRecallToolOutput("execute", discoveryJson), true);
  assert.equal(
    isSunsetRecallToolOutput("mcp.sunset.read_source", "plain file body"),
    true
  );
  assert.equal(
    isSunsetRecallToolOutput(
      "execute",
      JSON.stringify({ category: "13_会话历史/ses_1", numbered: "1 | a", totalLines: 1 })
    ),
    true
  );
  assert.equal(isSunsetRecallToolOutput("bash", "ordinary shell log"), false);
});
