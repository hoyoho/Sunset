import { stripInjectedNotices } from "./redact.ts";
import { textOfMessage } from "./inject.ts";

export const VALID_MEMORY_TYPES = new Set([
  "constraint",
  "pitfall",
  "decision",
  "fact",
  "workflow",
]);

export interface ExtractedMemoryCandidate {
  title: string;
  content: string;
  type: "constraint" | "pitfall" | "decision" | "fact" | "workflow";
  scope: string;
  source: string;
  tags: string[];
}

export interface AutoMemorySessionState {
  lastExtractedMsgCount: number;
  lastExtractedAt: number;
  inFlight: boolean;
  extractedCount: number;
}

export interface GenerateTextFn {
  (
    params: { prompt: string; system?: string },
    options?: { signal?: AbortSignal }
  ): Promise<{ text?: string } | string | null | undefined>;
}

export interface SunsetToolCaller {
  (
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<{ ok: boolean; data: unknown; isToolError?: boolean }>;
}

export function createAutoMemoryState(): AutoMemorySessionState {
  return {
    lastExtractedMsgCount: 0,
    lastExtractedAt: 0,
    inFlight: false,
    extractedCount: 0,
  };
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractGeneratedText(genRes: unknown): string {
  if (typeof genRes === "string") return genRes;
  const genRec = asRecord(genRes);
  if (typeof genRec?.text === "string") return genRec.text;
  const genData = asRecord(genRec?.data);
  if (typeof genData?.text === "string") return genData.text;
  return "";
}

function visibleTextOfMessage(msg: Record<string, unknown>): string {
  const content = msg.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = asRecord(part);
        if (!p) return "";
        const pType = String(p.type || "").toLowerCase();
        if (pType === "reasoning" || pType === "thinking") return "";
        return typeof p.text === "string" ? p.text : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return textOfMessage(msg);
}

function extractToolArgs(
  part: Record<string, unknown>
): Record<string, unknown> | null {
  const stateObj = asRecord(part.state);
  return (
    asRecord(part.input) ||
    asRecord(part.args) ||
    asRecord(part.arguments) ||
    asRecord(stateObj?.input) ||
    asRecord(stateObj?.args) ||
    asRecord(stateObj?.arguments)
  );
}

/**
 * 检查新增消息切片中，主模型是否已经主动调用过 save_memory（直接调用或经由 execute 代码调用，
 * 同时兼容 AI SDK tool-call 与 OpenCode V2.6+ ctx.session.context 的 type="tool" + state.input 形态）。
 */
export function sliceHasActiveMemoryWrite(
  messages: unknown[],
  startIndex: number
): boolean {
  if (!Array.isArray(messages) || startIndex >= messages.length) return false;
  const isSaveMemoryName = (raw: unknown): boolean =>
    String(raw ?? "").toLowerCase().includes("save_memory");
  const isExecuteSaveMemory = (part: Record<string, unknown>): boolean => {
    const rawName = String(part.toolName ?? part.name ?? part.tool ?? "")
      .trim()
      .toLowerCase();
    if (rawName !== "execute" && !rawName.endsWith(".execute")) return false;
    const argObj = extractToolArgs(part);
    const code = argObj?.code;
    return typeof code === "string" && /\bsave_memory\b/i.test(code);
  };

  for (let i = Math.max(0, startIndex); i < messages.length; i += 1) {
    const msg = asRecord(messages[i]);
    if (!msg) continue;
    const role = String(msg.role || "").toLowerCase();
    if (role === "tool" && isSaveMemoryName(msg.name ?? msg.toolName)) {
      return true;
    }
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = asRecord(part);
      if (!p) continue;
      const pType = String(p.type ?? "").toLowerCase();
      if (
        pType === "tool-call" ||
        pType === "tool_use" ||
        pType === "tool-use" ||
        pType === "tool-result" ||
        pType === "tool_result" ||
        pType === "tool"
      ) {
        const stateObj = asRecord(p.state);
        if (String(stateObj?.status ?? "").toLowerCase() === "error") {
          continue;
        }
        if (
          isSaveMemoryName(p.toolName ?? p.name ?? p.tool) ||
          isExecuteSaveMemory(p)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 将一段新增会话消息切片压缩为纯文本摘要，供后台轻量 LLM 提炼长期记忆。
 */
export function buildConversationDigest(
  messages: unknown[],
  startIndex: number,
  maxChars = 7000
): { digest: string; substantiveChars: number; userTurns: number; assistantTurns: number } {
  if (!Array.isArray(messages) || startIndex >= messages.length) {
    return { digest: "", substantiveChars: 0, userTurns: 0, assistantTurns: 0 };
  }

  const lines: string[] = [];
  let totalChars = 0;
  let substantiveChars = 0;
  let userTurns = 0;
  let assistantTurns = 0;

  for (let i = Math.max(0, startIndex); i < messages.length; i += 1) {
    const msg = asRecord(messages[i]);
    if (!msg) continue;
    const role = String(msg.role || "").toLowerCase();
    if (role !== "user" && role !== "assistant" && role !== "tool") continue;

    let snippet = "";
    if (role === "tool") {
      const raw = stripInjectedNotices(visibleTextOfMessage(msg)).replace(/\s+/g, " ").trim();
      if (raw) {
        snippet = raw.slice(0, 360);
      }
    } else {
      const raw = stripInjectedNotices(visibleTextOfMessage(msg)).replace(/\s+/g, " ").trim();
      if (raw) {
        snippet = raw.slice(0, 900);
        if (role === "user") userTurns += 1;
        if (role === "assistant") assistantTurns += 1;
        substantiveChars += snippet.length;
      }
      // 顺带记录关键文件工具调用参数，便于提炼 source 证据路径
      if (Array.isArray(msg.content)) {
        const toolHints: string[] = [];
        for (const part of msg.content) {
          const p = asRecord(part);
          if (!p) continue;
          const pType = String(p.type || "").toLowerCase();
          if (
            pType === "tool-call" ||
            pType === "tool_use" ||
            pType === "tool-use" ||
            pType === "tool"
          ) {
            const name = String(p.toolName || p.name || p.tool || "").trim();
            const argObj = extractToolArgs(p);
            const pathHint =
              (typeof argObj?.filePath === "string" && argObj.filePath) ||
              (typeof argObj?.path === "string" && argObj.path) ||
              (typeof argObj?.file_path === "string" && argObj.file_path) ||
              "";
            if (name && pathHint) {
              toolHints.push(`${name}(${pathHint})`);
            } else if (name && !/save_memory|save_checkpoint/i.test(name)) {
              toolHints.push(name);
            }
          }
        }
        if (toolHints.length > 0) {
          const hintStr = `[tools: ${toolHints.slice(0, 6).join(", ")}]`;
          snippet = snippet ? `${snippet} ${hintStr}` : hintStr;
        }
      }
    }

    if (!snippet) continue;
    const line = `[${role.toUpperCase()}] ${snippet}`;
    if (totalChars + line.length + 1 > maxChars) {
      const remain = maxChars - totalChars - 1;
      if (remain > 80) {
        lines.push(`${line.slice(0, remain)}...`);
      }
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  return {
    digest: lines.join("\n"),
    substantiveChars,
    userTurns,
    assistantTurns,
  };
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return null;

  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  // Fenced code block ```json ... ```
  const fenceStart = trimmed.indexOf("```");
  if (fenceStart !== -1) {
    const lineEnd = trimmed.indexOf("\n", fenceStart);
    const fenceEnd = trimmed.indexOf("```", lineEnd !== -1 ? lineEnd + 1 : fenceStart + 3);
    if (lineEnd !== -1 && fenceEnd > lineEnd) {
      const inside = trimmed.slice(lineEnd + 1, fenceEnd).trim();
      const parsed = tryParse(inside);
      if (parsed) return parsed;
    }
  }

  // Fallback: outermost { ... }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

export function parseExtractedMemories(rawText: string, maxItems = 3): ExtractedMemoryCandidate[] {
  const obj = extractJsonObject(rawText);
  if (!obj || !Array.isArray(obj.memories)) return [];

  const out: ExtractedMemoryCandidate[] = [];
  const seenTitles = new Set<string>();

  for (const item of obj.memories) {
    if (out.length >= maxItems) break;
    const rec = asRecord(item);
    if (!rec) continue;

    const title = String(rec.title ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
    const content = String(rec.content ?? "").trim().slice(0, 900);
    if (title.length < 4 || content.length < 12) continue;

    // 跳过临时进度/闲聊类低质量候选
    if (/^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|今日进度|当前进度|本轮进度|测试回复|你好)/i.test(title)) {
      continue;
    }

    const titleKey = title.toLowerCase();
    if (seenTitles.has(titleKey)) continue;
    seenTitles.add(titleKey);

    const rawType = String(rec.type ?? "fact").trim().toLowerCase();
    const type = (
      VALID_MEMORY_TYPES.has(rawType) ? rawType : "fact"
    ) as ExtractedMemoryCandidate["type"];
    const scope = String(rec.scope ?? "").trim().slice(0, 120);
    const source = String(rec.source ?? "").trim().slice(0, 200);

    const rawTags = Array.isArray(rec.tags)
      ? rec.tags
      : typeof rec.tags === "string"
        ? rec.tags.split(/[,，]/)
        : [];
    const tags = Array.from(
      new Set(
        rawTags
          .map((t) => String(t ?? "").trim())
          .filter((t) => t.length >= 2 && t.length <= 32)
      )
    ).slice(0, 5);
    if (!tags.includes("auto")) {
      tags.push("auto");
    }

    out.push({ title, content, type, scope, source, tags });
  }

  return out;
}

const EXTRACT_SYSTEM_PROMPT = [
  "你是工程长期记忆后台提炼器。你的职责是从对话片段中提取【跨会话真正有复用价值】的长期工程记忆，并严格输出单个 JSON 对象。",
  "仅提取以下 5 类之一：constraint（长期红线/约定）、pitfall（真实踩坑与根因避雷）、decision（拍板的技术方案与原因）、fact（稳定环境/架构/端口/接口事实）、workflow（可复用的构建/测试/排障流程）。",
  "严禁提取：一次性任务进度、寒暄、未验证的猜测、与已有记忆明显重复的条目。若本段对话没有值得沉淀的新长期记忆，必须返回 {\"memories\":[]}。",
  "输出格式（严禁输出 JSON 之外的任何说明文字）：",
  '{"memories":[{"title":"可检索的主题名(<=40字)","type":"constraint|pitfall|decision|fact|workflow","content":"适用条件 + 可执行结论 + 原因(<=300字)","scope":"模块/目录作用域如 src/main/mcp 或 global","source":"相关源码或文档路径(可选)","tags":["同义词1","同义词2"]}]}',
  "最多输出 3 条，宁缺毋滥。",
].join("\n");

export async function runPassiveMemoryExtraction(params: {
  messages: unknown[];
  state: AutoMemorySessionState;
  generateText: GenerateTextFn;
  callSunsetTool: SunsetToolCaller;
  role?: string;
  existingTitles?: string[];
  minNewMessages?: number;
  minSubstantiveChars?: number;
  cooldownMs?: number;
  maxPerSession?: number;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<{
  skipped?: string;
  error?: string;
  extracted: number;
  saved: number;
  savedIds: string[];
}> {
  const {
    messages,
    state,
    generateText,
    callSunsetTool,
    role = "shared",
    existingTitles = [],
    minNewMessages = 2,
    minSubstantiveChars = 120,
    cooldownMs = 90_000,
    maxPerSession = 12,
    timeoutMs = 20_000,
    nowMs = Date.now(),
  } = params;

  if (state.inFlight) {
    return { skipped: "in_flight", extracted: 0, saved: 0, savedIds: [] };
  }
  if (state.extractedCount >= maxPerSession) {
    return { skipped: "session_cap", extracted: 0, saved: 0, savedIds: [] };
  }
  if (state.lastExtractedAt > 0 && nowMs - state.lastExtractedAt < cooldownMs) {
    return { skipped: "cooldown", extracted: 0, saved: 0, savedIds: [] };
  }

  // 若会话发生了 rewind 导致消息数变少，重置水位线
  if (messages.length < state.lastExtractedMsgCount) {
    state.lastExtractedMsgCount = 0;
  }

  const newMsgCount = messages.length - state.lastExtractedMsgCount;
  if (newMsgCount < minNewMessages) {
    return { skipped: "too_few_messages", extracted: 0, saved: 0, savedIds: [] };
  }

  const { digest, substantiveChars, userTurns, assistantTurns } =
    buildConversationDigest(messages, state.lastExtractedMsgCount, 7000);

  // 第一层防重：若当前短轮次切片中主模型已主动调用 save_memory，立即跳过被动提炼并推进水位线（同时允许宿主刷新简报缓存）
  if (userTurns <= 2 && sliceHasActiveMemoryWrite(messages, state.lastExtractedMsgCount)) {
    state.lastExtractedMsgCount = messages.length;
    state.lastExtractedAt = nowMs;
    return { skipped: "model_already_saved", extracted: 0, saved: 0, savedIds: [] };
  }

  if (!digest || userTurns === 0 || assistantTurns === 0 || substantiveChars < minSubstantiveChars) {
    state.lastExtractedMsgCount = messages.length;
    return { skipped: "insufficient_signal", extracted: 0, saved: 0, savedIds: [] };
  }

  state.inFlight = true;
  const watermarkTarget = messages.length;
  try {
    // 第二层防重 + 离线短路：提炼前实时拉取最新活跃记忆标题；若 Sunset 已离线/断连则直接中止，绝不白耗一次后台 LLM 调用
    const mergedTitles = new Set<string>(
      existingTitles.map((t) => String(t || "").trim()).filter(Boolean)
    );
    let freshRes: { ok: boolean; data: unknown; isToolError?: boolean };
    try {
      freshRes = await callSunsetTool(
        "search_memory",
        { query: "", limit: 30, recordHits: false },
        2000
      );
    } catch {
      return { skipped: "sunset_offline", extracted: 0, saved: 0, savedIds: [] };
    }
    if (!freshRes.ok && !freshRes.isToolError) {
      return { skipped: "sunset_offline", extracted: 0, saved: 0, savedIds: [] };
    }
    const freshData = asRecord(freshRes.data);
    const freshEntries = Array.isArray(freshData?.entries) ? freshData.entries : [];
    for (const item of freshEntries) {
      const title = String(asRecord(item)?.title || "").trim();
      if (title) mergedTitles.add(title);
    }

    const titleList = Array.from(mergedTitles).slice(0, 30);
    const knownBlock =
      titleList.length > 0
        ? `\n\n已有记忆标题（避免重复提取）：\n- ${titleList.join("\n- ")}`
        : "";
    const prompt = [
      EXTRACT_SYSTEM_PROMPT,
      knownBlock ? knownBlock.trim() : "",
      "",
      "请分析下面 <conversation_slice> 中的对话片段，严格仅输出单个 JSON 对象（以 { 开头，以 } 结尾，不要输出 Markdown 解释或对话回复）：",
      "<conversation_slice>",
      digest,
      "</conversation_slice>",
    ]
      .filter(Boolean)
      .join("\n");

    const genRes = await generateText(
      { prompt },
      { signal: AbortSignal.timeout(timeoutMs) }
    );
    const rawText = extractGeneratedText(genRes);

    const candidates = parseExtractedMemories(rawText, 3);
    if (candidates.length === 0) {
      state.lastExtractedMsgCount = watermarkTarget;
      state.lastExtractedAt = Date.now();
      return { extracted: 0, saved: 0, savedIds: [] };
    }

    const savedIds: string[] = [];
    let hadTransportFailure = false;
    for (const candidate of candidates) {
      if (state.extractedCount >= maxPerSession) break;
      // 第三层防重：开启全库跨角色/跨文档相似度拦截（checkGlobalSimilar + allowSimilar=false）
      const saveRes = await callSunsetTool(
        "save_memory",
        {
          role: role || "shared",
          type: candidate.type,
          title: candidate.title,
          content: candidate.content,
          ...(candidate.scope ? { scope: candidate.scope } : {}),
          ...(candidate.source ? { source: candidate.source } : {}),
          tags: candidate.tags,
          pinned: false,
          allowSimilar: false,
          checkGlobalSimilar: true,
          autoCreate: true,
        },
        5000
      );
      if (!saveRes.ok && !saveRes.isToolError) {
        hadTransportFailure = true;
        break;
      }
      const data = asRecord(saveRes.data);
      if (saveRes.ok && data?.saved === true) {
        const entry = asRecord(data.entry);
        if (typeof entry?.id === "string") savedIds.push(entry.id);
        state.extractedCount += 1;
      }
    }

    if (!hadTransportFailure) {
      state.lastExtractedMsgCount = watermarkTarget;
      state.lastExtractedAt = Date.now();
    }

    return {
      extracted: candidates.length,
      saved: savedIds.length,
      savedIds,
      ...(hadTransportFailure ? { skipped: "sunset_offline" } : {}),
    };
  } catch (err) {
    // 后台提炼失败绝不干扰主会话，也不前进水位线以便后续空闲重试
    return {
      skipped: "error",
      error: err instanceof Error ? err.message : String(err),
      extracted: 0,
      saved: 0,
      savedIds: [],
    };
  } finally {
    state.inFlight = false;
  }
}

const CONSOLIDATE_SYSTEM_PROMPT = [
  "你是工程长期记忆后台整理器。根据 audit_memory 的体检报告与各条目的完整正文，生成保守、安全的 consolidate_memory 操作列表（JSON）。",
  "原则：只合并高度重复的条目（action='merge'），或归档明确失效且非置顶的过期条目（action='archive'）。严禁批量清空记忆或改动置顶红线。",
  "合并硬性要求：merged.content 必须完整保留双方所有具体数值、端口、超时、路径、配置项、条件与例外，严禁写成空泛套话（如“保留双方关键信息”）；尽量保留并合并双方的 scope、source 与 tags。",
  "若无需整理，返回 {\"operations\":[]}。",
  "输出格式（严禁 JSON 外文本）：",
  '{"operations":[{"action":"merge","targetIds":["id1","id2"],"merged":{"role":"DEV","type":"pitfall","title":"合并后标题","content":"包含双方全部具体参数与结论的完整内容","scope":"src/db","source":"src/db/pool.ts","tags":["tag1","tag2"]}}]}',
].join("\n");

interface HydratedMemoryFields {
  content: string;
  scope: string;
  source: string;
  type: string;
  tags: string[];
  pinned: boolean;
}

async function hydrateAuditEntryContents(
  callSunsetTool: SunsetToolCaller,
  duplicates: unknown[],
  stale: unknown[]
): Promise<Map<string, HydratedMemoryFields>> {
  const docTargets = new Map<string, { category: string; document: string }>();
  const addTarget = (raw: unknown) => {
    const rec = asRecord(raw);
    if (!rec) return;
    const category = String(rec.category ?? "").trim();
    const document = String(rec.document ?? "").trim();
    if (!category || !document) return;
    const key = `${category}\0${document}`;
    if (!docTargets.has(key) && docTargets.size < 8) {
      docTargets.set(key, { category, document });
    }
  };

  for (const dup of duplicates) {
    const d = asRecord(dup);
    addTarget(d?.a);
    addTarget(d?.b);
  }
  for (const item of stale) {
    addTarget(item);
  }

  const map = new Map<string, HydratedMemoryFields>();
  for (const { category, document } of docTargets.values()) {
    try {
      const res = await callSunsetTool(
        "get_entries",
        { category, document, includeContent: true },
        4000
      );
      const data = asRecord(res.data);
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      for (const rawEntry of entries) {
        const e = asRecord(rawEntry);
        const id = String(e?.id ?? "").trim();
        if (!id) continue;
        const fields = asRecord(e?.fields);
        const content = String(fields?.content ?? e?.content ?? "").trim();
        const scope = String(fields?.scope ?? e?.scope ?? "").trim();
        const source = String(fields?.source ?? e?.source ?? "").trim();
        const type = String(fields?.type ?? e?.type ?? "").trim();
        const pinnedRaw = fields?.pinned ?? e?.pinned;
        const pinned =
          pinnedRaw === true || String(pinnedRaw ?? "").toLowerCase() === "true";
        const rawTags = Array.isArray(e?.tags)
          ? e.tags
          : typeof fields?.tags === "string"
            ? fields.tags.split(/[,，]/)
            : [];
        const tags = rawTags.map((t) => String(t ?? "").trim()).filter(Boolean);
        map.set(id, { content, scope, source, type, tags, pinned });
      }
    } catch {
      // 单个文档拉取失败不中断整体整理流程
    }
  }
  return map;
}

export async function runPassiveMemoryConsolidation(params: {
  generateText: GenerateTextFn;
  callSunsetTool: SunsetToolCaller;
  timeoutMs?: number;
}): Promise<{
  skipped?: string;
  consolidated: boolean;
  succeeded: number;
}> {
  const { generateText, callSunsetTool, timeoutMs = 20_000 } = params;

  const auditRes = await callSunsetTool("audit_memory", {}, 5000);
  const audit = asRecord(auditRes.data);
  if (!auditRes.ok || !audit) {
    return { skipped: "audit_failed", consolidated: false, succeeded: 0 };
  }

  const consolidation = asRecord(audit.consolidation);
  if (consolidation?.recommended !== true) {
    return { skipped: "not_due", consolidated: false, succeeded: 0 };
  }

  const rawDuplicates = Array.isArray(audit.possibleDuplicates)
    ? audit.possibleDuplicates.slice(0, 8)
    : [];
  const oversized = Array.isArray(audit.oversizedDocuments)
    ? audit.oversizedDocuments.slice(0, 4)
    : [];
  const rawStale = Array.isArray(audit.staleEntries)
    ? audit.staleEntries.slice(0, 8)
    : [];

  if (rawDuplicates.length === 0 && oversized.length === 0 && rawStale.length < 5) {
    return { skipped: "nothing_to_consolidate", consolidated: false, succeeded: 0 };
  }

  // 拉取重复/陈旧候选条目的完整正文与元数据，严禁模型仅凭标题脑补合并正文导致细节丢失
  const contentMap = await hydrateAuditEntryContents(
    callSunsetTool,
    rawDuplicates,
    rawStale
  );
  const enrichItem = (raw: unknown): Record<string, unknown> | null => {
    const rec = asRecord(raw);
    if (!rec) return null;
    const id = String(rec.id ?? "").trim();
    const hydrated = id ? contentMap.get(id) : undefined;
    return hydrated ? { ...rec, ...hydrated } : { ...rec };
  };

  const duplicates = rawDuplicates
    .map((dup) => {
      const d = asRecord(dup);
      if (!d) return null;
      const a = enrichItem(d.a);
      const b = enrichItem(d.b);
      if (!a || !b) return null;
      const hasDocMeta = Boolean(
        (a.category && a.document) || (b.category && b.document)
      );
      if (hasDocMeta && (!String(a.content || "").trim() || !String(b.content || "").trim())) {
        return null;
      }
      return { ...d, a, b };
    })
    .filter((item): item is Record<string, unknown> => item !== null);

  const stale = rawStale
    .map((item) => enrichItem(item))
    .filter((item): item is Record<string, unknown> => item !== null);

  if (duplicates.length === 0 && oversized.length === 0 && stale.length < 5) {
    return { skipped: "nothing_to_consolidate", consolidated: false, succeeded: 0 };
  }

  try {
    const prompt = [
      CONSOLIDATE_SYSTEM_PROMPT,
      "",
      "以下是 Sunset audit_memory 体检摘要及各候选条目的完整正文，请严格仅输出单个 JSON 对象（最多 5 个操作，不要输出 JSON 之外的任何文本）：",
      JSON.stringify(
        { possibleDuplicates: duplicates, oversizedDocuments: oversized, staleEntries: stale },
        null,
        2
      ),
    ].join("\n");

    const genRes = await generateText(
      { prompt },
      { signal: AbortSignal.timeout(timeoutMs) }
    );
    const rawText = extractGeneratedText(genRes);

    const obj = extractJsonObject(rawText);
    const ops = Array.isArray(obj?.operations) ? obj.operations.slice(0, 5) : [];
    if (ops.length === 0) {
      return { skipped: "no_ops", consolidated: false, succeeded: 0 };
    }

    // 严格遵守防抹空护栏：force=false, allowPinned=false
    const execRes = await callSunsetTool(
      "consolidate_memory",
      {
        operations: ops,
        dryRun: false,
        force: false,
        allowPinned: false,
      },
      10_000
    );
    const data = asRecord(execRes.data);
    return {
      consolidated: Boolean(execRes.ok && data?.consolidated === true),
      succeeded: Number(data?.succeeded || 0),
    };
  } catch {
    return { skipped: "error", consolidated: false, succeeded: 0 };
  }
}
