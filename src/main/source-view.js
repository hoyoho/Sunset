const { parseOutline } = require('./outline');

function normalizeLines(content) {
  const text = String(content ?? '').replace(/\r\n?/g, '\n');
  return text === '' ? [] : text.split('\n');
}

function toInteger(value, name, fallback, minimum) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${name} 需为不小于 ${minimum} 的整数`);
  }
  return number;
}

function findHeadingRange(content, headingPath) {
  const target = Array.isArray(headingPath)
    ? headingPath.map((item) => String(item).trim()).filter(Boolean)
    : [];

  if (target.length === 0) {
    throw new Error('headingPath 不能为空');
  }

  const items = parseOutline(content);
  const stack = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    while (stack.length > 0 && stack[stack.length - 1].level >= item.level) {
      stack.pop();
    }
    stack.push(item);

    const path = stack.map((node) => node.text);
    const tail = path.slice(-target.length);
    const matched =
      tail.length === target.length &&
      tail.every((text, position) => text === target[position]);

    if (!matched) continue;

    let endLine = null;
    for (let next = index + 1; next < items.length; next += 1) {
      if (items[next].level <= item.level) {
        endLine = items[next].line - 1;
        break;
      }
    }

    return { startLine: item.line, endLine };
  }

  throw new Error(`未找到标题路径：${target.join(' / ')}`);
}

function readSourceView(content, options = {}) {
  const lines = normalizeLines(content);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(String(content ?? ''), 'utf8');
  const withNumbers = options.numbered === true;

  if (totalLines === 0) {
    return {
      ...(withNumbers ? { numbered: '' } : { content: '' }),
      totalLines: 0,
      totalBytes,
      startLine: 0,
      endLine: 0,
      hasMore: false,
      truncated: false,
      nextOffset: null,
    };
  }

  let rangeStart = 1;
  let rangeEnd = totalLines;

  if (options.headingPath !== undefined) {
    const range = findHeadingRange(content, options.headingPath);
    rangeStart = range.startLine;
    rangeEnd = range.endLine ?? totalLines;
  }

  const offset = toInteger(options.offset, 'offset', 1, 1);
  const limit =
    options.limit === undefined || options.limit === null
      ? null
      : toInteger(options.limit, 'limit', null, 1);

  const startLine = rangeStart + offset - 1;
  if (startLine > rangeEnd) {
    return {
      ...(withNumbers ? { numbered: '' } : { content: '' }),
      totalLines,
      totalBytes,
      startLine: rangeEnd + 1,
      endLine: rangeEnd,
      hasMore: false,
      truncated: false,
      nextOffset: null,
    };
  }

  const available = rangeEnd - startLine + 1;
  const count = limit === null ? available : Math.min(limit, available);
  const endLine = startLine + count - 1;
  const selected = [];

  for (let line = startLine; line <= endLine; line += 1) {
    selected.push({ line, text: lines[line - 1] });
  }

  const hasMore = endLine < rangeEnd;

  return {
    ...(withNumbers
      ? {
          numbered: selected
            .map((item) => `${item.line}: ${item.text}`)
            .join('\n'),
        }
      : { content: selected.map((item) => item.text).join('\n') }),
    totalLines,
    totalBytes,
    startLine,
    endLine,
    hasMore,
    truncated: false,
    nextOffset: hasMore ? endLine - rangeStart + 2 : null,
  };
}

function clipLine(text, needle, limit) {
  if (limit <= 0 || text.length <= limit) return text;

  const index = text.toLowerCase().indexOf(needle.toLowerCase());
  const half = Math.floor(limit / 2);
  let start = index > half ? index - half : 0;
  if (start + limit > text.length) start = Math.max(0, text.length - limit);
  const end = start + limit;

  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${
    end < text.length ? '…' : ''
  }`;
}

function searchSourceView(content, query, options = {}) {
  const needle = String(query ?? '').trim();
  if (!needle) throw new Error('query 不能为空');

  const contextSize = toInteger(options.context, 'context', 1, 0);
  // 结构化文档的内容单元格可能很长，默认截断，避免一次检索灌入整行。
  const maxLineChars = toInteger(options.maxLineChars, 'maxLineChars', 500, 0);
  const lines = normalizeLines(content);
  const lowerNeedle = needle.toLowerCase();
  const matches = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].toLowerCase().includes(lowerNeedle)) continue;

    let truncated = false;
    const clip = (text) => {
      const value = clipLine(text, needle, maxLineChars);
      if (value !== text) truncated = true;
      return value;
    };

    const before = [];
    const after = [];
    const beforeStart = Math.max(0, index - contextSize);
    const afterEnd = Math.min(lines.length, index + contextSize + 1);

    for (let line = beforeStart; line < index; line += 1) {
      before.push({ line: line + 1, text: clip(lines[line]) });
    }
    for (let line = index + 1; line < afterEnd; line += 1) {
      after.push({ line: line + 1, text: clip(lines[line]) });
    }

    matches.push({
      line: index + 1,
      text: clip(lines[index]),
      truncated,
      before,
      after,
    });
  }

  return {
    query: needle,
    context: contextSize,
    maxLineChars,
    total: matches.length,
    matches,
  };
}

module.exports = {
  normalizeLines,
  readSourceView,
  searchSourceView,
};
