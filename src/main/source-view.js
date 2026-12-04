'use strict';

const { parseOutline } = require('./memory');

function normalizeLines(content) {
  const text = String(content ?? '').replace(/\r\n?/g, '\n');
  if (text === '') return [];
  return text.split('\n');
}

function toInteger(value, fallback, minimum, field) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${field} 必须是不小于 ${minimum} 的整数`);
  }
  return number;
}

/** 按标题栈路径定位章节范围，endLine 为 null 表示直到文末 */
function findHeadingRange(lines, headingPath) {
  const wanted = (Array.isArray(headingPath) ? headingPath : [])
    .map((part) => String(part).trim())
    .filter(Boolean);
  if (!wanted.length) throw new Error('标题路径不能为空');

  const items = parseOutline(lines.join('\n'));
  const stack = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    while (stack.length && stack[stack.length - 1].level >= item.level) stack.pop();
    stack.push(item);
    if (stack.length < wanted.length) continue;
    const tail = stack.slice(-wanted.length).map((entry) => entry.text);
    if (!tail.every((text, i) => text === wanted[i])) continue;

    let endLine = null;
    for (let next = index + 1; next < items.length; next += 1) {
      if (items[next].level <= item.level) {
        endLine = items[next].line - 1;
        break;
      }
    }
    return { startLine: item.line, endLine };
  }
  throw new Error(`未找到标题：${wanted.join(' > ')}`);
}

/** 按行或章节读取源码视图 */
function readSourceView(content, options = {}) {
  const text = String(content ?? '').replace(/\r\n?/g, '\n');
  const lines = normalizeLines(text);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const withNumbers = Boolean(options.withNumbers);

  if (totalLines === 0) {
    const empty = {
      totalLines: 0,
      totalBytes,
      startLine: 0,
      endLine: 0,
      hasMore: false,
      truncated: false,
      nextOffset: null
    };
    if (withNumbers) empty.numbered = '';
    else empty.content = '';
    return empty;
  }

  let rangeStart = 1;
  let rangeEnd = totalLines;
  if (options.headingPath !== undefined) {
    const range = findHeadingRange(lines, options.headingPath);
    rangeStart = range.startLine;
    rangeEnd = range.endLine === null ? totalLines : range.endLine;
  }

  const available = Math.max(0, rangeEnd - rangeStart + 1);
  const offset = toInteger(options.offset, 1, 1, 'offset');
  const limit = toInteger(options.limit, null, 1, 'limit');

  if (offset > available) {
    const empty = {
      totalLines,
      totalBytes,
      startLine: rangeEnd + 1,
      endLine: rangeEnd,
      hasMore: false,
      truncated: false,
      nextOffset: null
    };
    if (withNumbers) empty.numbered = '';
    else empty.content = '';
    return empty;
  }

  const sliceStart = rangeStart + offset - 1;
  const count = limit === null ? available - offset + 1 : Math.min(limit, available - offset + 1);
  const endLine = sliceStart + count - 1;
  const selected = [];
  for (let line = sliceStart; line <= endLine; line += 1) {
    selected.push({ line, text: lines[line - 1] });
  }
  const hasMore = endLine < rangeEnd;

  const result = {
    totalLines,
    totalBytes,
    startLine: sliceStart,
    endLine,
    hasMore,
    truncated: false,
    nextOffset: hasMore ? endLine + 1 : null
  };
  if (withNumbers) {
    result.numbered = selected.map((item) => `${item.line}: ${item.text}`).join('\n');
  } else {
    result.content = selected.map((item) => item.text).join('\n');
  }
  return result;
}

/** 以命中位置居中裁剪单行，越界贴边并加省略号 */
function clipLine(line, maxLineChars, matchIndex, needleLength) {
  if (!maxLineChars || maxLineChars <= 0 || line.length <= maxLineChars) {
    return { text: line, truncated: false };
  }
  const padding = Math.max(0, Math.floor((maxLineChars - needleLength) / 2));
  let start = Math.max(0, matchIndex - padding);
  let end = Math.min(line.length, start + maxLineChars);
  if (end - start < maxLineChars) start = Math.max(0, end - maxLineChars);
  const text = `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
  return { text, truncated: true };
}

/** 大小写不敏感的字面子串检索，每行只返回首个命中 */
function searchSourceView(content, query, options = {}) {
  const needleText = String(query ?? '').trim();
  if (!needleText) throw new Error('query 不能为空');

  const context = toInteger(options.context, 1, 0, 'context');
  const maxLineChars = toInteger(options.maxLineChars, 500, 0, 'maxLineChars');
  const lines = normalizeLines(content);
  const needle = needleText.toLowerCase();
  const matches = [];

  for (let index = 0; index < lines.length; index += 1) {
    const haystack = lines[index].toLowerCase();
    const matchIndex = haystack.indexOf(needle);
    if (matchIndex === -1) continue;

    const clipped = clipLine(lines[index], maxLineChars, matchIndex, needleText.length);
    let truncated = clipped.truncated;
    const before = [];
    const after = [];

    for (let offset = context; offset >= 1; offset -= 1) {
      const lineNo = index + 1 - offset;
      if (lineNo < 1) continue;
      const ctx = clipLine(lines[lineNo - 1], maxLineChars, 0, 0);
      truncated = truncated || ctx.truncated;
      before.unshift({ line: lineNo, text: ctx.text });
    }
    for (let offset = 1; offset <= context; offset += 1) {
      const lineNo = index + 1 + offset;
      if (lineNo > lines.length) continue;
      const ctx = clipLine(lines[lineNo - 1], maxLineChars, 0, 0);
      truncated = truncated || ctx.truncated;
      after.push({ line: lineNo, text: ctx.text });
    }

    matches.push({ line: index + 1, text: clipped.text, truncated, before, after });
  }

  return { query: needleText, context, maxLineChars, total: matches.length, matches };
}

module.exports = { normalizeLines, readSourceView, searchSourceView };
