export const ARCHIVED_OUTPUT_MARKER = "SUNSET_ARCHIVED_OUTPUT:";
export const FOLDED_TURN_MARKER = "SUNSET_FOLDED_TURN:";

const STRIP_NOTICE_TAGS = [
  "[SUNSET_MEMORY_RECOVERY]",
  "[SUNSET_MEMORY_INIT]",
  "[SUNSET_MEMORY_SYNC]",
];

const MAX_RETAINED_REPLACE_BYTES = 1_400_000;
const COMPACT_CONTENT_MAX_CHARS = 3000;
const COMPACT_HEAD_CHARS = 1200;
const COMPACT_TAIL_CHARS = 800;
const COMPACT_ARG_MAX_CHARS = 1200;
const COMPACT_THINKING_MAX_CHARS = 800;

export interface ToolCallDescriptor {
  name: string;
  tools?: string[];
}

export interface ArchivedTurnEntry {
  role: string;
  baseSig: string;
  compactLine: string;
  fullLine: string;
}

export interface ArchiveState {
  epoch: number;
  nextStepIndex: number;
  committedEpochs: ArchivedTurnEntry[][];
  committedCount: number;
  currentEpochTurns: ArchivedTurnEntry[];
  toolCallLabels: Map<string, ToolCallDescriptor>;
  retainedBytes: number;
  canReplace: boolean;
}

export interface ArchiveCollectResult {
  compactChunk: string;
  fullChunk: string;
  markdownChunk: string;
  newTurns: number;
  mode: "append" | "replace";
  rewound: boolean;
  rewoundCompactions: number;
  epoch: number;
  messageLines: Map<unknown, number>;
}

export interface PrunedOutputItem {
  docName: string;
  title: string;
  content: string;
}

export interface BriefEntryLike {
  id?: string;
  role?: string;
  type?: string;
  title?: string;
  content?: string;
  scope?: string;
  pinned?: boolean;
}

export interface BriefCheckpointLike {
  role?: string;
  taskKey?: string;
  goal?: string;
  completed?: string;
  currentState?: string;
  nextSteps?: string;
  blockers?: string;
  openFiles?: string;
  archiveRef?: string;
  updatedAt?: string;
}

export interface ContextBriefLike {
  role?: string;
  checkpoint?: BriefCheckpointLike | null;
  constraints?: BriefEntryLike[];
  pitfalls?: BriefEntryLike[];
  relevant?: BriefEntryLike[];
}

export function createArchiveState(): ArchiveState {
  return {
    epoch: 0,
    nextStepIndex: 0,
    committedEpochs: [],
    committedCount: 0,
    currentEpochTurns: [],
    toolCallLabels: new Map<string, ToolCallDescriptor>(),
    retainedBytes: 0,
    canReplace: true,
  };
}

