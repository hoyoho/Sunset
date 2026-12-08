const folderTreeEl = document.getElementById('folder-tree');
const directoryStatusEl = document.getElementById('directory-status');
const outlineEl = document.getElementById('outline');
const sidebarTabEls = document.querySelectorAll('.sidebar-tab');
const splitterEl = document.getElementById('splitter');
const commentSplitterEl = document.getElementById('comment-splitter');
const SIDE_PANE_MIN_WIDTH = 200;
const SIDE_PANE_MAX_WIDTH = 560;
const snapshotSelect = document.getElementById('snapshot-select');
const snapshotLabelEl = document.getElementById('snapshot-label');
const docStatusEl = document.getElementById('doc-status');
const iterateButtonEl = document.getElementById('iterate-button');
const sourceToggleEl = document.getElementById('source-toggle');
const sourceDirtyEl = document.getElementById('source-dirty');
const docScrollEl = document.getElementById('doc-scroll');
const markdownEl = document.getElementById('markdown');
const menubarEl = document.getElementById('menubar');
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
const commentListEl = document.getElementById('comment-list');
const commentCountEl = document.getElementById('comment-count');
const popoverEl = document.getElementById('comment-popover');
const popoverMetaEl = document.getElementById('popover-meta');
const commentInputEl = document.getElementById('comment-input');
const commentSubmitEl = document.getElementById('comment-submit');
const commentCancelEl = document.getElementById('comment-cancel');
const toastEl = document.getElementById('toast');
const newFileModalEl = document.getElementById('new-file-modal');
const newFileTitleEl = document.getElementById('new-file-title');
const newFileLabelEl = document.getElementById('new-file-label');
const newFileHintEl = document.getElementById('new-file-hint');
const newFileInputEl = document.getElementById('new-file-input');
const newFileErrorEl = document.getElementById('new-file-error');
const newFileSubmitEl = document.getElementById('new-file-submit');
const newFileCancelEl = document.getElementById('new-file-cancel');
const winMinEl = document.getElementById('win-min');
const winMaxEl = document.getElementById('win-max');
const winCloseEl = document.getElementById('win-close');
const mcpModalEl = document.getElementById('mcp-modal');
const aboutModalEl = document.getElementById('about-modal');
const aboutOsEl = document.getElementById('about-os');
const aboutVersionEl = document.getElementById('about-version');
const aboutCloseEl = document.getElementById('about-close');
const mcpStatusEl = document.getElementById('mcp-status');
const mcpIpEl = document.getElementById('mcp-ip');
const mcpPortEl = document.getElementById('mcp-port');
const mcpEnabledEl = document.getElementById('mcp-enabled');
const mcpEnabledTextEl = document.getElementById('mcp-enabled-text');
const mcpErrorEl = document.getElementById('mcp-error');
const mcpSaveEl = document.getElementById('mcp-save');
const mcpCancelEl = document.getElementById('mcp-cancel');
const confirmModalEl = document.getElementById('confirm-modal');
const confirmMessageEl = document.getElementById('confirm-message');
const confirmDetailEl = document.getElementById('confirm-detail');
const confirmOkEl = document.getElementById('confirm-ok');
const confirmCancelEl = document.getElementById('confirm-cancel');
const unsavedModalEl = document.getElementById('unsaved-modal');
const unsavedMessageEl = document.getElementById('unsaved-message');
const unsavedDetailEl = document.getElementById('unsaved-detail');
const unsavedSaveEl = document.getElementById('unsaved-save');
const unsavedDiscardEl = document.getElementById('unsaved-discard');
const unsavedCancelEl = document.getElementById('unsaved-cancel');
let rootDirectory = null;
let initialFolders = [];
let sidebarView = 'files';
let folderNodes = [];
let expandedPaths = new Set();
let selectedFolder = null;
let currentSnapshot = null;
let currentDocStatus = null;
let currentCapabilities = null;
let documentVersions = [];
let currentSource = '';
let editingSource = false;
let sourceEditorEl = null;
let pendingComment = null;
let editingCommentId = null;
let showSource = false;
let toastTimer = null;
let folderLoadToken = 0;
let snapshotLoadToken = 0;
const readingPositions = new Map();

function rememberReadingPosition() {
  if (!currentSnapshot?.filePath || showSource) return;
  const key = currentSnapshot.filePath;
  readingPositions.delete(key);
  readingPositions.set(key, docScrollEl.scrollTop);
  if (readingPositions.size > 100) readingPositions.delete(readingPositions.keys().next().value);
}
let capabilitiesLoadToken = 0;
let renderToken = 0;
let creatingFile = false;
let newFileParent = null;
let newFileMode = 'file';
let savingMcp = false;
let pendingConfirmId = null;
const confirmQueue = [];

const SEARCH_MAX_MATCHES = 3000;
const SEARCH_SKIP_SELECTOR =
  'script, style, svg, .line-number, .mermaid-block, mjx-container';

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

const commentsStore = new Map();

// 渲染偏好只影响本机显示，存 localStorage 即可，不进入工程数据。
const RENDER_SETTINGS_KEY = 'sunset-render-settings';
const DEFAULT_RENDER_SETTINGS = { breaks: false, wrapCode: false };

function loadRenderSettings() {
  try {
    const stored = JSON.parse(
      localStorage.getItem(RENDER_SETTINGS_KEY) || '{}'
    );
    return {
      breaks: stored.breaks === true,
      wrapCode: stored.wrapCode === true,
    };
  } catch {
    return { ...DEFAULT_RENDER_SETTINGS };
  }
}

let renderSettings = loadRenderSettings();

function saveRenderSettings() {
  try {
    localStorage.setItem(RENDER_SETTINGS_KEY, JSON.stringify(renderSettings));
  } catch {
    // ignore storage errors
  }
}

function syncRenderSettingsMenu() {
  for (const option of menubarEl.querySelectorAll('.render-option')) {
    option.classList.toggle(
      'checked',
      renderSettings[option.dataset.render] === true
    );
  }
}

function applyRenderSettings({ rerender = false } = {}) {
  marked.setOptions({ gfm: true, breaks: renderSettings.breaks });
  markdownEl.classList.toggle('wrap-code', renderSettings.wrapCode);
  syncRenderSettingsMenu();

  if (!rerender || showSource) return;
  // 重新渲染会清空内容，先记下滚动位置，避免切换设置后跳回顶部。
  const scrollTop = docScrollEl.scrollTop;
  renderMarkdown();
  docScrollEl.scrollTop = scrollTop;
}

function toggleRenderSetting(key) {
  renderSettings = { ...renderSettings, [key]: !renderSettings[key] };
  saveRenderSettings();
  applyRenderSettings({ rerender: true });
}

applyRenderSettings();

function parseMarkdownFileName(fileName) {
  const match = /^(.+)_v(\d+(?:\.\d+)*)\.md$/i.exec(fileName);
  return match ? { name: match[1].trim(), version: match[2] } : null;
}

function errorText(error) {
  return String(error && error.message ? error.message : error).replace(
    /^Error invoking remote method '[^']+':\s*(Error:\s*)?/,
    ''
  );
}

function commentStoreKey() {
  return currentSnapshot ? currentSnapshot.filePath : 'none';
}

function getComments() {
  const key = commentStoreKey();
  if (!commentsStore.has(key)) commentsStore.set(key, []);
  return commentsStore.get(key);
}

