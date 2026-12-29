'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const database = require('../database');
const {
  resolveMarkdownPath,
  assertRealPathWithinRoot,
  pathKey,
} = require('./paths');
const { buildRegExp, findRanges } = require('../../renderer/search');

const STREAM_CHUNK_BYTES = 64 * 1024;
const INDEX_STRIDE = 128;
const MAX_INDEX_CACHE = 32;
const DEFAULT_WINDOW_LIMIT = 160;
const MAX_WINDOW_LIMIT = 400;
const DEFAULT_MAX_LINE_CHARS = 8192;
const MAX_LINE_CHARS_LIMIT = 65536;
const DEFAULT_SINGLE_LINE_MAX_CHARS = 512 * 1024;
const MAX_SINGLE_LINE_MAX_CHARS = 2 * 1024 * 1024;
const DEFAULT_SEARCH_MAX_MATCHES = 2000;
const HARD_SEARCH_MAX_MATCHES = 3000;
const MAX_SEARCH_LINE_CHARS = 2 * 1024 * 1024;
const SEARCH_TIME_BUDGET_MS = 3500;
const SEARCH_YIELD_INTERVAL_MS = 20;

const lineIndexCache = new Map();
const activeSearchTokens = new Map();
let closeHookRegistered = false;

function ensureDatabaseCloseHook() {
  if (closeHookRegistered || typeof database.onDatabaseClose !== 'function') return;
  closeHookRegistered = true;
  database.onDatabaseClose((closedKey) => {
    if (closedKey === null) {
      lineIndexCache.clear();
      return;
    }
    const prefix = closedKey.endsWith(path.sep) ? closedKey : `${closedKey}${path.sep}`;
    for (const key of Array.from(lineIndexCache.keys())) {
      if (key === closedKey || key.startsWith(prefix)) {
        lineIndexCache.delete(key);
      }
    }
  });
}

function invalidateLogIndex(targetPath) {
  if (!targetPath) return;
  const targetKey = pathKey(targetPath);
  const prefix = targetKey.endsWith(path.sep) ? targetKey : `${targetKey}${path.sep}`;
  for (const key of Array.from(lineIndexCache.keys())) {
    if (key === targetKey || key.startsWith(prefix)) {
      lineIndexCache.delete(key);
    }
  }
}

async function resolveSafeLogFile(rootDir, filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('文件路径无效');
  }
  const resolved = resolveMarkdownPath(rootDir, filePath);
  await assertRealPathWithinRoot(rootDir, resolved);
  return resolved;
}

function getCachedLineIndex(filePath, stat) {
  const key = pathKey(filePath);
  const entry = lineIndexCache.get(key);
  if (!entry) return null;
  const inoMatch = !entry.ino || !stat.ino || entry.ino === stat.ino;
  if (
    entry.size === stat.size &&
    entry.mtimeMs === stat.mtimeMs &&
    entry.ctimeMs === stat.ctimeMs &&
    inoMatch
  ) {
    lineIndexCache.delete(key);
    lineIndexCache.set(key, entry);
    return entry;
  }
  lineIndexCache.delete(key);
  return null;
}

function setCachedLineIndex(filePath, entry) {
  ensureDatabaseCloseHook();
  const key = pathKey(filePath);
  lineIndexCache.delete(key);
  lineIndexCache.set(key, entry);
  while (lineIndexCache.size > MAX_INDEX_CACHE) {
    const oldest = lineIndexCache.keys().next().value;
    if (oldest === undefined) break;
    lineIndexCache.delete(oldest);
  }
}

