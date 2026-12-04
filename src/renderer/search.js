(function (root) {
  const WORD_BOUNDARY_LEFT = '(?<![\\p{L}\\p{N}])';
  const WORD_BOUNDARY_RIGHT = '(?![\\p{L}\\p{N}])';

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function buildRegExp(query, options) {
    const opts = options || {};
    const text = String(query == null ? '' : query);
    if (!text) return null;
    const source = opts.regex ? text : escapeRegExp(text);
    const wrapped = opts.wholeWord
      ? `${WORD_BOUNDARY_LEFT}(?:${source})${WORD_BOUNDARY_RIGHT}`
      : source;
    let flags = 'g';
    if (opts.caseSensitive !== true) flags += 'i';
    if (opts.wholeWord) flags += 'u';
    try {
      return new RegExp(wrapped, flags);
    } catch {
      throw new Error('正则无效');
    }
  }

  function findRanges(text, regex, limit) {
    const content = String(text == null ? '' : text);
    if (!regex) return [];
    const max = limit === undefined ? Infinity : limit;
    if (max <= 0) return [];
    const pattern = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    const ranges = [];
    let match;
    while ((match = pattern.exec(content)) !== null) {
      ranges.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
      if (match[0].length === 0) {
        const codePoint = content.codePointAt(pattern.lastIndex);
        pattern.lastIndex += pattern.unicode && codePoint > 0xffff ? 2 : 1;
      }
      if (ranges.length >= max) break;
    }
    return ranges;
  }

  function replaceAll(text, regex, replacement, options) {
    const opts = options || {};
    if (!regex) return String(text == null ? '' : text);
    const pattern = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    let value = String(replacement == null ? '' : replacement);
    if (opts.literal) value = value.replace(/\$/g, '$$$$');
    return String(text == null ? '' : text).replace(pattern, value);
  }

  const api = { buildRegExp, escapeRegExp, findRanges, replaceAll };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.SunsetSearch = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