function normalizeSlashes(value) {
  return String(value || '').replace(/\//g, '\\');
}

function trimTrailingSeparator(value) {
  return normalizeSlashes(value).replace(/\\+$/, '');
}

function joinPath(base, ...parts) {
  let result = trimTrailingSeparator(base);

  for (const part of parts) {
    const clean = normalizeSlashes(part).replace(/^\\+|\\+$/g, '');
    if (clean) result += `\\${clean}`;
  }

  return result;
}

function pathSegmentsUnderRoot(targetPath) {
  if (!rootDirectory || !targetPath) return [];

  const root = trimTrailingSeparator(rootDirectory).toLowerCase();
  const target = normalizeSlashes(targetPath);

  if (!target.toLowerCase().startsWith(`${root}\\`)) return [];
  return target.slice(root.length + 1).split('\\').filter(Boolean);
}

function currentCategoryName() {
  const segments = pathSegmentsUnderRoot(
    selectedFolder ? selectedFolder.path : null
  );
  return segments.length > 0 ? segments[0] : null;
}

function resolveCommandFolder(args) {
  if (!rootDirectory) throw new Error('应用尚未打开目录');

  const category = args.category
    ? String(args.category).trim()
    : currentCategoryName();
  const document = args.document ? String(args.document).trim() : null;

  if (document) {
    if (!category) throw new Error('无法确定分类，请提供 category');
    return joinPath(rootDirectory, category, document);
  }
  if (selectedFolder) return selectedFolder.path;
  if (category) return joinPath(rootDirectory, category);
  throw new Error('请先选择文档');
}

async function resolveVersionTarget(version) {
  if (!rootDirectory || !selectedFolder) {
    throw new Error('当前没有文件视图');
  }

  const scan = await window.sunset.scanFolder(
    rootDirectory,
    selectedFolder.path
  );
  const versions = scan.versions || [];
  if (versions.length === 0) throw new Error('当前文件视图没有版本');

  if (version) {
    const target = versions.find(
      (item) => item.version === String(version)
    );
    if (!target) throw new Error(`版本不存在：${version}`);
    return target;
  }

  if (currentSnapshot) {
    const current = versions.find(
      (item) => item.filePath === currentSnapshot.filePath
    );
    if (current) return current;
  }

  return versions[0];
}

function reportViewContext() {
  if (!window.sunset || typeof window.sunset.reportViewContext !== 'function') {
    return;
  }

  window.sunset.reportViewContext({
    rootDir: rootDirectory,
    folderPath: selectedFolder ? selectedFolder.path : null,
    filePath: currentSnapshot ? currentSnapshot.filePath : null,
    fileName: currentSnapshot ? currentSnapshot.fileName : null,
    version: currentSnapshot ? currentSnapshot.version : null,
  });
}

function isSearchSourceMode() {
  return Boolean(editingSource && sourceEditorEl);
}

function updateSearchReplaceAvailability() {
  const enabled = canReplaceSource() && searchMatches.length > 0;
  searchReplaceEl.disabled = !enabled;
  searchReplaceAllEl.disabled = !enabled;
}

function updateSearchModeAvailability() {
  const canReplace = canReplaceSource();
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

function clearSearchHighlights() {
  if (!markdownEl) return;

  const marks = markdownEl.querySelectorAll('mark.search-hit');
  if (marks.length === 0) return;

  for (const mark of marks) {
    mark.replaceWith(document.createTextNode(mark.textContent));
  }
  markdownEl.normalize();
}

function highlightPreviewMatches(regex) {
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
  if (!sourceEditorEl) return;

  const value = sourceEditorEl.value;
  const lineIndex = value.slice(0, range.start).split('\n').length - 1;
  const style = getComputedStyle(sourceEditorEl);
  const lineHeight = parseFloat(style.lineHeight) || 24;
  const target =
    lineIndex * lineHeight - sourceEditorEl.clientHeight / 2 + lineHeight;
  sourceEditorEl.scrollTop = Math.max(0, target);
}

function focusSearchMatch(index, options = {}) {
  const { scroll = true } = options;
  if (searchMatches.length === 0) return;

  searchIndex = Math.max(0, Math.min(index, searchMatches.length - 1));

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
  } else if (sourceEditorEl) {
    const range = searchMatches[searchIndex];
    sourceEditorEl.setSelectionRange(range.start, range.end);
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

  clearSearchHighlights();

  const query = searchInputEl.value;
  const previousIndex = keepIndex ? searchIndex : -1;

  searchMatches = [];
  searchMatchKind = isSearchSourceMode() ? 'source' : 'preview';
  updateSearchModeAvailability();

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

  if (searchMatchKind === 'source') {
    searchMatches = window.SunsetSearch.findRanges(
      sourceEditorEl.value,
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

function refreshSearchIfOpen() {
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

function stepSearch(delta) {
  if (!searchOpen) {
    openSearch();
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

function openSearch(options = {}) {
  if (!currentSnapshot) {
    showToast('请先打开文档');
    return;
  }

  const wasOpen = searchOpen;
  if (!wasOpen) searchTrigger = document.activeElement;
  searchOpen = true;
  searchPanelEl.hidden = false;

  if (typeof options.query === 'string') {
    searchInputEl.value = options.query;
  } else if (!wasOpen) {
    const selection = window.getSelection();
    const selected = selection ? selection.toString().trim() : '';
    if (
      selected &&
      selected.length <= 200 &&
      selection.anchorNode &&
      markdownEl.contains(selection.anchorNode)
    ) {
      searchInputEl.value = selected;
    } else if (
      sourceEditorEl &&
      document.activeElement === sourceEditorEl &&
      sourceEditorEl.selectionEnd > sourceEditorEl.selectionStart
    ) {
      const sourceSelection = sourceEditorEl.value
        .slice(sourceEditorEl.selectionStart, sourceEditorEl.selectionEnd)
        .trim();
      if (sourceSelection && sourceSelection.length <= 200) {
        searchInputEl.value = sourceSelection;
      }
    }
  }

  searchReplaceExpanded = Boolean(options.replace) && canReplaceSource();
  updateSearchModeAvailability();

  searchInputEl.focus();
  searchInputEl.select();
  runSearch({ scroll: false });
}

// 搜索的全部临时状态集中在这里重置，避免各分支各改各的。
function resetSearchState() {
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

function closeSearch() {
  if (!searchOpen) return;

  resetSearchState();
  clearSearchHighlights();
  searchPanelEl.hidden = true;
  updateSearchModeAvailability();
  updateSearchReplaceAvailability();

  if (searchPanelEl.contains(document.activeElement) || document.activeElement === document.body) {
    const target = sourceEditorEl || (searchTrigger?.getClientRects().length ? searchTrigger : docScrollEl);
    target.focus({ preventScroll: true });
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
  if (!canReplaceSource()) {
    showToast('当前状态不可编辑');
    return;
  }

  if (searchDebounceTimer) runSearch({ scroll: false });
  if (searchMatches.length === 0 || searchIndex < 0) {
    runSearch({ scroll: false });
    return;
  }

  const range = searchMatches[searchIndex];
  const text = sourceEditorEl.value;
  const replacement = buildCurrentReplacement(range, text);
  if (replacement === null) return;

  sourceEditorEl.value =
    text.slice(0, range.start) + replacement + text.slice(range.end);
  sourceEditorEl.dispatchEvent(new Event('input'));
  runSearch({ keepIndex: true, scroll: false });
  searchReplaceInputEl.focus();
}

function replaceAllSearchMatches() {
  if (!canReplaceSource()) {
    showToast('当前状态不可编辑');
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

  const text = sourceEditorEl.value;
  const ranges = window.SunsetSearch.findRanges(text, regex, Infinity);
  if (ranges.length === 0) return;

  const next = window.SunsetSearch.replaceAll(
    text,
    regex,
    searchReplaceInputEl.value,
    { literal: !searchOptions.regex }
  );
  if (next === text) return;

  sourceEditorEl.value = next;
  sourceEditorEl.dispatchEvent(new Event('input'));
  runSearch({ scroll: false });
  showToast(`已替换 ${ranges.length} 处`);
  searchReplaceInputEl.focus();
}

function applyCommentMarkers() {
  const lines = getComments().map((comment) => Number(comment.line));
  for (const block of markdownEl.querySelectorAll('.md-block')) {
    const start = Number(block.dataset.line);
    const end = Number(block.dataset.lineEnd || block.dataset.line);
    block.classList.toggle(
      'has-comment',
      lines.some((line) => line >= start && line <= end)
    );
  }
}

function createMarkdownBlock(line, buildBody, endLine = line) {
  const block = document.createElement('div');
  block.className = 'md-block';
  block.dataset.line = String(line);
  // 预览模式下多个源码行会合成一个块，记录结束行，
  // 这样评论落在块中间的行也能定位到这一块。
  block.dataset.lineEnd = String(Math.max(line, endLine));

  const lineNumber = document.createElement('span');
  lineNumber.className = 'line-number';
  lineNumber.textContent = String(line);
  lineNumber.setAttribute('aria-hidden', 'true');

  const body = document.createElement('div');
  body.className = 'md-block-body';
  buildBody(body);

  block.append(lineNumber, body);
  return block;
}

function renderSource(source) {
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const block = createMarkdownBlock(index + 1, (body) => {
      body.classList.add('source-line');
      body.textContent = lines[index];
    });
    markdownEl.append(block);
  }
  applyCommentMarkers();
}

function isMermaidToken(token) {
  return (
    token.type === 'code' &&
    /^(mermaid|mmd)\b/i.test(String(token.lang || '').trim())
  );
}

function cssVar(name) {
  return getComputedStyle(document.body).getPropertyValue(name).trim();
}

function buildMermaidConfig() {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    themeVariables: {
      background: cssVar('--bg'),
      primaryColor: cssVar('--bg-hover') || cssVar('--overlay'),
      primaryTextColor: cssVar('--text'),
      primaryBorderColor: cssVar('--border'),
      secondaryColor: cssVar('--overlay'),
      tertiaryColor: cssVar('--bg-code'),
      lineColor: cssVar('--text-muted'),
      textColor: cssVar('--text'),
      fontFamily: "'Segoe UI', 'Microsoft YaHei', system-ui, sans-serif",
      fontSize: '14px',
    },
    flowchart: { htmlLabels: false, useMaxWidth: true },
    sequence: { useMaxWidth: false },
  };
}

function configureMermaid() {
  if (!window.mermaid) return false;

  try {
    window.mermaid.initialize(buildMermaidConfig());
    return true;
  } catch {
    return false;
  }
}

function showMermaidError(container, code, message) {
  container.classList.add('mermaid-error');
  container.replaceChildren();

  const note = document.createElement('p');
  note.className = 'mermaid-error-text';
  note.textContent = message;

  const pre = document.createElement('pre');
  const codeEl = document.createElement('code');
  codeEl.textContent = code;
  pre.append(codeEl);

  container.append(note, pre);
}

async function renderMermaidBlocks(blocks, renderId) {
  if (!blocks.length) return;

  if (!configureMermaid()) {
    for (const { container, code } of blocks) {
      showMermaidError(container, code, '图表渲染器未加载');
    }
    return;
  }

  for (let index = 0; index < blocks.length; index += 1) {
    if (renderId !== renderToken) return;

    const { container, code } = blocks[index];

    try {
      const id = `sunset-mermaid-${Date.now()}-${index}`;
      const result = await window.mermaid.render(id, code);
      if (renderId !== renderToken) return;

      const svg =
        typeof result === 'string'
          ? result
          : result && typeof result.svg === 'string'
            ? result.svg
            : '';

      container.classList.remove('mermaid-error');
      container.innerHTML = svg;
    } catch (error) {
      if (renderId !== renderToken) return;
      showMermaidError(container, code, `图表渲染失败：${errorText(error)}`);
    }
  }
}

let mathJaxReadyPromise = null;

function waitForMathJax() {
  if (mathJaxReadyPromise) return mathJaxReadyPromise;

  mathJaxReadyPromise = new Promise((resolve) => {
    let attempts = 0;

    const check = () => {
      if (
        window.MathJax &&
        typeof window.MathJax.typesetPromise === 'function'
      ) {
        resolve(true);
        return;
      }

      attempts += 1;
      if (attempts > 200) {
        resolve(false);
        return;
      }

      setTimeout(check, 50);
    };

    check();
  });

  return mathJaxReadyPromise;
}

async function typesetMath(renderId) {
  if (!window.MathJax) return;

  const ready = await waitForMathJax();
  if (!ready || renderId !== renderToken) return;

  try {
    await window.MathJax.typesetPromise([markdownEl]);
  } catch {
    // keep the original text when MathJax fails
  }
}

// 内容渲染完成的统一收尾：同步工具栏/搜索可用性，并重建搜索高亮。
// 任何重建 markdownEl 内容的路径，结束时都要走这里，
// 否则旧的 <mark> 会指向已经被替换掉的节点。
function finishContentRender() {
  updateEditControls();
  refreshSearchIfOpen();
}

function renderMarkdown() {
  if (editingSource) return;

  const renderId = ++renderToken;
  markdownEl.classList.remove('is-editing');

  if (!currentSnapshot) {
    closeSearch();
    finishContentRender();
    return;
  }

  docScrollEl.classList.remove('is-message');
  markdownEl.classList.remove('has-message');
  markdownEl.replaceChildren();

  if (showSource) {
    if (shouldEnterSourceEditing()) {
      enterSourceEditing();
    } else {
      renderSource(currentSource);
      finishContentRender();
    }
    return;
  }

  if (!currentSource) {
    finishContentRender();
    return;
  }

  const tokens = marked.lexer(currentSource);
  let line = 1;
  const mermaidBlocks = [];

  for (const mdToken of tokens) {
    const raw = mdToken.raw ?? '';
    const newlines = (raw.match(/\n/g) || []).length;
    // token 的内容行是 line .. line + newlines（raw 以换行结尾时少一行）
    const endLine = line + newlines - (raw.endsWith('\n') ? 1 : 0);

    if (isMermaidToken(mdToken)) {
      let container = null;
      const block = createMarkdownBlock(
        line,
        (body) => {
          container = document.createElement('div');
          container.className = 'mermaid-block tex2jax_ignore';
          container.textContent = '正在渲染图表…';
          body.append(container);
        },
        endLine
      );
      markdownEl.append(block);
      mermaidBlocks.push({ container, code: mdToken.text || '' });
    } else {
      const html = DOMPurify.sanitize(marked.parser([mdToken]));

      if (html.trim()) {
        const block = createMarkdownBlock(
          line,
          (body) => {
            body.innerHTML = html;
            for (const table of body.querySelectorAll('table')) {
              const scroll = document.createElement('div');
              scroll.className = 'markdown-table-scroll';
              table.replaceWith(scroll);
              scroll.append(table);
            }
          },
          endLine
        );
        markdownEl.append(block);
      }
    }

    line += newlines;
  }

  applyCommentMarkers();
  finishContentRender();
  renderMermaidBlocks(mermaidBlocks, renderId).finally(() =>
    typesetMath(renderId)
  );
}

function showDocMessage(title, hint) {
  closeSearch();
  markdownEl.classList.remove('is-editing');
  docScrollEl.classList.add('is-message');
  markdownEl.classList.add('has-message');

  const wrapper = document.createElement('div');
  wrapper.className = 'doc-message';

  const titleEl = document.createElement('p');
  titleEl.className = 'doc-message-title';
  titleEl.textContent = title;
  wrapper.append(titleEl);

  if (hint) {
    const hintEl = document.createElement('p');
    hintEl.className = 'doc-message-hint';
    hintEl.textContent = hint;
    wrapper.append(hintEl);
  }

  markdownEl.replaceChildren(wrapper);
}

const STATUS_LABELS = {
  editable: '编辑',
  baseline: '基线',
  review: '评审',
  stale: '已陈旧',
};

const STATUS_RANK = {
  editable: 1,
  review: 2,
  baseline: 3,
};

function statusLabel(status) {
  return STATUS_LABELS[status] || status;
}

function commentBlockedMessage() {
  if (currentDocStatus === 'stale') return '非最大版本不可添加评论';
  if (currentDocStatus === 'editable') return '编辑状态不可添加评论';
  if (currentDocStatus === 'baseline') return '基线状态不可添加评论';
  return '当前状态不可添加评论';
}

function canAddCommentNow() {
  return (
    currentCapabilities?.state?.canAddComment ?? currentDocStatus === 'review'
  );
}

function canModifyCommentNow() {
  return (
    currentCapabilities?.state?.canModifyComment ??
    currentDocStatus === 'review'
  );
}

function applyCapabilitiesUi() {
  renderStatusOptions(currentDocStatus);

  const noComments = currentCapabilities?.capabilities?.comment === false;
  document.body.classList.toggle('no-comments', noComments);

  const versioned = currentCapabilities
    ? currentCapabilities.versioned !== false
    : true;
  if (snapshotLabelEl) snapshotLabelEl.hidden = !versioned;
  snapshotSelect.hidden = !versioned;

  updateWriteAvailability();
  updateEditControls();
  renderComments();
}

async function refreshCapabilities() {
  const token = ++capabilitiesLoadToken;

  if (!rootDirectory || !selectedFolder || !window.sunset) {
    currentCapabilities = null;
    applyCapabilitiesUi();
    return;
  }

  let caps = null;
  try {
    caps = await window.sunset.getCapabilities(
      rootDirectory,
      selectedFolder.path,
      currentDocStatus
    );
  } catch {
    caps = null;
  }

  if (token !== capabilitiesLoadToken) return;

  currentCapabilities = caps;
  applyCapabilitiesUi();
}

function updateWriteAvailability() {
  const state = currentCapabilities ? currentCapabilities.state : null;
  const typeAllowsCreate =
    currentCapabilities?.capabilities?.createFile !== false;
  const isEditable = currentDocStatus === 'editable';
  const canCreate = state
    ? state.canCreateDocument
    : currentDocStatus === null || isEditable;
  const canIterate = state
    ? state.canIterate
    : currentDocStatus === 'baseline' || currentDocStatus === 'review';

  const newFile = document.querySelector('[data-action="new-file"]');
  if (newFile) {
    const enabled = canCreate && typeAllowsCreate;
    newFile.disabled = !enabled;
    newFile.classList.toggle('disabled', !enabled);
  }

  const isNonVersioned = currentCapabilities?.versioned === false;
  const iterateButtons = document.querySelectorAll('[data-action="iterate"]');
  for (const iterate of iterateButtons) {
    iterate.hidden = isNonVersioned;
    iterate.disabled = !canIterate;
    iterate.classList.toggle('disabled', !canIterate);
  }
}

function renderStatusOptions(status) {
  if (!status) {
    docStatusEl.hidden = true;
    docStatusEl.replaceChildren();
    return;
  }

  if (status === 'stale') {
    docStatusEl.hidden = false;
    docStatusEl.replaceChildren(new Option('已陈旧', 'stale'));
    docStatusEl.disabled = true;
    return;
  }

  const allowed = currentCapabilities?.statuses?.allowed;
  if (Array.isArray(allowed) && allowed.length === 0) {
    docStatusEl.hidden = true;
    docStatusEl.replaceChildren();
    return;
  }

  const rank = STATUS_RANK[status] || 0;
  const list = (
    Array.isArray(allowed) && allowed.length > 0
      ? allowed
      : ['editable', 'review', 'baseline']
  )
    .filter((value) => (STATUS_RANK[value] || 0) >= rank)
    .sort((a, b) => (STATUS_RANK[a] || 0) - (STATUS_RANK[b] || 0));

  docStatusEl.hidden = false;
  docStatusEl.replaceChildren();
  for (const value of list) {
    docStatusEl.append(new Option(statusLabel(value), value));
  }
  docStatusEl.disabled = list.length <= 1;
  docStatusEl.value = status;
}

function updateStatusSelect(status) {
  currentDocStatus = status || null;
  renderStatusOptions(currentDocStatus);

  if (status !== 'review') {
    hidePopover();
  }

  // 普通状态（编辑/评审/基线）不再影响源码编辑；
  // 只有切到旧快照（stale）时强制退出，因为写入只允许最大版本。
  if (status === 'stale' && editingSource) {
    if (isSourceDirty()) {
      showToast('已切换到旧版本，未保存的修改已丢弃');
    }
    leaveSourceEditing();
    renderMarkdown();
  }

  updateWriteAvailability();
  updateEditControls();
  refreshCapabilities();
}

async function refreshVersionStatus() {
  const snapshot = currentSnapshot;
  if (!currentSnapshot || !selectedFolder || documentVersions.length === 0) {
    updateStatusSelect(null);
    return;
  }

  if (currentSnapshot.version !== documentVersions[0].version) {
    updateStatusSelect('stale');
    return;
  }

  let status = 'baseline';
  try {
    const state = await window.sunset.getDocumentState(
      rootDirectory,
      selectedFolder.path
    );
    status = state.status || 'baseline';
  } catch {
    status = 'baseline';
  }

  if (snapshot === currentSnapshot) updateStatusSelect(status);
}

docStatusEl.addEventListener('change', async () => {
  if (!rootDirectory || !selectedFolder) return;

  const status = docStatusEl.value;
  if (!['editable', 'baseline', 'review'].includes(status)) return;

  try {
    const result = await window.sunset.setDocumentState(
      rootDirectory,
      selectedFolder.path,
      status
    );
    updateStatusSelect(result.status);
    showToast(`已切换为${statusLabel(result.status)}状态`);
  } catch (error) {
    showToast(`切换状态失败：${errorText(error)}`);
    await refreshVersionStatus();
  }
});

// 文档内容本身是否允许编辑（能力 + 最新版本 + 评论限制）。
// 源码模式不受文档状态限制；结构化表单仍按状态校验。
function canEditSourceContent() {
  if (!showSource || !currentSnapshot) return false;

  const caps = currentCapabilities?.capabilities || {};
  // guiSourceEdit 由主进程按文档类型算好：自由文本看 writeSource，
  // 非版本化结构化文档看 writeEntries。版本化结构化文档仍不开放。
  if (caps.guiSourceEdit !== true) return false;

  const freeTextNonVersioned =
    currentCapabilities?.versioned === false &&
    currentCapabilities?.editMode === 'free-text';
  if (!freeTextNonVersioned && getComments().length > 0) return false;

  const latest = documentVersions[0];
  if (!latest) return false;

  return (
    latest.filePath.toLowerCase() === currentSnapshot.filePath.toLowerCase()
  );
}

// 现在是否应该切进源码编辑（内容可编辑，且还没在编辑中）。
function shouldEnterSourceEditing() {
  if (editingSource) return false;
  return canEditSourceContent();
}

// 是否允许替换：编辑器已经存在，且内容仍然可编辑。
function canReplaceSource() {
  return Boolean(sourceEditorEl && canEditSourceContent());
}

function updateEditControls() {
  sourceToggleEl.hidden = false;
  sourceToggleEl.textContent = showSource ? '预览' : '源码';
  sourceToggleEl.classList.toggle('active', showSource);
  updateSearchModeAvailability();
}

function renderSourceEditor() {
  docScrollEl.classList.remove('is-message');
  markdownEl.classList.remove('has-message');
  markdownEl.classList.add('is-editing');
  markdownEl.replaceChildren();

  const wrap = document.createElement('div');
  wrap.className = 'source-editor-wrap';

  const gutter = document.createElement('div');
  gutter.className = 'source-editor-gutter';

  const textarea = document.createElement('textarea');
  textarea.className = 'source-editor';
  textarea.wrap = 'off';
  textarea.spellcheck = false;
  textarea.value = currentSource;

  const updateGutter = () => {
    const count = textarea.value.split('\n').length;
    const numbers = [];
    for (let index = 1; index <= count; index += 1) {
      numbers.push(String(index));
    }
    gutter.textContent = numbers.join('\n');
  };

  textarea.addEventListener('input', () => {
    updateGutter();
    updateSourceDirty();
    if (searchOpen) scheduleSearch();
  });
  textarea.addEventListener('scroll', () => {
    gutter.scrollTop = textarea.scrollTop;
  });
  textarea.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      saveSourceEditing();
      return;
    }

    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      textarea.setRangeText('\t', start, end, 'end');
      // setRangeText 不触发 input 事件，脏标记要手动刷新
      updateGutter();
      updateSourceDirty();
    }
  });

  updateGutter();
  wrap.append(gutter, textarea);
  markdownEl.append(wrap);

  sourceEditorEl = textarea;
  if (!searchOpen) textarea.focus();
  updateSourceDirty();
  finishContentRender();
}

function enterSourceEditing() {
  if (!shouldEnterSourceEditing()) return;
  editingSource = true;
  renderSourceEditor();
}

function updateSourceDirty() {
  const dirty = isSourceDirty();
  sourceDirtyEl.hidden = !dirty;
  sourceDirtyEl.title = dirty ? '有未保存的修改（Ctrl+S 保存）' : '';
}

function isSourceDirty() {
  return Boolean(
    editingSource && sourceEditorEl && sourceEditorEl.value !== currentSource
  );
}

function leaveSourceEditing() {
  editingSource = false;
  sourceEditorEl = null;
  updateSourceDirty();
}

async function saveSourceEditing() {
  if (!editingSource || !sourceEditorEl || !currentSnapshot) return true;

  const content = sourceEditorEl.value;

  try {
    await window.sunset.writeMarkdown(
      rootDirectory,
      currentSnapshot.filePath,
      content
    );
    // 不重建编辑器：保持光标、滚动位置和撤销历史
    currentSource = content;
    updateSourceDirty();
    showToast('已保存');
    renderOutline();
    return true;
  } catch (error) {
    showToast(`保存失败：${errorText(error)}`);
    return false;
  }
}

let unsavedResolver = null;

// 有未保存修改时的三选一：保存 / 放弃 / 取消。
function askUnsavedChanges(message, options = {}) {
  // 已经有一个在等答复（比如外部改动触发的），这次切换直接作废
  if (unsavedResolver) return Promise.resolve('busy');

  unsavedMessageEl.textContent = message;
  unsavedDetailEl.textContent =
    options.detail || '保存后继续切换，或放弃本次修改。';
  unsavedSaveEl.textContent = options.saveLabel || '保存并继续';
  window.SunsetDialogs.open(unsavedModalEl);
  unsavedCancelEl.focus();

  return new Promise((resolve) => {
    unsavedResolver = resolve;
  });
}

function closeUnsavedDialog(choice) {
  if (!unsavedResolver) return;

  const resolve = unsavedResolver;
  unsavedResolver = null;
  window.SunsetDialogs.close(unsavedModalEl);
  resolve(choice);
}

// 切换文档 / 快照 / 目录 / 关窗前的守门：返回 false 表示用户取消了这次动作。
async function confirmLeaveEditing(options) {
  if (!editingSource || !sourceEditorEl) return true;

  if (!isSourceDirty()) {
    leaveSourceEditing();
    return true;
  }

  const name = currentSnapshot ? currentSnapshot.fileName : '当前文档';
  const choice = await askUnsavedChanges(
    `「${name}」还有未保存的修改。`,
    options
  );

  if (choice === 'busy') return false;

  if (choice === 'cancel') {
    // 弹窗隐藏后焦点会掉到 body，还回编辑区
    if (sourceEditorEl) sourceEditorEl.focus();
    return false;
  }

  if (choice === 'save') {
    const saved = await saveSourceEditing();
    if (!saved) return false;
  }

  leaveSourceEditing();
  return true;
}

// 关闭窗口的唯一入口：标题栏 ✕、菜单「退出」、Alt+F4 / 任务栏关闭都走这里。
// 渲染进程是唯一知道未保存状态的地方，主进程只负责拦住 OS 发起的关闭。
async function requestAppClose() {
  const canClose = await confirmLeaveEditing({
    detail: '保存后关闭窗口，或放弃本次修改。',
    saveLabel: '保存并关闭',
  });
  if (!canClose) return;

  if (window.sunset && window.sunset.windowControls) {
    window.sunset.windowControls.close();
  }
}

function renderSnapshotOptions(versions) {
  snapshotSelect.replaceChildren();

  if (!versions || versions.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '无快照';
    snapshotSelect.append(option);
    snapshotSelect.disabled = true;
    return;
  }

  for (const version of versions) {
    const option = document.createElement('option');
    option.value = version.version;
    option.textContent = `v${version.version}`;
    snapshotSelect.append(option);
  }

  snapshotSelect.disabled = false;
  snapshotSelect.value = versions[0].version;
}

function createFolderIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('tree-icon');

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M1.5 3.5h4.2l1.4 1.6h7.4v7.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z'
  );
  svg.append(path);
  return svg;
}

function buildTreeNodes(nodes) {
  const container = document.createElement('div');
  container.className = 'tree-children';

  for (const node of nodes) {
    const wrapper = document.createElement('div');
    wrapper.className = 'tree-node';

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'tree-row';
    row.dataset.path = node.path;
    if (selectedFolder && selectedFolder.path === node.path) {
      row.classList.add('active');
      row.setAttribute('aria-current', 'page');
    }
    if (node.children.length) row.setAttribute('aria-expanded', String(expandedPaths.has(node.path)));

    const caret = document.createElement('span');
    caret.className = 'tree-caret';
    if (node.children.length === 0) {
      caret.classList.add('empty');
    } else if (expandedPaths.has(node.path)) {
      caret.classList.add('open');
    }

    const icon = createFolderIcon();

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = node.name;

    row.append(caret, icon, label);
    row.addEventListener('click', (event) => {
      if (event.target.closest('.tree-caret') && node.children.length) {
        if (expandedPaths.has(node.path)) expandedPaths.delete(node.path);
        else expandedPaths.add(node.path);
        renderTree();
      } else {
        onFolderClick(node);
      }
    });
    row.addEventListener('contextmenu', (event) => {
      if (!rootDirectory) return;
      const segments = pathSegmentsUnderRoot(node.path);
      if (segments.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      window.SunsetRecords.showContextMenu(node, event, {
        depth: segments.length,
      });
    });
    wrapper.append(row);

    if (node.children.length > 0 && expandedPaths.has(node.path)) {
      wrapper.append(buildTreeNodes(node.children));
    }

    container.append(wrapper);
  }

  return container;
}

function renderTree() {
  const focusedPath = document.activeElement.closest('.tree-row')?.dataset.path;
  window.SunsetRecords.hideMenu();
  folderTreeEl.replaceChildren();

  if (!rootDirectory || folderNodes.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'tree-empty';
    empty.textContent = rootDirectory ? '文件列表为空' : '未打开目录';
    folderTreeEl.append(empty);
    return;
  }

  folderTreeEl.append(buildTreeNodes(folderNodes));
  if (focusedPath) folderTreeEl.querySelector(`[data-path="${CSS.escape(focusedPath)}"]`)?.focus({ preventScroll: true });
}

folderTreeEl.addEventListener('keydown', (event) => {
  const row = event.target.closest('.tree-row');
  if (!row || event.altKey || event.ctrlKey || event.metaKey) return;
  const rows = [...folderTreeEl.querySelectorAll('.tree-row')];
  const index = rows.indexOf(row);
  let target;
  switch (event.key) {
    case 'ArrowDown': target = rows[index + 1]; break;
    case 'ArrowUp': target = rows[index - 1]; break;
    case 'Home': target = rows[0]; break;
    case 'End': target = rows.at(-1); break;
    case 'ArrowRight':
      if (row.getAttribute('aria-expanded') === 'false') row.querySelector('.tree-caret').click();
      else if (row.getAttribute('aria-expanded') === 'true') target = rows[index + 1];
      break;
    case 'ArrowLeft':
      if (row.getAttribute('aria-expanded') === 'true') row.querySelector('.tree-caret').click();
      else target = row.parentElement.parentElement.closest('.tree-node')?.querySelector('.tree-row');
      break;
    default: return;
  }
  event.preventDefault();
  target?.focus();
});

function renderOutline() {
  outlineEl.replaceChildren();

  const empty = document.createElement('p');
  empty.className = 'outline-empty';
  empty.textContent = '暂无大纲';

  if (!currentSnapshot || !currentSource) {
    outlineEl.append(empty);
    return;
  }

  const items = window.sunsetMarkdown.parseOutline(currentSource);
  if (items.length === 0) {
    outlineEl.append(empty);
    return;
  }

  const baseLevel = Math.min(...items.map((item) => item.level));

  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'outline-item';
    button.textContent = item.text;
    button.title = item.text;
    button.style.setProperty(
      '--outline-level',
      String(item.level - baseLevel)
    );
    button.addEventListener('click', () => {
      outlineEl.querySelector('[aria-current]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'location');
      focusLine(item.line);
    });
    outlineEl.append(button);
  }
}

function setSidebarView(view) {
  sidebarView = view;

  for (const tab of sidebarTabEls) {
    const active = tab.dataset.view === view;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }

  folderTreeEl.hidden = view !== 'files';
  outlineEl.hidden = view !== 'outline';

  if (view === 'outline') {
    renderOutline();
  } else {
    renderTree();
  }
}

for (const tab of sidebarTabEls) {
  tab.addEventListener('click', () => setSidebarView(tab.dataset.view));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? sidebarTabEls[0] : event.key === 'End'
      ? sidebarTabEls[sidebarTabEls.length - 1] : [...sidebarTabEls].find((item) => item !== tab);
    setSidebarView(next.dataset.view);
    next.focus();
  });
}

function expandPathTo(nodes, targetPath, ancestors = []) {
  for (const node of nodes) {
    if (node.path === targetPath) {
      for (const ancestor of ancestors) expandedPaths.add(ancestor);
      return true;
    }
    if (expandPathTo(node.children, targetPath, [...ancestors, node.path])) {
      return true;
    }
  }
  return false;
}

function findNodeByPath(nodes, targetPath) {
  for (const node of nodes) {
    if (node.path === targetPath) return node;
    const found = findNodeByPath(node.children, targetPath);
    if (found) return found;
  }
  return null;
}

async function refreshTree() {
  if (!rootDirectory || !window.sunset) {
    folderNodes = [];
    renderTree();
    return;
  }

  try {
    folderNodes = await window.sunset.listFolders(rootDirectory);
  } catch (error) {
    folderNodes = [];
    showToast(`读取文件夹失败：${errorText(error)}`);
  }

  renderTree();
}

async function loadSnapshot(snapshot) {
  if (!window.sunset || !rootDirectory) return;
  if (!(await confirmLeaveEditing())) {
    // 用户取消了切换，把快照下拉拨回当前文档的版本
    if (currentSnapshot) snapshotSelect.value = currentSnapshot.version;
    return;
  }

  rememberReadingPosition();
  const token = ++snapshotLoadToken;
  try {
    const result = await window.sunset.readMarkdown(
      rootDirectory,
      snapshot.filePath
    );
    if (token !== snapshotLoadToken) return;

    currentSnapshot = snapshot;
    currentSource =
      typeof result?.content === 'string' ? result.content : '';
    const comments = Array.isArray(result?.comments) ? result.comments : [];
    commentsStore.set(snapshot.filePath, comments);
    hidePopover();
    renderMarkdown();
    if (!showSource) docScrollEl.scrollTop = readingPositions.get(snapshot.filePath) || 0;
    renderComments();
    renderOutline();
    reportViewContext();
    await refreshVersionStatus();
  } catch (error) {
    if (token !== snapshotLoadToken) return;
    currentSnapshot = null;
    currentSource = '';
    hidePopover();
    showDocMessage('读取文件失败', errorText(error));
    renderComments();
    renderOutline();
    reportViewContext();
    updateStatusSelect(null);
  }
}

async function loadFolder(node) {
  const token = ++folderLoadToken;
  ++snapshotLoadToken;
  rememberReadingPosition();

  // 调用方（selectFolderNode）已经确认过未保存的修改，这里只做清理
  leaveSourceEditing();

  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  hidePopover();
  updateStatusSelect(null);
  renderSnapshotOptions([]);
  showDocMessage('正在扫描文件夹…', '');
  renderComments();
  renderOutline();
  reportViewContext();

  if (!window.sunset || !rootDirectory) return;

  try {
    const result = await window.sunset.scanFolder(rootDirectory, node.path);
    if (token !== folderLoadToken) return;

    if (!result || !result.exists) {
      updateStatusSelect(null);
      showDocMessage('文件夹不存在', '可能已被移动或删除。');
      return;
    }

    const versions = result.versions || [];
    documentVersions = versions;
    renderSnapshotOptions(versions);

    if (versions.length === 0) {
      updateStatusSelect(null);
      updateEditControls();
      const hasChildren = node.children && node.children.length > 0;
      showDocMessage(
        hasChildren ? '请选择子文件夹' : '未找到可预览的文件'
      );
      return;
    }

    await loadSnapshot(versions[0]);
  } catch (error) {
    if (token !== folderLoadToken) return;
    showDocMessage('扫描文件夹失败', errorText(error));
  }
}

async function selectFolderNode(node, { toggle = false } = {}) {
  if (!(await confirmLeaveEditing())) return;

  if (toggle && node.children.length > 0) {
    if (expandedPaths.has(node.path)) {
      expandedPaths.delete(node.path);
    } else {
      expandedPaths.add(node.path);
    }
  }

  selectedFolder = node;
  renderTree();
  await loadFolder(node);
}

function onFolderClick(node) {
  selectFolderNode(node, { toggle: true });
}

function resetPreview(title, hint) {
  ++folderLoadToken;
  ++snapshotLoadToken;
  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  updateStatusSelect(null);
  renderSnapshotOptions([]);
  showDocMessage(title, hint);
  renderComments();
  renderOutline();
}

function removeComment(comment) {
  if (!canModifyCommentNow()) {
    showToast('当前状态不可删除评论');
    return;
  }

  const list = getComments();
  const index = list.findIndex((item) => item.id === comment.id);
  if (index === -1) return;
  list.splice(index, 1);
  commentsStore.set(commentStoreKey(), list);
  renderComments();
  applyCommentMarkers();
  persistComments();
}

function renderComments() {
  const comments = getComments();
  commentCountEl.textContent = String(comments.length);
  commentListEl.replaceChildren();

  if (comments.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'comment-empty';
    empty.textContent = '暂无评论';
    commentListEl.append(empty);
    updateEditControls();
    return;
  }

  for (const comment of [...comments].sort((a, b) => a.line - b.line)) {
    const card = document.createElement('div');
    card.className = 'comment-card';
    card.dataset.commentId = comment.id;

    const meta = document.createElement('div');
    meta.className = 'comment-card-meta';

    const identity = document.createElement('div');
    identity.className = 'comment-identity';

    if (comment.role) {
      const roleBadge = document.createElement('span');
      roleBadge.className = 'comment-role';
      roleBadge.textContent = comment.role;
      identity.append(roleBadge);
    }

    if (comment.createdAt) {
      const timeBadge = document.createElement('span');
      timeBadge.className = 'comment-time';
      timeBadge.textContent = comment.createdAt;
      timeBadge.title =
        comment.updatedAt && comment.updatedAt !== comment.createdAt
          ? `创建 ${comment.createdAt} · 更新 ${comment.updatedAt}`
          : `创建 ${comment.createdAt}`;
      identity.append(timeBadge);
    }

    const lineBadge = document.createElement('span');
    lineBadge.className = 'comment-line';
    lineBadge.textContent = `第 ${comment.line} 行`;

    meta.append(identity, lineBadge);

    const quote = document.createElement('p');
    quote.className = 'comment-quote';
    quote.textContent = comment.quote || '（整行）';

    const text = document.createElement('p');
    text.className = 'comment-text';
    text.textContent = comment.text;

    const editable = canModifyCommentNow();
    const actions = editable
      ? '回车定位原文，双击或 F2 编辑，右键或 Delete 删除'
      : '点击或回车定位原文';

    card.append(meta, quote, text);
    card.title = actions;
    card.tabIndex = 0;
    card.setAttribute('role', 'listitem');
    card.addEventListener('click', () => focusLine(comment.line));
    card.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!canModifyCommentNow()) {
        showToast('当前状态不可删除评论');
        return;
      }
      window.SunsetRecords.showActionMenu(
        [
          {
            label: '删除',
            onClick: () => removeComment(comment),
          },
        ],
        event.clientX,
        event.clientY
      );
    });
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Delete' && editable) {
        event.preventDefault();
        removeComment(comment);
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        focusLine(comment.line);
      }
      if (event.key === 'F2' && editable) {
        event.preventDefault();
        const rect = card.getBoundingClientRect();
        openEditPopover(
          comment,
          rect.left + rect.width / 2,
          rect.top + 24
        );
      }
    });
    card.addEventListener('dblclick', (event) => {
      if (!editable) return;
      event.preventDefault();
      event.stopPropagation();
      openEditPopover(comment, event.clientX, event.clientY);
    });
    commentListEl.append(card);
  }

  updateEditControls();
}