async function openReadHandle(filePath) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await fs.open(filePath, 'r');
    } catch (err) {
      lastErr = err;
      if (
        (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') &&
        attempt < 3
      ) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * 固定 64KB 缓冲流式构建稀疏行偏移索引（每 128 行记录 1 个字节偏移检查点），
 * 50MB 文件仅占数 KB 索引内存，支持任意行窗口 O(1) 定位读取。
 */
async function buildLineIndex(fh, stat) {
  const fileSize = stat.size;
  if (fileSize === 0) {
    return {
      size: 0,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino || 0,
      contentStartByte: 0,
      totalLines: 0,
      checkpoints: [],
    };
  }

  const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, fileSize));
  let pos = 0;
  let firstRead = true;
  let contentStartByte = 0;
  let newlineCount = 0;
  let lastByte = -1;
  let sawContentAfterLastNewline = false;
  const checkpoints = [];

  while (pos < fileSize) {
    const toRead = Math.min(buf.length, fileSize - pos);
    const { bytesRead } = await fh.read(buf, 0, toRead, pos);
    if (bytesRead <= 0) break;

    let startIdx = 0;
    if (firstRead) {
      firstRead = false;
      if (bytesRead >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        contentStartByte = 3;
        startIdx = 3;
        if (fileSize === 3) {
          return {
            size: fileSize,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            ino: stat.ino || 0,
            contentStartByte: 3,
            totalLines: 0,
            checkpoints: [],
          };
        }
      }
      checkpoints.push(contentStartByte);
    }

    for (let i = startIdx; i < bytesRead; i += 1) {
      const b = buf[i];
      if (b === 0x0a) {
        newlineCount += 1;
        sawContentAfterLastNewline = false;
        const nextByte = pos + i + 1;
        if (newlineCount % INDEX_STRIDE === 0 && nextByte < fileSize) {
          checkpoints.push(nextByte);
        }
      } else {
        sawContentAfterLastNewline = true;
      }
      lastByte = b;
    }

    pos += bytesRead;
  }

  const endsWithNewline = lastByte === 0x0a;
  const totalLines = endsWithNewline
    ? newlineCount
    : newlineCount + (sawContentAfterLastNewline ? 1 : 0);

  return {
    size: pos,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino || 0,
    contentStartByte,
    totalLines,
    checkpoints,
  };
}

async function getOrBuildLineIndex(fh, filePath, stat) {
  const cached = getCachedLineIndex(filePath, stat);
  if (cached) return cached;
  const built = await buildLineIndex(fh, stat);
  if (built.size === stat.size) {
    setCachedLineIndex(filePath, built);
  }
  return built;
}

/**
 * 利用稀疏检查点定位 [startLine, endLine] 的起止字节偏移（仅扫描 <=128 + window 行）。
 */
async function locateLineByteRange(fh, filePath, index, startLine, endLine) {
  const fileSize = index.size;
  if (index.totalLines === 0 || startLine > index.totalLines || endLine < startLine) {
    return { startByte: fileSize, endByte: fileSize, lineSpans: [] };
  }

  const cpIdx = Math.min(
    index.checkpoints.length - 1,
    Math.floor((startLine - 1) / INDEX_STRIDE)
  );
  let currentLine = cpIdx * INDEX_STRIDE + 1;
  let pos = index.checkpoints[cpIdx] ?? index.contentStartByte;
  let lineStartByte = pos;
  const lineSpans = [];
  let unexpectedEof = false;

  const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, fileSize - pos)));

  while (pos < fileSize && currentLine <= endLine) {
    const toRead = Math.min(buf.length, fileSize - pos);
    const { bytesRead } = await fh.read(buf, 0, toRead, pos);
    if (bytesRead <= 0) {
      unexpectedEof = true;
      break;
    }

    for (let i = 0; i < bytesRead && currentLine <= endLine; i += 1) {
      if (buf[i] === 0x0a) {
        const lineEndByte = pos + i;
        if (currentLine >= startLine) {
          lineSpans.push({
            line: currentLine,
            startByte: lineStartByte,
            endByte: lineEndByte,
          });
        }
        currentLine += 1;
        lineStartByte = lineEndByte + 1;
      }
    }

    pos += bytesRead;
  }

  if (unexpectedEof) {
    lineIndexCache.delete(pathKey(filePath));
  }

  const effectiveEnd = Math.min(pos, fileSize);
  if (currentLine <= endLine && lineStartByte < effectiveEnd) {
    if (currentLine >= startLine) {
      lineSpans.push({
        line: currentLine,
        startByte: lineStartByte,
        endByte: effectiveEnd,
      });
    }
  }

  return {
    startByte: lineSpans.length > 0 ? lineSpans[0].startByte : effectiveEnd,
    endByte: lineSpans.length > 0 ? lineSpans[lineSpans.length - 1].endByte : effectiveEnd,
    lineSpans,
  };
}

