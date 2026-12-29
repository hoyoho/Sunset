import { createHash } from "node:crypto";
import {
  MAX_ARCHIVED_ASSET_BYTES,
  MAX_ARCHIVED_ASSET_NAMES_CACHE,
  type ArchiveAttachmentMeta,
  type ArchiveState,
  type ArchivedAssetItem,
} from "./archive-types.ts";
import { redactSecrets, sanitizeSessionId } from "./redact.ts";

const MAX_REMOTE_URL_CHARS = 4096;

export function markAssetArchived(state: ArchiveState, name: string): void {
  if (!name) return;
  if (state.archivedAssetNames.has(name)) return;
  if (state.archivedAssetNames.size >= MAX_ARCHIVED_ASSET_NAMES_CACHE) {
    const oldest = state.archivedAssetNames.values().next().value;
    if (oldest !== undefined) state.archivedAssetNames.delete(oldest);
  }
  state.archivedAssetNames.add(name);
}

function sniffImageFormat(buf: Buffer): { ext: string; mime: string } | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (buf.length >= 6) {
    const gifHead = buf.subarray(0, 6).toString("ascii");
    if (gifHead === "GIF87a" || gifHead === "GIF89a") {
      return { ext: "gif", mime: "image/gif" };
    }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  if (buf.length >= 2 && buf.subarray(0, 2).toString("ascii") === "BM") {
    return { ext: "bmp", mime: "image/bmp" };
  }
  if (!buf.includes(0x00)) {
    const head = buf.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (/^(?:<\?xml\b|<!doctype\s+svg\b|<svg\b)/i.test(head) && /<svg\b/i.test(head)) {
      return { ext: "svg", mime: "image/svg+xml" };
    }
  }
  return null;
}

function parseDataUrl(raw: string): { mime: string; base64: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trimStart();
  if (!/^data:/i.test(trimmed)) return null;
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx < 6) return null;
  const meta = trimmed.slice(5, commaIdx);
  const body = trimmed.slice(commaIdx + 1);
  if (!body) return null;
  const parts = meta.split(";").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const mime = parts[0].toLowerCase();
  const isBase64 = parts.slice(1).some((p) => p.toLowerCase() === "base64");
  if (isBase64) {
    return { mime, base64: body };
  }
  if (mime.startsWith("image/")) {
    let decoded = body;
    try {
      decoded = decodeURIComponent(body);
    } catch {
      // keep raw body
    }
    return { mime, base64: Buffer.from(decoded, "utf8").toString("base64") };
  }
  return null;
}

function isBinaryLike(val: unknown): boolean {
  if (!val || typeof val !== "object") return false;
  if (Buffer.isBuffer(val) || ArrayBuffer.isView(val)) return true;
  if (
    val instanceof ArrayBuffer ||
    Object.prototype.toString.call(val) === "[object ArrayBuffer]"
  ) {
    return true;
  }
  const rec = val as Record<string, unknown>;
  return rec.type === "Buffer" && Array.isArray(rec.data);
}

function binaryLikeToBase64(val: unknown): string {
  if (!val || typeof val !== "object") return "";
  if (Buffer.isBuffer(val)) return val.toString("base64");
  if (ArrayBuffer.isView(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString("base64");
  }
  if (
    val instanceof ArrayBuffer ||
    Object.prototype.toString.call(val) === "[object ArrayBuffer]"
  ) {
    return Buffer.from(new Uint8Array(val as ArrayBuffer)).toString("base64");
  }
  const rec = val as Record<string, unknown>;
  if (
    rec.type === "Buffer" &&
    Array.isArray(rec.data) &&
    rec.data.length > 0 &&
    rec.data.every((item) => typeof item === "number")
  ) {
    return Buffer.from(rec.data as number[]).toString("base64");
  }
  return "";
}

function isUrlLike(val: unknown): val is { href: string; protocol?: string } {
  if (!val || typeof val !== "object") return false;
  if (val instanceof URL) return true;
  const rec = val as Record<string, unknown>;
  return typeof rec.href === "string" && typeof rec.protocol === "string";
}

function normalizeBase64String(raw: string): string {
  let clean = raw.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!clean) return "";
  const mod = clean.length % 4;
  if (mod === 1) return "";
  if (mod === 2) clean += "==";
  else if (mod === 3) clean += "=";
  return /^[A-Za-z0-9+/]+={0,2}$/.test(clean) ? clean : "";
}

