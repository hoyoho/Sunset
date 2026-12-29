import { COMPACTION_TEMPLATE_BLOCK_RE } from "./redact.ts";

export const RECOVERY_TAG = "[SUNSET_MEMORY_RECOVERY]";
export const COLD_START_TAG = "[SUNSET_MEMORY_INIT]";
export const WRITE_PULSE_TAG = "[SUNSET_MEMORY_SYNC]";

const COMPACTION_DIRECTIVE_HEADER = "【必须原样保留在压缩摘要的最开头】";

export const DEFAULT_COMPACTION_DIRECTIVE = [
  COMPACTION_DIRECTIVE_HEADER,
  `${RECOVERY_TAG} 会话上下文已压缩。如果压缩后尚未调用 Sunset 的 \`get_context_brief\`，请在执行任何修改或判断前先以当前角色调用它恢复项目红线、踩坑记录与 checkpoint。`,
  "",
  "请按以下 8 段续作摘要结构输出，确保压缩后可直接无缝续做且不重复读已读文件：",
  "## Task Overview（当前总目标与核心背景）",
  "## Done（已完成修改、验证结论与提交/单测结果）",
  "## Files Already Read（已完整/局部阅读的关键文件及行号范围，避免恢复后重复通读）",
  "## Code Map（关键模块、函数签名、配置入口与数据流定位）",
  "## Key Findings（已确认根因、排障结论与踩坑要点）",
  "## Active Context（当前进行中的工作现场、分支/服务状态与未完结步骤）",
  "## Commitments & Constraints（用户明确约束、红线、待确认/阻塞事项）",
  "## Next Steps（按顺序列出下一步具体动作）",
  "",
  "RESUME RULES：压缩恢复后不要盲目重读 Files Already Read 中已掌握的原文；仅在需要核对细节时按行号局部读取或通过 Sunset `search_source`/`read_source` 回读会话归档。",
].join("\n");

export const DEFAULT_POST_COMPACTION_NOTICE =
  `${RECOVERY_TAG} 会话上下文已完成压缩（工作现场已自动镜像至 Sunset checkpoint）。如果压缩后本会话尚未调用过 Sunset MCP 的 \`get_context_brief\`，请在执行任何代码修改、命令运行或技术判断前，先以当前角色调用 \`get_context_brief\`（传入当前 role、task、scope）恢复最新的项目红线约束、踩坑记录与 checkpoint；若摘要中的 Decisions / Important Context 含有尚未沉淀的新决策或踩坑，请静默调用 \`save_memory\` 持久化（无需向用户宣告读/写记忆）；若压缩后已处理过，则无需重复调用。`;

export const DEFAULT_COLD_START_NOTICE =
  `${COLD_START_TAG} 新会话开始：若本任务涉及既有项目约定、代码修改或排障，请先以当前角色调用 Sunset MCP 的 \`get_context_brief\` 恢复红线约束、踩坑记录与工作现场；完成重要阶段或解决踩坑后，请静默调用 \`save_checkpoint\` / \`save_memory\` 沉淀（无需向用户宣告读/写记忆）。`;

export const DEFAULT_WRITE_PULSE_NOTICE =
  `${WRITE_PULSE_TAG} 本会话已连续执行多步工具操作。如果刚踩过坑、拍板了技术决策、或推进了阶段里程碑，请静默调用 Sunset 的 \`save_checkpoint\`（更新当前进度）或 \`save_memory\`（沉淀可复用约束/踩坑/决策，附带 source 与 tags），无需向用户宣告读/写记忆。`;

export interface ParsedCompactionCheckpoint {
  goal: string;
  completed: string;
  currentState: string;
  blockers: string;
  nextSteps: string;
  openFiles: string;
  summaryFingerprint: string;
}

export function textOfMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== "object") return "";
        const text = (part as Record<string, unknown>).text;
        return typeof text === "string" ? text : "";
      })
      .join("\n");
  }
  return "";
}