async function readExactBytes(fh, startByte, byteLength) {
  if (byteLength <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(byteLength);
  let offset = 0;
  while (offset < byteLength) {
    const { bytesRead } = await fh.read(
      buf,
      offset,
      byteLength - offset,
      startByte + offset
    );
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === byteLength ? buf : buf.subarray(0, offset);
}

function stripTrailingCr(buf) {
  if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
    return buf.subarray(0, buf.length - 1);
  }
  return buf;
}

function trimIncompleteTrailingUtf8(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let cont = 0;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80 && cont < 3) {
    i -= 1;
    cont += 1;
  }
  if (i < 0) return buf.subarray(0, 0);
  const lead = buf[i];
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, i);
  const actual = buf.length - i;
  return actual < expected ? buf.subarray(0, i) : buf;
}

function trimIncompleteLeadingUtf8(buf) {
  let start = 0;
  while (start < buf.length && start < 4 && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return start > 0 ? buf.subarray(start) : buf;
}

function safeSliceHead(str, maxChars) {
  if (str.length <= maxChars) return str;
  let cut = maxChars;
  if (cut > 0) {
    const code = str.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return str.slice(0, cut);
}

function safeSliceTail(str, maxChars) {
  if (maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  if (start < str.length) {
    const code = str.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }
  return str.slice(start);
}

function formatTruncatedPreview(fullText, maxLineChars) {
  if (fullText.length <= maxLineChars) {
    return { text: fullText, truncated: false };
  }
  const headChars = Math.max(128, Math.floor(maxLineChars * 0.75));
  const tailChars = Math.max(64, maxLineChars - headChars);
  const head = safeSliceHead(fullText, headChars);
  const tail = safeSliceTail(fullText, tailChars);
  return {
    text: `${head} … ${tail}`,
    truncated: true,
  };
}

function parseQuantifierAt(pattern, idx) {
  const ch = pattern[idx];
  if (ch === '+' || ch === '*') {
    const endIdx = pattern[idx + 1] === '?' ? idx + 1 : idx;
    return { isQuantifier: true, unbounded: true, endIdx };
  }
  if (ch === '?') {
    const endIdx = pattern[idx + 1] === '?' ? idx + 1 : idx;
    return { isQuantifier: true, unbounded: false, endIdx };
  }
  if (ch === '{') {
    const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}/);
    if (!m) return { isQuantifier: false, unbounded: false, endIdx: idx };
    const hasComma = m[0].includes(',');
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[2] === '' ? Infinity : Number(m[2]);
    const unbounded = (hasComma && max > 20) || (!hasComma && min > 20);
    const baseEnd = idx + m[0].length - 1;
    const endIdx = pattern[baseEnd + 1] === '?' ? baseEnd + 1 : baseEnd;
    return { isQuantifier: true, unbounded, endIdx };
  }
  return { isQuantifier: false, unbounded: false, endIdx: idx };
}

/**
 * 基础 ReDoS 防护：检测无界外层量词包裹内层量词或分支选择的高风险分组模式
 * （如 (a+)+, (a|a)+, (a?a?)+），同时放行固定有界次数（如 IPv4 (\d{1,3}\.){3}）与字面量花括号。
 */
function hasNestedQuantifierRisk(pattern) {
  const stack = [];
  let inCharClass = false;
  let classStart = -1;
  let escaped = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      const isLeadingRightBracket =
        i === classStart + 1 || (i === classStart + 2 && pattern[classStart + 1] === '^');
      if (ch === ']' && !isLeadingRightBracket) {
        inCharClass = false;
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      classStart = i;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasInnerQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === ')') {
      const top = stack.pop();
      if (!top) continue;
      const q = parseQuantifierAt(pattern, i + 1);
      if (q.isQuantifier && q.unbounded && (top.hasInnerQuantifier || top.hasAlternation)) {
        return true;
      }
      if (stack.length > 0) {
        if (top.hasInnerQuantifier || q.isQuantifier) {
          stack[stack.length - 1].hasInnerQuantifier = true;
        }
        if (top.hasAlternation) {
          stack[stack.length - 1].hasAlternation = true;
        }
      }
      if (q.isQuantifier) {
        i = q.endIdx;
      }
      continue;
    }
    if (ch === '|' && stack.length > 0) {
      stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    const q = parseQuantifierAt(pattern, i);
    if (q.isQuantifier) {
      if (stack.length > 0) {
        stack[stack.length - 1].hasInnerQuantifier = true;
      }
      i = q.endIdx;
    }
  }
  return false;
}

/**
 * 按行窗口读取日志文件（支持任意大文件 O(1) 定位，单行超长时返回头尾预览与字节信息）。
 */
async function readLogWindow(rootDir, filePath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolved = await resolveSafeLogFile(rootDir, filePath);
  const rawLimit = Number(opts.limit);
  const limit = Number.isInteger(rawLimit)
    ? Math.max(1, Math.min(rawLimit, MAX_WINDOW_LIMIT))
    : DEFAULT_WINDOW_LIMIT;
  const rawMaxLineChars = Number(opts.maxLineChars);
  const maxLineChars = Number.isInteger(rawMaxLineChars)
    ? Math.max(256, Math.min(rawMaxLineChars, MAX_LINE_CHARS_LIMIT))
    : DEFAULT_MAX_LINE_CHARS;
  const fromEnd = opts.fromEnd === true;

  const fh = await openReadHandle(resolved);
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new Error('目标不是可读文件');
    }
    const index = await getOrBuildLineIndex(fh, resolved, stat);
    const totalLines = index.totalLines;

    if (totalLines === 0) {
      return {
        filePath: resolved,
        totalLines: 0,
        totalBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        startLine: 0,
        endLine: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        lines: [],
      };
    }

    const rawStart = Number(opts.startLine);
    let startLine = fromEnd
      ? Math.max(1, totalLines - limit + 1)
      : Number.isInteger(rawStart) && rawStart >= 1
        ? Math.min(rawStart, totalLines)
        : 1;
    const endLine = Math.min(totalLines, startLine + limit - 1);
    if (fromEnd && endLine - startLine + 1 < limit && startLine > 1) {
      startLine = Math.max(1, endLine - limit + 1);
    }

    const { lineSpans } = await locateLineByteRange(fh, resolved, index, startLine, endLine);
    const lines = [];

    for (const span of lineSpans) {
      const rawBytes = Math.max(0, span.endByte - span.startByte);
      // 超过 4 倍 maxLineChars 字节的超长单行：仅读头尾切片，避免整条 1.5MB JSONL 行进内存
      const maxReadSliceBytes = maxLineChars * 4;
      if (rawBytes > maxReadSliceBytes * 2) {
        const headBytes = Math.max(512, Math.floor(maxLineChars * 2.5));
        const tailBytes = Math.max(256, Math.floor(maxLineChars * 0.8));
        const headBuf = trimIncompleteTrailingUtf8(
          await readExactBytes(fh, span.startByte, headBytes)
        );
        const rawTailBuf = await readExactBytes(
          fh,
          Math.max(span.startByte, span.endByte - tailBytes),
          tailBytes
        );
        const endsWithCr = rawTailBuf.length > 0 && rawTailBuf[rawTailBuf.length - 1] === 0x0d;
        const tailBuf = trimIncompleteLeadingUtf8(stripTrailingCr(rawTailBuf));
        const headStr = safeSliceHead(headBuf.toString('utf8'), Math.floor(maxLineChars * 0.75));
        const tailStr = safeSliceTail(tailBuf.toString('utf8'), Math.floor(maxLineChars * 0.25));
        lines.push({
          line: span.line,
          text: `${headStr} … ${tailStr}`,
          truncated: true,
          fullChars: null,
          fullBytes: endsWithCr ? rawBytes - 1 : rawBytes,
        });
      } else {
        const buf = stripTrailingCr(await readExactBytes(fh, span.startByte, rawBytes));
        const fullText = buf.toString('utf8');
        const formatted = formatTruncatedPreview(fullText, maxLineChars);
        lines.push({
          line: span.line,
          text: formatted.text,
          truncated: formatted.truncated,
          fullChars: fullText.length,
          fullBytes: buf.length,
        });
      }
    }

    return {
      filePath: resolved,
      totalLines,
      totalBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      startLine: lines.length > 0 ? lines[0].line : 0,
      endLine: lines.length > 0 ? lines[lines.length - 1].line : 0,
      hasMoreBefore: lines.length > 0 && lines[0].line > 1,
      hasMoreAfter: lines.length > 0 && lines[lines.length - 1].line < totalLines,
      lines,
    };
  } finally {
    await fh.close();
  }
}