export function sanitizeSessionId(sessionId: string): string {
  const cleaned = String(sessionId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
  return cleaned || "default";
}

export function fnv1aHex(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function redactSecrets(text: string): string {
  let out = String(text ?? "");
  // Bearer tokens & JWT-like headers
  out = out.replace(
    /\b(Bearer\s+)[A-Za-z0-9._\-~+/=]{12,}/gi,
    "$1[REDACTED]"
  );
  // Common API key prefixes (OpenAI / GitHub / Google / AWS / Anthropic)
  out = out.replace(
    /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
    "[REDACTED_KEY]"
  );
  // Inline assignments such as api_key=..., token: "...", password=...
  out = out.replace(
    /\b((?:api[-_]?key|auth[-_]?token|access[-_]?token|secret[-_]?key|password|passwd)\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
    "$1[REDACTED]"
  );
  return out;
}

function stripInjectedNotices(text: string): string {
  let out = text;
  const isSummaryBody =
    text.includes("<summary>") ||
    text.includes("<conversation-checkpoint>") ||
    (text.includes("## Objective") && text.includes("## Work State"));
  for (const tag of STRIP_NOTICE_TAGS) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (isSummaryBody) {
      const lineRe = new RegExp(
        `(?:^|\\r?\\n)\\s*${escaped}(?:\\s[^\\r\\n]*)?(?=\\r?\\n|$)`,
        "g"
      );
      out = out.replace(lineRe, "");
    } else {
      const re = new RegExp(`(?:^|\\r?\\n+)\\s*${escaped}(?:\\s|$)[\\s\\S]*$`);
      out = out.replace(re, "").trimEnd();
    }
  }
  return out.trim();
}

function isToolDiscoveryItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return typeof rec.path === "string" && rec.path.startsWith("tools.") && typeof rec.signature === "string";
}

function detectToolDiscoveryObject(val: unknown): { isDiscovery: boolean; count: number } {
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

function detectToolDiscoveryText(raw: string): { isDiscovery: boolean; count: number } {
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

function isSunsetRecallToolOutput(label: string, raw: string): boolean {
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

function replaceTextPartsPreservingMedia(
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

function wrapStructuredValue(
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

function serializeToolBlockText(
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

function collectToolBlocksFromMessage(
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

function getToolBlockCallId(part: Record<string, unknown>): string {
  for (const key of ["id", "toolCallId", "tool_use_id"]) {
    const val = part[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function extractInnerToolNames(name: string, input: unknown): string[] {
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

  const searchRegex = /\bsearch\s*\(\s*\{[^}]*namespace\s*:\s*["']([^"']+)["']/g;
  while ((match = searchRegex.exec(code)) !== null) {
    addCall(`search(${match[1]})`);
  }

  return ordered;
}

function registerToolCallLabels(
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

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function compactFieldText(
  text: string,
  maxChars = COMPACT_CONTENT_MAX_CHARS,
  headChars = COMPACT_HEAD_CHARS,
  tailChars = COMPACT_TAIL_CHARS
): { value: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { value: text, truncated: false };
  }
  const head = text.slice(0, headChars).trimEnd();
  const tail = tailChars > 0 ? text.slice(-tailChars).trimStart() : "";
  const middle = text.slice(head.length, text.length - tail.length);
  const omittedBytes = utf8ByteLength(middle);
  const value = tail
    ? `${head}\n<truncated ${omittedBytes} bytes>\n${tail}`
    : `${head}\n<truncated ${omittedBytes} bytes>`;
  return { value, truncated: true };
}

function redactValueSecrets(val: unknown, depth = 0): unknown {
  if (val === undefined || val === null) return val;
  if (typeof val === "string") return redactSecrets(val);
  if (typeof val !== "object" || depth > 5) return val;
  if (Array.isArray(val)) {
    return val.map((item) => redactValueSecrets(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = redactValueSecrets(v, depth + 1);
  }
  return out;
}

function compactArgsValue(
  val: unknown,
  depth = 0
): { value: unknown; truncated: boolean } {
  if (val === undefined || val === null) return { value: val, truncated: false };
  if (typeof val === "string") {
    return compactFieldText(val, COMPACT_ARG_MAX_CHARS, 500, 300);
  }
  if (typeof val !== "object" || depth > 4) {
    return { value: val, truncated: false };
  }
  if (Array.isArray(val)) {
    let anyTruncated = false;
    const items = val.map((item) => {
      const res = compactArgsValue(item, depth + 1);
      if (res.truncated) anyTruncated = true;
      return res.value;
    });
    return { value: items, truncated: anyTruncated };
  }
  let anyTruncated = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const res = compactArgsValue(v, depth + 1);
    if (res.truncated) anyTruncated = true;
    out[k] = res.value;
  }
  return { value: out, truncated: anyTruncated };
}

function escapeJsonlLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function compactToolOutputText(raw: string): { value: string; truncated: boolean } {
  const discovery = detectToolDiscoveryText(raw);
  if (discovery.isDiscovery) {
    return {
      value: `<omitted tool discovery: ${discovery.count} tools>`,
      truncated: true,
    };
  }
  return compactFieldText(raw);
}

interface ExtractedToolCall {
  id?: string;
  name: string;
  tools?: string[];
  args?: unknown;
}

interface ExtractedToolResult {
  tool_call_id?: string;
  name: string;
  tools?: string[];
  content: string;
}

interface BuiltMessageRecordPair {
  role: string;
  stepType: string;
  baseSig: string;
  isStub: boolean;
  serializePair: (
    stepIndex: number,
    createdAt: string
  ) => { compactLine: string; fullLine: string };
}

function looksLikeCompactionMessage(msg: unknown, text: string): boolean {
  if (
    (text.includes("## Objective") && text.includes("## Work State")) ||
    (text.includes("## Important Context") && text.includes("## Next Move")) ||
    text.includes("<conversation-checkpoint>")
  ) {
    return true;
  }
  const role = String((msg as Record<string, unknown>)?.role ?? "");
  if (role === "user" || /<details\b/i.test(text)) return false;
  return /<summary>[\s\S]*?<\/summary>/i.test(text);
}

function buildMessageRecordPair(
  message: unknown,
  toolCallLabels?: Map<string, ToolCallDescriptor>,
  isCompactionSummary?: (message: unknown) => boolean
): BuiltMessageRecordPair | null {
  if (!message || typeof message !== "object") return null;
  const msg = message as Record<string, unknown>;
  const role = String(msg.role ?? "unknown");

  const textChunks: string[] = [];
  const thinkingChunks: string[] = [];
  const toolCalls: ExtractedToolCall[] = [];
  const toolResults: ExtractedToolResult[] = [];

  if (typeof msg.content === "string") {
    if (role === "tool") {
      const cleaned = redactSecrets(msg.content);
      if (cleaned) {
        const callId =
          typeof msg.tool_call_id === "string" && msg.tool_call_id.trim()
            ? msg.tool_call_id.trim()
            : typeof msg.toolCallId === "string" && msg.toolCallId.trim()
              ? msg.toolCallId.trim()
              : "";
        const reg = callId ? toolCallLabels?.get(callId) : undefined;
        const name =
          reg?.name ||
          (typeof msg.name === "string" && msg.name.trim() ? msg.name.trim() : "tool");
        toolResults.push({
          ...(callId ? { tool_call_id: callId } : {}),
          name,
          ...(reg?.tools && reg.tools.length > 0 ? { tools: reg.tools } : {}),
          content: cleaned,
        });
      }
    } else {
      const cleaned = redactSecrets(stripInjectedNotices(msg.content));
      if (cleaned) textChunks.push(cleaned);
    }
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      const pType = String(p.type ?? "").toLowerCase();
      if (pType === "reasoning" || pType === "thinking") {
        const thought =
          typeof p.text === "string"
            ? p.text
            : typeof p.thinking === "string"
              ? p.thinking
              : "";
        const cleaned = redactSecrets(thought.trim());
        if (cleaned) thinkingChunks.push(cleaned);
      } else if (pType === "tool_use" || pType === "tool-use" || pType === "tool-call") {
        const name =
          typeof p.toolName === "string" && p.toolName
            ? p.toolName
            : typeof p.name === "string" && p.name
              ? p.name
              : "tool";
        const callId = getToolBlockCallId(p);
        const rawArgs = p.input !== undefined ? p.input : p.args;
        const tools = extractInnerToolNames(name, rawArgs);
        toolCalls.push({
          ...(callId ? { id: callId } : {}),
          name,
          ...(tools.length > 0 ? { tools } : {}),
          ...(rawArgs !== undefined ? { args: redactValueSecrets(rawArgs) } : {}),
        });
      } else if (pType === "tool_result" || pType === "tool-result") {
        const handle = serializeToolBlockText(p);
        if (handle) {
          const callId = getToolBlockCallId(p);
          const reg = callId ? toolCallLabels?.get(callId) : undefined;
          const name = reg?.name || handle.label;
          toolResults.push({
            ...(callId ? { tool_call_id: callId } : {}),
            name,
            ...(reg?.tools && reg.tools.length > 0 ? { tools: reg.tools } : {}),
            content: redactSecrets(handle.text),
          });
        }
      } else if (typeof p.text === "string") {
        const cleaned = redactSecrets(stripInjectedNotices(p.text));
        if (cleaned) textChunks.push(cleaned);
      }
    }
  }

  const contentText = textChunks.join("\n\n").trim();
  const thinkingText = thinkingChunks.join("\n\n").trim();

  if (
    !contentText &&
    !thinkingText &&
    toolCalls.length === 0 &&
    toolResults.length === 0
  ) {
    return null;
  }

  const isStub = toolResults.some(
    (r) =>
      r.content.includes(ARCHIVED_OUTPUT_MARKER) ||
      r.content.includes(FOLDED_TURN_MARKER)
  );

  const isCompaction =
    role === "user" &&
    (isCompactionSummary?.(msg) || looksLikeCompactionMessage(msg, contentText));

  const stepType =
    role === "tool" || (toolResults.length > 0 && !contentText && toolCalls.length === 0 && !thinkingText)
      ? "TOOL_RESULT"
      : role === "assistant"
        ? "ASSISTANT"
        : isCompaction
          ? "COMPACTION_SUMMARY"
          : role === "user"
            ? "USER_INPUT"
            : role.toUpperCase();

  let fullBody: Record<string, unknown>;
  let compactBody: Record<string, unknown>;

  if (toolResults.length === 1 && !contentText && toolCalls.length === 0 && !thinkingText) {
    const single = toolResults[0];
    fullBody = {
      ...(single.tool_call_id ? { tool_call_id: single.tool_call_id } : {}),
      name: single.name,
      ...(single.tools ? { tools: single.tools } : {}),
      content: single.content,
    };
    const compacted = compactToolOutputText(single.content);
    compactBody = {
      ...(single.tool_call_id ? { tool_call_id: single.tool_call_id } : {}),
      name: single.name,
      ...(single.tools ? { tools: single.tools } : {}),
      content: compacted.value,
      ...(compacted.truncated ? { truncated_fields: ["content"] } : {}),
    };
  } else {
    fullBody = {};
    compactBody = {};
    const truncatedFields: string[] = [];

    if (thinkingText) {
      fullBody.thinking = thinkingText;
      const compacted = compactFieldText(
        thinkingText,
        COMPACT_THINKING_MAX_CHARS,
        400,
        200
      );
      compactBody.thinking = compacted.value;
      if (compacted.truncated) truncatedFields.push("thinking");
    }

    if (contentText) {
      fullBody.content = contentText;
      const compacted = compactFieldText(contentText);
      compactBody.content = compacted.value;
      if (compacted.truncated) truncatedFields.push("content");
    }

    if (toolCalls.length > 0) {
      fullBody.tool_calls = toolCalls;
      let callsTruncated = false;
      compactBody.tool_calls = toolCalls.map((tc) => {
        if (tc.args === undefined) return tc;
        const compactedArgs = compactArgsValue(tc.args);
        if (compactedArgs.truncated) callsTruncated = true;
        return {
          ...tc,
          args: compactedArgs.value,
        };
      });
      if (callsTruncated) truncatedFields.push("tool_calls");
    }

    if (toolResults.length > 0) {
      fullBody.tool_results = toolResults;
      let resultsTruncated = false;
      compactBody.tool_results = toolResults.map((tr) => {
        const compacted = compactToolOutputText(tr.content);
        if (compacted.truncated) resultsTruncated = true;
        return {
          ...tr,
          content: compacted.value,
        };
      });
      if (resultsTruncated) truncatedFields.push("tool_results");
    }

    if (truncatedFields.length > 0) {
      compactBody.truncated_fields = truncatedFields;
    }
  }

  const baseSig = `${role}:${fnv1aHex(JSON.stringify({ type: stepType, ...fullBody }))}`;

  return {
    role,
    stepType,
    baseSig,
    isStub,
    serializePair: (stepIndex: number, createdAt: string) => ({
      compactLine: escapeJsonlLine({
        step_index: stepIndex,
        role,
        type: stepType,
        created_at: createdAt,
        ...compactBody,
      }),
      fullLine: escapeJsonlLine({
        step_index: stepIndex,
        role,
        type: stepType,
        created_at: createdAt,
        ...fullBody,
      }),
    }),
  };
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
  return list.map((item) => {
    if (!item || typeof item !== "object") return item;
    const rec = item as Record<string, unknown>;
    const info =
      rec.info && typeof rec.info === "object"
        ? (rec.info as Record<string, unknown>)
        : null;
    if (info && typeof info.role === "string" && Array.isArray(rec.parts)) {
      return { role: info.role, content: rec.parts };
    }
    return item;
  });
}

/**
 * 必须在裁剪/折叠之前调用：捕获尚未归档的新消息，按 Antigravity 双层 JSONL 格式产出
 * （compact 版 `transcript` + 全文 `transcript_full`，严格 1:1 同行号对齐），
 * 并在 OpenCode UI Rewind 时同步裁剪当前周期尾部记录（方案 B）。
 */
export function collectUnarchivedTurns(
  messages: unknown[],
  state: ArchiveState,
  options?: {
    isCompactionSummary?: (message: unknown) => boolean;
    nowIso?: string;
    allowEmptyRewind?: boolean;
  }
): ArchiveCollectResult {
  if (!Array.isArray(messages) || messages.length === 0) {
    if (
      Array.isArray(messages) &&
      messages.length === 0 &&
      options?.allowEmptyRewind &&
      (state.currentEpochTurns.length > 0 || state.committedEpochs.length > 0)
    ) {
      const rewoundCompactions = state.committedEpochs.length;
      state.committedEpochs = [];
      state.committedCount = 0;
      state.currentEpochTurns = [];
      state.epoch = 0;
      state.nextStepIndex = 0;
      state.retainedBytes = 0;
      return {
        compactChunk: "",
        fullChunk: "",
        markdownChunk: "",
        newTurns: 0,
        mode: "replace",
        rewound: true,
        rewoundCompactions,
        epoch: 0,
        messageLines: new Map(),
      };
    }
    return {
      compactChunk: "",
      fullChunk: "",
      markdownChunk: "",
      newTurns: 0,
      mode: "append",
      rewound: false,
      rewoundCompactions: 0,
      epoch: state.epoch,
      messageLines: new Map(),
    };
  }

  registerToolCallLabels(messages, state.toolCallLabels);

  interface IncomingTurn {
    msg: unknown;
    pair: BuiltMessageRecordPair;
  }

  const incoming: IncomingTurn[] = [];
  for (const msg of messages) {
    const pair = buildMessageRecordPair(
      msg,
      state.toolCallLabels,
      options?.isCompactionSummary
    );
    if (!pair) continue;
    incoming.push({ msg, pair });
  }

  const matchEpochPrefix = (
    items: IncomingTurn[],
    epochTurns: ArchivedTurnEntry[]
  ): number => {
    let k = 0;
    const limit = Math.min(items.length, epochTurns.length);
    while (k < limit) {
      const inc = items[k].pair;
      const prev = epochTurns[k];
      if (inc.baseSig === prev.baseSig || (inc.isStub && inc.role === prev.role)) {
        k += 1;
      } else {
        break;
      }
    }
    return k;
  };

  const buildMessageLines = (): Map<unknown, number> => {
    const map = new Map<unknown, number>();
    const count = Math.min(incoming.length, state.currentEpochTurns.length);
    for (let j = 0; j < count; j += 1) {
      map.set(incoming[j].msg, state.committedCount + j + 1);
    }
    return map;
  };

  const recalcRetainedBytes = (): number => {
    let bytes = 0;
    for (const ep of state.committedEpochs) {
      for (const turn of ep) {
        bytes += utf8ByteLength(turn.fullLine) + 1;
      }
    }
    for (const turn of state.currentEpochTurns) {
      bytes += utf8ByteLength(turn.fullLine) + 1;
    }
    return bytes;
  };

  const dropRetainedBuffers = (): void => {
    state.canReplace = false;
    state.committedEpochs = [];
    for (const turn of state.currentEpochTurns) {
      turn.compactLine = "";
      turn.fullLine = "";
    }
  };

  const timestamp = options?.nowIso || new Date().toISOString();

  const appendIncomingRange = (
    items: IncomingTurn[]
  ): { compactLines: string[]; fullLines: string[] } => {
    const compactLines: string[] = [];
    const fullLines: string[] = [];
    for (const item of items) {
      if (item.pair.isStub) continue;
      const stepIndex = state.nextStepIndex;
      state.nextStepIndex += 1;
      const { compactLine, fullLine } = item.pair.serializePair(stepIndex, timestamp);
      state.currentEpochTurns.push({
        role: item.pair.role,
        baseSig: item.pair.baseSig,
        compactLine: state.canReplace ? compactLine : "",
        fullLine: state.canReplace ? fullLine : "",
      });
      if (state.canReplace) {
        state.retainedBytes += utf8ByteLength(fullLine) + 1;
        if (state.retainedBytes > MAX_RETAINED_REPLACE_BYTES) {
          dropRetainedBuffers();
        }
      }
      compactLines.push(compactLine);
      fullLines.push(fullLine);
    }
    return { compactLines, fullLines };
  };

  const finalizeRewindResult = (
    tailItems: IncomingTurn[],
    rewoundCompactions: number
  ): ArchiveCollectResult => {
    if (state.canReplace) {
      state.retainedBytes = recalcRetainedBytes();
    }
    const added = appendIncomingRange(tailItems);
    const messageLines = buildMessageLines();

    if (state.canReplace) {
      const allCompact: string[] = [];
      const allFull: string[] = [];
      for (const ep of state.committedEpochs) {
        for (const turn of ep) {
          allCompact.push(turn.compactLine);
          allFull.push(turn.fullLine);
        }
      }
      for (const turn of state.currentEpochTurns) {
        allCompact.push(turn.compactLine);
        allFull.push(turn.fullLine);
      }
      const compactChunk = allCompact.join("\n");
      const fullChunk = allFull.join("\n");
      return {
        compactChunk,
        fullChunk,
        markdownChunk: compactChunk,
        newTurns: added.compactLines.length,
        mode: "replace",
        rewound: true,
        rewoundCompactions,
        epoch: state.epoch,
        messageLines,
      };
    }

    const compactChunk = added.compactLines.join("\n");
    const fullChunk = added.fullLines.join("\n");
    return {
      compactChunk,
      fullChunk,
      markdownChunk: compactChunk,
      newTurns: added.compactLines.length,
      mode: "append",
      rewound: true,
      rewoundCompactions,
      epoch: state.epoch,
      messageLines,
    };
  };

  const matchPrefix = matchEpochPrefix(incoming, state.currentEpochTurns);

  // 1. 正常增量追加：当前周期前缀完全匹配
  if (matchPrefix === state.currentEpochTurns.length) {
    const added = appendIncomingRange(incoming.slice(matchPrefix));
    const compactChunk = added.compactLines.join("\n");
    const fullChunk = added.fullLines.join("\n");
    return {
      compactChunk,
      fullChunk,
      markdownChunk: compactChunk,
      newTurns: added.compactLines.length,
      mode: "append",
      rewound: false,
      rewoundCompactions: 0,
      epoch: state.epoch,
      messageLines: buildMessageLines(),
    };
  }

  const isIncomingCompaction = incoming
    .slice(0, 3)
    .some(
      (item) =>
        item.pair.stepType === "COMPACTION_SUMMARY" ||
        options?.isCompactionSummary?.(item.msg)
    );

  // 2. 跨 Compaction 的 Rewind 检查：优先回查历史压缩周期，再判断是否回退到 Epoch 0 首轮
  if (matchPrefix === 0 && state.committedEpochs.length > 0) {
    for (let e = state.committedEpochs.length - 1; e >= 0; e -= 1) {
      const k = matchEpochPrefix(incoming, state.committedEpochs[e]);
      if (k > 0) {
        const rewoundCompactions = state.committedEpochs.length - e;
        state.currentEpochTurns = state.committedEpochs[e].slice(0, k);
        state.committedEpochs = state.committedEpochs.slice(0, e);
        state.epoch = e;
        state.committedCount = state.committedEpochs.reduce(
          (sum, ep) => sum + ep.length,
          0
        );
        state.nextStepIndex = state.committedCount + state.currentEpochTurns.length;
        return finalizeRewindResult(incoming.slice(k), rewoundCompactions);
      }
    }

    if (!isIncomingCompaction) {
      const rewoundCompactions = state.committedEpochs.length;
      state.committedEpochs = [];
      state.committedCount = 0;
      state.currentEpochTurns = [];
      state.epoch = 0;
      state.nextStepIndex = 0;
      state.retainedBytes = 0;
      return finalizeRewindResult(incoming, rewoundCompactions);
    }
  }

  // 3. 上下文压缩：当前周期整体切换为压缩摘要，锁定之前历史入栈
  if (matchPrefix === 0 && state.currentEpochTurns.length > 0 && isIncomingCompaction) {
    if (state.canReplace) {
      state.committedEpochs.push([...state.currentEpochTurns]);
    }
    state.committedCount += state.currentEpochTurns.length;
    state.currentEpochTurns = [];
    state.epoch += 1;
    const added = appendIncomingRange(incoming);
    const compactChunk = added.compactLines.join("\n");
    const fullChunk = added.fullLines.join("\n");
    return {
      compactChunk,
      fullChunk,
      markdownChunk: compactChunk,
      newTurns: added.compactLines.length,
      mode: "append",
      rewound: false,
      rewoundCompactions: 0,
      epoch: state.epoch,
      messageLines: buildMessageLines(),
    };
  }

  // 4. 同周期内 Rewind 同步裁剪（方案 B）
  state.currentEpochTurns = state.currentEpochTurns.slice(0, matchPrefix);
  state.nextStepIndex = state.committedCount + state.currentEpochTurns.length;
  return finalizeRewindResult(incoming.slice(matchPrefix), 0);
}

/**
 * 供 session.idle 等回合结束事件调用：仅补录最后一条 Assistant 回复，避免误触发 Rewind 检测。
 */
export function collectTrailingAssistantTurn(
  message: unknown,
  state: ArchiveState,
  options?: { nowIso?: string }
): ArchiveCollectResult {
  const empty: ArchiveCollectResult = {
    compactChunk: "",
    fullChunk: "",
    markdownChunk: "",
    newTurns: 0,
    mode: "append",
    rewound: false,
    rewoundCompactions: 0,
    epoch: state.epoch,
    messageLines: new Map(),
  };
  if (!message || typeof message !== "object") return empty;
  registerToolCallLabels([message], state.toolCallLabels);
  const pair = buildMessageRecordPair(message, state.toolCallLabels);
  if (!pair || pair.role !== "assistant" || pair.isStub) return empty;

  const last = state.currentEpochTurns[state.currentEpochTurns.length - 1];
  if (last && last.baseSig === pair.baseSig) return empty;

  const stepIndex = state.nextStepIndex;
  state.nextStepIndex += 1;
  const timestamp = options?.nowIso || new Date().toISOString();
  const { compactLine, fullLine } = pair.serializePair(stepIndex, timestamp);
  state.currentEpochTurns.push({
    role: pair.role,
    baseSig: pair.baseSig,
    compactLine: state.canReplace ? compactLine : "",
    fullLine: state.canReplace ? fullLine : "",
  });
  if (state.canReplace) {
    state.retainedBytes += utf8ByteLength(fullLine) + 1;
    if (state.retainedBytes > MAX_RETAINED_REPLACE_BYTES) {
      state.canReplace = false;
      state.committedEpochs = [];
      for (const turn of state.currentEpochTurns) {
        turn.compactLine = "";
        turn.fullLine = "";
      }
    }
  }

  return {
    compactChunk: compactLine,
    fullChunk: fullLine,
    markdownChunk: compactLine,
    newTurns: 1,
    mode: "append",
    rewound: false,
    rewoundCompactions: 0,
    epoch: state.epoch,
    messageLines: new Map([[message, stepIndex + 1]]),
  };
}

/**
 * 即时确定性截断超长工具输出并原地替换（保留前缀/尾部预览 + 直指 transcript_full 的精确行号指针）。
 * 纯双文件模式（transcript + transcript_full），不再生成零散的 output-* 文件。
 */
export function pruneOversizedToolOutputs(
  messages: unknown[],
  options: {
    sessionId: string;
    thresholdChars?: number;
    headChars?: number;
    tailChars?: number;
    messageLines?: Map<unknown, number>;
    toolCallLabels?: Map<string, ToolCallDescriptor>;
  }
): {
  prunedCount: number;
  outputsToArchive: PrunedOutputItem[];
} {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { prunedCount: 0, outputsToArchive: [] };
  }

  const safeSession = sanitizeSessionId(options.sessionId);
  const thresholdChars = Math.max(1000, options.thresholdChars ?? 16000);
  const protectedCap = Math.max(thresholdChars * 4, 64000);
  const previewBudget = Math.max(400, thresholdChars - 400);
  let headChars = Math.max(200, options.headChars ?? 1800);
  let tailChars = Math.max(200, options.tailChars ?? 1200);
  if (headChars + tailChars > previewBudget) {
    headChars = Math.max(200, Math.floor(previewBudget * 0.6));
    tailChars = Math.max(150, previewBudget - headChars);
  }
  const category = `13_会话历史/${safeSession}`;

  let prunedCount = 0;

  for (const msg of messages) {
    const lineNo = options.messageLines?.get(msg);
    for (const block of collectToolBlocksFromMessage(msg, options.toolCallLabels)) {
      const raw = block.getRaw();
      if (
        raw.length <= thresholdChars ||
        raw.includes(ARCHIVED_OUTPUT_MARKER) ||
        raw.includes(FOLDED_TURN_MARKER)
      ) {
        continue;
      }
      if (isSunsetRecallToolOutput(block.label, raw) && raw.length <= protectedCap) {
        continue;
      }

      const hash = fnv1aHex(raw);
      const head = raw.slice(0, headChars).trimEnd();
      const tail = raw.slice(-tailChars).trimStart();
      const totalLines = raw.split("\n").length;
      const omitted = Math.max(0, raw.length - head.length - tail.length);
      const locTag = lineNo ? `line:${lineNo}` : `hash:${hash}`;
      const pointer = lineNo
        ? `[Sunset 回读指引] 完整原文位于 transcript_full 第 ${lineNo} 行（step_index=${lineNo - 1}），可用 read_source(category="${category}", document="transcript_full", offset=${lineNo}, limit=1) 读取完整该步，或用 search_source(category="${category}", document="transcript_full", query="关键词") 精确检索片段。`
        : `[Sunset 回读指引] 完整原文位于 transcript_full，可用 search_source(category="${category}", document="transcript_full", query="关键词") 或 read_source 回读。`;

      const stub = [
        head,
        "",
        `... [${ARCHIVED_OUTPUT_MARKER} ${locTag} | 原文共 ${raw.length} 字符 / ${totalLines} 行，已截断 ${omitted} 字符]`,
        pointer,
        "",
        tail,
      ].join("\n");

      block.setText(stub);
      prunedCount += 1;
    }
  }

  return { prunedCount, outputsToArchive: [] };
}

/**
 * 按固定块边界（chunkSize）折叠较早轮次的工具输出，保留最近 keepRecentMessages 条消息完整，
 * 同时仅在跨越 chunk 边界时改变一次历史前缀，最大化保持 Prompt Cache 命中率。
 */
export function foldOldToolOutputs(
  messages: unknown[],
  options: {
    sessionId: string;
    keepRecentMessages?: number;
    chunkSize?: number;
    minFoldChars?: number;
    isCompactionSummary?: (message: unknown) => boolean;
    messageLines?: Map<unknown, number>;
    toolCallLabels?: Map<string, ToolCallDescriptor>;
  }
): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;

  const safeSession = sanitizeSessionId(options.sessionId);
  const keepRecent = Math.max(4, options.keepRecentMessages ?? 12);
  const chunkSize = Math.max(4, options.chunkSize ?? 20);
  const minFoldChars = Math.max(100, options.minFoldChars ?? 600);

  const rawFoldLimit = Math.max(0, messages.length - keepRecent);
  const foldBoundary = Math.floor(rawFoldLimit / chunkSize) * chunkSize;
  if (foldBoundary <= 0) return 0;

  const category = `13_会话历史/${safeSession}`;
  let foldedCount = 0;

  for (let i = 0; i < foldBoundary; i += 1) {
    const msg = messages[i];
    if (options.isCompactionSummary?.(msg)) continue;
    const lineNo = options.messageLines?.get(msg);
    for (const block of collectToolBlocksFromMessage(msg, options.toolCallLabels)) {
      const raw = block.getRaw();
      if (
        raw.length < minFoldChars ||
        raw.includes(ARCHIVED_OUTPUT_MARKER) ||
        raw.includes(FOLDED_TURN_MARKER)
      ) {
        continue;
      }

      const turnIdx = String(i + 1).padStart(3, "0");
      const firstLine = raw.split(/\r?\n/)[0].trim().slice(0, 100);
      const summaryLine = firstLine ? ` | 首行: ${firstLine}` : "";
      const readHint = lineNo
        ? `read_source(category="${category}", document="transcript_full", offset=${lineNo}, limit=1)`
        : `search_source / read_source（category="${category}", document="transcript_full"）`;
      block.setText(
        `[${FOLDED_TURN_MARKER} #${turnIdx} | ${block.label} | 原 ${raw.length} 字符${summaryLine}] 完整记录位于 Sunset（${readHint}），需要细节时请按需回读。`
      );
      foldedCount += 1;
    }
  }

  return foldedCount;
}

export function formatContextBriefNotice(
  brief: ContextBriefLike | null | undefined,
  options: {
    tag: string;
    archiveRef?: string;
    isRecovery?: boolean;
    budgetChars?: number;
  }
): string {
  const budgetChars = Math.max(800, options.budgetChars ?? 2200);
  const lines: string[] = [];

  const intro = options.isRecovery
    ? `${options.tag} 会话已压缩（以下为插件自动注入的 Sunset 热现场简报；无需重复盲调 \`get_context_brief\`，仅在需深挖某主题时补充检索）：`
    : `${options.tag} 新会话启动（以下为插件自动注入的 Sunset 项目红线与热现场简报）：`;
  lines.push(intro);

  const cp = brief?.checkpoint;
  const effectiveArchiveRef =
    options.archiveRef ||
    (typeof cp?.archiveRef === "string" && cp.archiveRef.trim()) ||
    "";

  if (cp && (cp.goal || cp.completed || cp.currentState || cp.nextSteps || cp.blockers)) {
    lines.push("", `### 当前 Checkpoint（${cp.role || brief?.role || "shared"}/${cp.taskKey || "default"}）`);
    if (cp.goal) lines.push(`- **目标**：${cp.goal}`);
    if (cp.completed) lines.push(`- **已完成**：${cp.completed}`);
    if (cp.currentState) lines.push(`- **当前状态**：${cp.currentState}`);
    if (cp.blockers) lines.push(`- **阻塞点**：${cp.blockers}`);
    if (cp.nextSteps) lines.push(`- **下一步**：${cp.nextSteps}`);
    if (cp.openFiles) lines.push(`- **关注文件**：${cp.openFiles}`);
    if (cp.archiveRef && options.archiveRef && cp.archiveRef !== options.archiveRef) {
      lines.push(`- **关联归档**：${cp.archiveRef}`);
    }
  }

  const appendSection = (heading: string, items: BriefEntryLike[] | undefined, maxItems: number) => {
    if (!Array.isArray(items) || items.length === 0) return;
    lines.push("", `### ${heading}`);
    for (const item of items.slice(0, maxItems)) {
      const title = item.title || item.id || "条目";
      const body = String(item.content ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
      lines.push(`- **${title}**（${item.role || "shared"}）：${body}`);
    }
  };

  appendSection("红线与关键约束", brief?.constraints, 6);
  appendSection("历史踩坑", brief?.pitfalls, 5);
  appendSection("相关经验", brief?.relevant, 4);

  const footer: string[] = [];
  if (effectiveArchiveRef) {
    footer.push(
      `> 会话归档（JSONL，1行1步）：先查 compact 版 \`${effectiveArchiveRef}\`（\`search_source\` / \`read_source\`）；命中行含 \`truncated_fields\` 时，用同一行号读取 \`transcript_full\`（\`read_source(..., document="transcript_full", offset=<line>, limit=1)\`）；跨早期会话回忆请用 \`search_project(query, typeId="session-archive")\`。`
    );
  } else {
    footer.push(
      "> 如需翻查更早冷会话细节，可用 `search_project(query, typeId=\"session-archive\")` 检索各会话 `transcript`，命中行含 `truncated_fields` 时用同一行号读取 `transcript_full`。"
    );
  }
  footer.push(
    "> 工作中如产生新规范、踩坑或阶段进展，请主动调用 `save_memory` / `save_checkpoint` 沉淀。"
  );

  let body = lines.join("\n");
  const footerText = `\n\n${footer.join("\n")}`;
  const maxBodyLen = Math.max(400, budgetChars - footerText.length);
  if (body.length > maxBodyLen) {
    body = `${body.slice(0, maxBodyLen - 16).trimEnd()}\n... (已按预算截断)`;
  }

  return `${body}${footerText}`;
}