function findBlockByLine(line) {
  const target = Number(line);
  if (!Number.isFinite(target)) return null;

  // 块按行号顺序排列：先找包含该行的块，
  // 找不到（空行、超出末行）就退到它前面最近的一个块。
  let previous = null;
  for (const block of markdownEl.querySelectorAll('.md-block')) {
    const start = Number(block.dataset.line);
    if (start > target) break;

    const end = Number(block.dataset.lineEnd || block.dataset.line);
    if (target <= end) return block;
    previous = block;
  }

  return previous;
}

function focusLine(line) {
  if (sourceEditorEl) {
    const lines = sourceEditorEl.value.split('\n');
    const index = Math.min(Math.max(Number(line) - 1, 0), lines.length - 1);
    const start = lines.slice(0, index).reduce((offset, text) => offset + text.length + 1, 0);
    sourceEditorEl.focus({ preventScroll: true });
    sourceEditorEl.setSelectionRange(start, start);
    scrollSourceToRange({ start });
    return;
  }
  const block = findBlockByLine(line);
  if (!block) return;
  block.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  block.classList.remove('flash');
  void block.offsetWidth;
  block.classList.add('flash');
  setTimeout(() => block.classList.remove('flash'), 1200);
}

async function refreshAfterFilesystemChange() {
  if (!rootDirectory || !selectedFolder) return;
  if (editingSource) return;

  const node = findNodeByPath(folderNodes, selectedFolder.path);
  if (!node) {
    selectedFolder = null;
    resetPreview('请选择左侧文件夹');
    reportViewContext();
    return;
  }
  selectedFolder = node;

  let result;
  try {
    result = await window.sunset.scanFolder(rootDirectory, node.path);
  } catch {
    return;
  }
  if (!result || !result.exists) return;

  const versions = result.versions || [];
  documentVersions = versions;
  renderSnapshotOptions(versions);

  if (versions.length === 0) {
    currentSnapshot = null;
    currentSource = '';
    hidePopover();
    updateStatusSelect(null);
    updateEditControls();
    renderComments();
    renderOutline();
    const hasChildren = node.children && node.children.length > 0;
    showDocMessage(
      hasChildren ? '请选择子文件夹' : '未找到可预览的文件'
    );
    return;
  }

  const currentPath = currentSnapshot?.filePath?.toLowerCase();
  const target =
    versions.find(
      (item) => item.filePath.toLowerCase() === currentPath
    ) || versions[0];
  snapshotSelect.value = target.version;
  await loadSnapshot(target);
}