/**
 * 按行号精确读取单行原文（用于展开被折叠的超长行或精准定位行内超长区域命中）。
 */
async function readLogLine(rootDir, filePath, lineNumber, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolved = await resolveSafeLogFile(rootDir, filePath);
  const lineNo = Number(lineNumber);
  if (!Number.isInteger(lineNo) || lineNo < 1) {
    throw new Error('行号必须是大于等于 1 的整数');
  }
  const rawMax = Number(opts.maxChars);
  const maxChars = Number.isInteger(rawMax)
    ? Math.max(1024, Math.min(rawMax, MAX_SINGLE_LINE_MAX_CHARS))
    : DEFAULT_SINGLE_LINE_MAX_CHARS;

  const fh = await openReadHandle(resolved);
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new Error('目标不是可读文件');
    }
    const index = await getOrBuildLineIndex(fh, resolved, stat);
    if (lineNo > index.totalLines) {
      throw new Error(`行号超出范围（共 ${index.totalLines} 行）`);
    }

    const { lineSpans } = await locateLineByteRange(fh, resolved, index, lineNo, lineNo);
    const span = lineSpans[0];
    if (!span) {
      return { line: lineNo, text: '', truncated: false, fullChars: 0, fullBytes: 0 };
    }

    const rawBytes = Math.max(0, span.endByte - span.startByte);
    const maxReadBytes = maxChars * 4;
    const readBytes = Math.min(rawBytes, maxReadBytes);
    const reachedEnd = readBytes >= rawBytes;
    let buf = await readExactBytes(fh, span.startByte, readBytes);
    if (reachedEnd) {
      buf = stripTrailingCr(buf);
    } else {
      buf = trimIncompleteTrailingUtf8(buf);
    }
    let text = buf.toString('utf8');
    let truncated = !reachedEnd;
    if (text.length > maxChars) {
      text = safeSliceHead(text, maxChars);
      truncated = true;
    }

    return {
      line: lineNo,
      text,
      truncated,
      fullChars: truncated ? null : text.length,
      fullBytes: reachedEnd ? buf.length : rawBytes,
    };
  } finally {
    await fh.close();
  }
}

