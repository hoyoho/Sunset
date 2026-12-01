(function (global) {
  'use strict';

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function buildMatcher(query, options) {
    const opts = options || {};
    if (!query) throw new Error('请输入查找内容');
    const source = opts.regex ? query : escapeRegExp(query);
    const wrapped = opts.wholeWord
      ? `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`
      : source;
    try {
      const matcher = new RegExp(wrapped, opts.caseSensitive ? 'gu' : 'giu');
      // 非正则模式按字面量替换，$ 不展开
      matcher.literal = opts.regex !== true;
      return matcher;
    } catch {
      throw new Error('正则无效');
    }
  }

  function cloneMatcher(matcher) {
    const clone = new RegExp(
      matcher.source,
      matcher.flags.includes('g') ? matcher.flags : `${matcher.flags}g`
    );
    clone.literal = matcher.literal === true;
    return clone;
  }

  function lineInfo(content, index) {
    const before = content.slice(0, index);
    const line = before.split('\n').length;
    const column = index - before.lastIndexOf('\n');
    const lineText = content.split('\n')[line - 1] || '';
    return { line, column, lineText };
  }

  function findMatches(content, matcher) {
    const text = String(content || '');
    const regex = cloneMatcher(matcher);
    const matches = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
      matches.push({
        index: match.index,
        length: match[0].length,
        text: match[0],
        ...lineInfo(text, match.index)
      });
      if (match[0].length === 0) regex.lastIndex += 1;
      if (matches.length >= 5000) break;
    }
    return matches;
  }

  function replaceAt(content, match, replacement) {
    return content.slice(0, match.index) + replacement + content.slice(match.index + match.length);
  }

  function replacementText(matcher, matchedText, replacement) {
    if (matcher.literal === true) return String(replacement ?? '');
    const single = new RegExp(
      matcher.source,
      String(matcher.flags || '').replace(/g/g, '')
    );
    return String(matchedText).replace(single, String(replacement ?? ''));
  }

  function replaceAll(content, matcher, replacement) {
    const regex = cloneMatcher(matcher);
    const text = String(content || '');
    if (matcher.literal === true) {
      return text.replace(regex, () => String(replacement ?? ''));
    }
    return text.replace(regex, String(replacement ?? ''));
  }

  function replaceFirst(content, matcher, replacement) {
    const matches = findMatches(content, matcher);
    if (!matches.length) return String(content || '');
    const first = matches[0];
    return replaceAt(content, first, replacementText(matcher, first.text, replacement));
  }

  function highlightElement(element, matcher, className) {
    if (!element || !matcher) return 0;
    const hitClass = className || 'search-hit';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (/^(SCRIPT|STYLE|TEXTAREA)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
        if (parent.closest('.line-number, .source-editor-gutter, .search-hit, mark')) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('svg, .mermaid, .mermaid-block, .mermaid-error, mjx-container')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const regex = cloneMatcher(matcher);
    let count = 0;
    for (const node of nodes) {
      const text = node.nodeValue;
      regex.lastIndex = 0;
      if (!regex.test(text)) {
        continue;
      }
      regex.lastIndex = 0;
      const fragment = document.createDocumentFragment();
      let lastIndex = 0;
      let match;
      while ((match = regex.exec(text)) !== null) {
        if (match.index > lastIndex) fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        const mark = document.createElement('mark');
        mark.className = hitClass;
        mark.textContent = match[0];
        fragment.appendChild(mark);
        lastIndex = match.index + match[0].length;
        count += 1;
        if (match[0].length === 0) regex.lastIndex += 1;
      }
      if (lastIndex < text.length) fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
      node.parentNode.replaceChild(fragment, node);
    }
    return count;
  }

  const api = {
    escapeRegExp,
    buildMatcher,
    findMatches,
    replaceAt,
    replacementText,
    replaceAll,
    replaceFirst,
    highlightElement,
    lineInfo
  };
  global.SunsetSearch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