function appendTextToMessage(message: unknown, text: string): boolean {
  if (!message || typeof message !== "object") return false;
  const record = message as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    record.content.push({ type: "text", text });
    return true;
  }
  if (typeof record.content === "string") {
    record.content = record.content ? `${record.content}\n\n${text}` : text;
    return true;
  }
  return false;
}

function hasInjectedTag(text: string, tag: string): boolean {
  if (!text || !text.includes(tag)) return false;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\n)[ \\t]*${escaped}(?:\\s|$)`).test(text);
}

export function isEnrichedRecoveryMessage(text: string): boolean {
  if (!text) return false;
  return (
    text.includes("插件自动注入的 Sunset") ||
    text.includes("工作现场已自动镜像至 Sunset") ||
    text.includes("会话上下文已完成压缩") ||
    text.includes("会话归档（JSONL")
  );
}

function stripBareCompactionDirective(text: string, tag: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed === COMPACTION_DIRECTIVE_HEADER) return false;
      if (trimmed.startsWith(tag) && !isEnrichedRecoveryMessage(trimmed)) {
        return false;
      }
      return true;
    })
    .join("\n")
    .trim();
}

function replaceBareDirectiveAndAppend(
  message: unknown,
  tag: string,
  notice: string
): boolean {
  if (!message || typeof message !== "object") return false;
  const record = message as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (typeof p.text === "string" && p.text.includes(tag)) {
        p.text = stripBareCompactionDirective(p.text, tag);
      }
    }
    record.content.push({ type: "text", text: notice });
    return true;
  }
  if (typeof record.content === "string") {
    const cleaned = stripBareCompactionDirective(record.content, tag);
    record.content = cleaned ? `${cleaned}\n\n${notice}` : notice;
    return true;
  }
  return false;
}

/**
 * 判断一条消息是否是 OpenCode V2 压缩生成的上下文摘要消息。
 */
export function isCompactionSummaryMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const record = message as Record<string, unknown>;
  const rawText = textOfMessage(message);
  if (!rawText) return false;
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
  if (record.role === "user" || /<details\b/i.test(text)) return false;
  const lower = text.toLowerCase();
  const openIdx = lower.indexOf("<summary>");
  return openIdx >= 0 && lower.indexOf("</summary>", openIdx + 9) >= 0;
}

function extractMarkdownSection(
  text: string,
  heading: string,
  level: 2 | 3,
  maxChars = 1800
): string {
  const hashes = "#".repeat(level);
  const stopPattern = level === 3 ? "(?:^###?\\s|(?![\\s\\S]))" : "(?:^##\\s|(?![\\s\\S]))";
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(
    `^${hashes}\\s+${escaped}(?:[ \\t]*(?:（[^\\r\\n]*）|\\([^\\r\\n]*\\)))?[ \\t]*\\r?\\n([\\s\\S]*?)(?=${stopPattern})`,
    "m"
  );
  const match = regex.exec(text);
  if (!match) return "";
  const body = match[1].trim();
  if (!body || /^-\s*\(none\)$|^\(none\)$|^1\.\s*\(none\)$/i.test(body)) {
    return "";
  }
  if (body.length <= maxChars) return body;
  const suffix = "\n…（已截断，完整内容见会话归档）";
  const keep = Math.max(100, maxChars - suffix.length);
  return `${body.slice(0, keep).trimEnd()}${suffix}`;
}

function simpleHash(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/**
 * 从 OpenCode V2 的结构化压缩摘要中提取 Sunset Checkpoint 字段。
 */
export function parseCompactionSummary(
  messages: unknown[]
): ParsedCompactionCheckpoint | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const scanLimit = Math.min(messages.length, 3);
  for (let i = 0; i < scanLimit; i += 1) {
    const msg = messages[i];
    if (!isCompactionSummaryMessage(msg)) continue;
    const raw = textOfMessage(msg).replace(/\r\n?/g, "\n");
    const cleaned = raw
      .split("\n")
      .filter((line) => !line.includes(RECOVERY_TAG))
      .join("\n")
      .trim();
    const goal =
      extractMarkdownSection(cleaned, "Task Overview", 2) ||
      extractMarkdownSection(cleaned, "Objective", 2);
    const completed =
      extractMarkdownSection(cleaned, "Done", 2) ||
      extractMarkdownSection(cleaned, "Completed", 3);
    const activeContext =
      extractMarkdownSection(cleaned, "Active Context", 2) ||
      extractMarkdownSection(cleaned, "Active", 3);
    const keyFindings = extractMarkdownSection(cleaned, "Key Findings", 2, 900);
    const blockers =
      extractMarkdownSection(cleaned, "Commitments & Constraints", 2) ||
      extractMarkdownSection(cleaned, "Blocked", 3);
    const nextSteps =
      extractMarkdownSection(cleaned, "Next Steps", 2) ||
      extractMarkdownSection(cleaned, "Next Move", 2);
    const filesRead = extractMarkdownSection(cleaned, "Files Already Read", 2, 900);
    const codeMap = extractMarkdownSection(cleaned, "Code Map", 2, 900);
    const legacyFiles = extractMarkdownSection(cleaned, "Relevant Files", 2);
    const openFiles =
      [filesRead, codeMap].filter(Boolean).join("\n\n") || legacyFiles;
    const mergedState = [activeContext, keyFindings].filter(Boolean).join("\n\n");
    if (!goal && !completed && !mergedState && !nextSteps) return null;
    return {
      goal,
      completed,
      currentState: mergedState || (completed ? "压缩自动镜像（详见已完成项）" : ""),
      blockers,
      nextSteps,
      openFiles,
      summaryFingerprint: simpleHash(cleaned.slice(0, 1200)),
    };
  }
  return null;
}

/**
 * 统计自最后一次 Sunset 写入调用（save_memory / save_checkpoint）以来的工具调用结果数。
 */
export function countToolsSinceLastMemoryWrite(messages: unknown[]): number {
  if (!Array.isArray(messages)) return 0;
  let count = 0;
  const writeCallIds = new Set<string>();
  const callIdOf = (p: Record<string, unknown>): string => {
    for (const key of ["id", "toolCallId", "tool_call_id", "tool_use_id"]) {
      const val = p[key];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    return "";
  };
  const isMemoryWriteName = (rawName: unknown): boolean => {
    const lower = String(rawName ?? "").toLowerCase();
    return lower.includes("save_memory") || lower.includes("save_checkpoint");
  };
  const isExecuteMemoryWrite = (part: Record<string, unknown>): boolean => {
    const rawName = String(part.toolName ?? part.name ?? "").trim().toLowerCase();
    if (rawName !== "execute") return false;
    const argVal = part.input !== undefined ? part.input : part.args;
    if (!argVal || typeof argVal !== "object" || Array.isArray(argVal)) return false;
    const code = (argVal as Record<string, unknown>).code;
    return (
      typeof code === "string" &&
      /\btools\.[A-Za-z0-9_-]+\.(?:save_memory|save_checkpoint)\b/i.test(code)
    );
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const m = msg as Record<string, unknown>;
    const content = m.content;
    if (!Array.isArray(content)) {
      if (m.role === "tool") {
        const callId = callIdOf(m);
        if (isMemoryWriteName(m.name) || (callId && writeCallIds.has(callId))) {
          count = 0;
        } else {
          count += 1;
        }
      }
      continue;
    }
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      const pType = String(p.type ?? "").toLowerCase();
      const isCall =
        pType === "tool-call" || pType === "tool_use" || pType === "tool-use";
      const isResult = pType === "tool-result" || pType === "tool_result";
      const callId = callIdOf(p);
      if (isCall) {
        if (isMemoryWriteName(p.toolName ?? p.name) || isExecuteMemoryWrite(p)) {
          if (callId) writeCallIds.add(callId);
          count = 0;
        }
      } else if (isResult) {
        if (isMemoryWriteName(p.toolName ?? p.name) || (callId && writeCallIds.has(callId))) {
          count = 0;
        } else {
          count += 1;
        }
      }
    }
  }
  return count;
}

/**
 * 在 OpenCode V2 `compaction` 钩子的最后一条 user 消息中追加保留指令。
 */
export function injectCompactionDirective(
  messages: unknown[],
  directive: string = DEFAULT_COMPACTION_DIRECTIVE,
  tag: string = RECOVERY_TAG
): boolean {
  if (!Array.isArray(messages)) return false;
  const text =
    typeof directive === "string" && directive.trim()
      ? directive.trim()
      : DEFAULT_COMPACTION_DIRECTIVE;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const record = msg as Record<string, unknown>;
    if (record.role !== "user") continue;
    if (hasInjectedTag(textOfMessage(msg), tag)) return false;
    return appendTextToMessage(msg, text);
  }

  messages.push({
    role: "user",
    content: [{ type: "text", text }],
  });
  return true;
}

/**
 * 在全新未压缩会话的首条 user 消息稳定附加冷启动提示（保持前缀稳定，不破坏 Prompt Cache）。
 */
export function injectColdStartNotice(
  messages: unknown[],
  notice: string = DEFAULT_COLD_START_NOTICE,
  tag: string = COLD_START_TAG
): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  // 已压缩会话交由 post-compaction 流程处理
  const scanLimit = Math.min(messages.length, 3);
  for (let i = 0; i < scanLimit; i += 1) {
    if (isCompactionSummaryMessage(messages[i])) return false;
  }

  const firstUser = messages.find(
    (msg) => msg && typeof msg === "object" && (msg as Record<string, unknown>).role === "user"
  );
  if (!firstUser) return false;
  const firstText = textOfMessage(firstUser);
  if (hasInjectedTag(firstText, tag) || hasInjectedTag(firstText, RECOVERY_TAG)) {
    return false;
  }
  return appendTextToMessage(firstUser, notice);
}

/**
 * 在 OpenCode V2 `context` 钩子中，确定性地向压缩后的上下文注入恢复提示。
 */
export function injectPostCompactionContext(
  messages: unknown[],
  options: {
    force?: boolean;
    notice?: string;
    tag?: string;
  } = {}
): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const tag = options.tag || RECOVERY_TAG;
  const notice =
    typeof options.notice === "string" && options.notice.trim()
      ? options.notice.trim()
      : DEFAULT_POST_COMPACTION_NOTICE;

  const scanLimit = Math.min(messages.length, 3);
  for (let i = 0; i < scanLimit; i += 1) {
    const msg = messages[i];
    if (!isCompactionSummaryMessage(msg)) continue;
    const existing = textOfMessage(msg);
    if (existing.includes(notice) || isEnrichedRecoveryMessage(existing)) {
      return false;
    }
    if (hasInjectedTag(existing, tag)) {
      return replaceBareDirectiveAndAppend(msg, tag, notice);
    }
    return appendTextToMessage(msg, notice);
  }

  if (options.force) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== "object") continue;
      if ((msg as Record<string, unknown>).role !== "user") continue;
      if (hasInjectedTag(textOfMessage(msg), tag)) return false;
      return appendTextToMessage(msg, notice);
    }
  }

  return false;
}

/**
 * 长链路写入脉冲：在连续多步工具调用未同步 Sunset 时，向最新消息末尾注入一次轻提醒。
 */
export function injectWritePulse(
  messages: unknown[],
  notice: string = DEFAULT_WRITE_PULSE_NOTICE,
  tag: string = WRITE_PULSE_TAG
): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const role = (msg as Record<string, unknown>).role;
    if (role !== "user" && role !== "tool") continue;
    if (hasInjectedTag(textOfMessage(msg), tag)) return false;
    if (role === "user") {
      return appendTextToMessage(msg, notice);
    }
    break;
  }
  messages.push({
    role: "user",
    content: [{ type: "text", text: notice }],
  });
  return true;
}