/**
 * 对完整磁盘文件执行固定 64KB 缓冲流式全量行搜索（不把整份 50MB 传入渲染进程），
 * 复用 renderer/search.js 的 buildRegExp + findRanges 保证正则/大小写/全词语义完全一致。
 * 支持同文件新搜索抢占取消、ReDoS 基础检测、事件循环让步与时间预算保护。
 */
async function searchLogFile(rootDir, filePath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('文件路径无效');
  }
  const lexicalResolved = resolveMarkdownPath(rootDir, filePath);
  const query = typeof opts.query === 'string' ? opts.query : '';
  const rawMax = Number(opts.maxMatches);
  const maxMatches = Number.isInteger(rawMax)
    ? Math.max(1, Math.min(rawMax, HARD_SEARCH_MAX_MATCHES))
    : DEFAULT_SEARCH_MAX_MATCHES;

  const scopeId =
    opts.scopeId !== undefined && opts.scopeId !== null
      ? String(opts.scopeId)
      : 'default';
  const searchKey = `${scopeId}:${pathKey(lexicalResolved)}`;
  const incomingSeq =
    Number.isInteger(opts.searchSeq) && opts.searchSeq > 0 ? opts.searchSeq : null;

  if (!query) {
    await assertRealPathWithinRoot(rootDir, lexicalResolved);
    return {
      filePath: lexicalResolved,
      totalLines: 0,
      totalBytes: 0,
      totalMatches: 0,
      truncated: false,
      aborted: false,
      matches: [],
    };
  }

  if (opts.regex === true && hasNestedQuantifierRisk(query)) {
    const err = new Error('正则复杂度过高，请简化嵌套量词');
    err.code = 'INVALID_REGEX';
    throw err;
  }

  let regex;
  try {
    regex = buildRegExp(query, {
      caseSensitive: opts.caseSensitive === true,
      wholeWord: opts.wholeWord === true,
      regex: opts.regex === true,
    });
  } catch {
    const err = new Error('正则无效');
    err.code = 'INVALID_REGEX';
    throw err;
  }
  if (!regex) {
    await assertRealPathWithinRoot(rootDir, lexicalResolved);
    return {
      filePath: lexicalResolved,
      totalLines: 0,
      totalBytes: 0,
      totalMatches: 0,
      truncated: false,
      aborted: false,
      matches: [],
    };
  }

  // 在任何 await 之前同步抢占本窗口/同文件的搜索令牌，杜绝先发后至反杀新搜索
  const prevState = activeSearchTokens.get(searchKey);
  if (incomingSeq !== null && prevState?.seq !== null && prevState && incomingSeq < prevState.seq) {
    return {
      filePath: lexicalResolved,
      totalLines: 0,
      totalBytes: 0,
      totalMatches: 0,
      truncated: false,
      aborted: true,
      matches: [],
    };
  }
  const mySearchToken = (prevState?.token || 0) + 1;
  activeSearchTokens.set(searchKey, {
    token: mySearchToken,
    seq: incomingSeq,
  });

  const isSuperseded = () => activeSearchTokens.get(searchKey)?.token !== mySearchToken;

  let fh = null;
  try {
    await assertRealPathWithinRoot(rootDir, lexicalResolved);
    const resolved = lexicalResolved;
    if (isSuperseded()) {
      return {
        filePath: resolved,
        totalLines: 0,
        totalBytes: 0,
        totalMatches: 0,
        truncated: false,
        aborted: true,
        matches: [],
      };
    }

    fh = await openReadHandle(resolved);
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new Error('目标不是可读文件');
    }
    const fileSize = stat.size;
    if (fileSize === 0) {
      return {
        filePath: resolved,
        totalLines: 0,
        totalBytes: 0,
        totalMatches: 0,
        truncated: false,
        aborted: false,
        matches: [],
      };
    }

    const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, fileSize));
    const decoder = new StringDecoder('utf8');
    let pos = 0;
    let firstChunk = true;
    let carry = '';
    let carryOverflowed = false;
    let lineNo = 0;
    const matches = [];
    let truncated = false;
    let aborted = false;
    const startedAt = Date.now();
    let lastYieldAt = startedAt;

    const scanLine = (rawLine) => {
      lineNo += 1;
      if (truncated) return;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const scannable =
        line.length > MAX_SEARCH_LINE_CHARS ? safeSliceHead(line, MAX_SEARCH_LINE_CHARS) : line;
      const remaining = maxMatches - matches.length;
      if (remaining <= 0) {
        // 仅在后续确实存在第 maxMatches + 1 处命中时才标记 truncated，避免恰好等于上限时误报
        const probe = findRanges(scannable, regex, 1);
        if (probe.length > 0) {
          truncated = true;
        }
        return;
      }
      const ranges = findRanges(scannable, regex, remaining + 1);
      for (let i = 0; i < ranges.length; i += 1) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        matches.push({
          line: lineNo,
          matchIndexInLine: i,
          start: ranges[i].start,
          end: ranges[i].end,
        });
      }
    };

    while (pos < fileSize && !truncated) {
      if (isSuperseded()) {
        aborted = true;
        break;
      }
      const now = Date.now();
      if (now - startedAt > SEARCH_TIME_BUDGET_MS) {
        truncated = true;
        break;
      }
      if (now - lastYieldAt >= SEARCH_YIELD_INTERVAL_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        lastYieldAt = Date.now();
        if (isSuperseded()) {
          aborted = true;
          break;
        }
      }

      const toRead = Math.min(buf.length, fileSize - pos);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) break;

      let slice = buf.subarray(0, bytesRead);
      if (firstChunk) {
        firstChunk = false;
        if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
          slice = slice.subarray(3);
        }
      }
      pos += bytesRead;

      const decoded = decoder.write(slice);
      if (carryOverflowed) {
        const nlIdx = decoded.indexOf('\n');
        if (nlIdx === -1) {
          continue;
        }
        scanLine(carry);
        carry = '';
        carryOverflowed = false;
        if (truncated) break;

        let start = nlIdx + 1;
        let nextNl = decoded.indexOf('\n', start);
        while (nextNl !== -1 && !truncated) {
          scanLine(decoded.slice(start, nextNl));
          start = nextNl + 1;
          nextNl = decoded.indexOf('\n', start);
        }
        if (truncated) break;
        carry = decoded.slice(start);
        if (carry.length >= MAX_SEARCH_LINE_CHARS) {
          carry = safeSliceHead(carry, MAX_SEARCH_LINE_CHARS);
          carryOverflowed = true;
        }
        continue;
      }

      const text = carry + decoded;
      let nlIdx = text.indexOf('\n');
      let start = 0;
      while (nlIdx !== -1 && !truncated) {
        scanLine(text.slice(start, nlIdx));
        start = nlIdx + 1;
        nlIdx = text.indexOf('\n', start);
      }
      if (truncated) break;
      carry = text.slice(start);
      if (carry.length >= MAX_SEARCH_LINE_CHARS) {
        carry = safeSliceHead(carry, MAX_SEARCH_LINE_CHARS);
        carryOverflowed = true;
      }
    }

    if (!truncated && !aborted) {
      const tail = carryOverflowed ? carry : carry + decoder.end();
      if (tail.length > 0) {
        scanLine(tail);
      }
    }

    return {
      filePath: resolved,
      totalLines: lineNo,
      totalBytes: fileSize,
      totalMatches: matches.length,
      truncated,
      aborted,
      matches,
    };
  } finally {
    if (activeSearchTokens.get(searchKey)?.token === mySearchToken) {
      activeSearchTokens.delete(searchKey);
    }
    if (fh) {
      await fh.close();
    }
  }
}

module.exports = {
  INDEX_STRIDE,
  DEFAULT_WINDOW_LIMIT,
  DEFAULT_MAX_LINE_CHARS,
  DEFAULT_SINGLE_LINE_MAX_CHARS,
  MAX_SINGLE_LINE_MAX_CHARS,
  invalidateLogIndex,
  readLogWindow,
  readLogLine,
  searchLogFile,
};