async function handleWorkspaceChanged(payload) {
  if (!payload) return;

  await refreshTree();

  if (payload.kind === 'fs') {
    await refreshAfterFilesystemChange();
    return;
  }

  if (payload.kind === 'delete') {
    if (
      selectedFolder &&
      !findNodeByPath(folderNodes, selectedFolder.path)
    ) {
      selectedFolder = null;
      resetPreview('请选择左侧文件夹');
      reportViewContext();
    }
    return;
  }

  if (!selectedFolder) return;

  const segments = pathSegmentsUnderRoot(selectedFolder.path);
  const category = segments[0] ?? null;
  const document = segments.length > 1 ? segments[segments.length - 1] : null;

  if (payload.category !== category) return;
  if (payload.document && payload.document !== document) return;

  if (
    payload.kind === 'comments' ||
    payload.kind === 'source' ||
    payload.kind === 'memory' ||
    payload.kind === 'entry'
  ) {
    if (
      currentSnapshot &&
      (!payload.version || currentSnapshot.version === payload.version)
    ) {
      await loadSnapshot(currentSnapshot);
    } else {
      await refreshVersionStatus();
    }
    return;
  }

  await refreshVersionStatus();
}

async function handleDataChanged(payload) {
  if (!payload || !rootDirectory) return;
  if (
    typeof payload.rootDir === 'string' &&
    payload.rootDir !== rootDirectory
  ) {
    return;
  }

  if (payload.type === 'initialize') {
    await refreshTree();
    return;
  }

  if (payload.type === 'create') {
    if (payload.folderPath) expandedPaths.add(payload.folderPath);
    await refreshTree();

    if (payload.newFolderPath) {
      const node = findNodeByPath(folderNodes, payload.newFolderPath);
      if (node) await selectFolderNode(node);
    }
    return;
  }

  if (payload.type === 'iterate') {
    if (selectedFolder && payload.folderPath === selectedFolder.path) {
      const scan = await window.sunset.scanFolder(
        rootDirectory,
        selectedFolder.path
      );
      const versions = scan.versions || [];
      documentVersions = versions;
      renderSnapshotOptions(versions);

      if (versions.length > 0) {
        const version =
          versions.find((item) => item.version === payload.version) ||
          versions[0];
        snapshotSelect.value = version.version;
        await loadSnapshot(version);
      }
    } else if (
      currentSnapshot &&
      payload.filePath === currentSnapshot.filePath
    ) {
      await loadSnapshot(currentSnapshot);
    }
    return;
  }

  if (payload.type === 'comments') {
    if (currentSnapshot && payload.filePath === currentSnapshot.filePath) {
      await loadSnapshot(currentSnapshot);
    }
  }
}

