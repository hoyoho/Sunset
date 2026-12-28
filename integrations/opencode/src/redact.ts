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
  let out = String(text ?? "");
  // Multi-line PEM & PGP private keys (paired or truncated, bounded non-backtracking scan)
  if (out.includes("PRIVATE KEY")) {
    out = out.replace(
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?!-----BEGIN )[\s\S]){0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g,
      "[REDACTED_PRIVATE_KEY]"
    );
    out = out.replace(
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:\\r?\\n|\r?\n)[ \t]*(?:[A-Za-z0-9_-]+:[^\r\n\\]*|)){0,6}(?:(?:\\r?\\n|\r?\n)[ \t]*[A-Za-z0-9+/=]{16,})+/g,
      "[REDACTED_PRIVATE_KEY]"
    );
  }
  // Embedded credentials in URLs/connection strings (user:pass@host, :pass@host, or long PAT token@host)
  if (out.includes("://")) {
    out = out.replace(
      /(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@?#]*:)([^/\s@?#]{4,})(@)/gi,
      "$1[REDACTED]$3"
    );
    out = out.replace(
      /(\bhttps?:\/\/)([A-Za-z0-9._-]{20,})(@)/gi,
      "$1[REDACTED]$3"
    );
  }
  // Standalone JWTs (header.payload.signature)
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    "[REDACTED_JWT]"
  );
  // Authorization headers (known HTTP auth schemes, run BEFORE standalone Bearer so compound tokens like id|secret are fully scrubbed)
  const AUTH_SCHEME =
    "(?:Bearer|Basic|Digest|Token|ApiKey|NTLM|Negotiate|OAuth|AWS4-HMAC-SHA256|HOBA|Mutual|SCRAM-SHA-256|VAPID|MAC|Bot|SSWS|Splunk|DPoP|GNAP)";
  out = out.replace(
    new RegExp(
      `("[ \\t]*\\bAuthorization[ \\t]*:[ \\t]*${AUTH_SCHEME}[ \\t]+)(?!\\[REDACTED\\](?:"|$))[^"\\r\\n\\s][^"\\r\\n]{7,}(?=")`,
      "gi"
    ),
    "$1[REDACTED]"
  );
  out = out.replace(
    new RegExp(
      `('[ \\t]*\\bAuthorization[ \\t]*:[ \\t]*${AUTH_SCHEME}[ \\t]+)(?!\\[REDACTED\\](?:'|$))[^'\\r\\n\\s][^'\\r\\n]{7,}(?=')`,
      "gi"
    ),
    "$1[REDACTED]"
  );
  out = out.replace(
    new RegExp(
      `((?:^|[\\r\\n])[ \\t]*Authorization[ \\t]*:[ \\t]*${AUTH_SCHEME}[ \\t]+)(?!\\[REDACTED\\](?:[\\r\\n]|$))[^\\r\\n\\s][^\\r\\n]{7,}`,
      "gi"
    ),
    "$1[REDACTED]"
  );
  out = out.replace(
    new RegExp(
      `(\\bAuthorization[ \\t]*:[ \\t]*${AUTH_SCHEME}[ \\t]+)(?!\\[REDACTED\\](?:[\\r\\n'"]|$))[^\\r\\n'"\\s][^\\r\\n'"]{7,}`,
      "gi"
    ),
    "$1[REDACTED]"
  );
  out = out.replace(
    /\b(Bearer[ \t]+)(?!\[REDACTED\](?:[^\w._\-~+/=:|]|$))([A-Za-z0-9._\-~+/=:|]{8,})/gi,
    (match: string, prefix: string, val: string) => {
      if (
        /^(?:authentication|authorization|token|tokens|header|headers|scheme|format|prefix|value|string|missing|invalid|required|expected|optional|credential|credentials)$/i.test(
          val
        )
      ) {
        return match;
      }
      return `${prefix}[REDACTED]`;
    }
  );
  // HTTP Cookie / Set-Cookie headers (require key=value to avoid redacting prose like "Note: Cookie: settings are...")
  out = out.replace(
    /("[ \t]*\b(?:Set-)?Cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:"|$))([^"\r\n\s][^"\r\n]{7,})(?=")/gi,
    (match: string, prefix: string, val: string) =>
      val.includes("=") ? `${prefix}[REDACTED]` : match
  );
  out = out.replace(
    /('[ \t]*\b(?:Set-)?Cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:'|$))([^'\r\n\s][^'\r\n]{7,})(?=')/gi,
    (match: string, prefix: string, val: string) =>
      val.includes("=") ? `${prefix}[REDACTED]` : match
  );
  out = out.replace(
    /((?:^|[\r\n])[ \t]*(?:Set-)?Cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:[\r\n]|$))([^\r\n\s][^\r\n]{7,})/gi,
    (match: string, prefix: string, val: string) =>
      val.includes("=") ? `${prefix}[REDACTED]` : match
  );
  out = out.replace(
    /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:[\r\n'"]|$))([^\r\n'"\s][^\r\n'"]{7,})/gi,
    (match: string, prefix: string, val: string) =>
      val.includes("=") ? `${prefix}[REDACTED]` : match
  );
  // CLI flags with horizontal space separator (--token <val>, --api-key <val>; skip flags like --verbose and <placeholders>)
  out = out.replace(
    /(--(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret[-_]?key|client[-_]?secret|password|passwd|secret|token)[ \t]+)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'-<][^\s"']{5,}))/gi,
    (_m, flag: string, dq?: string, sq?: string) => {
      if (dq !== undefined) return `${flag}"[REDACTED]"`;
      if (sq !== undefined) return `${flag}'[REDACTED]'`;
      return `${flag}[REDACTED]`;
    }
  );
  if (/\bcurl\b/i.test(out)) {
    out = out.replace(
      /(\bcurl\b[^\r\n]{0,200}?\s(?:-u(?:\s*|=)|--user(?:\s+|=))["']?[^\s:'"\r\n]{0,128}:)([^\s'"\r\n]{3,})/gi,
      "$1[REDACTED]"
    );
    out = out.replace(
      /(\bcurl\b[^\r\n]{0,200}?\s(?:--oauth2-bearer)(?:[ \t]+|=))(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"']{4,}))/gi,
      (_m, prefix: string, dq?: string, sq?: string) => {
        if (dq !== undefined) return `${prefix}"[REDACTED]"`;
        if (sq !== undefined) return `${prefix}'[REDACTED]'`;
        return `${prefix}[REDACTED]`;
      }
    );
    out = out.replace(
      /(\bcurl\b[^\r\n]{0,200}?\s(?:--cookie|-b)(?:[ \t]+|=))(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"']{4,}))/gi,
      (match: string, prefix: string, dq?: string, sq?: string, bare?: string) => {
        const val = dq ?? sq ?? bare ?? "";
        // 仅脱敏内联 key=value Cookie，避免误伤 cookie jar 文件名（如 cookies.txt）
        if (!val.includes("=")) return match;
        if (dq !== undefined) return `${prefix}"[REDACTED]"`;
        if (sq !== undefined) return `${prefix}'[REDACTED]'`;
        return `${prefix}[REDACTED]`;
      }
    );
  }
  // Common API key prefixes (OpenAI / Stripe / HuggingFace / GitHub / Google / AWS / Anthropic / Slack / GitLab / npm)
  out = out.replace(
    /\b(sk-[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})\b/g,
    "[REDACTED_KEY]"
  );
  // Escaped JSON key-values ({\"api_key\":\"...\"}) — matched separately so \" is never eaten by \\.
  out = out.replace(
    /(\b([A-Za-z0-9_-]{0,48}?(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret[-_]?key|private[-_]?key|client[-_]?secret|password|passwd|secret|token|cookie|credential|authorization)[A-Za-z0-9_-]{0,24})\\"\s*:\s*)\\"((?:\\\\(?:\\"|\\\\|[^\\\r\n])|[^"\\\r\n]){4,})\\"/gi,
    (match: string, prefix: string, keyName: string) => {
      if (isNonSecretKeyName(keyName)) return match;
      return `${prefix}\\"[REDACTED]\\"`;
    }
  );
  // Plain inline assignments, prefixed/suffixed env vars, URL query params & JSON key-values
  out = out.replace(
    /(\b([A-Za-z0-9_-]{0,48}?(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret[-_]?key|private[-_]?key|client[-_]?secret|password|passwd|secret|token|cookie|credential|authorization)[A-Za-z0-9_-]{0,24})["']?[ \t]*[:=][ \t]*)(?:"((?:\\.|[^"\\\r\n]){4,})"|'((?:\\.|[^'\\\r\n]){4,})'|(?!(?:[A-Za-z0-9._-]{2,32}[ \t]+)?\[REDACTED)([^\s"',;}\]\\&]{6,}))/gi,
    (match: string, prefix: string, keyName: string, dq?: string, sq?: string, bare?: string) => {
      if (isNonSecretKeyName(keyName)) return match;
      if (dq !== undefined) return `${prefix}"[REDACTED]"`;
      if (sq !== undefined) return `${prefix}'[REDACTED]'`;
      if (bare) {
        if (bare.startsWith("[REDACTED")) return `${prefix}${bare}`;
        if (/^(?:\d+(?:\.\d+)?|true|false|null|undefined)$/i.test(bare)) return match;
      }
      return `${prefix}[REDACTED]`;
    }
  );
  return out;
}

const NON_SECRET_KEY_PATTERN =
  /(?:tokenizer|(?:^|[_-])(?:max|min|prompt|input|output|total|cached|completion|used|remaining|context|budget)[-_]?tokens?$|[-_](?:count|limit|budget|type|policy|length|min[-_]?length|max[-_]?length|field|mode|name|header|prefix|suffix|format|algo|algorithm|expiry|expires|ttl|age|enabled|disabled|required|optional|path|file|dir|url|uri|endpoint|label|hint|desc|description|status|state)$)/i;

function isNonSecretKeyName(key: string): boolean {
  return NON_SECRET_KEY_PATTERN.test(String(key || "").trim());
}

const SENSITIVE_KEY_PATTERN =
  /(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret(?:[-_]?key)?|private[-_]?key|client[-_]?secret|password|passwd|authorization|cookies?|credentials?|bearer|token)/i;

export function redactValueSecrets(val: unknown, depth = 0): unknown {
  if (val === undefined || val === null) return val;
  if (typeof val === "string") return redactSecrets(val);
  if (typeof val !== "object") return val;
  if (depth > 5) return "[REDACTED_DEEP_OBJECT]";
  if (Array.isArray(val)) {
    return val.map((item) => redactValueSecrets(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k) && !isNonSecretKeyName(k)) {
      if (typeof v === "string" && v.trim().length > 0) {
        out[k] = "[REDACTED]";
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === "string" && item.trim().length > 0
            ? "[REDACTED]"
            : redactValueSecrets(item, depth + 1)
        );
      } else {
        out[k] = redactValueSecrets(v, depth + 1);
      }
    } else {
      out[k] = redactValueSecrets(v, depth + 1);
    }
  }
  return out;
}

export function stripInjectedNotices(text: string): string {
  let out = text;
  const isSummaryBody =
    text.includes("<summary>") ||
    text.includes("<conversation-checkpoint>") ||
    (text.includes("## Objective") && text.includes("## Work State")) ||
    (text.includes("## Important Context") && text.includes("## Next Move"));
  if (isSummaryBody && out.includes("[SUNSET_MEMORY_RECOVERY]")) {
    // 剥离追加到压缩摘要末尾的多行恢复简报块，同时保留正文之前的裸单行指令剥离逻辑
    out = out
      .replace(
        /(?:^|\r?\n)[ \t]*\[SUNSET_MEMORY_RECOVERY\][ \t]+(?:以下是插件自动注入的 Sunset|工作现场已自动镜像至 Sunset|（Sunset)[\s\S]*$/,
        ""
      )
      .trimEnd();
  }
  for (const tag of STRIP_NOTICE_TAGS) {
    if (!out.includes(tag)) continue;
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (isSummaryBody) {
      const lineRe = new RegExp(
        `(?:^|\\r?\\n)[ \\t]*${escaped}(?:[ \\t][^\\r\\n]*)?(?=\\r?\\n|$)`,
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
