'use strict';

const { normalizeNewlines } = require('./markdown-utils');
const { parseOutline } = require('./memory');
const { createError } = require('./errors');

function splitLines(content) {
  const text = normalizeNewlines(content);
  if (text === '') return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

function resolveHeadingRange(lines, headingPath) {
  const { items } = parseOutline(lines.join('\n'));
  const stack = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    while (stack.length && stack[stack.length - 1].level >= item.level) stack.pop();
    stack.push(item);
    if (stack.length < headingPath.length) continue;
    const tail = stack.slice(-headingPath.length).map((entry) => entry.text);
    if (tail.every((text, i) => text === headingPath[i])) {
      let endLine = lines.length;
      for (let next = index + 1; next < items.length; next += 1) {
        if (items[next].level <= item.level) {
          endLine = items[next].line - 1;
          break;
        }
      }
      return { startLine: item.line, endLine };
    }
  }
  throw createError('E_HEADING_NOT_FOUND', `未找到标题：${headingPath.join(' > ')}`);
}

/** 按行或章节读取源码 */
function readSource(content, options = {}) {
  const text = normalizeNewlines(content);
  const lines = splitLines(text);
  const totalLines = lines.length;
  const comments = options.comments || [];

  if (totalLines === 0) {
    return {
      content: '',
      totalLines: 0,
      totalBytes: Buffer.byteLength(text, 'utf8'),
      startLine: 0,
      endLine: 0,
      hasMore: false,
      truncated: false,
      nextOffset: 1,
      comments: []
    };
  }

  let rangeStart = 1;
  let rangeEnd = totalLines;
  if (Array.isArray(options.headingPath) && options.headingPath.length) {
    const range = resolveHeadingRange(lines, options.headingPath);
    rangeStart = range.startLine;
    rangeEnd = range.endLine;
  }

  const sectionLength = Math.max(0, rangeEnd - rangeStart + 1);
  let offset = Number(options.offset);
  if (!Number.isInteger(offset) || offset < 1) offset = 1;
  let limit = options.limit;
  if (limit !== undefined && limit !== null) {
    limit = Number(limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw createError('E_INVALID_ARGUMENT', 'limit 必须是正整数');
    }
  }

  if (offset > sectionLength) {
    return {
      content: '',
      totalLines,
      totalBytes: Buffer.byteLength(text, 'utf8'),
      startLine: rangeEnd + 1,
      endLine: rangeEnd + 1,
      hasMore: false,
      truncated: false,
      nextOffset: offset,
      comments: []
    };
  }

  const sliceStart = rangeStart + offset - 1;
  const sliceEnd = limit ? Math.min(rangeEnd, sliceStart + limit - 1) : rangeEnd;
  const selected = lines.slice(sliceStart - 1, sliceEnd);
  const hasMore = sliceEnd < rangeEnd;
  const result = {
    totalLines,
    totalBytes: Buffer.byteLength(text, 'utf8'),
    startLine: sliceStart,
    endLine: sliceEnd,
    hasMore,
    truncated: false,
    nextOffset: offset + selected.length,
    comments: comments.filter((comment) => comment.line >= sliceStart && comment.line <= sliceEnd)
  };
  if (options.numbered) {
    result.numbered = selected.map((line, index) => `${sliceStart + index}: ${line}`).join('\n');
  } else {
    result.content = selected.join('\n');
  }
  return result;
}

function truncateLine(line, maxLineChars, matchIndex, queryLength) {
  if (!maxLineChars || maxLineChars <= 0 || line.length <= maxLineChars) {
    return { text: line, truncated: false };
  }
  const padding = Math.max(0, Math.floor((maxLineChars - queryLength) / 2));
  let start = Math.max(0, matchIndex - padding);
  let end = Math.min(line.length, start + maxLineChars);
  if (end - start < maxLineChars) start = Math.max(0, end - maxLineChars);
  const text = `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
  return { text, truncated: true };
}

/** 大小写不敏感的字面子串检索 */
function searchSource(content, options = {}) {
  const query = String(options.query ?? '');
  if (!query) throw createError('E_INVALID_ARGUMENT', 'query 不能为空');
  const context = options.context === undefined ? 1 : Number(options.context);
  if (!Number.isInteger(context) || context < 0) {
    throw createError('E_INVALID_ARGUMENT', 'context 必须是非负整数');
  }
  const maxLineChars = options.maxLineChars === undefined ? 500 : Number(options.maxLineChars);
  if (!Number.isInteger(maxLineChars) || maxLineChars < 0) {
    throw createError('E_INVALID_ARGUMENT', 'maxLineChars 必须是非负整数');
  }
  const lines = splitLines(content);
  const needle = query.toLowerCase();
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const haystack = lines[i].toLowerCase();
    let index = haystack.indexOf(needle);
    while (index !== -1) {
      const truncated = truncateLine(lines[i], maxLineChars, index, query.length);
      const before = [];
      const after = [];
      for (let offset = context; offset >= 1; offset -= 1) {
        const lineNo = i + 1 - offset;
        if (lineNo >= 1) before.unshift({ line: lineNo, text: lines[lineNo - 1] });
      }
      for (let offset = 1; offset <= context; offset += 1) {
        const lineNo = i + 1 + offset;
        if (lineNo <= lines.length) after.push({ line: lineNo, text: lines[lineNo - 1] });
      }
      matches.push({ line: i + 1, text: truncated.text, truncated: truncated.truncated, before, after });
      index = haystack.indexOf(needle, index + Math.max(1, needle.length));
    }
  }
  return { query, context, maxLineChars, total: matches.length, matches };
}

module.exports = { readSource, searchSource, splitLines };