function looksLikePathOrUrl(raw: string): boolean {
  if (/^https?:\/\//i.test(raw) || raw.startsWith("file://")) return true;
  if (raw.length >= 512 || /[\r\n]/.test(raw)) return false;
  if (raw.startsWith("./") || raw.startsWith("../") || /^[A-Za-z]:[\\/]/.test(raw)) {
    return true;
  }
  return raw.startsWith("/") && !/^\/9j\//.test(raw) && /\.[a-z0-9]{2,5}$/i.test(raw);
}

function mimeFromImageFilename(name: unknown): string {
  if (typeof name !== "string") return "";
  const lower = name.trim().toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "";
}

function hasNonImageFilenameExtension(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return /\.[a-z0-9]{1,8}$/i.test(trimmed) && !mimeFromImageFilename(trimmed);
}

interface CachedExtractedAttachment {
  pType: string;
  rawRef: unknown;
  uriRef: unknown;
  mediaRef: unknown;
  mediaDataRef: unknown;
  inlineDataRef: unknown;
  sourceDataRef: unknown;
  mimeHint: string;
  filenameHint: string;
  allowUntyped: boolean;
  out: { meta: ArchiveAttachmentMeta; assetItem?: ArchivedAssetItem } | null;
}

const extractedAttachmentCache = new WeakMap<object, CachedExtractedAttachment>();

export function extractSingleImageAttachment(
  part: Record<string, unknown>,
  options?: { allowUntyped?: boolean }
): { meta: ArchiveAttachmentMeta; assetItem?: ArchivedAssetItem } | null {
  const pType = String(part.type ?? "").toLowerCase();
  const sourceObj =
    part.source && typeof part.source === "object" && !Array.isArray(part.source)
      ? (part.source as Record<string, unknown>)
      : null;
  const mediaObj =
    part.media &&
    typeof part.media === "object" &&
    !Array.isArray(part.media) &&
    !isUrlLike(part.media) &&
    !isBinaryLike(part.media)
      ? (part.media as Record<string, unknown>)
      : null;
  const inlineDataObj =
    part.inlineData && typeof part.inlineData === "object" && !Array.isArray(part.inlineData)
      ? (part.inlineData as Record<string, unknown>)
      : part.inline_data && typeof part.inline_data === "object" && !Array.isArray(part.inline_data)
        ? (part.inline_data as Record<string, unknown>)
        : null;
  const rawRef =
    part.source ??
    part.media ??
    part.image ??
    part.data ??
    part.image_url ??
    part.url ??
    part.uri ??
    part.bytes ??
    part.base64 ??
    null;
  const uriRef = part.uri ?? null;
  const mediaRef = part.media ?? null;
  const mediaDataRef = mediaObj
    ? (mediaObj.data ??
      mediaObj.url ??
      mediaObj.uri ??
      mediaObj.bytes ??
      mediaObj.base64 ??
      mediaObj.source ??
      null)
    : null;
  const inlineDataRef = inlineDataObj ? (inlineDataObj.data ?? null) : null;
  const sourceDataRef = sourceObj ? (sourceObj.data ?? sourceObj.url ?? sourceObj.uri ?? null) : null;
  const mimeHint = String(
    part.mime ??
      part.mediaType ??
      part.mimeType ??
      part.media_type ??
      part.contentType ??
      sourceObj?.mime ??
      sourceObj?.media_type ??
      sourceObj?.mediaType ??
      sourceObj?.mimeType ??
      mediaObj?.mime ??
      mediaObj?.mediaType ??
      mediaObj?.mimeType ??
      mediaObj?.media_type ??
      mediaObj?.contentType ??
      inlineDataObj?.mimeType ??
      inlineDataObj?.mime ??
      ""
  ).trim();
  const filenameHint = String(
    part.filename ?? part.name ?? mediaObj?.filename ?? mediaObj?.name ?? ""
  ).trim();
  const allowUntyped = Boolean(options?.allowUntyped);

  const cached = extractedAttachmentCache.get(part);
  if (
    cached &&
    cached.pType === pType &&
    cached.rawRef === rawRef &&
    cached.uriRef === uriRef &&
    cached.mediaRef === mediaRef &&
    cached.mediaDataRef === mediaDataRef &&
    cached.inlineDataRef === inlineDataRef &&
    cached.sourceDataRef === sourceDataRef &&
    cached.mimeHint === mimeHint &&
    cached.filenameHint === filenameHint &&
    cached.allowUntyped === allowUntyped
  ) {
    return cached.out;
  }

  let mime = "";
  let base64Data = "";
  let remoteUrl = "";
  let sniffRequired = false;

  const cacheReturn = (
    value: { meta: ArchiveAttachmentMeta; assetItem?: ArchivedAssetItem } | null
  ): { meta: ArchiveAttachmentMeta; assetItem?: ArchivedAssetItem } | null => {
    extractedAttachmentCache.set(part, {
      pType,
      rawRef,
      uriRef,
      mediaRef,
      mediaDataRef,
      inlineDataRef,
      sourceDataRef,
      mimeHint,
      filenameHint,
      allowUntyped,
      out: value,
    });
    return value;
  };

  const assignStringOrDataUrl = (rawStr: string, fallbackMime = "image/png"): void => {
    const trimmed = rawStr.trim();
    if (!trimmed) return;
    const parsedData = parseDataUrl(trimmed);
    if (parsedData) {
      mime = parsedData.mime || fallbackMime;
      base64Data = parsedData.base64;
    } else if (/^data:/i.test(trimmed)) {
      return;
    } else if (looksLikePathOrUrl(trimmed)) {
      remoteUrl = trimmed;
    } else {
      mime = mime || fallbackMime;
      base64Data = trimmed;
    }
  };

  const assignAnyPayload = (val: unknown, fallbackMime: string): boolean => {
    if (val === undefined || val === null) return false;
    if (typeof val === "string") {
      assignStringOrDataUrl(val, fallbackMime);
      return Boolean(base64Data || remoteUrl);
    }
    if (isUrlLike(val)) {
      assignStringOrDataUrl(val.href, fallbackMime);
      return Boolean(base64Data || remoteUrl);
    }
    if (typeof val === "object") {
      const b64 = binaryLikeToBase64(val);
      if (b64) {
        mime = mime || fallbackMime;
        base64Data = b64;
        return true;
      }
    }
    return false;
  };

  const tryExtractFromPayloadObj = (
    obj: Record<string, unknown> | null,
    fallbackMime: string
  ): boolean => {
    if (!obj) return false;
    const objMime = String(
      obj.mime ?? obj.media_type ?? obj.mediaType ?? obj.mimeType ?? obj.contentType ?? fallbackMime
    ).trim();
    const effectiveFallback = objMime || fallbackMime;
    for (const key of ["data", "url", "uri", "bytes", "base64", "image"] as const) {
      if (assignAnyPayload(obj[key], effectiveFallback)) return true;
    }
    if (obj.source && typeof obj.source === "object" && !Array.isArray(obj.source)) {
      if (tryExtractFromPayloadObj(obj.source as Record<string, unknown>, effectiveFallback)) {
        return true;
      }
    }
    return false;
  };

  const detectMimeFromAnyDataUrl = (vals: unknown[]): string => {
    for (const v of vals) {
      const s = typeof v === "string" ? v.trim() : isUrlLike(v) ? v.href.trim() : "";
      if (!s) continue;
      const parsed = parseDataUrl(s);
      if (parsed?.mime) return parsed.mime;
    }
    return "";
  };

  const explicitMime = mimeHint.toLowerCase();

  if (inlineDataObj && typeof inlineDataObj.data === "string") {
    const inlineMime = (
      String(inlineDataObj.mimeType ?? inlineDataObj.mime ?? mimeHint)
        .trim()
        .toLowerCase() || (pType === "image" ? "image/png" : "")
    );
    if (inlineMime.startsWith("image/")) {
      assignStringOrDataUrl(inlineDataObj.data, inlineMime);
    }
  } else if (pType === "image" || pType === "image-data" || pType === "image_data") {
    const fallback = explicitMime || mimeFromImageFilename(filenameHint) || "image/png";
    tryExtractFromPayloadObj(sourceObj, fallback) || tryExtractFromPayloadObj(mediaObj, fallback);
    if (!base64Data && !remoteUrl) {
      for (const candidate of [
        part.image,
        part.media,
        part.data,
        part.bytes,
        part.base64,
        part.uri,
        part.url,
      ]) {
        if (assignAnyPayload(candidate, fallback)) break;
      }
    }
  } else if (
    pType === "image_url" ||
    pType === "image-url" ||
    pType === "input_image" ||
    pType === "file-url" ||
    pType === "file_url"
  ) {
    const rawUrlVal =
      typeof part.image_url === "string" || isUrlLike(part.image_url)
        ? part.image_url
        : part.image_url && typeof part.image_url === "object"
          ? ((part.image_url as Record<string, unknown>).url ??
            (part.image_url as Record<string, unknown>).uri)
          : part.url ?? part.uri ?? "";
    const trimmed =
      typeof rawUrlVal === "string"
        ? rawUrlVal.trim()
        : isUrlLike(rawUrlVal)
          ? rawUrlVal.href.trim()
          : "";
    const parsedData = parseDataUrl(trimmed);
    const isFileUrlType = pType === "file-url" || pType === "file_url";
    if (parsedData && parsedData.mime.startsWith("image/")) {
      mime = parsedData.mime;
      base64Data = parsedData.base64;
    } else if (
      trimmed &&
      !/^data:/i.test(trimmed) &&
      (!isFileUrlType || explicitMime.startsWith("image/"))
    ) {
      mime = explicitMime || "image/*";
      remoteUrl = trimmed;
    }
  } else if (
    pType === "file" ||
    pType === "media" ||
    pType === "file-data" ||
    pType === "file_data" ||
    pType === "blob" ||
    pType === "binary" ||
    pType === "attachment" ||
    pType === "input_file" ||
    (!pType && allowUntyped)
  ) {
    if (explicitMime && !explicitMime.startsWith("image/")) {
      return cacheReturn(null);
    }
    const dataUrlMime = detectMimeFromAnyDataUrl([
      part.media,
      part.uri,
      part.url,
      part.data,
      part.image,
      sourceObj?.data,
      sourceObj?.url,
      sourceObj?.uri,
      mediaObj?.data,
      mediaObj?.url,
      mediaObj?.uri,
    ]);
    const effectiveMime =
      explicitMime || dataUrlMime || mimeFromImageFilename(filenameHint);
    const allowMagicSniffOnly =
      !effectiveMime &&
      pType === "media" &&
      part.media !== undefined &&
      !hasNonImageFilenameExtension(filenameHint);
    if (!effectiveMime.startsWith("image/") && !allowMagicSniffOnly) {
      return cacheReturn(null);
    }
    sniffRequired = allowMagicSniffOnly;
    mime = effectiveMime;
    tryExtractFromPayloadObj(sourceObj, mime) || tryExtractFromPayloadObj(mediaObj, mime);
    if (!base64Data && !remoteUrl) {
      for (const candidate of [
        part.media,
        part.data,
        part.uri,
        part.url,
        part.bytes,
        part.base64,
        part.image,
      ]) {
        if (assignAnyPayload(candidate, mime)) break;
      }
    }
    if (allowMagicSniffOnly && !base64Data) {
      return cacheReturn(null);
    }
  }

  let out: { meta: ArchiveAttachmentMeta; assetItem?: ArchivedAssetItem } | null = null;
  if (base64Data) {
    const cleanB64 = normalizeBase64String(base64Data);
    const normalizedMime = (mime || "image/png").split(";")[0].trim().toLowerCase();
    const maxEncodedLen = Math.ceil((MAX_ARCHIVED_ASSET_BYTES * 4) / 3) + 4;
    if (cleanB64 && cleanB64.length > maxEncodedLen) {
      out = {
        meta: {
          type: "image",
          mime: normalizedMime,
          bytes: Math.floor((cleanB64.length * 3) / 4),
          skipped: "oversized",
        },
      };
    } else if (cleanB64) {
      const buf = Buffer.from(cleanB64, "base64");
      if (buf.length > 0) {
        if (buf.length > MAX_ARCHIVED_ASSET_BYTES) {
          out = {
            meta: { type: "image", mime: normalizedMime, bytes: buf.length, skipped: "oversized" },
          };
        } else {
          const detected = sniffImageFormat(buf);
          if (!detected) {
            if (!sniffRequired) {
              out = {
                meta: { type: "image", mime: normalizedMime, bytes: buf.length, skipped: "unsupported" },
              };
            }
          } else {
            const hash16 = createHash("sha256").update(buf).digest("hex").slice(0, 16);
            const name = `img-${hash16}.${detected.ext}`;
            out = {
              meta: { type: "image", mime: detected.mime, asset: name, bytes: buf.length },
              assetItem: { name, mimeType: detected.mime, dataBase64: cleanB64, bytes: buf.length },
            };
          }
        }
      }
    }
  } else if (remoteUrl && !sniffRequired) {
    const safeUrl = redactSecrets(remoteUrl);
    out = {
      meta: {
        type: "image",
        mime: (mime || "image/*").split(";")[0].trim().toLowerCase(),
        url:
          safeUrl.length > MAX_REMOTE_URL_CHARS
            ? safeUrl.slice(0, MAX_REMOTE_URL_CHARS)
            : safeUrl,
      },
    };
  }

  return cacheReturn(out);
}

export function collectAttachmentsFromContainer(
  container: unknown,
  attachments: ArchiveAttachmentMeta[],
  assetItems: ArchivedAssetItem[],
  options?: { allowUntyped?: boolean }
): void {
  if (!Array.isArray(container)) return;
  const recursePayloadObj = (obj: unknown, depth = 0): void => {
    if (depth > 4) return;
    if (Array.isArray(obj)) {
      collectAttachmentsFromContainer(obj, attachments, assetItems);
      return;
    }
    if (!obj || typeof obj !== "object") return;
    const rec = obj as Record<string, unknown>;
    if (Array.isArray(rec.value)) {
      collectAttachmentsFromContainer(rec.value, attachments, assetItems);
    }
    if (Array.isArray(rec.content)) {
      collectAttachmentsFromContainer(rec.content, attachments, assetItems);
    }
    if (Array.isArray(rec.parts)) {
      collectAttachmentsFromContainer(rec.parts, attachments, assetItems);
    }
    if (Array.isArray(rec.files)) {
      collectAttachmentsFromContainer(rec.files, attachments, assetItems, { allowUntyped: true });
    }
    if (Array.isArray(rec.attachments)) {
      collectAttachmentsFromContainer(rec.attachments, attachments, assetItems, { allowUntyped: true });
    }
    if (rec.output !== undefined) recursePayloadObj(rec.output, depth + 1);
    if (rec.result !== undefined) recursePayloadObj(rec.result, depth + 1);
  };

  for (const part of container) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    const extracted = extractSingleImageAttachment(p, options);
    if (extracted) {
      attachments.push(extracted.meta);
      if (extracted.assetItem) {
        assetItems.push(extracted.assetItem);
      }
      continue;
    }
    if (Array.isArray(p.content)) {
      collectAttachmentsFromContainer(p.content, attachments, assetItems);
    }
    if (Array.isArray(p.files)) {
      collectAttachmentsFromContainer(p.files, attachments, assetItems, { allowUntyped: true });
    }
    if (Array.isArray(p.attachments)) {
      collectAttachmentsFromContainer(p.attachments, attachments, assetItems, { allowUntyped: true });
    }
    recursePayloadObj(p.output);
    recursePayloadObj(p.result);
    recursePayloadObj(p.state);
  }
}