let commentSaveSeq = 0;

async function persistComments() {
  if (!window.sunset || !rootDirectory || !currentSnapshot) return;

  const seq = ++commentSaveSeq;
  const key = commentStoreKey();
  try {
    const result = await window.sunset.saveComments(
      rootDirectory,
      currentSnapshot.filePath,
      getComments()
    );
    if (seq !== commentSaveSeq || key !== commentStoreKey()) return;
    if (Array.isArray(result?.comments)) {
      commentsStore.set(key, result.comments);
      renderComments();
      applyCommentMarkers();
    }
  } catch (error) {
    if (seq !== commentSaveSeq) return;
    showToast(`保存评论失败：${errorText(error)}`);
  }
}

function hidePopover() {
  popoverEl.hidden = true;
  pendingComment = null;
  editingCommentId = null;
  commentSubmitEl.textContent = '添加';
}

function positionPopover(x, y) {
  const rect = popoverEl.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 12);
  const top = Math.min(y, window.innerHeight - rect.height - 12);
  popoverEl.style.left = `${Math.max(12, left)}px`;
  popoverEl.style.top = `${Math.max(12, top)}px`;
}

function openPopover(block, x, y) {
  if (currentCapabilities?.capabilities?.comment === false) return;
  if (!canAddCommentNow()) {
    showToast(commentBlockedMessage());
    return;
  }

  const line = Number(block.dataset.line);
  const body = block.querySelector('.md-block-body') || block;
  const quote = (body.textContent || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 60);

  editingCommentId = null;
  pendingComment = { line, quote };
  commentSubmitEl.textContent = '添加';
  popoverMetaEl.textContent = `第 ${line} 行 · ${quote || '（整行）'}`;
  commentInputEl.value = '';
  popoverEl.hidden = false;
  positionPopover(x, y);
  commentInputEl.focus();
}

