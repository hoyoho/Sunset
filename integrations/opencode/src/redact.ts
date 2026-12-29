import {
  COMPACT_ARG_MAX_CHARS,
  COMPACT_CONTENT_MAX_CHARS,
  COMPACT_HEAD_CHARS,
  COMPACT_TAIL_CHARS,
} from "./archive-types.ts";

const STRIP_NOTICE_TAGS = [
  "[SUNSET_MEMORY_RECOVERY]",
  "[SUNSET_MEMORY_INIT]",
  "[SUNSET_MEMORY_SYNC]",
];

export function sanitizeSessionId(sessionId: string): string {
  const raw = String(sessionId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 64);
  let end = raw.length;
  while (
    end > 0 &&
    (raw[end - 1] === "." || raw[end - 1] === "_" || raw[end - 1] === "-")
  ) {
    end -= 1;
  }
  return raw.slice(0, end) || "default";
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
  return String(text ?? "");
}

export function redactValueSecrets(val: unknown): unknown {
  return val;
}

function stripTagBlockLinear(text: string, openTag: string, closeTag: string): string {
  let out = text;
  let idx = out.indexOf(openTag);
  while (idx !== -1) {
    const endIdx = out.indexOf(closeTag, idx + openTag.length);
    if (endIdx === -1) break;
    const before = out.slice(0, idx).replace(/[ \t]*\r?\n?$/, "");
    const after = out.slice(endIdx + closeTag.length).replace(/^\r?\n?[ \t]*/, "");
    out = before && after ? `${before}\n${after}` : before || after;
    idx = out.indexOf(openTag);
  }
  return out;
}

export const COMPACTION_TEMPLATE_BLOCK_RE =
  /(?:^|\r?\n)[ \t]*【必须原样保留在压缩摘要的最开头】[\s\S]*?请按以下 8 段续作摘要结构输出[\s\S]*?(?:## Next Steps[^\r\n]*(?:\r?\n[ \t\r\n]*RESUME RULES：[^\r\n]*)?|RESUME RULES：[^\r\n]*)(?=\r?\n|$)/g;

export function stripInjectedNotices(text: string): string {
  let out = stripTagBlockLinear(
    stripTagBlockLinear(text, "<agent_memory>", "</agent_memory>"),
    "<relevant_memories>",
    "</relevant_memories>"
  );
  if (out.includes("请按以下 8 段续作摘要结构输出")) {
    out = out.replace(COMPACTION_TEMPLATE_BLOCK_RE, "");
  }
  if (out.includes("【必须原样保留在压缩摘要的最开头】")) {
    out = out.replace(
      /(?:^|\r?\n)[ \t]*【必须原样保留在压缩摘要的最开头】[ \t]*(?=\r?\n|$)/g,
      ""
    );
  }
  const isSummaryBody =
    out.includes("<summary>") ||
    out.includes("<conversation-checkpoint>") ||
    (out.includes("## Objective") && out.includes("## Work State")) ||
    (out.includes("## Important Context") && out.includes("## Next Move")) ||
    (out.includes("## Task Overview") &&
      (out.includes("## Done") ||
        out.includes("## Active Context") ||
        out.includes("## Next Steps")));
  if (isSummaryBody && out.includes("[SUNSET_MEMORY_RECOVERY]")) {
    // 剥离追加到压缩摘要末尾的多行恢复简报块（含默认回退提示与归档指针），保留正文之前的裸单行指令剥离逻辑
    out = out
      .replace(
        /(?:^|\r?\n)[ \t]*\[SUNSET_MEMORY_RECOVERY\][ \t]+(?:以下是插件自动注入的 Sunset|会话已压缩（以下为插件自动注入的 Sunset|会话上下文已完成压缩|工作现场已自动镜像至 Sunset|（Sunset)[\s\S]*$/,
        ""
      )
      .trimEnd();
  }
  for (const tag of STRIP_NOTICE_TAGS) {
    if (!out.includes(tag)) continue;
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (isSummaryBody) {
      const lineRe = new RegExp(
        `(?:^|\\r?\\n)[ \\t]*${escaped}(?:[ \\t][^\\r\\n]*)?(?:\\r?\\n[ \\t]*>[ \\t]*会话归档（JSONL[^\\r\\n]*)?(?=\\r?\\n|$)`,
        "g"
      );
      out = out.replace(lineRe, "");
    } else {
      const re = new RegExp(`(?:^|\\r?\\n)[ \\t]*${escaped}(?:\\s|$)[\\s\\S]*$`);
      out = out.replace(re, "").trimEnd();
    }
  }
  return out.trim();
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function compactFieldText(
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

export function compactArgsValue(
  val: unknown,
  depth = 0
): { value: unknown; truncated: boolean } {
  if (val === undefined || val === null) return { value: val, truncated: false };
  if (typeof val === "string") {
    return compactFieldText(val, COMPACT_ARG_MAX_CHARS, 500, 300);
  }
  if (typeof val !== "object") {
    return { value: val, truncated: false };
  }
  if (depth > 4) {
    try {
      return compactFieldText(JSON.stringify(val), COMPACT_ARG_MAX_CHARS, 500, 300);
    } catch {
      return { value: "[TRUNCATED_DEEP_ARG]", truncated: true };
    }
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

export function escapeJsonlLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
