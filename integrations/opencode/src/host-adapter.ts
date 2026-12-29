import type { ToolCallDescriptor, ToolTextHandle } from "./archive-types.ts";
import { COMPACTION_TEMPLATE_BLOCK_RE, compactFieldText } from "./redact.ts";

export function isToolDiscoveryItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return typeof rec.path === "string" && rec.path.startsWith("tools.") && typeof rec.signature === "string";
}

export function detectToolDiscoveryObject(val: unknown): { isDiscovery: boolean; count: number } {
  if (Array.isArray(val) && val.length > 0 && val.slice(0, 5).every(isToolDiscoveryItem)) {
    return { isDiscovery: true, count: val.length };
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const items = (val as Record<string, unknown>).items;
    if (Array.isArray(items) && items.length > 0 && items.slice(0, 5).every(isToolDiscoveryItem)) {
      return { isDiscovery: true, count: items.length };
    }
  }
  return { isDiscovery: false, count: 0 };
}

export function detectToolDiscoveryText(raw: string): { isDiscovery: boolean; count: number } {
  const trimmed = raw.trim();
  if (
    !(trimmed.startsWith("{") || trimmed.startsWith("[")) ||
    !trimmed.includes("\"tools.") ||
    !trimmed.includes("\"signature\"")
  ) {
    return { isDiscovery: false, count: 0 };
  }
  try {
    return detectToolDiscoveryObject(JSON.parse(trimmed));
  } catch {
    return { isDiscovery: false, count: 0 };
  }
}

export function compactToolOutputText(raw: string): { value: string; truncated: boolean } {
  const discovery = detectToolDiscoveryText(raw);
  if (discovery.isDiscovery) {
    return {
      value: `<omitted tool discovery: ${discovery.count} tools>`,
      truncated: true,
    };
  }
  return compactFieldText(raw);
}