function openEditPopover(comment, x, y) {
  if (currentCapabilities?.capabilities?.comment === false) return;
  if (!canModifyCommentNow()) {
    showToast('当前状态不可修改评论');
    return;
  }

  editingCommentId = comment.id;
  pendingComment = { line: comment.line, quote: comment.quote };
  commentSubmitEl.textContent = '保存';
  popoverMetaEl.textContent = `第 ${comment.line} 行 · ${comment.quote || '（整行）'}`;
  commentInputEl.value = comment.text || '';
  popoverEl.hidden = false;
  positionPopover(x, y);
  commentInputEl.focus();
  commentInputEl.select();
}

function submitComment() {
  const editing = Boolean(editingCommentId);

  if (editing) {
    if (!canModifyCommentNow()) {
      showToast('当前状态不可修改评论');
      hidePopover();
      return;
    }
  } else if (!canAddCommentNow()) {
    showToast(commentBlockedMessage());
    hidePopover();
    return;
  }

  if (!pendingComment) return;
  const text = commentInputEl.value.trim();
  if (!text) {
    commentInputEl.focus();
    return;
  }

  const list = getComments();
  if (editing) {
    const comment = list.find((item) => item.id === editingCommentId);
    if (!comment) {
      hidePopover();
      return;
    }
    comment.text = text;
  } else {
    list.push({
      id: crypto.randomUUID(),
      line: pendingComment.line,
      quote: pendingComment.quote,
      text,
      role: '用户',
    });
  }
  commentsStore.set(commentStoreKey(), list);

  hidePopover();
  renderComments();
  applyCommentMarkers();
  persistComments();
}

iterateButtonEl.addEventListener('click', () => {
  iterateDocument();
});

sourceToggleEl.addEventListener('click', async () => {
  if (showSource) {
    const wasEditing = editingSource;
    showSource = false;

    if (wasEditing) {
      const saved = await saveSourceEditing();
      if (!saved) {
        showSource = true;
        updateEditControls();
        return;
      }
      leaveSourceEditing();
    }
  } else {
    showSource = true;
  }

  hidePopover();
  renderMarkdown();
  updateEditControls();
});

searchCloseEl.addEventListener('click', () => {
  closeSearch();
});

searchPrevEl.addEventListener('click', () => {
  stepSearch(-1);
});

searchNextEl.addEventListener('click', () => {
  stepSearch(1);
});

searchTypeToggleEl.addEventListener('click', () => {
  if (!canReplaceSource()) return;

  searchReplaceExpanded = !searchReplaceExpanded;
  updateSearchModeAvailability();

  if (searchReplaceExpanded) {
    searchReplaceInputEl.focus();
    searchReplaceInputEl.select();
  } else {
    searchInputEl.focus();
  }
});

searchReplaceLabelEl.addEventListener('click', () => {
  searchReplaceExpanded = false;
  updateSearchModeAvailability();
  searchInputEl.focus();
});

searchReplaceEl.addEventListener('click', () => {
  replaceCurrentSearchMatch();
});

searchReplaceAllEl.addEventListener('click', () => {
  replaceAllSearchMatches();
});

searchInputEl.addEventListener('input', () => {
  scheduleSearch();
});

searchInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    stepSearch(event.shiftKey ? -1 : 1);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    closeSearch();
  }
});

searchReplaceInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    replaceCurrentSearchMatch();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    closeSearch();
  }
});

function bindSearchOption(button, key) {
  button.addEventListener('click', () => {
    searchOptions[key] = !searchOptions[key];
    button.classList.toggle('active', searchOptions[key]);
    button.setAttribute('aria-pressed', String(searchOptions[key]));
    runSearch({ keepIndex: true, scroll: true });
    searchInputEl.focus();
  });
}

bindSearchOption(searchCaseEl, 'caseSensitive');
bindSearchOption(searchWordEl, 'wholeWord');
bindSearchOption(searchRegexEl, 'regex');

snapshotSelect.addEventListener('change', () => {
  if (!selectedFolder) return;

  const version = snapshotSelect.value;
  if (!version) return;

  const current = currentSnapshot;
  if (current && current.version === version) return;

  window.sunset
    .scanFolder(rootDirectory, selectedFolder.path)
    .then((result) => {
      const versions = result.versions || [];
      const next = versions.find((item) => item.version === version);
      if (next) loadSnapshot(next);
    })
    .catch((error) => showToast(`切换快照失败：${errorText(error)}`));
});

markdownEl.addEventListener('contextmenu', (event) => {
  const block = event.target.closest('.md-block');
  if (!block) return;
  event.preventDefault();

  if (currentCapabilities?.typeId === 'project-memory') {
    window.SunsetRecords.showMemoryBlockMenu(block, event);
    return;
  }

  openPopover(block, event.clientX, event.clientY);
});

markdownEl.addEventListener('dblclick', (event) => {
  const block = event.target.closest('.md-block');
  if (!block) return;
  event.preventDefault();
  openPopover(block, event.clientX, event.clientY);
});

commentSubmitEl.addEventListener('click', submitComment);
commentCancelEl.addEventListener('click', hidePopover);

commentInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submitComment();
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    hidePopover();
  }
});

document.addEventListener('pointerdown', (event) => {
  if (popoverEl.hidden) return;
  if (popoverEl.contains(event.target)) return;
  hidePopover();
});

window.addEventListener('resize', hidePopover);

function enableSplitterDrag(splitter, property, fromRight, label) {
  let dragging = false;
  const root = document.documentElement;
  const defaultWidth = parseFloat(getComputedStyle(root).getPropertyValue(property));
  function setWidth(requested) {
    const width = Math.min(Math.max(requested, SIDE_PANE_MIN_WIDTH), SIDE_PANE_MAX_WIDTH);
    root.style.setProperty(property, `${width}px`);
    splitter.setAttribute('aria-valuenow', String(width));
  }
  splitter.tabIndex = 0;
  splitter.title = `${label}：拖动或按左右键调整，双击恢复默认宽度`;
  splitter.setAttribute('aria-label', label);
  splitter.setAttribute('aria-valuemin', SIDE_PANE_MIN_WIDTH);
  splitter.setAttribute('aria-valuemax', SIDE_PANE_MAX_WIDTH);
  setWidth(defaultWidth);
  splitter.addEventListener('dblclick', () => setWidth(defaultWidth));
  splitter.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
    event.preventDefault();
    const delta = (event.key === 'ArrowRight' ? 16 : -16) * (fromRight ? -1 : 1);
    setWidth(event.key === 'Home' ? defaultWidth : Number(splitter.getAttribute('aria-valuenow')) + delta);
  });

  splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    dragging = true;
    splitter.setPointerCapture(event.pointerId);
    splitter.classList.add('dragging');
  });

  splitter.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    setWidth(fromRight ? window.innerWidth - event.clientX : event.clientX);
  });

  const stopDragging = () => {
    dragging = false;
    splitter.classList.remove('dragging');
  };

  splitter.addEventListener('pointerup', stopDragging);
  splitter.addEventListener('pointercancel', stopDragging);
}

enableSplitterDrag(splitterEl, '--sidebar-width', false, '文件侧栏宽度');
enableSplitterDrag(commentSplitterEl, '--comment-width', true, '评论栏宽度');

function closeMenus() {
  for (const menu of menubarEl.querySelectorAll('.menu.open')) {
    menu.classList.remove('open');
  }
  for (const submenu of menubarEl.querySelectorAll('.submenu-parent.open')) {
    submenu.classList.remove('open');
  }
}

for (const trigger of menubarEl.querySelectorAll('.menu-trigger')) {
  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    const menu = trigger.closest('.menu');
    const isOpen = menu.classList.contains('open');
    closeMenus();
    if (!isOpen) menu.classList.add('open');
  });
}

menubarEl.addEventListener('mouseover', (event) => {
  if (!menubarEl.querySelector('.menu.open')) return;
  const menu = event.target.closest('.menu');
  if (!menu || menu.classList.contains('open')) return;
  closeMenus();
  menu.classList.add('open');
});

