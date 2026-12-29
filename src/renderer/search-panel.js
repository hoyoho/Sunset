(function () {
  const SEARCH_MAX_MATCHES = 3000;
  const SEARCH_SKIP_SELECTOR =
    'script, style, svg, .line-number, .mermaid-block, .katex';

  const searchPanelEl = document.getElementById('search-panel');
  const searchInputEl = document.getElementById('search-input');
  const searchCaseEl = document.getElementById('search-case');
  const searchWordEl = document.getElementById('search-word');
  const searchRegexEl = document.getElementById('search-regex');
  const searchStatusEl = document.getElementById('search-status');
  const searchPrevEl = document.getElementById('search-prev');
  const searchNextEl = document.getElementById('search-next');
  const searchCloseEl = document.getElementById('search-close');
  const searchTypeToggleEl = document.getElementById('search-type-toggle');
  const searchReplaceRowEl = document.getElementById('search-replace-row');
  const searchReplaceLabelEl = document.getElementById('search-replace-label');
  const searchReplaceInputEl = document.getElementById('search-replace-input');
  const searchReplaceEl = document.getElementById('search-replace');
  const searchReplaceAllEl = document.getElementById('search-replace-all');

  let deps = null;
  let searchOpen = false;
  let searchTrigger = null;
  let searchReplaceExpanded = false;
  let searchMatches = [];
  let searchTotal = 0;
  let searchIndex = -1;
  let searchMatchKind = 'preview';
  let searchTruncated = false;
  let logSearchSeq = 0;
  let logSearchPending = false;
  let searchDebounceTimer = null;
  const searchOptions = {
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  };

  function getEditor() {
    return deps?.getActiveEditor?.() || null;
  }

  function updateSearchReplaceAvailability() {
    const enabled = Boolean(deps?.canReplaceSource()) && searchTotal > 0;
    searchReplaceEl.disabled = !enabled;
    searchReplaceAllEl.disabled = !enabled;
  }

  function updateAvailability() {
    const canReplace = Boolean(deps?.canReplaceSource());
    if (!canReplace) searchReplaceExpanded = false;

    const expanded = canReplace && searchReplaceExpanded;
    searchTypeToggleEl.hidden = !canReplace;
    searchReplaceRowEl.hidden = !expanded;
    searchPanelEl.classList.toggle('replace-mode', expanded);
  }

  function updateSearchStatus(override, isError = false) {
    if (typeof override === 'string') {
      searchStatusEl.textContent = override;
      searchStatusEl.classList.toggle('error', isError);
      return;
    }

    if (!searchInputEl.value) {
      searchStatusEl.textContent = '';
      searchStatusEl.classList.remove('error');
      return;
    }

    const total = searchTotal;
    const current = searchIndex >= 0 ? searchIndex + 1 : 0;
    searchStatusEl.textContent = `${current}/${total}${searchTruncated ? '+' : ''}`;
    searchStatusEl.classList.toggle('error', total === 0);
  }

  function clearHighlights() {
    const editor = getEditor();
    if (editor && typeof editor.clearSearch === 'function') {
      editor.clearSearch();
    }
    window.SunsetLogViewer?.clearSearch?.();

    const markdownEl = deps?.markdownEl;
    if (!markdownEl) return;

    const marks = markdownEl.querySelectorAll('mark.search-hit');
    if (marks.length === 0) return;

    for (const mark of marks) {
      mark.replaceWith(document.createTextNode(mark.textContent));
    }
    markdownEl.normalize();
  }

  function highlightPreviewMatches(regex) {
    const markdownEl = deps?.markdownEl;
    if (!markdownEl) return [];

    const walker = document.createTreeWalker(markdownEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest(SEARCH_SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const nodes = [];
    while (walker.nextNode()) {
      nodes.push(walker.currentNode);
    }

    const marks = [];
    for (const node of nodes) {
      if (marks.length >= SEARCH_MAX_MATCHES) break;

      const text = node.nodeValue;
      const ranges = window.SunsetSearch.findRanges(
        text,
        regex,
        SEARCH_MAX_MATCHES - marks.length
      );
      if (ranges.length === 0) continue;

      const fragment = document.createDocumentFragment();
      let cursor = 0;

      for (const range of ranges) {
        if (range.start > cursor) {
          fragment.append(text.slice(cursor, range.start));
        }
        const mark = document.createElement('mark');
        mark.className = 'search-hit';
        mark.textContent = text.slice(range.start, range.end);
        fragment.append(mark);
        marks.push(mark);
        cursor = range.end;
      }

      if (cursor < text.length) {
        fragment.append(text.slice(cursor));
      }

      node.parentNode.replaceChild(fragment, node);
    }

    return marks;
  }

  function focusSearchMatch(index, options = {}) {
    const { scroll = true } = options;
    if (searchTotal === 0) return;

    searchIndex = Math.max(0, Math.min(index, searchTotal - 1));
    const editor = getEditor();

    if (searchMatchKind === 'preview') {
      for (let i = 0; i < searchMatches.length; i += 1) {
        searchMatches[i].classList.toggle(
          'search-hit-current',
          i === searchIndex
        );
      }

      if (scroll && searchMatches[searchIndex]) {
        searchMatches[searchIndex].scrollIntoView({
          block: 'center',
          inline: 'nearest',
        });
      }
    } else if (searchMatchKind === 'source' && editor?.kind === 'source') {
      const range = searchMatches[searchIndex];
      editor.setSearchDecorations(searchMatches, searchIndex);
      if (range) {
        editor.setSelectionRange(range.start, range.end, { scroll });
      }
    } else if (searchMatchKind === 'wysiwyg' && editor?.kind === 'wysiwyg') {
      const result = editor.focusMatch(searchIndex, { scroll });
      searchTotal = result.total;
      searchIndex = result.index;
    } else if (searchMatchKind === 'log' && window.SunsetLogViewer?.isActive?.()) {
      const match = searchMatches[searchIndex];
      if (match) {
        window.SunsetLogViewer.jumpToMatch(match, searchIndex, { scroll });
      }
    }

    updateSearchStatus();
    updateSearchReplaceAvailability();
  }

  async function runLogSearch(query, regex, { keepIndex, previousIndex, scroll, seq }) {
    const target = window.SunsetLogViewer?.getFileTarget?.();
    if (!target || !window.sunset?.searchLogFile) return;

    logSearchPending = true;
    updateSearchStatus('搜索中…');
    updateSearchReplaceAvailability();

    try {
      const res = await window.sunset.searchLogFile(target.rootDir, target.filePath, {
        query,
        caseSensitive: searchOptions.caseSensitive,
        wholeWord: searchOptions.wholeWord,
        regex: searchOptions.regex,
        maxMatches: SEARCH_MAX_MATCHES,
        searchSeq: seq,
      });
      if (
        !searchOpen ||
        seq !== logSearchSeq ||
        !window.SunsetLogViewer?.isActiveFor?.(target.filePath)
      ) {
        if (seq === logSearchSeq) logSearchPending = false;
        return;
      }

      if (res?.aborted) {
        if (seq === logSearchSeq) {
          logSearchPending = false;
          updateSearchStatus();
          updateSearchReplaceAvailability();
        }
        return;
      }

      logSearchPending = false;
      searchMatches = Array.isArray(res?.matches) ? res.matches : [];
      searchTotal = searchMatches.length;
      searchTruncated = Boolean(res?.truncated);

      if (searchTotal === 0) {
        searchIndex = -1;
        window.SunsetLogViewer.clearSearch();
        updateSearchStatus();
        updateSearchReplaceAvailability();
        return;
      }

      const nextIndex =
        keepIndex && previousIndex >= 0
          ? Math.min(previousIndex, searchTotal - 1)
          : 0;
      window.SunsetLogViewer.setSearchState({
        regex,
        matches: searchMatches,
        activeIndex: nextIndex,
      });
      focusSearchMatch(nextIndex, { scroll });
    } catch (error) {
      if (!searchOpen || seq !== logSearchSeq) return;
      logSearchPending = false;
      searchMatches = [];
      searchTotal = 0;
      searchIndex = -1;
      searchTruncated = false;
      window.SunsetLogViewer?.clearSearch?.();
      const errText = String(error?.message || '');
      const msg =
        error?.code === 'INVALID_REGEX' || /正则无效/.test(errText)
          ? '正则无效'
          : /正则复杂度过高/.test(errText)
            ? '正则复杂'
            : '搜索失败';
      updateSearchStatus(msg, true);
      updateSearchReplaceAvailability();
    }
  }

  function runSearch(options = {}) {
    if (!searchOpen) return;

    const { keepIndex = false, scroll = true } = options;

    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }

    logSearchSeq += 1;
    const currentSeq = logSearchSeq;
    logSearchPending = false;
    searchTruncated = false;

    clearHighlights();

    const query = searchInputEl.value;
    const previousIndex = keepIndex ? searchIndex : -1;
    const editor = getEditor();

    searchMatches = [];
    searchTotal = 0;
    searchMatchKind =
      editor?.kind === 'source'
        ? 'source'
        : editor?.kind === 'wysiwyg'
          ? 'wysiwyg'
          : window.SunsetLogViewer?.isActive?.() && typeof window.sunset?.searchLogFile === 'function'
            ? 'log'
            : 'preview';
    updateAvailability();

    if (!query) {
      searchIndex = -1;
      updateSearchStatus();
      updateSearchReplaceAvailability();
      return;
    }

    let regex;
    try {
      regex = window.SunsetSearch.buildRegExp(query, searchOptions);
    } catch {
      searchIndex = -1;
      updateSearchStatus('正则无效', true);
      updateSearchReplaceAvailability();
      return;
    }

    if (!regex) {
      searchIndex = -1;
      updateSearchStatus();
      updateSearchReplaceAvailability();
      return;
    }

    if (searchMatchKind === 'log') {
      runLogSearch(query, regex, {
        keepIndex,
        previousIndex,
        scroll,
        seq: currentSeq,
      });
      return;
    }

    if (searchMatchKind === 'source' && editor?.kind === 'source') {
      searchMatches = window.SunsetSearch.findRanges(
        editor.getValue(),
        regex,
        SEARCH_MAX_MATCHES
      );
      searchTotal = searchMatches.length;
    } else if (searchMatchKind === 'wysiwyg' && editor?.kind === 'wysiwyg') {
      const targetIndex = previousIndex >= 0 ? previousIndex : 0;
      const result = editor.search(regex, {
        keepIndex,
        activeIndex: targetIndex,
        scroll,
      });
      searchTotal = result.total;
      searchIndex = result.index;
      updateSearchStatus();
      updateSearchReplaceAvailability();
      return;
    } else {
      searchMatches = highlightPreviewMatches(regex);
      searchTotal = searchMatches.length;
    }

    if (searchTotal === 0) {
      searchIndex = -1;
      updateSearchStatus();
      updateSearchReplaceAvailability();
      return;
    }

    const nextIndex =
      previousIndex >= 0
        ? Math.min(previousIndex, searchTotal - 1)
        : 0;

    focusSearchMatch(nextIndex, { scroll });
  }

  function refreshIfOpen() {
    if (!searchOpen) return;
    runSearch({ keepIndex: true, scroll: false });
  }

  let preserveNextScheduledIndex = false;

  function scheduleSearch() {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    const keepIndex = preserveNextScheduledIndex;
    preserveNextScheduledIndex = false;
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      runSearch({ keepIndex, scroll: !keepIndex });
    }, 120);
  }

  function step(delta) {
    if (!searchOpen) {
      open();
      return;
    }

    if (logSearchPending) return;

    if (searchDebounceTimer || searchTotal === 0) {
      const keep = preserveNextScheduledIndex;
      preserveNextScheduledIndex = false;
      runSearch({ scroll: true, keepIndex: keep });
      return;
    }

    const total = searchTotal;
    const next = (searchIndex + delta + total) % total;
    focusSearchMatch(next, { scroll: true });
  }

  function open(options = {}) {
    if (!deps?.getCurrentSnapshot()) {
      deps?.showToast('请先打开文档');
      return;
    }

    const wasOpen = searchOpen;
    if (!wasOpen) searchTrigger = document.activeElement;
    searchOpen = true;
    searchPanelEl.hidden = false;

    const editor = getEditor();
    if (typeof options.query === 'string') {
      searchInputEl.value = options.query;
    } else if (!wasOpen) {
      const editorSelected = editor?.getSelectedText?.().trim() || '';
      if (editorSelected && editorSelected.length <= 200) {
        searchInputEl.value = editorSelected;
      } else {
        const selection = window.getSelection();
        const selected = selection ? selection.toString().trim() : '';
        if (
          selected &&
          selected.length <= 200 &&
          selection.anchorNode &&
          deps.markdownEl.contains(selection.anchorNode)
        ) {
          searchInputEl.value = selected;
        }
      }
    }

    searchReplaceExpanded =
      Boolean(options.replace) && Boolean(deps.canReplaceSource());
    updateAvailability();

    if (searchReplaceExpanded && searchInputEl.value) {
      searchReplaceInputEl.focus();
      searchReplaceInputEl.select();
    } else {
      searchInputEl.focus();
      searchInputEl.select();
    }
    runSearch({ scroll: false });
  }

  function resetState() {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    logSearchSeq += 1;
    logSearchPending = false;
    searchOpen = false;
    searchReplaceExpanded = false;
    searchMatches = [];
    searchTotal = 0;
    searchIndex = -1;
    searchTruncated = false;
    searchMatchKind = 'preview';
  }

  function close() {
    if (!searchOpen) return;

    resetState();
    clearHighlights();
    searchPanelEl.hidden = true;
    updateAvailability();
    updateSearchReplaceAvailability();

    if (
      searchPanelEl.contains(document.activeElement) ||
      document.activeElement === document.body
    ) {
      const editor = getEditor();
      if (editor) {
        editor.focus();
      } else {
        const target =
          searchTrigger?.getClientRects?.().length
            ? searchTrigger
            : deps?.docScrollEl;
        target?.focus({ preventScroll: true });
      }
    }
    searchTrigger = null;
  }

  function expandRegexReplacement(template, match, fullText) {
    return template.replace(
      /\$(?:\$|&|`|'|<([^>]+)>|(\d{1,2}))/g,
      (tok, name, num) => {
        if (tok === '$$') return '$';
        if (tok === '$&') return match[0] ?? '';
        if (tok === '$`') return fullText.slice(0, match.index);
        if (tok === "$'") return fullText.slice(match.index + match[0].length);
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

  function buildReplacementForSlice(slice, fullText, start, end) {
    const raw = searchReplaceInputEl.value;
    if (!searchOptions.regex) return raw;

    let regex;
    try {
      regex = window.SunsetSearch.buildRegExp(searchInputEl.value, searchOptions);
    } catch {
      return null;
    }
    if (!regex) return null;

    if (typeof fullText === 'string' && Number.isInteger(start) && Number.isInteger(end)) {
      const globalFlags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
      const contextual = new RegExp(regex.source, globalFlags);
      contextual.lastIndex = start;
      const m = contextual.exec(fullText);
      if (m && m.index === start && m[0].length === end - start) {
        return expandRegexReplacement(raw, m, fullText);
      }
    }

    const flags = regex.flags.replace('g', '');
    const single = new RegExp(`^(?:${regex.source})$`, flags);
    return slice.replace(single, raw);
  }

  function replaceCurrentSearchMatch() {
    if (!deps?.canReplaceSource()) {
      deps?.showToast('当前状态不可编辑');
      return;
    }

    if (searchDebounceTimer) {
      const keep = preserveNextScheduledIndex;
      preserveNextScheduledIndex = false;
      runSearch({ scroll: false, keepIndex: keep });
    }
    if (searchTotal === 0 || searchIndex < 0) {
      runSearch({ scroll: false });
      return;
    }

    const editor = getEditor();
    if (!editor) return;

    if (editor.kind === 'source') {
      const range = searchMatches[searchIndex];
      if (!range) return;
      const text = editor.getValue();
      const slice = text.slice(range.start, range.end);
      const replacement = buildReplacementForSlice(slice, text, range.start, range.end);
      if (replacement === null) return;
      const nextCursorPos = range.start + replacement.length;
      editor.replaceRange(range.start, range.end, replacement);
      runSearch({ keepIndex: false, scroll: false });
      if (searchTotal > 0) {
        const nextIdx = searchMatches.findIndex((m) => m.start >= nextCursorPos);
        focusSearchMatch(nextIdx >= 0 ? nextIdx : 0, { scroll: false });
      }
      searchReplaceInputEl.focus();
    } else if (editor.kind === 'wysiwyg') {
      preserveNextScheduledIndex = true;
      const res = editor.replaceCurrent((matchedText, blockText, blockStart, blockEnd) =>
        buildReplacementForSlice(matchedText, blockText, blockStart, blockEnd)
      );
      if (res) {
        if (typeof res === 'object' && Number.isInteger(res.total)) {
          if (searchDebounceTimer) {
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = null;
          }
          preserveNextScheduledIndex = false;
          searchTotal = res.total;
          searchIndex = res.activeIndex;
          updateSearchStatus();
          updateSearchReplaceAvailability();
        } else {
          runSearch({ keepIndex: true, scroll: false });
        }
      } else {
        preserveNextScheduledIndex = false;
      }
      searchReplaceInputEl.focus();
    }
  }

  function replaceAllSearchMatches() {
    if (!deps?.canReplaceSource()) {
      deps?.showToast('当前状态不可编辑');
      return;
    }

    const query = searchInputEl.value;
    if (!query) return;

    let regex;
    try {
      regex = window.SunsetSearch.buildRegExp(query, searchOptions);
    } catch {
      updateSearchStatus('正则无效', true);
      return;
    }
    if (!regex) return;

    const editor = getEditor();
    if (!editor) return;

    if (editor.kind === 'source') {
      const text = editor.getValue();
      const ranges = window.SunsetSearch.findRanges(text, regex, Infinity);
      if (ranges.length === 0) return;

      const next = window.SunsetSearch.replaceAll(
        text,
        regex,
        searchReplaceInputEl.value,
        { literal: !searchOptions.regex }
      );
      if (next === text) return;

      editor.replaceAllText(next);
      runSearch({ scroll: false });
      deps.showToast(`已替换 ${ranges.length} 处`);
      searchReplaceInputEl.focus();
    } else if (editor.kind === 'wysiwyg') {
      const count = editor.replaceAll(regex, searchReplaceInputEl.value, {
        literal: !searchOptions.regex,
      });
      if (count > 0) {
        runSearch({ scroll: false });
        deps.showToast(`已替换 ${count} 处`);
      }
      searchReplaceInputEl.focus();
    }
  }

  function bindSearchOption(button, key) {
    button.addEventListener('click', () => {
      searchOptions[key] = !searchOptions[key];
      button.classList.toggle('active', searchOptions[key]);
      button.setAttribute('aria-pressed', String(searchOptions[key]));
      runSearch({ keepIndex: true, scroll: true });
      searchInputEl.focus();
    });
  }

  function bindEvents() {
    searchCloseEl.addEventListener('click', close);
    searchPrevEl.addEventListener('click', () => step(-1));
    searchNextEl.addEventListener('click', () => step(1));

    searchTypeToggleEl.addEventListener('click', () => {
      if (!deps?.canReplaceSource()) return;

      searchReplaceExpanded = !searchReplaceExpanded;
      updateAvailability();

      if (searchReplaceExpanded) {
        searchReplaceInputEl.focus();
        searchReplaceInputEl.select();
      } else {
        searchInputEl.focus();
      }
    });

    searchReplaceLabelEl.addEventListener('click', () => {
      searchReplaceExpanded = false;
      updateAvailability();
      searchInputEl.focus();
    });

    searchReplaceEl.addEventListener('click', replaceCurrentSearchMatch);
    searchReplaceAllEl.addEventListener('click', replaceAllSearchMatches);
    searchInputEl.addEventListener('input', scheduleSearch);

    searchInputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        step(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    });

    searchReplaceInputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        replaceCurrentSearchMatch();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    });

    bindSearchOption(searchCaseEl, 'caseSensitive');
    bindSearchOption(searchWordEl, 'wholeWord');
    bindSearchOption(searchRegexEl, 'regex');
  }

  function init(options) {
    deps = options;
    bindEvents();
  }

  window.SunsetSearchPanel = {
    init,
    open,
    close,
    step,
    schedule: scheduleSearch,
    isOpen: () => searchOpen,
    refreshIfOpen,
    updateAvailability,
    resetState,
    clearHighlights,
  };
})();