export const DEFAULT_MAX_INLINE_MEDIA_BYTES = 24 * 1024 * 1024;
export const ARCHIVED_IMAGE_MARKER = "SUNSET_ARCHIVED_IMAGE:";

/**
 * 单请求媒体体积预算降级（默认 24 MiB）：
 * 从最新消息向最旧消息累计内联图片字节数，新图优先保留；
 * 超出预算且已确认落盘到 Sunset 归档（archivedAssetNames）的早期图片，原地降级为带 read_asset 路径的文本引用。
 */
export function downgradeOldInlineMedia(
  messages: unknown[],
  options: {
    sessionId: string;
    archivedAssetNames: Set<string>;
    maxTotalBytes?: number;
  }
): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_INLINE_MEDIA_BYTES;
  if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) return 0;
  const archived = options.archivedAssetNames;
  if (!archived || archived.size === 0) return 0;

  const category = `13_会话历史/${sanitizeSessionId(options.sessionId)}`;
  let runningBytes = 0;
  let downgradedCount = 0;

  const makeStubPart = (asset: ArchivedAssetItem) => {
    const sizeKB = Math.max(1, Math.round(asset.bytes / 1024));
    return {
      type: "text",
      text: `[${ARCHIVED_IMAGE_MARKER} ${asset.name} | 原图约 ${sizeKB}KB，已因单请求媒体预算降级为文本引用；如需重看请调 read_asset(category="${category}", document="transcript", name="${asset.name}")]`,
    };
  };

  const processPayloadObj = (obj: unknown, depth: number): void => {
    if (depth > 4 || !obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      const nextArr = processArrayContainer(obj, false, depth + 1);
      if (nextArr) {
        obj.splice(0, obj.length, ...nextArr);
      }
      return;
    }
    const rec = obj as Record<string, unknown>;
    for (const [key, allowUntyped] of [
      ["value", false],
      ["content", false],
      ["parts", false],
      ["files", true],
      ["attachments", true],
    ] as const) {
      if (Array.isArray(rec[key])) {
        const nextArr = processArrayContainer(rec[key] as unknown[], allowUntyped, depth + 1);
        if (nextArr) rec[key] = nextArr;
      }
    }
    if (rec.output !== undefined) processPayloadObj(rec.output, depth + 1);
    if (rec.result !== undefined) processPayloadObj(rec.result, depth + 1);
    if (rec.state !== undefined) processPayloadObj(rec.state, depth + 1);
  };

  const processArrayContainer = (
    arr: unknown[],
    allowUntyped: boolean,
    depth: number
  ): unknown[] | null => {
    let nextArr: unknown[] | null = null;
    for (let j = arr.length - 1; j >= 0; j -= 1) {
      const part = arr[j];
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      const extracted = extractSingleImageAttachment(
        p,
        allowUntyped ? { allowUntyped: true } : undefined
      );
      const asset = extracted?.assetItem;
      if (asset && asset.bytes > 0) {
        if (runningBytes + asset.bytes <= maxTotalBytes) {
          runningBytes += asset.bytes;
          continue;
        }
        if (!archived.has(asset.name)) {
          // 尚未确认落盘的图片宁可保留也不丢图
          continue;
        }
        if (!nextArr) nextArr = arr.slice();
        nextArr[j] = makeStubPart(asset);
        downgradedCount += 1;
        continue;
      }
      if (depth < 4) {
        for (const [key, subUntyped] of [
          ["content", false],
          ["files", true],
          ["attachments", true],
        ] as const) {
          if (Array.isArray(p[key])) {
            const subNext = processArrayContainer(p[key] as unknown[], subUntyped, depth + 1);
            if (subNext) p[key] = subNext;
          }
        }
        if (p.output !== undefined) processPayloadObj(p.output, depth + 1);
        if (p.result !== undefined) processPayloadObj(p.result, depth + 1);
        if (p.state !== undefined) processPayloadObj(p.state, depth + 1);
      }
    }
    return nextArr;
  };

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const rec = msg as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      const nextContent = processArrayContainer(rec.content, false, 0);
      if (nextContent) rec.content = nextContent;
    }
    if (Array.isArray(rec.files)) {
      const nextFiles = processArrayContainer(rec.files, true, 0);
      if (nextFiles) rec.files = nextFiles;
    }
    if (Array.isArray(rec.attachments)) {
      const nextAtts = processArrayContainer(rec.attachments, true, 0);
      if (nextAtts) rec.attachments = nextAtts;
    }
  }

  return downgradedCount;
}