document.addEventListener('click', closeMenus);

function showToast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2800);
}

function showNewFileError(message) {
  newFileErrorEl.textContent = message;
  newFileErrorEl.hidden = false;
}

async function showNewFileDialog(parent = selectedFolder, mode = 'file') {
  if (!rootDirectory) {
    showToast('请先通过「文件 → 打开目录」选择根目录');
    return;
  }
  if (!parent) {
    showToast('请先在左侧选择文件夹');
    return;
  }

  const status = parent === selectedFolder ? currentDocStatus : undefined;

  let caps = null;
  try {
    caps = await window.sunset.getCapabilities(
      rootDirectory,
      parent.path,
      status
    );
  } catch {
    caps = null;
  }

  const canCreate =
    caps?.state?.canCreateDocument ??
    (parent === selectedFolder
      ? currentDocStatus === null || currentDocStatus === 'editable'
      : true);
  if (!canCreate) {
    showToast(
      mode === 'directory' ? '当前状态不可新增目录' : '当前状态不可新增文件'
    );
    return;
  }
  if (mode !== 'directory' && caps?.capabilities?.createFile === false) {
    showToast('当前目录不支持新增文件');
    return;
  }

  newFileMode = mode;
  newFileParent = parent;
  newFileTitleEl.textContent =
    mode === 'directory' ? '新增目录' : '新增文件';
  newFileLabelEl.textContent =
    mode === 'directory' ? '目录名称' : '文件名称';
  newFileHintEl.textContent =
    mode === 'directory'
      ? `将在「${parent.name}」下新增目录`
      : `将在「${parent.name}」下新增文件`;
  newFileInputEl.value = '';
  newFileErrorEl.hidden = true;
  newFileErrorEl.textContent = '';
  window.SunsetDialogs.open(newFileModalEl);
  newFileInputEl.focus();
}

function hideNewFileDialog() {
  window.SunsetDialogs.close(newFileModalEl);
  newFileErrorEl.hidden = true;
  newFileErrorEl.textContent = '';
  newFileParent = null;
  newFileMode = 'file';
}

function showDeleteConfirm(request) {
  pendingConfirmId = request.id;

  if (request.kind === 'memory-entry') {
    confirmMessageEl.textContent = `确认删除记忆「${
      request.title || request.entryId
    }」？`;
    confirmDetailEl.textContent = '删除后不可恢复。';
  } else {
    const target = request.document
      ? `${request.category}/${request.document}`
      : request.category;

    confirmMessageEl.textContent = `确认删除「${target}」？`;
    confirmDetailEl.textContent = request.document
      ? '将递归删除该目录及所有版本与评论，操作不可撤销。'
      : '将删除该空分类目录，操作不可撤销。';
  }

  window.SunsetDialogs.open(confirmModalEl);
  confirmCancelEl.focus();
}

function handleDeleteConfirmRequest(request) {
  if (!request || typeof request.id !== 'number') return;

  if (pendingConfirmId !== null) {
    confirmQueue.push(request);
    return;
  }

  showDeleteConfirm(request);
}

function finishDeleteConfirm(confirmed) {
  if (pendingConfirmId === null) return;

  const id = pendingConfirmId;
  pendingConfirmId = null;
  window.SunsetDialogs.close(confirmModalEl);

  if (window.sunset && window.sunset.respondConfirmDelete) {
    window.sunset.respondConfirmDelete(id, confirmed);
  }

  if (confirmQueue.length > 0) {
    showDeleteConfirm(confirmQueue.shift());
  }
}

confirmOkEl.addEventListener('click', () => finishDeleteConfirm(true));
confirmCancelEl.addEventListener('click', () => finishDeleteConfirm(false));
confirmModalEl.addEventListener('pointerdown', (event) => {
  if (event.target === confirmModalEl) finishDeleteConfirm(false);
});

unsavedSaveEl.addEventListener('click', () => closeUnsavedDialog('save'));
unsavedDiscardEl.addEventListener('click', () => closeUnsavedDialog('discard'));
unsavedCancelEl.addEventListener('click', () => closeUnsavedDialog('cancel'));
unsavedModalEl.addEventListener('pointerdown', (event) => {
  if (event.target === unsavedModalEl) closeUnsavedDialog('cancel');
});

function hideAboutModal() {
  window.SunsetDialogs.close(aboutModalEl);
}

async function openAbout() {
  let info = {};
  try {
    if (window.sunset && window.sunset.getAppInfo) {
      info = await window.sunset.getAppInfo();
    }
  } catch {
    info = {};
  }

  const platformName =
    info.platform === 'win32'
      ? 'Windows'
      : info.platform === 'darwin'
        ? 'macOS'
        : info.platform === 'linux'
          ? 'Linux'
          : 'Windows';
  const archName =
    info.arch === 'x64'
      ? 'x64'
      : info.arch === 'arm64'
        ? 'ARM64'
        : info.arch === 'ia32'
          ? 'x86'
          : info.arch || '';
  const os = `for ${platformName}${archName ? ` (${archName})` : ''}`;

  aboutOsEl.textContent = os;
  aboutVersionEl.textContent = `version ${info.version || '1.0.0'}`;
  window.SunsetDialogs.open(aboutModalEl);
  aboutCloseEl.focus();
}

function showMcpError(message) {
  mcpErrorEl.textContent = message;
  mcpErrorEl.hidden = false;
}

function hideMcpModal() {
  window.SunsetDialogs.close(mcpModalEl);
  mcpErrorEl.hidden = true;
  mcpErrorEl.textContent = '';
}

function updateMcpEnabledText() {
  mcpEnabledTextEl.textContent = mcpEnabledEl.checked ? '已启动' : '已停止';
}

async function showMcpSettings() {
  mcpErrorEl.hidden = true;
  mcpErrorEl.textContent = '';
  mcpStatusEl.textContent = '正在读取服务状态…';
  mcpIpEl.replaceChildren();
  mcpPortEl.value = '';
  mcpEnabledEl.checked = false;
  updateMcpEnabledText();
  window.SunsetDialogs.open(mcpModalEl);

  try {
    const status = await window.sunset.getMcpSettings();

    const labels = new Map([
      ['0.0.0.0', '0.0.0.0（全部网卡）'],
      ['127.0.0.1', '127.0.0.1（本机）'],
    ]);
    const ips = status.ipOptions || [];

    for (const ip of ips) {
      const option = document.createElement('option');
      option.value = ip;
      option.textContent = labels.get(ip) ?? ip;
      mcpIpEl.append(option);
    }

    mcpIpEl.value = ips.includes(status.ip) ? status.ip : '127.0.0.1';
    mcpPortEl.value = String(status.port ?? '');
    // 开关表示「服务是否真的在运行」：自动启动失败（如端口冲突）时
    // 主进程会保留启用意图，但 UI 必须显示为关闭，避免假开启。
    mcpEnabledEl.checked = status.running === true;
    updateMcpEnabledText();

    if (status.running) {
      mcpStatusEl.textContent = `运行中 · ${status.endpoint}`;
    } else if (status.enabled === false) {
      mcpStatusEl.textContent = '已停止';
    } else {
      mcpStatusEl.textContent = `未运行${status.error ? ` · ${status.error}` : ''}`;
    }
  } catch (error) {
    mcpStatusEl.textContent = '读取服务状态失败';
    showMcpError(errorText(error));
  }

  mcpIpEl.focus();
}

async function saveMcpSettings() {
  if (savingMcp) return;

  const ip = mcpIpEl.value.trim();
  const port = Number(mcpPortEl.value);
  const enabled = mcpEnabledEl.checked;

  if (!ip) {
    showMcpError('请选择监听 IP');
    return;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    showMcpError('端口需为 1-65535 的整数');
    return;
  }

  savingMcp = true;
  mcpSaveEl.disabled = true;

  try {
    const status = await window.sunset.saveMcpSettings(ip, port, enabled);
    if (status.error) {
      // 启动失败时同步开关到真实状态，避免错误提示下方仍显示「已启动」。
      mcpEnabledEl.checked = status.running === true;
      updateMcpEnabledText();
      mcpStatusEl.textContent = `未运行 · ${status.error}`;
      showMcpError(status.error);
      return;
    }

    hideMcpModal();
    showToast(
      status.running
        ? `MCP 服务已启动：${status.endpoint}`
        : 'MCP 服务已停止'
    );
  } catch (error) {
    showMcpError(errorText(error));
  } finally {
    savingMcp = false;
    mcpSaveEl.disabled = false;
  }
}

async function submitNewFile() {
  if (creatingFile || !rootDirectory) return;

  const parent = newFileParent || selectedFolder;
  if (!parent) return;

  const name = newFileInputEl.value.trim();
  if (!name) {
    showNewFileError(
      newFileMode === 'directory' ? '请输入目录名称' : '请输入文件名称'
    );
    newFileInputEl.focus();
    return;
  }

  creatingFile = true;
  newFileSubmitEl.disabled = true;

  try {
    if (newFileMode === 'directory') {
      const result = await window.sunset.createDirectory(
        rootDirectory,
        parent.path,
        name
      );
      hideNewFileDialog();
      showToast(`已创建目录 ${result.name}`);
      expandedPaths.add(parent.path);
      await refreshTree();
      return;
    }

    const result = await window.sunset.createMarkdown(
      rootDirectory,
      parent.path,
      name
    );

    hideNewFileDialog();
    showToast(`已创建 ${result.fileName}`);

    expandedPaths.add(parent.path);
    await refreshTree();

    const node = findNodeByPath(folderNodes, result.folderPath);
    if (node) {
      await selectFolderNode(node);
    }
  } catch (error) {
    showNewFileError(errorText(error));
  } finally {
    creatingFile = false;
    newFileSubmitEl.disabled = false;
  }
}

async function openDirectory() {
  if (!window.sunset) return;
  const dirPath = await window.sunset.openDirectory();
  if (!dirPath) return;
  if (!(await confirmLeaveEditing())) return;

  rootDirectory = dirPath;
  selectedFolder = null;
  expandedPaths = new Set();
  await refreshTree();
  resetPreview('请选择左侧文件夹');
  updateDirectoryStatus();
  reportViewContext();
}

async function closeDirectory() {
  if (!rootDirectory) return;
  if (!(await confirmLeaveEditing())) return;

  rootDirectory = null;
  selectedFolder = null;
  expandedPaths = new Set();
  showSource = false;
  leaveSourceEditing();
  commentsStore.clear();
  hidePopover();

  resetPreview('未打开目录', '请通过「文件 → 打开目录」选择根目录');
  updateEditControls();
  await refreshTree();
  updateDirectoryStatus();
  reportViewContext();
  showToast('已关闭目录');
}

