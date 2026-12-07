(function (root) {
  'use strict';

  const WORD_BOUNDARY_LEFT = '(?<![\\p{L}\\p{N}_])';
  const WORD_BOUNDARY_RIGHT = '(?![\\p{L}\\p{N}_])';

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function buildRegExp(query, options) {
    const settings = options || {};
    const text = typeof query === 'string' ? query : '';

    if (!text) return null;

    const source = settings.regex ? text : escapeRegExp(text);
    const flags = ['g'];

    if (!settings.caseSensitive) flags.push('i');
    if (settings.wholeWord) flags.push('u');

    const pattern = settings.wholeWord
      ? `${WORD_BOUNDARY_LEFT}(?:${source})${WORD_BOUNDARY_RIGHT}`
      : source;

    return new RegExp(pattern, flags.join(''));
  }

  function findRanges(text, regex, limit) {
    const ranges = [];
    if (!regex || typeof text !== 'string') return ranges;

    const max = Number.isFinite(limit) ? limit : Infinity;
    if (max <= 0) return ranges;

    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const scanner = new RegExp(regex.source, flags);

    let match = scanner.exec(text);
    while (match) {
      if (match[0].length > 0) {
        ranges.push({
          start: match.index,
          end: match.index + match[0].length,
          text: match[0],
        });
        if (ranges.length >= max) break;
      } else {
        // 零宽命中不进入结果；按 Unicode 码点前进，避免停在代理对中间导致死循环。
        const code = text.codePointAt(match.index);
        const step = code !== undefined && code > 0xffff ? 2 : 1;
        scanner.lastIndex = match.index + step;
      }
      match = scanner.exec(text);
    }

    return ranges;
  }

  function replaceAll(text, regex, replacement, options) {
    const settings = options || {};
    if (!regex) return text;

    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const scanner = new RegExp(regex.source, flags);
    const value = String(replacement == null ? '' : replacement);

    if (settings.literal) {
      return text.replace(scanner, value.replace(/\$/g, '$$$$'));
    }

    return text.replace(scanner, value);
  }

  const api = {
    buildRegExp,
    escapeRegExp,
    findRanges,
    replaceAll,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.SunsetSearch = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
