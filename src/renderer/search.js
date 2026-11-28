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
      return new RegExp(wrapped, opts.caseSensitive ? 'gu' : 'giu');
    } catch (error) {
      throw new Error(`正则表达式无效：${error.message}`);
    }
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
    const regex = new RegExp(matcher.source, matcher.flags.includes('g') ? matcher.flags : `${matcher.flags}g`);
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

  function replaceAll(content, matcher, replacement) {
    const regex = new RegExp(matcher.source, matcher.flags.includes('g') ? matcher.flags : `${matcher.flags}g`);
    return String(content || '').replace(regex, replacement);
  }

  function replaceFirst(content, matcher, replacement) {
    const matches = findMatches(content, matcher);
    if (!matches.length) return String(content || '');
    return replaceAt(content, matches[0], replacement);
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
        if (parent.closest('.mermaid, .search-hit')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let count = 0;
    for (const node of nodes) {
      const text = node.nodeValue;
      if (!matcher.test(text)) {
        matcher.lastIndex = 0;
        continue;
      }
      matcher.lastIndex = 0;
      const fragment = document.createDocumentFragment();
      let lastIndex = 0;
      let match;
      while ((match = matcher.exec(text)) !== null) {
        if (match.index > lastIndex) fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        const mark = document.createElement('mark');
        mark.className = hitClass;
        mark.textContent = match[0];
        fragment.appendChild(mark);
        lastIndex = match.index + match[0].length;
        count += 1;
        if (match[0].length === 0) matcher.lastIndex += 1;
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
    replaceAll,
    replaceFirst,
    highlightElement,
    lineInfo
  };
  global.SunsetSearch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