export function isSunsetRecallToolOutput(label: string, raw: string): boolean {
  const lowerLabel = label.trim().toLowerCase();
  if (
    /(?:^|[_.:/])(search_source|read_source|search_project|search_memory|get_context_brief|get_entries|get_outline|get_checkpoint|get_file_view)$/.test(
      lowerLabel
    )
  ) {
    return true;
  }
  if (lowerLabel === "execute") {
    if (detectToolDiscoveryText(raw).isDiscovery) {
      return true;
    }
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      if (
        trimmed.includes("\"13_会话历史/") ||
        trimmed.includes("\"transcript_full\"") ||
        trimmed.includes("\"truncated_fields\"") ||
        (trimmed.includes("\"matches\":[") && trimmed.includes("\"document\":")) ||
        (trimmed.includes("\"numbered\":") && trimmed.includes("\"totalLines\":")) ||
        trimmed.includes("\"retrievalMode\":\"local-hybrid\"") ||
        trimmed.includes("\"checkpoint\":{\"role\":")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function replaceTextPartsPreservingMedia(
  items: unknown[],
  nextText: string
): unknown[] {
  const nonText = items.filter(
    (part) =>
      !(
        part &&
        typeof part === "object" &&
        typeof (part as Record<string, unknown>).text === "string"
      )
  );
  return [{ type: "text", text: nextText }, ...nonText];
}

export function getToolBlockCallId(part: Record<string, unknown>): string {
  for (const key of ["id", "toolCallId", "tool_call_id", "tool_use_id"]) {
    const val = part[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

export function wrapStructuredValue(
  block: Record<string, unknown>,
  propName: "output" | "result",
  label: string
): ToolTextHandle | null {
  const val = block[propName];
  if (typeof val === "string") {
    return {
      text: val,
      getRaw: () => val,
      setText: (nextText: string) => {
        block[propName] = nextText;
      },
      label,
    };
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) return null;
  const valObj = val as Record<string, unknown>;
  const valType = String(valObj.type ?? "").toLowerCase();

  if (
    (valType === "text" || valType === "error-text" || typeof valObj.value === "string") &&
    typeof valObj.value === "string"
  ) {
    const raw = valObj.value;
    return {
      text: raw,
      getRaw: () => raw,
      setText: (nextText: string) => {
        valObj.value = nextText;
      },
      label,
    };
  }

  if (valType === "content" && Array.isArray(valObj.value)) {
    const texts: string[] = [];
    for (const sub of valObj.value) {
      if (sub && typeof sub === "object" && typeof (sub as Record<string, unknown>).text === "string") {
        texts.push((sub as Record<string, unknown>).text as string);
      }
    }
    if (texts.length === 0) return null;
    const joined = texts.join("\n");
    return {
      text: joined,
      getRaw: () => joined,
      setText: (nextText: string) => {
        valObj.value = replaceTextPartsPreservingMedia(valObj.value as unknown[], nextText);
      },
      label,
    };
  }

  if ((valType === "json" || valType === "error-json") && valObj.value !== undefined) {
    const raw = JSON.stringify(valObj.value, null, 2);
    return {
      text: raw,
      getRaw: () => raw,
      setText: (nextText: string) => {
        block[propName] = {
          type: valType === "error-json" ? "error-text" : "text",
          value: nextText,
        };
      },
      label,
    };
  }

  return null;
}

export function serializeToolBlockText(
  block: Record<string, unknown>,
  toolCallLabels?: Map<string, ToolCallDescriptor>
): ToolTextHandle | null {
  const bType = String(block.type ?? "").toLowerCase();
  if (bType !== "tool_result" && bType !== "tool-result") return null;

  const callId = getToolBlockCallId(block);
  const regLabel = callId ? toolCallLabels?.get(callId)?.name : undefined;
  const toolName =
    typeof block.name === "string" && block.name.trim()
      ? block.name.trim()
      : typeof block.toolName === "string" && block.toolName.trim()
        ? block.toolName.trim()
        : regLabel || (callId || "tool_result");

  if (typeof block.content === "string") {
    const raw = block.content;
    return {
      text: raw,
      getRaw: () => raw,
      setText: (nextText: string) => {
        block.content = nextText;
      },
      label: toolName,
    };
  }

  if (Array.isArray(block.content)) {
    const texts: string[] = [];
    for (const sub of block.content) {
      if (sub && typeof sub === "object" && typeof (sub as Record<string, unknown>).text === "string") {
        texts.push((sub as Record<string, unknown>).text as string);
      }
    }
    if (texts.length === 0) return null;
    const joined = texts.join("\n");
    return {
      text: joined,
      getRaw: () => joined,
      setText: (nextText: string) => {
        block.content = replaceTextPartsPreservingMedia(block.content as unknown[], nextText);
      },
      label: toolName,
    };
  }

  const outHandle = wrapStructuredValue(block, "output", toolName);
  if (outHandle) return outHandle;

  const resultHandle = wrapStructuredValue(block, "result", toolName);
  if (resultHandle) return resultHandle;

  return null;
}

export function collectToolBlocksFromMessage(
  message: unknown,
  toolCallLabels?: Map<string, ToolCallDescriptor>
): ToolTextHandle[] {
  if (!message || typeof message !== "object") return [];
  const msg = message as Record<string, unknown>;
  const results: ToolTextHandle[] = [];

  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const handle = serializeToolBlockText(part as Record<string, unknown>, toolCallLabels);
      if (handle) results.push(handle);
    }
    if (results.length > 0) return results;
  }

  if (msg.role === "tool") {
    const callId =
      typeof msg.tool_call_id === "string" && msg.tool_call_id.trim()
        ? msg.tool_call_id.trim()
        : typeof msg.toolCallId === "string" && msg.toolCallId.trim()
          ? msg.toolCallId.trim()
          : "";
    const regLabel = callId ? toolCallLabels?.get(callId)?.name : undefined;
    const toolLabel =
      typeof msg.name === "string" && msg.name.trim()
        ? msg.name.trim()
        : regLabel || "tool";
    if (typeof msg.content === "string") {
      const raw = msg.content;
      results.push({
        text: raw,
        getRaw: () => raw,
        setText: (nextText: string) => {
          msg.content = nextText;
        },
        label: toolLabel,
      });
    } else if (Array.isArray(msg.content)) {
      const joined = msg.content
        .map((p) =>
          p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string"
            ? ((p as Record<string, unknown>).text as string)
            : ""
        )
        .filter(Boolean)
        .join("\n");
      if (joined) {
        results.push({
          text: joined,
          getRaw: () => joined,
          setText: (nextText: string) => {
            msg.content = replaceTextPartsPreservingMedia(msg.content as unknown[], nextText);
          },
          label: toolLabel,
        });
      }
    }
  }

  return results;
}

export function extractInnerToolNames(name: string, input: unknown): string[] {
  if (name.trim().toLowerCase() !== "execute") return [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const code = (input as Record<string, unknown>).code;
  if (typeof code !== "string" || !code) return [];

  const ordered: string[] = [];
  const seen = new Set<string>();
  const addCall = (label: string) => {
    if (!label || seen.has(label)) return;
    seen.add(label);
    ordered.push(label);
  };

  const toolRegex = /\btools\.([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g;
  let match: RegExpExecArray | null;
  while ((match = toolRegex.exec(code)) !== null) {
    addCall(match[1]);
  }

  const searchRegex = /\bsearch\s*\(\s*\{[^}{]*namespace\s*:\s*["']([^"']+)["']/g;
  while ((match = searchRegex.exec(code)) !== null) {
    addCall(`search(${match[1]})`);
  }

  return ordered;
}

export function registerToolCallLabels(
  messages: unknown[],
  labels: Map<string, ToolCallDescriptor>
): void {
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      const pType = String(p.type ?? "").toLowerCase();
      if (pType !== "tool_use" && pType !== "tool-use" && pType !== "tool-call") continue;
      const callId = getToolBlockCallId(p);
      if (!callId) continue;
      const name =
        typeof p.toolName === "string" && p.toolName
          ? p.toolName
          : typeof p.name === "string" && p.name
            ? p.name
            : "tool";
      const argVal = p.input !== undefined ? p.input : p.args;
      const tools = extractInnerToolNames(name, argVal);
      labels.set(callId, {
        name,
        ...(tools.length > 0 ? { tools } : {}),
      });
      while (labels.size > 500) {
        const oldest = labels.keys().next().value;
        if (oldest === undefined) break;
        labels.delete(oldest);
      }
    }
  }
}

export function looksLikeCompactionMessage(msg: unknown, rawText: string): boolean {
  const text = rawText.includes("请按以下 8 段续作摘要结构输出")
    ? rawText.replace(COMPACTION_TEMPLATE_BLOCK_RE, "").trim()
    : rawText;
  if (!text) return false;
  if (
    (text.includes("## Objective") && text.includes("## Work State")) ||
    (text.includes("## Important Context") && text.includes("## Next Move")) ||
    (text.includes("## Task Overview") &&
      (text.includes("## Done") ||
        text.includes("## Active Context") ||
        text.includes("## Next Steps"))) ||
    text.includes("<conversation-checkpoint>")
  ) {
    return true;
  }
  const role = String((msg as Record<string, unknown>)?.role ?? "");
  if (role === "user" || /<details\b/i.test(text)) return false;
  const lower = text.toLowerCase();
  const openIdx = lower.indexOf("<summary>");
  return openIdx >= 0 && lower.indexOf("</summary>", openIdx + 9) >= 0;
}

/**
 * 将 OpenCode V2.6+ 会话存储形态中折叠在 assistant.content[type="tool"] 的工具调用/结果
 * 展开为与模型上下文等价的 assistant(tool-call) + tool(tool-result) + assistant 序列，
 * 供 session.revert 等非模型上下文事件同步 Rewind。
 */
export function expandSessionStoreMessages(messages: unknown[]): unknown[] {
  if (!Array.isArray(messages)) return [];
  const out: unknown[] = [];
  for (const item of messages) {
    if (!item || typeof item !== "object") {
      out.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (rec.role !== "assistant" || !Array.isArray(rec.content)) {
      out.push(item);
      continue;
    }
    const hasToolPart = rec.content.some((part) => {
      if (!part || typeof part !== "object") return false;
      const p = part as Record<string, unknown>;
      return (
        String(p.type ?? "").toLowerCase() === "tool" &&
        Boolean(p.state && typeof p.state === "object")
      );
    });
    if (!hasToolPart) {
      out.push(item);
      continue;
    }

    let pendingParts: unknown[] = [];
    for (const part of rec.content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      const isV2Tool =
        String(p.type ?? "").toLowerCase() === "tool" &&
        Boolean(p.state && typeof p.state === "object");
      if (!isV2Tool) {
        pendingParts.push(part);
        continue;
      }
      const st = p.state as Record<string, unknown>;
      const callId =
        (typeof p.callID === "string" && p.callID.trim()) ||
        getToolBlockCallId(p) ||
        "";
      const toolName =
        (typeof p.tool === "string" && p.tool.trim()) ||
        (typeof p.name === "string" && p.name.trim()) ||
        "tool";
      const inputVal = st.input !== undefined ? st.input : p.input;
      pendingParts.push({
        type: "tool-call",
        ...(callId ? { toolCallId: callId } : {}),
        toolName,
        ...(inputVal !== undefined ? { input: inputVal } : {}),
      });
      out.push({
        role: "assistant",
        content: pendingParts,
      });
      pendingParts = [];

      const outputVal =
        st.output !== undefined
          ? st.output
          : st.result !== undefined
            ? st.result
            : st.error;
      const hasStateContent = st.content !== undefined;
      const hasStateFiles = Array.isArray(st.files) && st.files.length > 0;
      const hasStateAttachments = Array.isArray(st.attachments) && st.attachments.length > 0;
      if (outputVal !== undefined || hasStateContent || hasStateFiles || hasStateAttachments) {
        out.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              ...(callId ? { toolCallId: callId } : {}),
              toolName,
              ...(outputVal !== undefined ? { output: outputVal } : {}),
              ...(hasStateContent ? { content: st.content } : {}),
              ...(hasStateFiles ? { files: st.files } : {}),
              ...(hasStateAttachments ? { attachments: st.attachments } : {}),
            },
          ],
        });
      }
    }
    if (pendingParts.length > 0) {
      out.push({
        role: "assistant",
        content: pendingParts,
      });
    }
  }
  return out;
}

export function normalizeContextMessages(raw: unknown): unknown[] | null {
  let list: unknown[] | null = null;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.messages)) {
      list = rec.messages;
    } else if (Array.isArray(rec.data)) {
      list = rec.data;
    } else if (
      rec.data &&
      typeof rec.data === "object" &&
      Array.isArray((rec.data as Record<string, unknown>).messages)
    ) {
      list = (rec.data as Record<string, unknown>).messages as unknown[];
    }
  }
  if (!list) return null;
  const normalized: unknown[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") {
      normalized.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const info =
      rec.info && typeof rec.info === "object"
        ? (rec.info as Record<string, unknown>)
        : null;
    if (info && typeof info.role === "string" && Array.isArray(rec.parts)) {
      const filesArr = Array.isArray(rec.files)
        ? rec.files
        : Array.isArray(info.files)
          ? info.files
          : null;
      const attsArr = Array.isArray(rec.attachments)
        ? rec.attachments
        : Array.isArray(info.attachments)
          ? info.attachments
          : null;
      normalized.push({
        role: info.role,
        content: rec.parts,
        ...(filesArr ? { files: filesArr } : {}),
        ...(attsArr ? { attachments: attsArr } : {}),
      });
      continue;
    }

    // OpenCode V2.6+ ctx.session.context() 形态：
    // { type: "user", text: "...", files: [...] }
    // { type: "assistant", content: [{ type: "reasoning"|"text"|... }] }
    // { type: "tool", content: [...] }
    // { type: "idle", outcome: "succeeded" }（非消息控制事件，需过滤）
    if (typeof rec.role !== "string" && typeof rec.type === "string") {
      const t = rec.type.toLowerCase();
      if (t === "user" || t === "assistant" || t === "tool" || t === "system") {
        const content =
          rec.content !== undefined
            ? rec.content
            : typeof rec.text === "string"
              ? [{ type: "text", text: rec.text }]
              : Array.isArray(rec.parts)
                ? rec.parts
                : "";
        normalized.push({
          ...rec,
          role: t,
          content,
        });
        continue;
      }
      // 过滤 OpenCode V2 控制事件（如 type: "idle"），避免污染归档和轮次计数
      continue;
    }

    normalized.push(item);
  }
  return normalized;
}
