(function () {
  const PAGE_LINES = 160;
  const MAX_WINDOW_LINES = 480;
  const PREFETCH_MARGIN_PX = 360;
  const MAX_LINE_CHARS = 8192;
  const DEFAULT_EXPAND_CHARS = 512 * 1024;
  const MAX_EXPAND_CHARS = 2 * 1024 * 1024;
  const MAX_EXPANDED_CACHE = 24;
  const DEFAULT_LINE_HEIGHT_PX = 24;
  const MAX_VIRTUAL_HEIGHT_PX = 8 * 1024 * 1024;
  const SEEK_DEBOUNCE_MS = 45;

  let deps = null;
  let sessionGuard = null;
  let windowGuard = null;

  let active = false;
  let rootDir = null;
  let filePath = null;
  let totalLines = 0;
  let totalBytes = 0;
  let mtimeMs = 0;
  let windowStartLine = 0;
  let windowEndLine = 0;
  let hasMoreBefore = false;
  let hasMoreAfter = false;
  let loadingEdge = null; // null | 'before' | 'after' | 'seek' | 'jump'
  let scrollRafId = null;
  let resizeRafId = null;
  let seekTimerId = null;
  let scrollBound = false;
  let resizeObserver = null;
  let lastObservedWidth = 0;
  let jumpSeq = 0;
  let activeJumpCount = 0;
  let scrollSeq = 0;
  let lastProgrammaticScrollTop = null;
  let windowMutationSeq = 0;
  let refreshInFlight = false;
  let refreshQueued = false;
  let renderedActiveLine = -1;
  let avgLineHeight = null;
  let lastWrapCode = null;
  let activeSearch = null; // { regex, matches, activeIndex, matchesByLine }

  // 保持与 DOM 严格同步的已挂载行列表（按行号升序）
  let mountedEntries = [];
  const mountedByLine = new Map();
  const expandedCache = new Map(); // lineNo -> { text, truncated, maxChars }

  let toolbarBound = false;
  let metaEl = null;
  let topBtnEl = null;
  let bottomBtnEl = null;
  let topSpacerEl = null;
  let bottomSpacerEl = null;
  let linesEl = null;

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function normalizePathKey(p) {
    return String(p || '').replace(/\\/g, '/').toLowerCase();
  }

  function setScrollTopProgrammatic(nextTop) {
    if (!deps?.docScrollEl) return;
    const clamped = Math.max(
      0,
      Math.min(nextTop, Math.max(0, deps.docScrollEl.scrollHeight - deps.docScrollEl.clientHeight))
    );
    lastProgrammaticScrollTop = clamped;
    deps.docScrollEl.scrollTop = clamped;
  }

  function scrollElementIntoViewProgrammatic(el, options) {
    if (!el || !deps?.docScrollEl) return;
    el.scrollIntoView(options);
    lastProgrammaticScrollTop = deps.docScrollEl.scrollTop;
  }

  function createFallbackGuard() {
    let seq = 0;
    return {
      next() {
        const t = ++seq;
        return () => t === seq;
      },
      token() {
        const t = seq;
        return () => t === seq;
      },
      invalidate() {
        seq += 1;
      },
      current() {
        return seq;
      },
    };
  }

  function ensureGuards() {
    const factory = window.SunsetRequestGuard?.create || createFallbackGuard;
    if (!sessionGuard) sessionGuard = factory();
    if (!windowGuard) windowGuard = factory();
  }

  function setExpandedCache(lineNo, data) {
    expandedCache.delete(lineNo);
    expandedCache.set(lineNo, data);
    while (expandedCache.size > MAX_EXPANDED_CACHE) {
      const oldest = expandedCache.keys().next().value;
      if (oldest === undefined) break;
      expandedCache.delete(oldest);
    }
  }

  function clearMountedDom() {
    mountedEntries = [];
    mountedByLine.clear();
    renderedActiveLine = -1;
    if (linesEl) linesEl.replaceChildren();
  }

  function ensureToolbarElements() {
    metaEl = document.getElementById('log-viewer-meta');
    topBtnEl = document.getElementById('log-jump-top');
    bottomBtnEl = document.getElementById('log-jump-bottom');
    if (toolbarBound) return;
    toolbarBound = true;
    topBtnEl?.addEventListener('click', () => {
      jumpToTop();
    });
    bottomBtnEl?.addEventListener('click', () => {
      jumpToBottom();
    });
  }

  function hideToolbarElements() {
    if (metaEl) {
      metaEl.hidden = true;
      metaEl.textContent = '';
    }
    if (topBtnEl) {
      topBtnEl.hidden = true;
      topBtnEl.disabled = false;
    }
    if (bottomBtnEl) {
      bottomBtnEl.hidden = true;
      bottomBtnEl.disabled = false;
    }
  }

  function buildShellDom() {
    ensureToolbarElements();
    const markdownEl = deps.markdownEl;
    markdownEl.replaceChildren();

    topSpacerEl = document.createElement('div');
    topSpacerEl.className = 'log-viewer-spacer';
    topSpacerEl.dataset.spacer = 'top';
    topSpacerEl.setAttribute('aria-hidden', 'true');

    linesEl = document.createElement('div');
    linesEl.className = 'log-viewer-lines';

    bottomSpacerEl = document.createElement('div');
    bottomSpacerEl.className = 'log-viewer-spacer';
    bottomSpacerEl.dataset.spacer = 'bottom';
    bottomSpacerEl.setAttribute('aria-hidden', 'true');

    markdownEl.append(topSpacerEl, linesEl, bottomSpacerEl);
  }

  function getEffectiveLineHeight() {
    const base = avgLineHeight || DEFAULT_LINE_HEIGHT_PX;
    if (totalLines <= 0) return base;
    return Math.min(base, MAX_VIRTUAL_HEIGHT_PX / totalLines);
  }

  function measureUnexpandedLineHeight() {
    if (!linesEl || mountedEntries.length === 0) return null;
    let totalH = 0;
    let count = 0;
    for (const entry of mountedEntries) {
      if (entry.expandedText !== null) continue;
      const h = entry.el?.offsetHeight || 0;
      if (h > 0) {
        totalH += h;
        count += 1;
      }
    }
    if (count === 0) {
      const fallbackH = linesEl.offsetHeight;
      return fallbackH > 0 ? Math.max(16, Math.min(120, fallbackH / mountedEntries.length)) : null;
    }
    return Math.max(16, Math.min(120, totalH / count));
  }

  function maybeCalibrateLineHeight({ force = false } = {}) {
    if (!linesEl || mountedEntries.length === 0) return;
    const currentWrap = Boolean(deps?.markdownEl?.classList?.contains('wrap-code'));
    if (!force && avgLineHeight !== null && lastWrapCode === currentWrap) return;
    const measured = measureUnexpandedLineHeight();
    if (measured !== null) {
      avgLineHeight = measured;
      lastWrapCode = currentWrap;
    }
  }

  function updateSpacers({ forceCalibrate = false } = {}) {
    if (!topSpacerEl || !bottomSpacerEl) return;
    if (totalLines === 0 || windowStartLine <= 0 || windowEndLine <= 0) {
      topSpacerEl.style.height = '0px';
      bottomSpacerEl.style.height = '0px';
      return;
    }
    maybeCalibrateLineHeight({ force: forceCalibrate });
    const lineH = getEffectiveLineHeight();
    const beforeLines = Math.max(0, windowStartLine - 1);
    const afterLines = Math.max(0, totalLines - windowEndLine);
    topSpacerEl.style.height = `${Math.round(beforeLines * lineH)}px`;
    bottomSpacerEl.style.height = `${Math.round(afterLines * lineH)}px`;
  }

  function findVisibleAnchorEntry() {
    if (!deps?.docScrollEl || mountedEntries.length === 0) return null;
    const scrollerTop = deps.docScrollEl.getBoundingClientRect().top;
    for (const entry of mountedEntries) {
      const rect = entry.el.getBoundingClientRect();
      if (rect.bottom >= scrollerTop) return entry;
    }
    return mountedEntries[mountedEntries.length - 1];
  }

  function recalibrateLayout() {
    if (!active || !deps?.docScrollEl || mountedEntries.length === 0) return;
    const anchor = findVisibleAnchorEntry();
    const prevTop = anchor ? anchor.el.getBoundingClientRect().top : 0;
    updateSpacers({ forceCalibrate: true });
    if (anchor) {
      const delta = anchor.el.getBoundingClientRect().top - prevTop;
      if (Math.abs(delta) > 0.5) {
        setScrollTopProgrammatic(deps.docScrollEl.scrollTop + delta);
      }
    }
    updateChrome();
  }

  function getLinesVerticalBounds() {
    if (!deps?.docScrollEl || !linesEl) return null;
    const scrollerRect = deps.docScrollEl.getBoundingClientRect();
    const linesRect = linesEl.getBoundingClientRect();
    const top = linesRect.top - scrollerRect.top + deps.docScrollEl.scrollTop;
    const bottom = top + linesRect.height;
    return { top, bottom };
  }

  function getSpacerTopOffset() {
    if (!deps?.docScrollEl || !topSpacerEl) return 0;
    const scrollerRect = deps.docScrollEl.getBoundingClientRect();
    const spacerRect = topSpacerEl.getBoundingClientRect();
    return spacerRect.top - scrollerRect.top + deps.docScrollEl.scrollTop;
  }

  function updateChrome() {
    if (!active || !metaEl) return;

    metaEl.hidden = false;
    const loadingSuffix = loadingEdge ? ' · 加载中…' : '';
    if (totalLines === 0) {
      metaEl.textContent = `空日志 · ${formatBytes(totalBytes)}`;
    } else if (windowStartLine > 0 && windowEndLine > 0) {
      const rangeText =
        windowStartLine === 1 && windowEndLine === totalLines
          ? `全部 ${totalLines} 行`
          : `当前 L${windowStartLine}–L${windowEndLine} / 共 ${totalLines} 行`;
      metaEl.textContent = `${rangeText} · ${formatBytes(totalBytes)}${loadingSuffix}`;
    } else {
      metaEl.textContent = `共 ${totalLines} 行 · ${formatBytes(totalBytes)}${loadingSuffix}`;
    }

    const showNav = totalLines > PAGE_LINES;
    const scroller = deps.docScrollEl;
    const atTop = !hasMoreBefore && scroller.scrollTop <= 1;
    const atBottom =
      !hasMoreAfter &&
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2;

    if (topBtnEl) {
      topBtnEl.hidden = !showNav;
      topBtnEl.disabled = atTop;
    }
    if (bottomBtnEl) {
      bottomBtnEl.hidden = !showNav;
      bottomBtnEl.disabled = atBottom;
    }
  }

  function getEntryDisplayText(entry) {
    return entry.expandedText !== null ? entry.expandedText : entry.previewText;
  }

  function updateExpandButtonLabel(entry) {
    if (!entry.expandBtn) return;
    if (entry.loading) {
      entry.expandBtn.textContent = '正在加载整行…';
      entry.expandBtn.disabled = true;
      return;
    }
    entry.expandBtn.disabled = false;
    if (entry.expandedText !== null) {
      entry.expandBtn.textContent = entry.expandedTruncated
        ? `收起行（已截断前 ${Math.round(entry.expandedText.length / 1024)}K 字符）`
        : '收起行';
    } else {
      entry.expandBtn.textContent = `展开完整行（${formatBytes(entry.fullBytes)}）`;
    }
  }

  function renderEntryText(entry) {
    const text = getEntryDisplayText(entry);
    const textEl = entry.textEl;
    if (!textEl) return;

    if (!activeSearch || !activeSearch.matchesByLine) {
      textEl.textContent = text;
      return;
    }

    const lineMatches = activeSearch.matchesByLine.get(entry.line);
    if (!lineMatches || lineMatches.length === 0) {
      textEl.textContent = text;
      return;
    }

    // 未截断或已展开：直接使用主进程返回的精确区间与全局索引，保证 1:1 高亮与焦点一致
    if (!entry.truncated || entry.expandedText !== null) {
      const frag = document.createDocumentFragment();
      let cursor = 0;
      let hasCurrent = false;
      for (const m of lineMatches) {
        if (m.start >= text.length) break;
        const start = Math.max(cursor, Math.min(m.start, text.length));
        const end = Math.max(start, Math.min(m.end, text.length));
        if (end <= start) continue;
        if (start > cursor) {
          frag.append(text.slice(cursor, start));
        }
        const isCurrent = m.globalIndex === activeSearch.activeIndex;
        if (isCurrent) hasCurrent = true;
        const mark = document.createElement('mark');
        mark.className = isCurrent ? 'search-hit search-hit-current' : 'search-hit';
        mark.dataset.matchIndex = String(m.globalIndex);
        mark.textContent = text.slice(start, end);
        frag.append(mark);
        cursor = end;
      }
      if (cursor < text.length) {
        frag.append(text.slice(cursor));
      }
      textEl.replaceChildren(frag);
      if (hasCurrent) renderedActiveLine = entry.line;
      return;
    }

    // 折叠预览态：头部直接使用后端精确区间（无 200 处上限，不误伤合成 ' … ' 分隔符），尾部仅做被动高亮
    const sep = ' … ';
    const sepIdx = text.indexOf(sep);
    const headText = sepIdx >= 0 ? text.slice(0, sepIdx) : text;
    const tailText = sepIdx >= 0 ? text.slice(sepIdx + sep.length) : '';
    const headLimit = Math.min(headText.length, Math.floor(MAX_LINE_CHARS * 0.72));

    const frag = document.createDocumentFragment();
    let cursor = 0;
    let hasCurrent = false;
    for (const m of lineMatches) {
      if (m.end > headLimit) break;
      const start = Math.max(cursor, Math.min(m.start, headText.length));
      const end = Math.max(start, Math.min(m.end, headText.length));
      if (end <= start) continue;
      if (start > cursor) {
        frag.append(headText.slice(cursor, start));
      }
      const isCurrent = m.globalIndex === activeSearch.activeIndex;
      if (isCurrent) hasCurrent = true;
      const mark = document.createElement('mark');
      mark.className = isCurrent ? 'search-hit search-hit-current' : 'search-hit';
      mark.dataset.matchIndex = String(m.globalIndex);
      mark.textContent = headText.slice(start, end);
      frag.append(mark);
      cursor = end;
    }
    if (cursor < headText.length) {
      frag.append(headText.slice(cursor));
    }

    if (sepIdx >= 0) {
      frag.append(sep);
      if (tailText && activeSearch.regex && window.SunsetSearch) {
        const tailRanges = window.SunsetSearch.findRanges(tailText, activeSearch.regex, 100);
        let tailCursor = 0;
        for (const range of tailRanges) {
          if (range.start > tailCursor) {
            frag.append(tailText.slice(tailCursor, range.start));
          }
          const mark = document.createElement('mark');
          mark.className = 'search-hit';
          mark.textContent = tailText.slice(range.start, range.end);
          frag.append(mark);
          tailCursor = range.end;
        }
        if (tailCursor < tailText.length) {
          frag.append(tailText.slice(tailCursor));
        }
      } else if (tailText) {
        frag.append(tailText);
      }
    }

    textEl.replaceChildren(frag);
    if (hasCurrent) renderedActiveLine = entry.line;
  }

  async function expandLine(entry, { minChars = DEFAULT_EXPAND_CHARS } = {}) {
    if (!active || !entry || !window.sunset?.readLogLine) return false;
    const desiredMaxChars = Math.max(
      DEFAULT_EXPAND_CHARS,
      Math.min(MAX_EXPAND_CHARS, Math.ceil(minChars))
    );

    // 合并同行的并发展开请求：若后到调用需要更长字符预算，等待前序完成后再扩容补读
    if (entry.loadingPromise) {
      await entry.loadingPromise;
      if (!active) return false;
      const liveAfterWait = mountedByLine.get(entry.line);
      if (!liveAfterWait) return false;
      if (
        liveAfterWait.expandedText !== null &&
        (!liveAfterWait.expandedTruncated || liveAfterWait.expandedText.length >= minChars)
      ) {
        return true;
      }
      entry = liveAfterWait;
    }

    if (
      entry.expandedText !== null &&
      (!entry.expandedTruncated || entry.expandedText.length >= minChars)
    ) {
      return true;
    }

    const cached = expandedCache.get(entry.line);
    if (cached && (!cached.truncated || cached.text.length >= minChars)) {
      entry.expandedText = cached.text;
      entry.expandedTruncated = cached.truncated;
      updateExpandButtonLabel(entry);
      renderEntryText(entry);
      return true;
    }

    const isSessionCurrent = sessionGuard.token();
    const targetLine = entry.line;
    entry.loading = true;
    updateExpandButtonLabel(entry);

    const runFetch = async () => {
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const prevLines = totalLines;
          const res = await window.sunset.readLogLine(rootDir, filePath, targetLine, {
            maxChars: desiredMaxChars,
          });
          if (!active || !isSessionCurrent()) return false;
          // 实时尾部追加不会改变前序行内容，仅当文件被截短到不足 targetLine 时放弃
          if (totalLines > 0 && targetLine > totalLines) {
            const liveEntry = mountedByLine.get(targetLine);
            if (liveEntry) {
              liveEntry.loading = false;
              updateExpandButtonLabel(liveEntry);
            }
            return false;
          }
          // 若文件在读取期间发生截短重写（totalLines 变小），重试一次读取最新行内容
          if (attempt === 0 && prevLines > 0 && totalLines > 0 && totalLines < prevLines) {
            continue;
          }
          const data = {
            text: typeof res?.text === 'string' ? res.text : '',
            truncated: Boolean(res?.truncated),
            maxChars: desiredMaxChars,
          };
          setExpandedCache(targetLine, data);
          const liveEntry = mountedByLine.get(targetLine);
          if (liveEntry) {
            liveEntry.loading = false;
            liveEntry.expandedText = data.text;
            liveEntry.expandedTruncated = data.truncated;
            updateExpandButtonLabel(liveEntry);
            renderEntryText(liveEntry);
          }
          return true;
        }
        return false;
      } catch (error) {
        if (isSessionCurrent()) {
          const liveEntry = mountedByLine.get(targetLine);
          if (liveEntry) {
            liveEntry.loading = false;
            updateExpandButtonLabel(liveEntry);
          }
          deps.showToast(`读取完整行失败：${deps.errorText(error)}`);
        }
        return false;
      } finally {
        const liveEntry = mountedByLine.get(targetLine);
        if (liveEntry) {
          liveEntry.loading = false;
          liveEntry.loadingPromise = null;
        }
        entry.loading = false;
        entry.loadingPromise = null;
      }
    };

    entry.loadingPromise = runFetch();
    return entry.loadingPromise;
  }

  function collapseLine(entry) {
    if (!entry || entry.loading) return;
    entry.expandedText = null;
    entry.expandedTruncated = false;
    expandedCache.delete(entry.line);
    updateExpandButtonLabel(entry);
    renderEntryText(entry);
  }

  function createLineEntry(item) {
    const cached = item.truncated ? expandedCache.get(item.line) : null;
    const entry = {
      line: item.line,
      previewText: typeof item.text === 'string' ? item.text : '',
      truncated: Boolean(item.truncated),
      fullChars: item.fullChars ?? null,
      fullBytes: item.fullBytes ?? 0,
      expandedText: cached ? cached.text : null,
      expandedTruncated: cached ? cached.truncated : false,
      loading: false,
      loadingPromise: null,
      el: null,
      textEl: null,
      expandBtn: null,
    };

    entry.el = deps.createMarkdownBlock(item.line, (body) => {
      body.classList.add('source-line');
      if (entry.truncated) {
        // 按钮置于行首紧邻行号，不折行模式下无需向右拖动数万像素即可直接展开
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'log-expand-btn';
        entry.expandBtn = btn;
        updateExpandButtonLabel(entry);
        btn.addEventListener('click', (event) => {
          event.stopPropagation();
          if (entry.expandedText !== null) {
            collapseLine(entry);
          } else {
            expandLine(entry);
          }
        });
        body.append(btn);
      }

      const textSpan = document.createElement('span');
      textSpan.className = 'source-line-text';
      entry.textEl = textSpan;
      body.append(textSpan);
    });

    renderEntryText(entry);
    return entry;
  }

  function syncWindowBoundsFromMounted({ skipSpacers = false, skipChrome = false } = {}) {
    if (mountedEntries.length === 0) {
      windowStartLine = 0;
      windowEndLine = 0;
      hasMoreBefore = false;
      hasMoreAfter = false;
    } else {
      windowStartLine = mountedEntries[0].line;
      windowEndLine = mountedEntries[mountedEntries.length - 1].line;
      hasMoreBefore = windowStartLine > 1;
      hasMoreAfter = windowEndLine < totalLines;
    }
    if (!skipSpacers) {
      updateSpacers();
    }
    if (!skipChrome) {
      updateChrome();
    }
  }

  function trimBottomIfNeeded() {
    if (mountedEntries.length <= MAX_WINDOW_LINES) return;
    const excess = mountedEntries.length - MAX_WINDOW_LINES;
    const removed = mountedEntries.splice(mountedEntries.length - excess, excess);
    for (const entry of removed) {
      mountedByLine.delete(entry.line);
      if (renderedActiveLine === entry.line) renderedActiveLine = -1;
      entry.el.remove();
    }
  }

  function trimTopIfNeeded() {
    if (mountedEntries.length <= MAX_WINDOW_LINES) return false;
    const excess = mountedEntries.length - MAX_WINDOW_LINES;
    const anchorEntry = mountedEntries[excess];
    const prevTop = anchorEntry ? anchorEntry.el.getBoundingClientRect().top : 0;

    const removed = mountedEntries.splice(0, excess);
    for (const entry of removed) {
      mountedByLine.delete(entry.line);
      if (renderedActiveLine === entry.line) renderedActiveLine = -1;
      entry.el.remove();
    }

    // 先同步顶部/底部占位高度，再补偿残余高度差：等高行下 delta ≈ 0，滚动条滑块零跳动
    syncWindowBoundsFromMounted();

    if (anchorEntry) {
      const delta = anchorEntry.el.getBoundingClientRect().top - prevTop;
      if (Math.abs(delta) > 0.5) {
        setScrollTopProgrammatic(deps.docScrollEl.scrollTop + delta);
      }
    }
    return true;
  }

  function cancelPendingSeek() {
    if (seekTimerId !== null) {
      clearTimeout(seekTimerId);
      seekTimerId = null;
    }
  }

  function scheduleEdgeRecheck() {
    if (!active || scrollRafId !== null) return;
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null;
      checkScrollEdges();
    });
  }

  async function loadWindowAt(
    startLine,
    {
      fromEnd = false,
      scrollTo = null,
      preserveScrollTop = null,
      shouldCommit = null,
      loadingKind = 'jump',
    } = {}
  ) {
    if (!active || !rootDir || !filePath || !window.sunset?.readLogWindow) return false;

    cancelPendingSeek();
    const isSessionCurrent = sessionGuard.token();
    const isWindowCurrent = windowGuard.next();
    windowMutationSeq += 1;
    loadingEdge = loadingKind;
    updateChrome();

    try {
      const res = await window.sunset.readLogWindow(rootDir, filePath, {
        startLine,
        limit: PAGE_LINES,
        maxLineChars: MAX_LINE_CHARS,
        fromEnd,
      });

      if (
        !active ||
        !isSessionCurrent() ||
        !isWindowCurrent() ||
        (shouldCommit && !shouldCommit())
      ) {
        return false;
      }

      if (mtimeMs && typeof res.mtimeMs === 'number' && res.mtimeMs !== mtimeMs) {
        expandedCache.clear();
      }
      totalLines = typeof res.totalLines === 'number' ? res.totalLines : 0;
      totalBytes = typeof res.totalBytes === 'number' ? res.totalBytes : 0;
      mtimeMs = typeof res.mtimeMs === 'number' ? res.mtimeMs : 0;

      clearMountedDom();
      const frag = document.createDocumentFragment();
      for (const item of res.lines || []) {
        const entry = createLineEntry(item);
        mountedEntries.push(entry);
        mountedByLine.set(entry.line, entry);
        frag.append(entry.el);
      }
      linesEl.append(frag);
      windowMutationSeq += 1;
      loadingEdge = null;
      syncWindowBoundsFromMounted({ skipChrome: true });

      if (scrollTo === 'top') {
        setScrollTopProgrammatic(0);
      } else if (scrollTo === 'bottom') {
        setScrollTopProgrammatic(deps.docScrollEl.scrollHeight);
      } else if (typeof preserveScrollTop === 'number') {
        setScrollTopProgrammatic(preserveScrollTop);
      }

      updateChrome();
      return true;
    } finally {
      if (isSessionCurrent() && isWindowCurrent() && loadingEdge === loadingKind) {
        loadingEdge = null;
        updateChrome();
      }
    }
  }

  async function loadMoreBefore() {
    if (!active || loadingEdge !== null || !hasMoreBefore || windowStartLine <= 1) return;
    const isSessionCurrent = sessionGuard.token();
    const isWindowCurrent = windowGuard.token();
    const fetchEnd = windowStartLine - 1;
    const fetchStart = Math.max(1, fetchEnd - PAGE_LINES + 1);
    const fetchLimit = fetchEnd - fetchStart + 1;

    loadingEdge = 'before';
    updateChrome();

    try {
      const res = await window.sunset.readLogWindow(rootDir, filePath, {
        startLine: fetchStart,
        limit: fetchLimit,
        maxLineChars: MAX_LINE_CHARS,
      });
      if (!active || !isSessionCurrent() || !isWindowCurrent()) return;

      if (typeof res.mtimeMs === 'number' && res.mtimeMs !== mtimeMs) {
        expandedCache.clear();
        mtimeMs = res.mtimeMs;
      }
      if (typeof res.totalLines === 'number') totalLines = res.totalLines;
      if (typeof res.totalBytes === 'number') totalBytes = res.totalBytes;

      if (totalLines === 0 || totalLines < windowEndLine) {
        loadingEdge = null;
        await loadWindowAt(Math.max(1, Math.min(windowStartLine, totalLines)), { fromEnd: false });
        return;
      }

      const freshItems = (res.lines || []).filter(
        (item) => item.line < windowStartLine && !mountedByLine.has(item.line)
      );
      const isContiguous =
        freshItems.length > 0 &&
        freshItems[freshItems.length - 1].line === windowStartLine - 1;

      if (isContiguous) {
        const anchorEntry = mountedEntries[0];
        const prevTop = anchorEntry ? anchorEntry.el.getBoundingClientRect().top : 0;

        const frag = document.createDocumentFragment();
        const prepended = [];
        for (const item of freshItems) {
          const entry = createLineEntry(item);
          prepended.push(entry);
          mountedByLine.set(entry.line, entry);
          frag.append(entry.el);
        }
        linesEl.prepend(frag);
        mountedEntries = prepended.concat(mountedEntries);
        trimBottomIfNeeded();
        windowMutationSeq += 1;

        // 同步更新上下占位高度（顶部占位收缩恰好抵消新插入行高），等高行下 delta ≈ 0
        loadingEdge = null;
        syncWindowBoundsFromMounted();

        if (anchorEntry) {
          const delta = anchorEntry.el.getBoundingClientRect().top - prevTop;
          if (Math.abs(delta) > 0.5) {
            setScrollTopProgrammatic(deps.docScrollEl.scrollTop + delta);
          }
        }
        updateChrome();
        scheduleEdgeRecheck();
      }
    } catch (error) {
      if (isSessionCurrent()) {
        deps.showToast(`加载更早日志行失败：${deps.errorText(error)}`);
      }
    } finally {
      if (isSessionCurrent() && isWindowCurrent() && loadingEdge === 'before') {
        loadingEdge = null;
        syncWindowBoundsFromMounted();
      }
    }
  }

  async function loadMoreAfter() {
    if (!active || loadingEdge !== null || !hasMoreAfter || windowEndLine <= 0) return;
    const isSessionCurrent = sessionGuard.token();
    const isWindowCurrent = windowGuard.token();
    const fetchStart = windowEndLine + 1;

    loadingEdge = 'after';
    updateChrome();

    try {
      const res = await window.sunset.readLogWindow(rootDir, filePath, {
        startLine: fetchStart,
        limit: PAGE_LINES,
        maxLineChars: MAX_LINE_CHARS,
      });
      if (!active || !isSessionCurrent() || !isWindowCurrent()) return;

      if (typeof res.mtimeMs === 'number' && res.mtimeMs !== mtimeMs) {
        expandedCache.clear();
        mtimeMs = res.mtimeMs;
      }
      if (typeof res.totalLines === 'number') totalLines = res.totalLines;
      if (typeof res.totalBytes === 'number') totalBytes = res.totalBytes;

      if (totalLines === 0 || totalLines < windowEndLine) {
        loadingEdge = null;
        await loadWindowAt(Math.max(1, Math.min(windowStartLine, totalLines)), { fromEnd: false });
        return;
      }

      const freshItems = (res.lines || []).filter(
        (item) => item.line > windowEndLine && !mountedByLine.has(item.line)
      );
      const isContiguous =
        freshItems.length > 0 && freshItems[0].line === windowEndLine + 1;

      if (isContiguous) {
        const frag = document.createDocumentFragment();
        for (const item of freshItems) {
          const entry = createLineEntry(item);
          mountedEntries.push(entry);
          mountedByLine.set(entry.line, entry);
          frag.append(entry.el);
        }
        linesEl.append(frag);
        windowMutationSeq += 1;
        loadingEdge = null;
        const trimmed = trimTopIfNeeded();
        if (!trimmed) {
          syncWindowBoundsFromMounted();
        } else {
          updateChrome();
        }
        scheduleEdgeRecheck();
      }
    } catch (error) {
      if (isSessionCurrent()) {
        deps.showToast(`加载后续日志行失败：${deps.errorText(error)}`);
      }
    } finally {
      if (isSessionCurrent() && isWindowCurrent() && loadingEdge === 'after') {
        loadingEdge = null;
        syncWindowBoundsFromMounted();
      }
    }
  }

  async function seekToScrollPosition() {
    if (!active || !deps?.docScrollEl || totalLines <= 0) return;
    jumpSeq += 1;
    const myScrollSeq = scrollSeq;
    const scroller = deps.docScrollEl;
    const atTop = scroller.scrollTop <= 4;
    const atBottom =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4;

    try {
      if (atTop) {
        await loadWindowAt(1, {
          fromEnd: false,
          scrollTo: 'top',
          loadingKind: 'seek',
          shouldCommit: () => scrollSeq === myScrollSeq,
        });
        return;
      }
      if (atBottom) {
        await loadWindowAt(1, {
          fromEnd: true,
          scrollTo: 'bottom',
          loadingKind: 'seek',
          shouldCommit: () => scrollSeq === myScrollSeq,
        });
        return;
      }

      const lineH = getEffectiveLineHeight();
      const spacerTop = getSpacerTopOffset();
      const relativeTop = Math.max(0, scroller.scrollTop - spacerTop);
      const approxTopLine = Math.max(
        1,
        Math.min(totalLines, Math.floor(relativeTop / lineH) + 1)
      );
      const maxStart = Math.max(1, totalLines - PAGE_LINES + 1);
      const targetStart = Math.max(
        1,
        Math.min(maxStart, approxTopLine - Math.floor(PAGE_LINES * 0.25))
      );

      const loaded = await loadWindowAt(targetStart, {
        fromEnd: false,
        loadingKind: 'seek',
        shouldCommit: () => scrollSeq === myScrollSeq,
      });
      if (!loaded || !active || scrollSeq !== myScrollSeq) return;

      // 变高折行（wrapCode=true）下若实测窗口未覆盖当前视口，将目标行对齐视口避免空白或重复 seek
      const bounds = getLinesVerticalBounds();
      if (bounds) {
        const viewTop = scroller.scrollTop;
        const viewBottom = viewTop + scroller.clientHeight;
        if (bounds.bottom < viewTop + 60 || bounds.top > viewBottom - 60) {
          const targetEntry = mountedByLine.get(approxTopLine) || mountedEntries[0];
          scrollElementIntoViewProgrammatic(targetEntry?.el, {
            block: 'start',
            inline: 'nearest',
          });
          updateChrome();
        }
      }
    } catch (error) {
      if (active) {
        deps.showToast(`跳转日志窗口失败：${deps.errorText(error)}`);
      }
    }
  }

  function scheduleSeekToScrollPosition() {
    if (seekTimerId !== null) {
      clearTimeout(seekTimerId);
    }
    seekTimerId = setTimeout(() => {
      seekTimerId = null;
      seekToScrollPosition();
    }, SEEK_DEBOUNCE_MS);
  }

  function checkScrollEdges() {
    if (!active || !deps?.docScrollEl) return;
    const scroller = deps.docScrollEl;
    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + scroller.clientHeight;
    const bounds = getLinesVerticalBounds();

    updateChrome();

    if (!bounds || totalLines === 0 || activeJumpCount > 0) return;

    // 1. 用户拖动右侧滚动条直接跳到当前窗口之外的占位区：按比例直接重定位窗口（绝不拉回滑块）
    const jumpedFarAbove = hasMoreBefore && viewBottom < bounds.top - PREFETCH_MARGIN_PX;
    const jumpedFarBelow = hasMoreAfter && viewTop > bounds.bottom + PREFETCH_MARGIN_PX;
    if (jumpedFarAbove || jumpedFarBelow) {
      scheduleSeekToScrollPosition();
      return;
    }

    cancelPendingSeek();
    // 若用户拖回当前已挂载窗口内而旧 seek 仍在途，立即取消该 seek 避免完成后倒拉滚动条
    if (loadingEdge === 'seek') {
      windowGuard.next();
      loadingEdge = null;
      updateChrome();
    }

    // 2. 常规滚轮靠近当前挂载窗口上下边缘：无缝增补相邻行并同步收缩对应占位区
    if (loadingEdge === null) {
      if (hasMoreBefore && viewTop <= bounds.top + PREFETCH_MARGIN_PX) {
        loadMoreBefore();
      } else if (hasMoreAfter && viewBottom >= bounds.bottom - PREFETCH_MARGIN_PX) {
        loadMoreAfter();
      }
    }
  }

  function onScroll() {
    if (!active) return;
    if (
      deps?.docScrollEl &&
      (lastProgrammaticScrollTop === null ||
        Math.abs(deps.docScrollEl.scrollTop - lastProgrammaticScrollTop) > 1)
    ) {
      lastProgrammaticScrollTop = null;
      scrollSeq += 1;
    }
    if (scrollRafId !== null) return;
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null;
      checkScrollEdges();
    });
  }

  function attachObservers() {
    if (!scrollBound && deps?.docScrollEl) {
      deps.docScrollEl.addEventListener('scroll', onScroll, { passive: true });
      scrollBound = true;
    }
    if (!resizeObserver && typeof ResizeObserver === 'function' && deps?.docScrollEl) {
      lastObservedWidth = deps.docScrollEl.clientWidth;
      resizeObserver = new ResizeObserver(() => {
        if (!active || !deps?.docScrollEl) return;
        const nextWidth = deps.docScrollEl.clientWidth;
        if (nextWidth === lastObservedWidth) return;
        lastObservedWidth = nextWidth;
        if (!deps.markdownEl?.classList?.contains('wrap-code')) return;
        if (resizeRafId !== null) return;
        resizeRafId = window.requestAnimationFrame(() => {
          resizeRafId = null;
          recalibrateLayout();
        });
      });
      resizeObserver.observe(deps.docScrollEl);
    }
  }

  function detachObservers() {
    if (scrollBound && deps?.docScrollEl) {
      deps.docScrollEl.removeEventListener('scroll', onScroll);
      scrollBound = false;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (scrollRafId !== null) {
      window.cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    if (resizeRafId !== null) {
      window.cancelAnimationFrame(resizeRafId);
      resizeRafId = null;
    }
    cancelPendingSeek();
  }

  async function jumpToTop() {
    if (!active) return;
    jumpSeq += 1;
    cancelPendingSeek();
    if (!hasMoreBefore) {
      setScrollTopProgrammatic(0);
      updateChrome();
      return;
    }
    try {
      await loadWindowAt(1, { fromEnd: false, scrollTo: 'top', loadingKind: 'jump' });
    } catch (error) {
      deps.showToast(`跳转到顶部失败：${deps.errorText(error)}`);
    }
  }

  async function jumpToBottom() {
    if (!active) return;
    jumpSeq += 1;
    cancelPendingSeek();
    if (!hasMoreAfter) {
      setScrollTopProgrammatic(deps.docScrollEl.scrollHeight);
      updateChrome();
      return;
    }
    try {
      await loadWindowAt(1, { fromEnd: true, scrollTo: 'bottom', loadingKind: 'jump' });
    } catch (error) {
      deps.showToast(`跳转到底部失败：${deps.errorText(error)}`);
    }
  }

  async function open(targetRoot, targetFilePath, options = {}) {
    if (!deps) return false;
    ensureGuards();

    destroy();
    active = true;
    rootDir = targetRoot;
    filePath = targetFilePath;
    totalLines = 0;
    totalBytes = 0;
    mtimeMs = 0;
    avgLineHeight = null;
    lastWrapCode = null;
    expandedCache.clear();
    activeSearch = null;
    sessionGuard.next();

    deps.docScrollEl.classList.remove('is-message');
    deps.markdownEl.classList.remove(
      'has-message',
      'is-editing',
      'is-wysiwyg',
      'is-source-editing'
    );
    deps.markdownEl.classList.add('is-source-view', 'is-raw-log', 'has-log-viewer');

    buildShellDom();
    if (metaEl) {
      metaEl.hidden = false;
      metaEl.textContent = '正在加载日志…';
    }
    attachObservers();

    const ok = await loadWindowAt(options.startLine || 1, {
      fromEnd: options.fromEnd === true,
      scrollTo: options.fromEnd === true ? 'bottom' : 'top',
      loadingKind: 'jump',
    });
    if (!ok) return false;

    deps.finishContentRender?.();
    return true;
  }

  function rerenderMountedHighlights() {
    renderedActiveLine = -1;
    for (const entry of mountedEntries) {
      renderEntryText(entry);
    }
  }

  function clearRenderedActiveHighlight(exceptLine = -1) {
    if (renderedActiveLine > 0 && renderedActiveLine !== exceptLine) {
      const prevEntry = mountedByLine.get(renderedActiveLine);
      renderedActiveLine = -1;
      if (prevEntry) renderEntryText(prevEntry);
    }
  }

  function setSearchState({ regex = null, matches = [], activeIndex = -1 } = {}) {
    if (!active) return;
    jumpSeq += 1;
    const matchesByLine = new Map();
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i];
      const item = {
        line: m.line,
        matchIndexInLine: m.matchIndexInLine ?? 0,
        start: m.start,
        end: m.end,
        globalIndex: i,
      };
      let list = matchesByLine.get(m.line);
      if (!list) {
        list = [];
        matchesByLine.set(m.line, list);
      }
      list.push(item);
    }
    activeSearch = {
      regex,
      matches,
      activeIndex,
      matchesByLine,
    };
    rerenderMountedHighlights();
  }

  function clearSearch() {
    jumpSeq += 1;
    if (!activeSearch) return;
    activeSearch = null;
    renderedActiveLine = -1;
    if (active) {
      rerenderMountedHighlights();
    }
  }

  async function jumpToMatch(match, activeIndex, options = {}) {
    if (!active || !match) return false;
    cancelPendingSeek();
    const { scroll = true } = options;
    const myJump = (jumpSeq += 1);
    const isSessionCurrent = sessionGuard.token();

    if (activeSearch) {
      activeSearch.activeIndex = activeIndex;
    }

    activeJumpCount += 1;
    try {
      let entry = mountedByLine.get(match.line);
      if (!entry) {
        // 非滚动模式（如实时日志追加刷新搜索或刚打开 Ctrl+F）不强行跳走用户当前视口
        if (!scroll) {
          clearRenderedActiveHighlight();
          return false;
        }
        const targetStart = Math.max(1, match.line - Math.floor(PAGE_LINES * 0.4));
        try {
          const loaded = await loadWindowAt(targetStart, {
            fromEnd: false,
            shouldCommit: () => myJump === jumpSeq && Boolean(activeSearch),
            loadingKind: 'jump',
          });
          if (!loaded || !active || !isSessionCurrent() || myJump !== jumpSeq || !activeSearch) {
            return false;
          }
        } catch (error) {
          if (isSessionCurrent()) {
            deps.showToast(`定位日志行失败：${deps.errorText(error)}`);
          }
          return false;
        }
        entry = mountedByLine.get(match.line);
        // 立刻将目标行滚动入视口，避免后续 await expandLine 期间停在旧 scrollTop
        if (entry && scroll) {
          scrollElementIntoViewProgrammatic(entry.el, {
            block: 'center',
            inline: 'nearest',
          });
        }
      } else {
        // 命中已在当前窗口中：使仍在途的旧窗口跳转或边缘加载失效，避免覆盖本次定位
        const hadLoading = loadingEdge !== null;
        windowGuard.next();
        loadingEdge = null;
        if (hadLoading) updateChrome();
      }

      if (!entry || !activeSearch) return false;

      const headVisibleLimit = Math.floor(MAX_LINE_CHARS * 0.72);
      const needsExpand =
        entry.truncated &&
        (entry.expandedText === null
          ? match.end > headVisibleLimit
          : entry.expandedTruncated && match.end > entry.expandedText.length);

      if (scroll && needsExpand) {
        await expandLine(entry, { minChars: match.end + 4096 });
        if (!active || !isSessionCurrent() || myJump !== jumpSeq || !activeSearch) return false;
        entry = mountedByLine.get(match.line);
        if (!entry) return false;
      }

      clearRenderedActiveHighlight(match.line);
      renderEntryText(entry);

      if (scroll) {
        const currentMark =
          entry.textEl?.querySelector('mark.search-hit-current') ||
          entry.el;
        scrollElementIntoViewProgrammatic(currentMark, {
          block: 'center',
          inline: 'nearest',
        });
        updateChrome();
      }

      return true;
    } finally {
      if (isSessionCurrent()) {
        activeJumpCount = Math.max(0, activeJumpCount - 1);
      }
    }
  }

  async function runRefreshOnExternalChangeOnce() {
    if (!active || !rootDir || !filePath || !window.sunset?.readLogWindow) return;
    if (loadingEdge !== null) return;
    const isSessionCurrent = sessionGuard.token();
    const isWindowCurrent = windowGuard.token();
    const mutationBefore = windowMutationSeq;
    const prevMtime = mtimeMs;
    const prevTotal = totalLines;
    const prevBytes = totalBytes;
    const scroller = deps.docScrollEl;
    const isNearBottomNow = () =>
      !hasMoreAfter &&
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 140;
    const initialNearBottom = isNearBottomNow();

    try {
      const probeStart =
        initialNearBottom && windowEndLine > 0 ? windowEndLine + 1 : windowStartLine || 1;
      const probeLimit = initialNearBottom ? PAGE_LINES : 1;
      const res = await window.sunset.readLogWindow(rootDir, filePath, {
        startLine: probeStart,
        limit: probeLimit,
        maxLineChars: MAX_LINE_CHARS,
      });
      if (!active || !isSessionCurrent() || !isWindowCurrent()) return;
      if (windowMutationSeq !== mutationBefore || loadingEdge !== null) {
        // 探针在途期间窗口发生了滚轮增补/跳转：放弃旧结果并排队重探测
        refreshQueued = true;
        return;
      }

      const nextTotal = typeof res.totalLines === 'number' ? res.totalLines : 0;
      const nextBytes = typeof res.totalBytes === 'number' ? res.totalBytes : 0;
      const nextMtime = typeof res.mtimeMs === 'number' ? res.mtimeMs : 0;

      const changed =
        nextMtime !== prevMtime ||
        nextTotal !== prevTotal ||
        nextBytes !== prevBytes;
      if (!changed) return;

      if (nextMtime !== prevMtime) {
        expandedCache.clear();
      }

      const liveNearBottom = isNearBottomNow();
      const isPureAppend = nextTotal > prevTotal && nextBytes > prevBytes;

      if (!isPureAppend || nextTotal < windowEndLine || prevTotal === 0) {
        // 文件发生原位改写、截断、末行无换行补全或原本为空：重载当前窗口并尽量保留滚动位置
        const preservedTop = scroller.scrollTop;
        const nextStart = liveNearBottom
          ? 1
          : Math.max(1, Math.min(windowStartLine || 1, Math.max(1, nextTotal - PAGE_LINES + 1)));
        await loadWindowAt(nextStart, {
          fromEnd: liveNearBottom,
          scrollTo: liveNearBottom ? 'bottom' : null,
          preserveScrollTop: liveNearBottom ? null : preservedTop,
          loadingKind: 'jump',
        });
      } else if (liveNearBottom && nextTotal > windowEndLine) {
        // 用户此时仍停在末尾看实时追加：直接把新行拼到末尾并保持滚动到底部
        totalLines = nextTotal;
        totalBytes = nextBytes;
        mtimeMs = nextMtime;
        const freshItems = (res.lines || []).filter(
          (item) => item.line > windowEndLine && !mountedByLine.has(item.line)
        );
        const isContiguous =
          freshItems.length > 0 && freshItems[0].line === windowEndLine + 1;
        if (isContiguous) {
          const frag = document.createDocumentFragment();
          for (const item of freshItems) {
            const entry = createLineEntry(item);
            mountedEntries.push(entry);
            mountedByLine.set(entry.line, entry);
            frag.append(entry.el);
          }
          linesEl.append(frag);
          windowMutationSeq += 1;
          const trimmed = trimTopIfNeeded();
          if (!trimmed) {
            syncWindowBoundsFromMounted();
          }
        } else {
          syncWindowBoundsFromMounted();
        }
        // 如果一次性追加超过一页或未连续接上，直接跳到最新末尾
        if (hasMoreAfter || !isContiguous) {
          await loadWindowAt(1, { fromEnd: true, scrollTo: 'bottom', loadingKind: 'jump' });
        } else {
          setScrollTopProgrammatic(deps.docScrollEl.scrollHeight);
          updateChrome();
        }
      } else {
        // 纯尾部追加且用户正在中间阅读历史：仅刷新总行数与底部占位高度，绝不拉扯滚动条
        totalLines = nextTotal;
        totalBytes = nextBytes;
        mtimeMs = nextMtime;
        syncWindowBoundsFromMounted();
      }

      if (window.SunsetSearchPanel?.isOpen?.()) {
        window.SunsetSearchPanel.refreshIfOpen();
      }
    } catch {
      // ignore transient external change errors
    }
  }

  async function refreshOnExternalChange() {
    if (!active) return;
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    try {
      do {
        refreshQueued = false;
        await runRefreshOnExternalChangeOnce();
      } while (refreshQueued && active);
    } finally {
      refreshInFlight = false;
      refreshQueued = false;
    }
  }

  function destroy() {
    detachObservers();
    sessionGuard?.invalidate();
    windowGuard?.invalidate();
    jumpSeq += 1;
    activeJumpCount = 0;
    scrollSeq += 1;
    lastProgrammaticScrollTop = null;
    windowMutationSeq += 1;
    refreshInFlight = false;
    refreshQueued = false;
    renderedActiveLine = -1;
    avgLineHeight = null;
    lastWrapCode = null;
    active = false;
    rootDir = null;
    filePath = null;
    totalLines = 0;
    totalBytes = 0;
    mtimeMs = 0;
    windowStartLine = 0;
    windowEndLine = 0;
    hasMoreBefore = false;
    hasMoreAfter = false;
    loadingEdge = null;
    activeSearch = null;
    mountedEntries = [];
    mountedByLine.clear();
    expandedCache.clear();
    deps?.markdownEl?.classList?.remove('has-log-viewer');
    hideToolbarElements();
    topSpacerEl = null;
    bottomSpacerEl = null;
    linesEl = null;
  }

  function isActiveFor(targetPath) {
    if (!active || !filePath || !targetPath) return false;
    return normalizePathKey(filePath) === normalizePathKey(targetPath);
  }

  function init(options) {
    deps = options;
    ensureGuards();
    ensureToolbarElements();
  }

  window.SunsetLogViewer = {
    PAGE_LINES,
    MAX_WINDOW_LINES,
    init,
    open,
    destroy,
    recalibrateLayout,
    refreshOnExternalChange,
    isActive: () => active,
    isActiveFor,
    getFileTarget: () => (active ? { rootDir, filePath } : null),
    getState: () => ({
      active,
      totalLines,
      totalBytes,
      windowStartLine,
      windowEndLine,
      mountedCount: mountedEntries.length,
      hasMoreBefore,
      hasMoreAfter,
      topSpacerPx: topSpacerEl ? parseInt(topSpacerEl.style.height, 10) || 0 : 0,
      bottomSpacerPx: bottomSpacerEl ? parseInt(bottomSpacerEl.style.height, 10) || 0 : 0,
    }),
    setSearchState,
    clearSearch,
    jumpToMatch,
    jumpToTop,
    jumpToBottom,
    loadMoreBefore,
    loadMoreAfter,
  };
})();
