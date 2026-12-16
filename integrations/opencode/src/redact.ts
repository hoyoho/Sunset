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

export function redactValueSecrets(val: unknown, depth = 0): unknown {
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

export function stripInjectedNotices(text: string): string {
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

export function escapeJsonlLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
