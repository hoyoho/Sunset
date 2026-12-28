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
    if (!regex || typeof text !== 'string') return text;

    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const scanner = new RegExp(regex.source, flags);
    const value = String(replacement == null ? '' : replacement);

    // 跳过零宽命中，与 findRanges 计数保持严格一致（避免正则 a* 改写空边界破坏全文）
    let out = '';
    let lastIndex = 0;
    let match = scanner.exec(text);
    while (match) {
      if (match[0].length > 0) {
        out += text.slice(lastIndex, match.index);
        if (settings.literal) {
          out += value;
        } else {
          out += value.replace(
            /\$(?:\$|&|`|'|<([^>]+)>|(\d{1,2}))/g,
            (tok, name, num) => {
              if (tok === '$$') return '$';
              if (tok === '$&') return match[0];
              if (tok === '$`') return text.slice(0, match.index);
              if (tok === "$'") return text.slice(match.index + match[0].length);
              if (name !== undefined) {
                return match.groups && Object.hasOwn(match.groups, name)
                  ? (match.groups[name] ?? '')
                  : '';
              }
              if (num !== undefined) {
                const idx = Number(num);
                if (idx >= 1 && idx < match.length) return match[idx] ?? '';
                if (num.length === 2) {
                  const first = Number(num[0]);
                  if (first >= 1 && first < match.length) {
                    return (match[first] ?? '') + num[1];
                  }
                }
              }
              return tok;
            }
          );
        }
        lastIndex = match.index + match[0].length;
      } else {
        const code = text.codePointAt(match.index);
        const step = code !== undefined && code > 0xffff ? 2 : 1;
        scanner.lastIndex = match.index + step;
      }
      match = scanner.exec(text);
    }
    out += text.slice(lastIndex);
    return out;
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