function updateDirectoryStatus() {
  if (rootDirectory) {
    directoryStatusEl.textContent = rootDirectory;
    directoryStatusEl.title = rootDirectory;
    directoryStatusEl.classList.add('open');
  } else {
    directoryStatusEl.textContent = '未打开目录';
    directoryStatusEl.title = '';
    directoryStatusEl.classList.remove('open');
  }

  const closeItem = document.querySelector(
    '[data-action="close-directory"]'
  );
  if (closeItem) {
    closeItem.disabled = !rootDirectory;
    closeItem.classList.toggle('disabled', !rootDirectory);
  }
}

async function initDirectory() {
  if (!window.sunset) return;

  let result;
  if (rootDirectory) {
    try {
      result = await window.sunset.initializeFolders(
        rootDirectory,
        initialFolders
      );
    } catch (error) {
      result = {
        dir: rootDirectory,
        error: errorText(error),
        created: [],
        existed: [],
      };
    }
  } else {
    result = await window.sunset.initDirectory(initialFolders);
  }

  if (!result) return;

  rootDirectory = result.dir;
  selectedFolder = null;
  expandedPaths = new Set();

  if (result.error) {
    showToast(`初始化失败：${result.error}`);
  } else {
    showToast(
      `已初始化目录：新建 ${result.created.length} 个文件夹，已存在 ${result.existed.length} 个`
    );
  }

  await refreshTree();
  resetPreview('请选择左侧文件夹');
  updateDirectoryStatus();
  reportViewContext();
}

async function iterateDocument() {
  const canIterate =
    currentCapabilities?.state?.canIterate ??
    (currentDocStatus === 'baseline' || currentDocStatus === 'review');
  if (!canIterate) {
    showToast('当前状态不可迭代');
    return;
  }

  if (!rootDirectory) {
    showToast('请先通过「文件 → 打开目录」选择根目录');
    return;
  }
  if (!selectedFolder) {
    showToast('请先选择要迭代的文件夹');
    return;
  }

  try {
    const result = await window.sunset.iterateFolder(
      rootDirectory,
      selectedFolder.path
    );

    showToast(
      `已迭代 ${result.fileName}（v${result.sourceVersion} → v${result.version}）`
    );

    const scan = await window.sunset.scanFolder(
      rootDirectory,
      selectedFolder.path
    );
    const versions = scan.versions || [];
    documentVersions = versions;
    renderSnapshotOptions(versions);

    const version = versions.find(
      (item) => item.version === result.version
    );
    if (version) {
      snapshotSelect.value = version.version;
      await loadSnapshot(version);
    }
  } catch (error) {
    showToast(`迭代失败：${errorText(error)}`);
  }
}

menubarEl.addEventListener('click', (event) => {
  const item = event.target.closest('.menu-item');
  if (!item) return;

  if (item.dataset.submenu) {
    event.stopPropagation();
    item.closest('.submenu-parent')?.classList.toggle('open');
    return;
  }

  if (item.dataset.theme) {
    window.SunsetTheme.applyTheme(item.dataset.theme);
  } else if (item.dataset.render) {
    toggleRenderSetting(item.dataset.render);
  } else if (item.dataset.action === 'open-directory') {
    openDirectory();
  } else if (item.dataset.action === 'init-directory') {
    initDirectory();
  } else if (item.dataset.action === 'close-directory') {
    closeDirectory();
  } else if (item.dataset.action === 'new-file') {
    showNewFileDialog();
  } else if (item.dataset.action === 'iterate') {
    iterateDocument();
  } else if (item.dataset.action === 'find') {
    openSearch();
  } else if (item.dataset.action === 'replace') {
    openSearch({ replace: true });
  } else if (item.dataset.action === 'mcp-settings') {
    showMcpSettings();
  } else if (item.dataset.action === 'about') {
    openAbout();
  } else if (item.dataset.action === 'quit') {
    requestAppClose();
  }

  closeMenus();
});

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return;
  const modal = window.SunsetDialogs.top();
  if (modal) {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (modal === unsavedModalEl) closeUnsavedDialog('cancel');
      else if (modal === confirmModalEl) finishDeleteConfirm(false);
      else if (modal === newFileModalEl) hideNewFileDialog();
      else if (modal === mcpModalEl) hideMcpModal();
      else if (modal === aboutModalEl) hideAboutModal();
      else window.SunsetRecords.closeDialog();
    }
    return;
  }
  const withModifier = event.ctrlKey || event.metaKey;

  if (withModifier && !event.altKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    openSearch();
    return;
  }
  if (withModifier && !event.altKey && event.key.toLowerCase() === 'h') {
    event.preventDefault();
    openSearch({ replace: true });
    return;
  }
  if (event.key === 'F3') {
    event.preventDefault();
    stepSearch(event.shiftKey ? -1 : 1);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    openDirectory();
  }
  if (event.key === 'Escape') {
    if (searchOpen) {
      event.preventDefault();
      closeSearch();
      return;
    }
    closeMenus();
    window.SunsetRecords.hideMenu();
  }
});

// Ctrl + 滚轮缩放：整个窗口跟着 Chromium 的页面缩放走，
// 这样正文、行号、侧栏比例一致，不用给每处字号再维护一套倍率。
const ZOOM_WHEEL_INTERVAL_MS = 90;
let lastZoomWheelAt = 0;

function applyZoom(level) {
  if (window.sunset && window.sunset.windowControls) {
    window.sunset.windowControls.setZoom(level);
  }
}

document.addEventListener(
  'wheel',
  (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    // 拦住默认的滚动 / 页面缩放
    event.preventDefault();
    if (event.deltaY === 0) return;

    // 触控板一次捏合会连发很多事件，节流成「一档一档」
    const now = Date.now();
    if (now - lastZoomWheelAt < ZOOM_WHEEL_INTERVAL_MS) return;
    lastZoomWheelAt = now;

    applyZoom(window.SunsetZoom.stepLevel(event.deltaY < 0 ? 1 : -1));
  },
  { passive: false }
);

newFileCancelEl.addEventListener('click', hideNewFileDialog);
newFileSubmitEl.addEventListener('click', submitNewFile);

newFileInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitNewFile();
  }
});

newFileModalEl.addEventListener('pointerdown', (event) => {
  if (event.target === newFileModalEl) hideNewFileDialog();
});

mcpCancelEl.addEventListener('click', hideMcpModal);
mcpSaveEl.addEventListener('click', saveMcpSettings);
mcpEnabledEl.addEventListener('change', updateMcpEnabledText);
mcpPortEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    saveMcpSettings();
  }
});
mcpModalEl.addEventListener('pointerdown', (event) => {
  if (event.target === mcpModalEl) hideMcpModal();
});

aboutCloseEl.addEventListener('click', hideAboutModal);
aboutModalEl.addEventListener('pointerdown', (event) => {
  if (event.target === aboutModalEl) hideAboutModal();
});

if (window.sunset && window.sunset.windowControls) {
  const controls = window.sunset.windowControls;

  const setMaximized = (maximized) => {
    winMaxEl.classList.toggle('maximized', Boolean(maximized));
    winMaxEl.setAttribute('aria-label', maximized ? '还原' : '最大化');
  };

  winMinEl.addEventListener('click', () => controls.minimize());
  winMaxEl.addEventListener('click', async () => {
    setMaximized(await controls.toggleMaximize());
  });
  winCloseEl.addEventListener('click', () => requestAppClose());

  controls.onMaximizedChange(setMaximized);
  if (controls.onCloseRequested) {
    controls.onCloseRequested(() => requestAppClose());
  }
}

async function restoreViewContext(context) {
  if (!context || typeof context.rootDir !== 'string') return false;

  rootDirectory = context.rootDir;
  selectedFolder = null;
  currentSnapshot = null;
  currentSource = '';
  expandedPaths = new Set();

  await refreshTree();
  resetPreview('请选择左侧文件夹');

  if (!context.folderPath) {
    reportViewContext();
    return true;
  }

  const node = findNodeByPath(folderNodes, context.folderPath);
  if (!node) {
    reportViewContext();
    return true;
  }

  expandPathTo(folderNodes, node.path);
  await selectFolderNode(node);

  if (context.version) {
    try {
      const scan = await window.sunset.scanFolder(rootDirectory, node.path);
      const version = (scan.versions || []).find(
        (item) => item.version === context.version
      );
      if (version) {
        snapshotSelect.value = version.version;
        await loadSnapshot(version);
      }
    } catch {
      // ignore restore errors
    }
  }

  return true;
}

async function bootstrap() {
  let restored = false;

  if (window.sunset && typeof window.sunset.getInitialFolders === 'function') {
    try {
      initialFolders = await window.sunset.getInitialFolders();
    } catch (error) {
      showToast(`读取初始化目录失败：${errorText(error)}`);
    }
  }

  if (window.sunset) {
    try {
      const lastContext = await window.sunset.getLastViewContext();
      if (lastContext) {
        restored = await restoreViewContext(lastContext);
      }
    } catch {
      // ignore restore errors
    }

    if (!restored) {
      try {
        const launchDirectory = await window.sunset.getLaunchDirectory();
        if (launchDirectory) {
          rootDirectory = launchDirectory;
          await refreshTree();
          resetPreview('请选择左侧文件夹');
          reportViewContext();
          restored = true;
        }
      } catch {
        // ignore launch directory errors
      }
    }
  }

  if (!restored) {
    renderTree();
    resetPreview('尚未打开目录');
  }

  updateDirectoryStatus();
}

if (window.sunset && typeof window.sunset.onConfirmDelete === 'function') {
  window.sunset.onConfirmDelete((request) => {
    handleDeleteConfirmRequest(request);
  });
}

if (window.sunset && typeof window.sunset.onWorkspaceChanged === 'function') {
  window.sunset.onWorkspaceChanged((payload) => {
    handleWorkspaceChanged(payload);
  });
}

if (window.SunsetRecords) {
  window.SunsetRecords.init({
    getRootDirectory: () => rootDirectory,
    getSelectedFolder: () => selectedFolder,
    getCurrentSnapshot: () => currentSnapshot,
    loadFolder,
    selectFolderNode,
    showNewFileDialog,
    showToast,
    errorText,
  });
}

document.addEventListener('sunset-theme-changed', () => {
  if (editingSource || !currentSnapshot) return;
  renderMarkdown();
});

window.SunsetTheme.applyTheme(window.SunsetTheme.loadTheme() || 'dark');
applyZoom(window.SunsetZoom.currentLevel());
bootstrap();
