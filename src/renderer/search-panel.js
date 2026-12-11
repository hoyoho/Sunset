(function () {
  const SEARCH_MAX_MATCHES = 3000;
  const SEARCH_SKIP_SELECTOR =
    'script, style, svg, .line-number, .mermaid-block, mjx-container';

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
  let searchIndex = -1;
  let searchMatchKind = 'preview';
  let searchDebounceTimer = null;
  const searchOptions = {
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  };

  function isSearchSourceMode() {
    return Boolean(deps?.isEditingSource() && deps?.getSourceEditor());
  }

  function updateSearchReplaceAvailability() {
    const enabled = Boolean(deps?.canReplaceSource()) && searchMatches.length > 0;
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

    const total = searchMatches.length;
    const current = searchIndex >= 0 ? searchIndex + 1 : 0;
    searchStatusEl.textContent = `${current}/${total}`;
    searchStatusEl.classList.toggle('error', total === 0);
  }

  function clearHighlights() {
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

  function scrollSourceToRange(range) {
    const editor = deps?.getSourceEditor();
    if (!editor) return;

    const value = editor.value;
    const lineIndex = value.slice(0, range.start).split('\n').length - 1;
    const style = getComputedStyle(editor);
    const lineHeight = parseFloat(style.lineHeight) || 24;
    const target = lineIndex * lineHeight - editor.clientHeight / 2 + lineHeight;
    editor.scrollTop = Math.max(0, target);
  }

  function focusSearchMatch(index, options = {}) {
    const { scroll = true } = options;
    if (searchMatches.length === 0) return;

    searchIndex = Math.max(0, Math.min(index, searchMatches.length - 1));
    const editor = deps?.getSourceEditor();

    if (searchMatchKind === 'preview') {
      for (let i = 0; i < searchMatches.length; i += 1) {
        searchMatches[i].classList.toggle(
          'search-hit-current',
          i === searchIndex
        );
      }

      if (scroll) {
        searchMatches[searchIndex].scrollIntoView({
          block: 'center',
          inline: 'nearest',
        });
      }
    } else if (editor) {
      const range = searchMatches[searchIndex];
      editor.setSelectionRange(range.start, range.end);
      if (scroll) scrollSourceToRange(range);
    }

    updateSearchStatus();
    updateSearchReplaceAvailability();
  }

  function runSearch(options = {}) {
    if (!searchOpen) return;

    const { keepIndex = false, scroll = true } = options;

    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }

    clearHighlights();

    const query = searchInputEl.value;
    const previousIndex = keepIndex ? searchIndex : -1;

    searchMatches = [];
    searchMatchKind = isSearchSourceMode() ? 'source' : 'preview';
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

    const editor = deps?.getSourceEditor();
    if (searchMatchKind === 'source' && editor) {
      searchMatches = window.SunsetSearch.findRanges(
        editor.value,
        regex,
        SEARCH_MAX_MATCHES
      );
    } else {
      searchMatches = highlightPreviewMatches(regex);
    }

    if (searchMatches.length === 0) {
      searchIndex = -1;
      updateSearchStatus();
      updateSearchReplaceAvailability();
      return;
    }

    const nextIndex =
      previousIndex >= 0
        ? Math.min(previousIndex, searchMatches.length - 1)
        : 0;

    focusSearchMatch(nextIndex, { scroll });
  }

  function refreshIfOpen() {
    if (!searchOpen) return;
    runSearch({ keepIndex: true, scroll: false });
  }

  function scheduleSearch() {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      runSearch({ scroll: true });
    }, 120);
  }

  function step(delta) {
    if (!searchOpen) {
      open();
      return;
    }

    if (searchDebounceTimer || searchMatches.length === 0) {
      runSearch({ scroll: true });
      return;
    }

    const total = searchMatches.length;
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

    const editor = deps.getSourceEditor();
    if (typeof options.query === 'string') {
      searchInputEl.value = options.query;
    } else if (!wasOpen) {
      const selection = window.getSelection();
      const selected = selection ? selection.toString().trim() : '';
      if (
        selected &&
        selected.length <= 200 &&
        selection.anchorNode &&
        deps.markdownEl.contains(selection.anchorNode)
      ) {
        searchInputEl.value = selected;
      } else if (
        editor &&
        document.activeElement === editor &&
        editor.selectionEnd > editor.selectionStart
      ) {
        const sourceSelection = editor.value
          .slice(editor.selectionStart, editor.selectionEnd)
          .trim();
        if (sourceSelection && sourceSelection.length <= 200) {
          searchInputEl.value = sourceSelection;
        }
      }
    }

    searchReplaceExpanded =
      Boolean(options.replace) && Boolean(deps.canReplaceSource());
    updateAvailability();

    searchInputEl.focus();
    searchInputEl.select();
    runSearch({ scroll: false });
  }

  function resetState() {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    searchOpen = false;
    searchReplaceExpanded = false;
    searchMatches = [];
    searchIndex = -1;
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
      const editor = deps?.getSourceEditor();
      const target =
        editor ||
        (searchTrigger?.getClientRects().length
          ? searchTrigger
          : deps?.docScrollEl);
      target?.focus({ preventScroll: true });
    }
    searchTrigger = null;
  }

  function buildCurrentReplacement(range, text) {
    const raw = searchReplaceInputEl.value;
    if (!searchOptions.regex) return raw;

    let regex;
    try {
      regex = window.SunsetSearch.buildRegExp(searchInputEl.value, searchOptions);
    } catch {
      return null;
    }
    if (!regex) return null;

    const slice = text.slice(range.start, range.end);
    const flags = regex.flags.replace('g', '');
    const single = new RegExp(`^(?:${regex.source})$`, flags);
    return slice.replace(single, raw);
  }

  function replaceCurrentSearchMatch() {
    if (!deps?.canReplaceSource()) {
      deps?.showToast('当前状态不可编辑');
      return;
    }

    if (searchDebounceTimer) runSearch({ scroll: false });
    if (searchMatches.length === 0 || searchIndex < 0) {
      runSearch({ scroll: false });
      return;
    }

    const editor = deps.getSourceEditor();
    if (!editor) return;

    const range = searchMatches[searchIndex];
    const text = editor.value;
    const replacement = buildCurrentReplacement(range, text);
    if (replacement === null) return;

    editor.value =
      text.slice(0, range.start) + replacement + text.slice(range.end);
    editor.dispatchEvent(new Event('input'));
    runSearch({ keepIndex: true, scroll: false });
    searchReplaceInputEl.focus();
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

    const editor = deps.getSourceEditor();
    if (!editor) return;

    const text = editor.value;
    const ranges = window.SunsetSearch.findRanges(text, regex, Infinity);
    if (ranges.length === 0) return;

    const next = window.SunsetSearch.replaceAll(
      text,
      regex,
      searchReplaceInputEl.value,
      { literal: !searchOptions.regex }
    );
    if (next === text) return;

    editor.value = next;
    editor.dispatchEvent(new Event('input'));
    runSearch({ scroll: false });
    deps.showToast(`已替换 ${ranges.length} 处`);
    searchReplaceInputEl.focus();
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
