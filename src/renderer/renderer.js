'use strict';

/* Sunset 渲染进程：菜单栏、目录树/大纲、Markdown 预览、快照、评论、查找替换与设置 */

// ---------- DOM ----------

const $ = (id) => document.getElementById(id);

const menubarEl = $('menubar');
const directoryStatusEl = $('directory-status');
const winMinEl = $('win-min');
const winMaxEl = $('win-max');
const winCloseEl = $('win-close');
const sidebarEl = document.querySelector('.sidebar');
const sidebarTabs = Array.from(document.querySelectorAll('.sidebar-tab'));
const folderTreeEl = $('folder-tree');
const outlineEl = $('outline');
const splitterEl = $('splitter');
const commentSplitterEl = $('comment-splitter');
const commentPaneEl = document.querySelector('.comment-pane');
const docScrollEl = $('doc-scroll');
const markdownEl = $('markdown');

const snapshotLabelEl = $('snapshot-label');
const snapshotSelectEl = $('snapshot-select');
const sourceDirtyEl = $('source-dirty');
const docStatusEl = $('doc-status');
const iterateButtonEl = $('iterate-button');
const sourceToggleEl = $('source-toggle');

const searchPanelEl = $('search-panel');
const searchTypeToggleEl = $('search-type-toggle');
const searchInputEl = $('search-input');
const searchRegexEl = $('search-regex');
const searchCaseEl = $('search-case');
const searchWordEl = $('search-word');
const searchPrevEl = $('search-prev');
const searchNextEl = $('search-next');
const searchStatusEl = $('search-status');
const searchCloseEl = $('search-close');
const searchReplaceRowEl = $('search-replace-row');
const searchReplaceLabelEl = $('search-replace-label');
const searchReplaceInputEl = $('search-replace-input');
const searchReplaceAllEl = $('search-replace-all');
const searchReplaceEl = $('search-replace');

const commentCountEl = $('comment-count');
const commentListEl = $('comment-list');

const newFileModalEl = $('new-file-modal');
const newFileTitleEl = $('new-file-title');
const newFileHintEl = $('new-file-hint');
const newFileLabelEl = $('new-file-label');
const newFileInputEl = $('new-file-input');
const newFileErrorEl = $('new-file-error');
const newFileCancelEl = $('new-file-cancel');
const newFileSubmitEl = $('new-file-submit');

const mcpModalEl = $('mcp-modal');
const mcpStatusEl = $('mcp-status');
const mcpIpEl = $('mcp-ip');
const mcpPortEl = $('mcp-port');
const mcpEnabledEl = $('mcp-enabled');
const mcpEnabledTextEl = $('mcp-enabled-text');
const mcpErrorEl = $('mcp-error');
const mcpCancelEl = $('mcp-cancel');
const mcpSaveEl = $('mcp-save');

const confirmModalEl = $('confirm-modal');
const confirmTitleEl = $('confirm-title');
const confirmMessageEl = $('confirm-message');
const confirmDetailEl = $('confirm-detail');
const confirmCancelEl = $('confirm-cancel');
const confirmOkEl = $('confirm-ok');

const unsavedModalEl = $('unsaved-modal');
const unsavedMessageEl = $('unsaved-message');
const unsavedDetailEl = $('unsaved-detail');
const unsavedCancelEl = $('unsaved-cancel');
const unsavedDiscardEl = $('unsaved-discard');
const unsavedSaveEl = $('unsaved-save');

const aboutModalEl = $('about-modal');
const aboutOsEl = $('about-os');
const aboutVersionEl = $('about-version');
const aboutCloseEl = $('about-close');

const toastEl = $('toast');
const popoverEl = $('comment-popover');
const popoverMetaEl = $('popover-meta');
const commentInputEl = $('comment-input');
const commentCancelEl = $('comment-cancel');
const commentSubmitEl = $('comment-submit');

const treeContextMenuEl = $('tree-context-menu');
const recordModalEl = $('record-modal');

// ---------- 常量 ----------

const RENDER_STORAGE = 'sunset-render-settings';
const STATUS_TEXT = { editable: '编辑', review: '评审', baseline: '基线', stale: '已陈旧' };
const STATUS_RANK = { editable: 1, review: 2, baseline: 3 };
const SEARCH_MAX_MATCHES = 3000;

// ---------- 模块级状态 ----------

let rootDirectory = '';
let initialFolders = [];
let folderNodes = [];
let expandedPaths = new Set();
let treeInitialized = false;
let selectedFolder = null;

let currentSnapshot = null;
let currentDocStatus = '';
let currentCapabilities = null;
let documentVersions = [];

let currentSource = '';
let editingSource = false;
let showSource = false;
let currentOutline = [];

let folderLoadToken = 0;
let snapshotLoadToken = 0;
let renderToken = 0;
let capabilitiesLoadToken = 0;
let statusLoadToken = 0;

let confirmQueue = [];
let pendingConfirmId = null;

let commentsStore = new Map();
let commentSaveSeq = 0;

let searchRegex = null;
let searchMatches = [];
let searchIndex = -1;
let searchTimer = null;

let popoverState = null;
let unsavedResolver = null;

let pendingNewFile = null;
let newFileResolver = null;

let renderSettings = { breaks: false, wrapCode: false };
let appInfo = null;
let toastTimer = null;
let wheelAt = 0;
let mathJaxPromise = null;
let savingMcp = false;

// ---------- 基础工具 ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function basename(target) {
  const text = String(target || '').replace(/[\\/]+$/, '');
  const index = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  return index >= 0 ? text.slice(index + 1) : text;
}

function stripPrefix(name) {
  return String(name || '').replace(/^\d+_/, '') || String(name || '');
}

function countNewlines(text) {
  const matches = String(text || '').match(/\n/g);
  return matches ? matches.length : 0;
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function errorText(error) {
  let message = error && error.message ? error.message : String(error || '操作失败');
  message = message.replace(/^Error invoking remote method '[^']*':\s*/, '');
  message = message.replace(/^(Error|TypeError|RangeError):\s*/, '');
  return message;
}

function normalizeDocumentStatus(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.status === 'string') return value.status;
  return '';
}

// ---------- 路径与上下文 ----------

function normalizeSlashes(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/');
}

function trimTrailingSeparator(value) {
  const text = String(value == null ? '' : value);
  if (/^[a-zA-Z]:[\\/]$/.test(text)) return text;
  return text.replace(/[\\/]+$/, '');
}

function joinPath() {
  let result = '';
  for (let i = 0; i < arguments.length; i += 1) {
    const part = arguments[i];
    if (part === undefined || part === null || part === '') continue;
    const text = String(part);
    if (!result) {
      result = trimTrailingSeparator(text);
      continue;
    }
    const sep = result.includes('\\') ? '\\' : '/';
    result = `${trimTrailingSeparator(result)}${sep}${text.replace(/^[\\/]+/, '')}`;
  }
  return result;
}

function pathSegmentsUnderRoot(target) {
  const root = normalizeSlashes(trimTrailingSeparator(rootDirectory)).toLowerCase();
  const text = normalizeSlashes(trimTrailingSeparator(target));
  if (!root || !text) return [];
  const lower = text.toLowerCase();
  if (lower === root) return [];
  if (!lower.startsWith(`${root}/`)) return [];
  return text.slice(root.length + 1).split('/').filter(Boolean);
}

function currentCategoryName() {
  const segments = selectedFolder ? pathSegmentsUnderRoot(selectedFolder.path) : [];
  return segments.length ? stripPrefix(segments[0]) : '';
}

function parseMarkdownFileName(fileName) {
  const name = basename(fileName);
  const match = /^(.+)_v(\d+(?:\.\d+)*)\.md$/i.exec(name);
  if (match) return { base: match[1], version: match[2] };
  const plain = /^(.+)\.md$/i.exec(name);
  if (plain) return { base: plain[1], version: null };
  return { base: name, version: null };
}

function commentStoreKey(filePath) {
  const normalized = normalizeSlashes(trimTrailingSeparator(filePath));
  return /^[a-zA-Z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
}

function getComments() {
  if (!currentSnapshot || !currentSnapshot.filePath) return [];
  return commentsStore.get(commentStoreKey(currentSnapshot.filePath)) || [];
}

function ensureCommentId(comment) {
  if (!comment || typeof comment !== 'object') return comment;
  if (!comment.id) {
    comment.id = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return comment;
}

function currentFolderPath() {
  return selectedFolder && selectedFolder.path ? selectedFolder.path : '';
}

function snapshotFolderPath() {
  if (!currentSnapshot || !currentSnapshot.filePath) return currentFolderPath();
  return String(currentSnapshot.filePath).replace(/[\\/][^\\/]+$/, '');
}

function currentFileName() {
  if (currentSnapshot && currentSnapshot.fileName) return currentSnapshot.fileName;
  if (selectedFolder && selectedFolder.name) return stripPrefix(selectedFolder.name);
  return '当前文档';
}

function isVersionedFileName(fileName) {
  return /_v\d+(?:\.\d+)*\.md$/i.test(String(fileName || ''));
}

function isVersioned() {
  if (currentSnapshot && typeof currentSnapshot.versioned === 'boolean') return currentSnapshot.versioned;
  if (currentCapabilities && typeof currentCapabilities.versioned === 'boolean') {
    return currentCapabilities.versioned;
  }
  return Boolean(currentSnapshot && isVersionedFileName(currentSnapshot.fileName));
}

function isMaxVersion() {
  if (!currentSnapshot || !documentVersions.length) return false;
  return String(documentVersions[0].version) === String(currentSnapshot.version);
}

function resolveCommandFolder() {
  return currentFolderPath() || rootDirectory;
}

function resolveVersionTarget(version) {
  if (!documentVersions.length) return null;
  if (!version) return documentVersions[0];
  return documentVersions.find((item) => String(item.version) === String(version)) || documentVersions[0];
}

function toFolderNode(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const found = findNodeByPath(value);
    if (found) return found;
    return {
      name: basename(value),
      path: value,
      depth: Math.max(0, pathSegmentsUnderRoot(value).length - 1),
      type: '',
      typeId: '',
      children: []
    };
  }
  return value;
}

function reportViewContext() {
  const payload = {
    rootDir: rootDirectory,
    folderPath: selectedFolder && selectedFolder.path ? selectedFolder.path : '',
    filePath: currentSnapshot && currentSnapshot.filePath ? currentSnapshot.filePath : '',
    fileName: currentSnapshot && currentSnapshot.fileName ? currentSnapshot.fileName : '',
    version: currentSnapshot && currentSnapshot.version != null ? currentSnapshot.version : ''
  };
  try {
    if (window.sunset && typeof window.sunset.reportViewContext === 'function') {
      window.sunset.reportViewContext(payload);
    }
  } catch {
    /* 目录上下文上报失败不影响使用 */
  }
}

// ---------- 能力与状态 ----------

function capabilityFlag(caps, name) {
  if (!caps) return false;
  if (caps.capabilities && typeof caps.capabilities[name] === 'boolean') {
    return caps.capabilities[name];
  }
  return typeof caps[name] === 'boolean' ? caps[name] : false;
}

function capabilityState(caps, name) {
  if (!caps || !caps.state) return undefined;
  const value = caps.state[name];
  return typeof value === 'boolean' ? value : undefined;
}

function statusAllowedList(caps) {
  if (!caps || !caps.statuses) return [];
  if (Array.isArray(caps.statuses)) return caps.statuses.slice();
  return Array.isArray(caps.statuses.allowed) ? caps.statuses.allowed.slice() : [];
}

function statusLabelsOf(caps) {
  if (caps && caps.statuses && caps.statuses.labels && typeof caps.statuses.labels === 'object') {
    return caps.statuses.labels;
  }
  return STATUS_TEXT;
}

function statusLabel(status) {
  return STATUS_TEXT[status] || String(status || '');
}

function capabilityStatus(caps) {
  if (caps && caps.statuses && typeof caps.statuses.current === 'string') return caps.statuses.current;
  return currentDocStatus;
}

function commentBlockedMessage() {
  if (!currentSnapshot) return '当前状态不可添加评论';
  if (!capabilityFlag(currentCapabilities, 'comment')) return '当前文档不支持评论';
  if (currentDocStatus === 'stale') return '非最大版本不可添加评论';
  if (currentDocStatus === 'editable') return '编辑状态不可添加评论';
  if (currentDocStatus === 'baseline') return '基线状态不可添加评论';
  return '当前状态不可添加评论';
}

function canAddCommentNow() {
  if (!currentSnapshot) return false;
  if (!capabilityFlag(currentCapabilities, 'comment')) return false;
  const state = capabilityState(currentCapabilities, 'canAddComment');
  if (state !== undefined) return state === true;
  return currentDocStatus === 'review' || (!isVersioned() && currentDocStatus === 'editable');
}

function canModifyCommentNow() {
  if (!currentSnapshot) return false;
  if (!capabilityFlag(currentCapabilities, 'comment')) return false;
  const state = capabilityState(currentCapabilities, 'canModifyComment');
  if (state !== undefined) return state === true;
  return currentDocStatus === 'review' || (!isVersioned() && currentDocStatus === 'editable');
}

function canEditSourceContent() {
  if (!currentSnapshot) return false;
  if (!capabilityFlag(currentCapabilities, 'guiSourceEdit')) return false;
  if (isVersioned() && !isMaxVersion()) return false;
  if (isVersioned() && getComments().length > 0) return false;
  return true;
}

function canIterateNow() {
  if (!currentSnapshot || !isVersioned()) return false;
  if (!capabilityFlag(currentCapabilities, 'iterate')) return false;
  const state = capabilityState(currentCapabilities, 'canIterate');
  if (state === false) return false;
  return isMaxVersion();
}

function canReplaceSource() {
  if (!showSource || !editingSource) return false;
  if (!canEditSourceContent()) return false;
  return Boolean(getSourceEditor());
}

// ---------- 渲染偏好 ----------

function loadRenderSettings() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(RENDER_STORAGE) || 'null');
  } catch {
    saved = null;
  }
  return {
    breaks: Boolean(saved && saved.breaks === true),
    wrapCode: Boolean(saved && saved.wrapCode === true)
  };
}

function saveRenderSettings() {
  try {
    localStorage.setItem(RENDER_STORAGE, JSON.stringify(renderSettings));
  } catch {
    /* ignore */
  }
}

function syncRenderSettingsMenu() {
  document.querySelectorAll('.render-option').forEach((node) => {
    node.classList.toggle('checked', renderSettings[node.dataset.render] === true);
  });
}

function applyRenderSettings(options) {
  const opts = options || {};
  document.body.classList.toggle('render-breaks', renderSettings.breaks === true);
  document.body.classList.toggle('render-wrap-code', renderSettings.wrapCode === true);
  saveRenderSettings();
  syncRenderSettingsMenu();
  if (opts.rerender === true && currentSnapshot && !showSource) {
    const top = docScrollEl.scrollTop;
    renderMarkdown()
      .then(() => {
        docScrollEl.scrollTop = top;
      })
      .catch(() => {});
  }
}

function toggleRenderSetting(key) {
  if (key !== 'breaks' && key !== 'wrapCode') return;
  renderSettings[key] = !renderSettings[key];
  applyRenderSettings({ rerender: true });
}

// ---------- 缩放 ----------

function applyZoom(level) {
  const next = window.SunsetZoom.setLevel(level);
  try {
    window.sunset.windowControls.setZoom(next);
  } catch {
    /* ignore */
  }
  return next;
}

// ---------- Markdown 渲染 ----------

function cssVar(name, fallback) {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name);
    return value && value.trim() ? value.trim() : fallback;
  } catch {
    return fallback;
  }
}

function isMermaidToken(token) {
  return Boolean(token && token.type === 'code' && /^mermaid$/i.test(String(token.lang || '').trim()));
}

function buildMermaidConfig() {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default';
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme,
    fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif',
    themeVariables: {
      background: cssVar('--bg', '#181818'),
      primaryColor: cssVar('--bg-elevated', '#262626'),
      primaryTextColor: cssVar('--text', '#e6e6e6'),
      lineColor: cssVar('--border-strong', '#404040')
    }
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

function showMermaidError(holder, code, error) {
  holder.textContent = '';
  holder.classList.add('mermaid-error');
  holder.classList.add('tex2jax_ignore');
  holder.appendChild(el('span', 'mermaid-error-text', `Mermaid 渲染失败：${errorText(error)}`));
  const pre = el('pre');
  const codeNode = el('code', 'language-mermaid', code || '');
  pre.appendChild(codeNode);
  holder.appendChild(pre);
}

async function renderMermaidBlocks(blocks, renderId) {
  if (!blocks || !blocks.length) return;
  const holders = [];
  for (const block of blocks) {
    if (!block) continue;
    const code = block.querySelector('code.language-mermaid, code.lang-mermaid');
    if (!code) continue;
    const pre = code.closest('pre') || code;
    const holder = el('div', 'mermaid-block tex2jax_ignore');
    holder.dataset.code = code.textContent || '';
    holder.textContent = '正在渲染图表…';
    pre.replaceWith(holder);
    holders.push(holder);
  }
  if (!holders.length) return;
  if (!window.mermaid) {
    holders.forEach((holder) => showMermaidError(holder, holder.dataset.code || '', '未加载 Mermaid'));
    return;
  }
  configureMermaid();
  for (const holder of holders) {
    if (renderId !== renderToken) return;
    const code = holder.dataset.code || '';
    holder.classList.remove('mermaid-error');
    holder.textContent = code;
    try {
      await window.mermaid.run({ nodes: [holder] });
    } catch (error) {
      if (renderId !== renderToken) return;
      showMermaidError(holder, code, error);
    }
  }
}

function waitForMathJax() {
  if (mathJaxPromise) return mathJaxPromise;
  mathJaxPromise = new Promise((resolve) => {
    let attempts = 0;
    const poll = () => {
      const mathJax = window.MathJax;
      if (mathJax && mathJax.startup && mathJax.startup.promise) {
        mathJax.startup.promise.then(() => resolve()).catch(() => resolve());
        return;
      }
      attempts += 1;
      if (attempts >= 40) {
        resolve();
        return;
      }
      setTimeout(poll, 400);
    };
    poll();
  });
  return mathJaxPromise;
}

async function typesetMath(renderId) {
  await waitForMathJax();
  if (renderId !== undefined && renderId !== renderToken) return;
  const mathJax = window.MathJax;
  if (!mathJax || typeof mathJax.typesetPromise !== 'function') return;
  try {
    if (typeof mathJax.typesetClear === 'function') mathJax.typesetClear([markdownEl]);
    await mathJax.typesetPromise([markdownEl]);
  } catch {
    /* 数学公式渲染失败不阻断文档 */
  }
}

function createMarkdownBlock(line, token, endLine) {
  const block = el('div', 'md-block');
  block.dataset.line = String(line);
  block.dataset.lineEnd = String(endLine);
  const number = el('span', 'line-number', String(line));
  const body = el('div', 'md-block-body');
  let html = '';
  try {
    html = marked.parser([token], { gfm: true, breaks: renderSettings.breaks === true });
  } catch {
    html = '';
  }
  if (html && String(html).trim()) {
    body.innerHTML = DOMPurify.sanitize(html);
    for (const table of body.querySelectorAll('table')) {
      const headers = table.tHead?.rows[0]?.cells;
      if (headers?.length === 2 && headers[0].textContent.trim() === '字段' &&
          headers[1].textContent.trim() === '内容') {
        table.classList.add('field-table');
      }
      const scroll = el('div', 'table-scroll');
      table.replaceWith(scroll);
      scroll.appendChild(table);
    }
  } else {
    const pre = el('pre');
    pre.textContent = String((token && token.raw) || '');
    body.appendChild(pre);
  }
  if (isMermaidToken(token)) block.classList.add('tex2jax_ignore');
  block.append(number, body);
  return block;
}

function renderSource() {
  markdownEl.className = 'markdown is-editing';
  markdownEl.innerHTML = '';
  const wrap = el('div', 'source-readonly');
  const lines = String(currentSource || '').replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((text, index) => {
    const line = index + 1;
    const row = el('div', 'md-block source-line-row');
    row.dataset.line = String(line);
    row.dataset.lineEnd = String(line);
    row.append(el('span', 'line-number', String(line)));
    row.appendChild(el('div', 'md-block-body source-line', text));
    wrap.appendChild(row);
  });
  markdownEl.appendChild(wrap);
}

function renderSourceGutter(textarea, gutter) {
  const count = String(textarea.value || '').split('\n').length;
  const fragment = document.createDocumentFragment();
  for (let i = 1; i <= count; i += 1) {
    fragment.appendChild(el('div', '', String(i)));
  }
  gutter.innerHTML = '';
  gutter.appendChild(fragment);
}

function getSourceEditor() {
  return markdownEl.querySelector('textarea.source-editor');
}

function renderSourceEditor() {
  const wrap = el('div', 'source-editor-wrap');
  const gutter = el('div', 'source-editor-gutter');
  const textarea = el('textarea', 'source-editor');
  textarea.wrap = 'off';
  textarea.spellcheck = false;
  textarea.value = currentSource;
  wrap.append(gutter, textarea);
  markdownEl.appendChild(wrap);
  renderSourceGutter(textarea, gutter);

  textarea.addEventListener('input', () => {
    updateSourceDirty();
    renderSourceGutter(textarea, gutter);
    gutter.scrollTop = textarea.scrollTop;
  });
  textarea.addEventListener('scroll', () => {
    gutter.scrollTop = textarea.scrollTop;
  });
  textarea.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      saveSourceEditing().catch(() => {});
      return;
    }
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, '\t')) {
      updateSourceDirty();
      renderSourceGutter(textarea, gutter);
      gutter.scrollTop = textarea.scrollTop;
      return;
    }
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    textarea.setRangeText('\t', start, end, 'end');
    updateSourceDirty();
    renderSourceGutter(textarea, gutter);
    gutter.scrollTop = textarea.scrollTop;
  });
  return textarea;
}

function enterSourceEditing() {
  editingSource = true;
  markdownEl.className = 'markdown is-editing';
  markdownEl.innerHTML = '';
  const textarea = renderSourceEditor();
  updateSourceDirty();
  setTimeout(() => {
    if (document.contains(textarea)) textarea.focus();
  }, 0);
}

function shouldEnterSourceEditing() {
  return showSource && editingSource && canEditSourceContent();
}

function updateSourceDirty() {
  const dirty = editingSource && isSourceDirty();
  sourceDirtyEl.hidden = !dirty;
  sourceDirtyEl.title = dirty ? '有未保存的修改（Ctrl+S 保存）' : '';
}

function isSourceDirty() {
  const textarea = getSourceEditor();
  if (!textarea) return false;
  return textarea.value !== currentSource;
}

function leaveSourceEditing(options) {
  const opts = options || {};
  editingSource = false;
  if (opts.keepSource === false) showSource = false;
  updateSourceDirty();
  if (opts.silent !== true) renderMarkdown().catch(() => {});
}

function updateEditControls() {
  const hasSnapshot = Boolean(currentSnapshot);
  sourceToggleEl.hidden = !hasSnapshot;
  sourceToggleEl.disabled = !hasSnapshot;
  sourceToggleEl.classList.toggle('active', showSource);
  sourceToggleEl.textContent = showSource ? '预览' : '源码';
  updateSourceDirty();

  if (!hasSnapshot) {
    iterateButtonEl.hidden = true;
    iterateButtonEl.disabled = true;
    iterateButtonEl.classList.add('disabled');
    docStatusEl.hidden = true;
    docStatusEl.innerHTML = '';
    docStatusEl.disabled = true;
  } else {
    const versioned = isVersioned();
    iterateButtonEl.hidden = !versioned;
    const canIterate = canIterateNow();
    iterateButtonEl.disabled = !canIterate;
    iterateButtonEl.classList.toggle('disabled', !canIterate);
  }
  updateSearchReplaceAvailability();
}

function finishContentRender() {
  updateEditControls();
  applyCommentMarkers();
  if (!outlineEl.hidden) renderOutline();
  refreshSearchIfOpen();
}

async function renderMarkdown() {
  const renderId = ++renderToken;
  markdownEl.className = [
    'markdown',
    showSource ? 'is-editing' : '',
    renderSettings.wrapCode ? 'wrap-code' : ''
  ].filter(Boolean).join(' ');
  markdownEl.innerHTML = '';

  if (!currentSnapshot) {
    updateEditControls();
    return;
  }

  if (showSource) {
    if (shouldEnterSourceEditing()) enterSourceEditing();
    else renderSource();
    updateSourceDirty();
    finishContentRender();
    return;
  }

  let tokens = null;
  try {
    tokens = marked.lexer(currentSource, { gfm: true, breaks: renderSettings.breaks === true });
  } catch {
    tokens = null;
  }

  const mermaidBlocks = [];
  if (!tokens) {
    const block = el('div', 'md-block');
    block.dataset.line = '1';
    block.dataset.lineEnd = '1';
    block.append(el('span', 'line-number', '1'));
    const body = el('div', 'md-block-body');
    body.appendChild(el('pre', '', currentSource));
    block.appendChild(body);
    markdownEl.appendChild(block);
  } else {
    let line = 1;
    const fragment = document.createDocumentFragment();
    for (const token of tokens) {
      const raw = token.raw || '';
      if (token.type === 'space') {
        line += countNewlines(raw);
        continue;
      }
      const start = line;
      const end = start + countNewlines(raw.replace(/\n+$/, ''));
      const block = createMarkdownBlock(start, token, end);
      fragment.appendChild(block);
      if (isMermaidToken(token)) mermaidBlocks.push(block);
      line += countNewlines(raw);
    }
    markdownEl.appendChild(fragment);
  }

  markdownEl.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', (event) => event.preventDefault());
    link.setAttribute('rel', 'noreferrer');
  });

  await renderMermaidBlocks(mermaidBlocks, renderId);
  await typesetMath(renderId);
  if (renderId !== renderToken) return;
  finishContentRender();
}

// ---------- 大纲 ----------

function plainInline(text) {
  try {
    const box = document.createElement('div');
    box.innerHTML = DOMPurify.sanitize(marked.parseInline(String(text || ''), { breaks: false }));
    return String(box.textContent || '').replace(/\s+/g, ' ').trim();
  } catch {
    return String(text || '');
  }
}

function buildOutline(source) {
  let tokens = [];
  try {
    tokens = marked.lexer(String(source || ''), { gfm: true, breaks: false });
  } catch {
    tokens = [];
  }
  const result = [];
  let line = 1;
  for (const token of tokens) {
    const raw = token.raw || '';
    if (token.type === 'heading') {
      result.push({
        level: Number(token.depth) || 1,
        text: plainInline(token.text || raw),
        line
      });
    }
    line += countNewlines(raw);
  }
  return result;
}

function renderOutline() {
  outlineEl.innerHTML = '';
  if (!currentSnapshot) {
    outlineEl.appendChild(el('div', 'outline-empty', '暂无大纲'));
    return;
  }
  if (!currentOutline.length) currentOutline = buildOutline(currentSource);
  if (!currentOutline.length) {
    outlineEl.appendChild(el('div', 'outline-empty', '暂无大纲'));
    return;
  }
  const minLevel = currentOutline.reduce((min, item) => Math.min(min, item.level), 6);
  currentOutline.forEach((item) => {
    const button = el('button', 'outline-item', item.text || '（无标题）');
    button.type = 'button';
    button.style.setProperty('--outline-level', String(Math.max(0, item.level - minLevel)));
    button.addEventListener('click', () => focusLine(item.line));
    outlineEl.appendChild(button);
  });
}

function setSidebarView(view) {
  sidebarTabs.forEach((tab) => {
    const active = tab.dataset.view === view;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  folderTreeEl.hidden = view !== 'files';
  outlineEl.hidden = view !== 'outline';
  if (view === 'outline') {
    currentOutline = buildOutline(currentSource);
    renderOutline();
  }
}

// ---------- 目录树 ----------

function extractFolderArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.tree)) return payload.tree;
  if (Array.isArray(payload.folders)) return payload.folders;
  if (Array.isArray(payload.nodes)) return payload.nodes;
  if (Array.isArray(payload.children)) return payload.children;
  return [];
}

function normalizeFolderNodes(payload) {
  const raw = extractFolderArray(payload);
  const records = [];
  const seen = new Set();

  const collect = (node, depth, parentPath) => {
    if (!node) return;
    const source = typeof node === 'string' ? { name: node } : node;
    const name = String(source.name || basename(source.path) || '');
    if (!name) return;
    const path = String(source.path || joinPath(parentPath || rootDirectory, name));
    const key = normalizeSlashes(path).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const record = {
      name,
      path,
      depth: Number.isFinite(Number(source.depth)) ? Number(source.depth) : depth,
      type: source.type || source.kind || '',
      typeId: source.typeId || '',
      children: []
    };
    records.push(record);
    if (Array.isArray(source.children)) {
      source.children.forEach((child) => collect(child, record.depth + 1, path));
    }
  };

  raw.forEach((node) => {
    const depth = node && Number.isFinite(Number(node.depth)) ? Number(node.depth) : 0;
    collect(node, depth, rootDirectory);
  });

  for (const record of records) {
    const segments = pathSegmentsUnderRoot(record.path);
    record.depth = Math.max(0, segments.length - 1);
    if (record.depth > 0) {
      const parentPath = joinPath(rootDirectory, ...segments.slice(0, -1));
      const parentKey = normalizeSlashes(parentPath).toLowerCase();
      const parent = records.find((item) => normalizeSlashes(item.path).toLowerCase() === parentKey);
      if (parent && !parent.children.includes(record)) parent.children.push(record);
    }
  }
  return records;
}

function createFolderIcon() {
  const span = el('span', 'tree-icon');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M1.5 3.5h4l1.2 1.4h7.8v8.1H1.5z');
  svg.appendChild(path);
  span.appendChild(svg);
  return span;
}

function isExpandedPath(path) {
  return expandedPaths.has(path);
}

function toggleExpandedPath(path) {
  if (expandedPaths.has(path)) expandedPaths.delete(path);
  else expandedPaths.add(path);
  renderTree();
}

function buildTreeNodes(nodes) {
  const fragment = document.createDocumentFragment();
  for (const node of nodes || []) {
    const depth = Number(node.depth) || 0;
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const expanded = expandedPaths.has(node.path);
    const row = el('button', `tree-row${depth === 0 ? ' category' : ''}`);
    row.type = 'button';
    row.dataset.path = node.path;
    row.title = node.path;
    row.style.setProperty('--tree-level', String(depth));
    if (selectedFolder && normalizeSlashes(selectedFolder.path).toLowerCase() === normalizeSlashes(node.path).toLowerCase()) {
      row.classList.add('active');
    }

    const caret = el('span', `tree-caret${hasChildren ? (expanded ? ' open' : '') : ' leaf'}`);
    if (hasChildren) {
      caret.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleExpandedPath(node.path);
      });
    }
    const label = el('span', 'tree-label', stripPrefix(node.name));
    row.append(caret, createFolderIcon(), label);
    row.addEventListener('click', () => onFolderClick(node));
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (!window.SunsetRecords || typeof window.SunsetRecords.showContextMenu !== 'function') return;
      Promise.resolve(window.SunsetRecords.showContextMenu(node, event, { depth: depth + 1 }))
        .catch((error) => showToast(errorText(error)));
    });

    fragment.appendChild(row);
    if (hasChildren && expanded) {
      const children = el('div', 'tree-children');
      children.appendChild(buildTreeNodes(node.children));
      fragment.appendChild(children);
    }
  }
  return fragment;
}

function renderTree() {
  folderTreeEl.innerHTML = '';
  if (!rootDirectory) {
    folderTreeEl.appendChild(el('div', 'tree-empty', '未打开目录'));
    return;
  }
  if (!folderNodes.length) {
    folderTreeEl.appendChild(el('div', 'tree-empty', '文件列表为空'));
    return;
  }
  const roots = folderNodes.filter((node) => node.depth === 0);
  folderTreeEl.appendChild(buildTreeNodes(roots));
}

function findNodeByPath(path) {
  const key = normalizeSlashes(trimTrailingSeparator(path)).toLowerCase();
  if (!key) return null;
  return folderNodes.find((node) => normalizeSlashes(node.path).toLowerCase() === key) || null;
}

function expandPathTo(path) {
  const segments = pathSegmentsUnderRoot(path);
  if (!segments.length) return;
  let current = rootDirectory;
  for (const segment of segments) {
    current = joinPath(current, segment);
    expandedPaths.add(current);
  }
  renderTree();
}

async function refreshTree(options) {
  const opts = options || {};
  if (!rootDirectory) {
    folderNodes = [];
    renderTree();
    return false;
  }
  try {
    const payload = await window.sunset.listFolders(rootDirectory);
    folderNodes = normalizeFolderNodes(payload);
    if (!treeInitialized) {
      treeInitialized = true;
      folderNodes.filter((node) => node.depth === 0).forEach((node) => expandedPaths.add(node.path));
    }
    if (selectedFolder) {
      const next = findNodeByPath(selectedFolder.path);
      if (next) selectedFolder = next;
    }
    renderTree();
    updateWriteAvailability();
    return true;
  } catch (error) {
    folderNodes = [];
    renderTree();
    if (opts.silent !== true) showToast(errorText(error));
    return false;
  }
}

// ---------- 快照与文档加载 ----------

function renderSnapshotOptions() {
  const versioned = isVersioned() || documentVersions.some((item) => isVersionedFileName(item.fileName));
  snapshotLabelEl.hidden = !versioned || !documentVersions.length;
  snapshotSelectEl.hidden = !versioned || !documentVersions.length;
  snapshotSelectEl.innerHTML = '';
  if (!versioned || !documentVersions.length) {
    snapshotSelectEl.disabled = true;
    return;
  }
  for (const item of documentVersions) {
    const option = el('option', '', `v${item.version}`);
    option.value = String(item.version);
    if (currentSnapshot && String(item.version) === String(currentSnapshot.version)) option.selected = true;
    snapshotSelectEl.appendChild(option);
  }
  snapshotSelectEl.disabled = documentVersions.length <= 1;
}

function renderStatusOptions() {
  docStatusEl.innerHTML = '';
  if (!currentSnapshot || !currentDocStatus) {
    docStatusEl.hidden = true;
    docStatusEl.disabled = true;
    return;
  }
  const versioned = isVersioned();
  const allowed = statusAllowedList(currentCapabilities);
  const labels = statusLabelsOf(currentCapabilities);
  const stale = isVersioned() && !isMaxVersion();
  let choices;
  if (stale) {
    choices = ['stale'];
  } else if (!versioned) {
    choices = [currentDocStatus];
  } else {
    const currentRank = STATUS_RANK[currentDocStatus] || 0;
    choices = allowed.filter((status) => {
      const rank = STATUS_RANK[status];
      return rank && rank >= currentRank;
    });
    if (!choices.length) choices = [currentDocStatus];
    if (!choices.includes(currentDocStatus)) choices.unshift(currentDocStatus);
    choices.sort((a, b) => (STATUS_RANK[a] || 0) - (STATUS_RANK[b] || 0));
  }

  const showStatus = versioned || stale;
  if (!showStatus) {
    docStatusEl.hidden = true;
    docStatusEl.disabled = true;
    return;
  }
  for (const status of choices) {
    const option = el('option', '', labels[status] || statusLabel(status));
    option.value = status;
    if (status === currentDocStatus) option.selected = true;
    docStatusEl.appendChild(option);
  }
  const stateCanSet = capabilityState(currentCapabilities, 'canSetStatus');
  const canSet = stateCanSet === undefined ? choices.length > 1 : stateCanSet === true;
  docStatusEl.disabled = stale || choices.length <= 1 || !canSet;
  docStatusEl.hidden = false;
}

function updateStatusSelect() {
  if (!currentSnapshot) {
    docStatusEl.hidden = true;
    docStatusEl.disabled = true;
    docStatusEl.innerHTML = '';
    return;
  }
  if (isVersioned() && !isMaxVersion() && currentDocStatus !== 'stale') {
    const wasDirty = editingSource && isSourceDirty();
    currentDocStatus = 'stale';
    if (editingSource) {
      leaveSourceEditing({ keepSource: true, silent: false });
      if (wasDirty) showToast('已切换到旧版本，未保存的源码修改已丢弃');
    }
  }
  renderStatusOptions();
}

async function refreshVersionStatus() {
  if (!currentSnapshot) {
    currentDocStatus = '';
    updateStatusSelect();
    return;
  }
  const token = ++statusLoadToken;
  let status = '';
  if (isVersioned() && !isMaxVersion()) {
    status = 'stale';
  } else {
    try {
      const result = await window.sunset.getDocumentState(rootDirectory, currentSnapshot.filePath);
      status = normalizeDocumentStatus(result);
    } catch {
      status = '';
    }
    if (!status) status = currentSnapshot.status || '';
    if (!status) status = isVersioned() ? 'baseline' : 'editable';
  }
  if (token !== statusLoadToken) return;
  currentDocStatus = status;
  await refreshCapabilities(currentFolderPath(), status);
  updateStatusSelect();
  updateEditControls();
}

async function refreshCapabilities(folderPath, status) {
  if (!rootDirectory || !folderPath) {
    currentCapabilities = null;
    applyCapabilitiesUi();
    return;
  }
  const token = ++capabilitiesLoadToken;
  const path = folderPath;
  let caps = null;
  try {
    caps = await window.sunset.getCapabilities(rootDirectory, path, status || undefined);
  } catch {
    caps = null;
  }
  if (token !== capabilitiesLoadToken) return;
  if (normalizeSlashes(currentFolderPath()).toLowerCase() !== normalizeSlashes(path).toLowerCase()) return;
  currentCapabilities = caps || null;
  applyCapabilitiesUi();
}

function applyCapabilitiesUi() {
  updateStatusSelect();
  updateEditControls();
  updateWriteAvailability();
  updateCommentPane();
  renderSnapshotOptions();
  if (showSource && editingSource && currentCapabilities && !canEditSourceContent()) {
    leaveSourceEditing({ keepSource: true, silent: false });
  }
}

function updateWriteAvailability() {
  const canCreate = Boolean(
    rootDirectory
    && selectedFolder
    && currentCapabilities
    && capabilityFlag(currentCapabilities, 'createFile')
    && capabilityState(currentCapabilities, 'canCreateDocument') !== false
  );
  const canIterate = canIterateNow();
  setActionDisabled('new-file', !canCreate);
  setActionDisabled('iterate', !canIterate);
  if (iterateButtonEl) {
    iterateButtonEl.disabled = !canIterate;
    iterateButtonEl.classList.toggle('disabled', !canIterate);
  }
}

function setActionDisabled(action, disabled) {
  document.querySelectorAll(`.menu-item[data-action="${action}"]`).forEach((item) => {
    item.disabled = disabled === true;
  });
}

function updateCommentPane() {
  const canComment = Boolean(
    currentSnapshot
    && currentCapabilities
    && capabilityFlag(currentCapabilities, 'comment')
  );
  document.body.classList.toggle('no-comments', !canComment);
  commentSplitterEl.hidden = !canComment;
  commentCountEl.textContent = String(getComments().length);
}

// ---------- 源码编辑 ----------

async function saveSourceEditing() {
  if (!currentSnapshot || !editingSource || !canEditSourceContent()) return false;
  const textarea = getSourceEditor();
  if (!textarea) return false;
  const value = textarea.value;
  const snapshot = currentSnapshot;
  try {
    const saved = await window.sunset.writeMarkdown(rootDirectory, snapshot.filePath, value, snapshot.sourceHash);
    if (currentSnapshot !== snapshot || getSourceEditor() !== textarea) return false;
    snapshot.sourceHash = saved.sourceHash;
    currentSource = value;
    currentSnapshot.content = value;
    currentSnapshot.totalLines = String(value).split('\n').length;
    updateSourceDirty();
    currentOutline = buildOutline(currentSource);
    if (!outlineEl.hidden) renderOutline();
    refreshSearchIfOpen();
    const hasNewEdits = textarea.value !== value;
    showToast(hasNewEdits ? '已保存提交的内容，后续修改尚未保存' : '已保存');
    return !hasNewEdits;
  } catch (error) {
    showToast(`保存失败：${errorText(error)}`);
    return false;
  }
}

function askUnsavedChanges() {
  return new Promise((resolve) => {
    if (unsavedResolver) {
      resolve('busy');
      return;
    }
    unsavedMessageEl.textContent = `「${currentFileName()}」还有未保存的修改。`;
    unsavedDetailEl.textContent = '保存后继续切换，或放弃本次修改。';
    unsavedSaveEl.textContent = '保存并继续';
    unsavedResolver = resolve;
    unsavedModalEl.hidden = false;
    setTimeout(() => unsavedCancelEl.focus(), 0);
  });
}

function closeUnsavedDialog(choice) {
  const resolver = unsavedResolver;
  unsavedResolver = null;
  unsavedModalEl.hidden = true;
  if (resolver) resolver(choice);
}

async function confirmLeaveEditing() {
  if (!editingSource || !isSourceDirty()) return true;
  const choice = await askUnsavedChanges();
  if (choice === 'busy' || choice === 'cancel') return false;
  if (choice === 'save') return await saveSourceEditing();
  return true;
}

async function requestAppClose() {
  if (!(await confirmLeaveEditing())) return;
  try {
    window.sunset.windowControls.close();
  } catch {
    /* ignore */
  }
}

async function toggleSourceView() {
  if (!currentSnapshot) return;
  if (showSource) {
    if (isSourceDirty()) {
      const saved = await saveSourceEditing();
      if (!saved) return;
    }
    editingSource = false;
    showSource = false;
    currentOutline = buildOutline(currentSource);
    await renderMarkdown();
    return;
  }
  showSource = true;
  editingSource = canEditSourceContent();
  currentOutline = buildOutline(currentSource);
  await renderMarkdown();
}

// ---------- 文档树交互 ----------

async function onFolderClick(node) {
  if (!node) return;
  if (node.depth >= 2 && Array.isArray(node.children) && node.children.length) {
    toggleExpandedPath(node.path);
    return;
  }
  try {
    await selectFolderNode(node, { toggle: true });
  } catch (error) {
    showToast(errorText(error));
  }
}

async function selectFolderNode(node, options) {
  const opts = options || {};
  const targetNode = toFolderNode(node);
  if (!targetNode) return false;
  if (opts.skipGuard !== true && !(await confirmLeaveEditing())) return false;
  if (targetNode.depth >= 2 && Array.isArray(targetNode.children) && targetNode.children.length && opts.toggle === true) {
    toggleExpandedPath(targetNode.path);
    return true;
  }
  if (!folderNodes.some((item) => normalizeSlashes(item.path).toLowerCase() === normalizeSlashes(targetNode.path).toLowerCase())) {
    folderNodes.push(targetNode);
  }
  selectedFolder = findNodeByPath(targetNode.path) || targetNode;
  expandedPaths.add(selectedFolder.path);
  expandPathTo(selectedFolder.path);
  renderTree();
  return loadFolder(selectedFolder, opts);
}

async function loadFolder(node, options) {
  const opts = options || {};
  const targetNode = toFolderNode(node);
  const folderLoadId = ++folderLoadToken;
  if (!targetNode) return false;
  selectedFolder = targetNode;
  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  currentOutline = [];
  showSource = false;
  editingSource = false;
  currentDocStatus = '';
  expandedPaths.add(targetNode.path);
  renderTree();
  showPreviewMessage('正在扫描文件夹…');
  await refreshCapabilities(targetNode.path, undefined);
  if (folderLoadId !== folderLoadToken) return false;

  let result = null;
  try {
    result = await window.sunset.scanFolder(rootDirectory, targetNode.path);
  } catch (error) {
    if (folderLoadId !== folderLoadToken) return false;
    const message = errorText(error);
    if (/不存在|ENOENT|not found/i.test(message)) {
      resetPreview('文件夹不存在', '可能已被移动或删除。');
    } else {
      resetPreview('扫描文件夹失败', message);
    }
    return false;
  }
  if (folderLoadId !== folderLoadToken) return false;
  if (!result || result.exists === false) {
    resetPreview('文件夹不存在', '可能已被移动或删除。');
    return false;
  }

  documentVersions = Array.isArray(result.versions) ? result.versions.slice() : [];
  renderSnapshotOptions();

  if (!documentVersions.length) {
    currentSnapshot = null;
    currentSource = '';
    currentDocStatus = '';
    if (Array.isArray(targetNode.children) && targetNode.children.length) {
      resetPreview('请选择子文件夹');
    } else {
      resetPreview('未找到可预览的文件');
    }
    reportViewContext();
    return false;
  }

  const previousVersion = opts.version
    || (currentSnapshot && currentSnapshot.version)
    || null;
  const target = resolveVersionTarget(previousVersion) || documentVersions[0];
  return loadSnapshot(target, opts);
}

async function loadSnapshot(snapshot, options) {
  const opts = options || {};
  const snapshotLoadId = ++snapshotLoadToken;
  if (!snapshot) return false;
  const previousScroll = opts.preserveScroll === false ? null : docScrollEl.scrollTop;
  let data = null;
  try {
    data = await window.sunset.readMarkdown(rootDirectory, snapshot.filePath);
  } catch (error) {
    if (snapshotLoadId !== snapshotLoadToken) return false;
    resetPreview('读取文件失败', errorText(error));
    return false;
  }
  if (snapshotLoadId !== snapshotLoadToken) return false;

  const fileName = (data && data.fileName) || snapshot.fileName || '';
  const versioned = data && typeof data.versioned === 'boolean'
    ? data.versioned
    : (currentCapabilities && typeof currentCapabilities.versioned === 'boolean'
      ? currentCapabilities.versioned
      : isVersionedFileName(fileName));

  currentSnapshot = {
    ...snapshot,
    ...(data || {}),
    filePath: (data && data.filePath) || snapshot.filePath,
    fileName,
    version: data && data.version != null ? data.version : snapshot.version,
    versioned
  };
  currentSource = String((data && data.content) != null ? data.content : '');
  const key = commentStoreKey(currentSnapshot.filePath);
  const loadedComments = Array.isArray(data && data.comments) ? data.comments.slice() : [];
  loadedComments.forEach((comment) => ensureCommentId(comment));
  commentsStore.set(key, loadedComments);
  currentDocStatus = '';
  currentOutline = buildOutline(currentSource);
  showSource = false;
  editingSource = false;
  renderSnapshotOptions();

  await refreshVersionStatus();
  if (snapshotLoadId !== snapshotLoadToken) return false;
  await renderMarkdown();
  renderComments();
  updateCommentPane();
  if (!outlineEl.hidden) renderOutline();
  if (previousScroll !== null) docScrollEl.scrollTop = previousScroll;
  updateDirectoryStatus();
  reportViewContext();
  return true;
}

function showPreviewMessage(title, hint) {
  markdownEl.className = 'markdown is-message';
  markdownEl.innerHTML = '';
  const box = el('div', 'doc-message');
  box.appendChild(el('div', 'doc-message-title', title || ''));
  if (hint) box.appendChild(el('div', 'doc-message-hint', hint));
  markdownEl.appendChild(box);
}

function resetPreview(reason, hint) {
  renderToken += 1;
  snapshotLoadToken += 1;
  currentSnapshot = null;
  currentSource = '';
  currentOutline = [];
  documentVersions = [];
  showSource = false;
  editingSource = false;
  currentDocStatus = '';
  updateSourceDirty();
  snapshotLabelEl.hidden = true;
  snapshotSelectEl.hidden = true;
  snapshotSelectEl.innerHTML = '';
  snapshotSelectEl.disabled = true;
  docStatusEl.hidden = true;
  docStatusEl.innerHTML = '';
  docStatusEl.disabled = true;
  iterateButtonEl.hidden = true;
  iterateButtonEl.disabled = true;
  iterateButtonEl.classList.add('disabled');
  sourceToggleEl.classList.remove('active', 'disabled');
  sourceToggleEl.textContent = '源码';
  closeSearch();
  renderComments();
  updateCommentPane();
  renderOutline();
  updateEditControls();
  updateWriteAvailability();

  if (reason === 'closed') {
    showPreviewMessage('未打开目录', '请通过「文件 → 打开目录」选择根目录');
  } else if (reason === 'initial') {
    showPreviewMessage('尚未打开目录');
  } else if (reason === 'select') {
    showPreviewMessage('请选择左侧文件夹');
  } else if (reason) {
    showPreviewMessage(reason, hint || '');
  } else {
    showPreviewMessage('请选择左侧文件夹');
  }
  reportViewContext();
}

// ---------- 外部刷新 ----------

async function refreshAfterFilesystemChange() {
  if (!rootDirectory) return;
  if (editingSource) {
    await refreshTree({ silent: true });
    if (isSourceDirty()) showToast('检测到外部变更，当前有未保存修改');
    return;
  }
  const folder = selectedFolder;
  const version = currentSnapshot ? currentSnapshot.version : null;
  const ok = await refreshTree({ silent: true });
  if (!ok) {
    resetPreview('文件夹不存在', '可能已被移动或删除。');
    return;
  }
  if (!folder) {
    resetPreview('select');
    return;
  }
  const node = findNodeByPath(folder.path);
  if (!node) {
    selectedFolder = null;
    resetPreview('请选择左侧文件夹');
    return;
  }
  await loadFolder(node, { version, silent: true });
}

async function handleWorkspaceChanged(payload) {
  if (!rootDirectory) return;
  const event = payload || {};
  if (event.rootDir && normalizeSlashes(trimTrailingSeparator(event.rootDir)).toLowerCase()
    !== normalizeSlashes(trimTrailingSeparator(rootDirectory)).toLowerCase()) {
    return;
  }
  if (event.type && !event.kind) {
    await handleDataChanged(event);
    return;
  }
  const kind = event.kind || 'fs';
  if (kind === 'fs' || kind === 'delete') {
    await refreshAfterFilesystemChange();
    return;
  }
  await refreshTree({ silent: true });
  if (!selectedFolder) return;
  const node = findNodeByPath(selectedFolder.path) || selectedFolder;
  if (kind === 'comments') {
    await loadFolder(node, { version: currentSnapshot ? currentSnapshot.version : null, silent: true });
    return;
  }
  if (['source', 'memory', 'entry', 'document', 'version', 'category'].includes(kind)) {
    await loadFolder(node, { version: currentSnapshot ? currentSnapshot.version : null, silent: true });
    return;
  }
  await refreshVersionStatus();
}

async function handleDataChanged(payload) {
  const event = payload || {};
  const type = event.type || event.kind || '';
  await refreshTree({ silent: true });
  if (type === 'initialize' || type === 'create') {
    const target = event.folderPath || event.path || '';
    if (!target) return;
    const node = findNodeByPath(target);
    if (!node) return;
    expandPathTo(node.path);
    await selectFolderNode(node, { toggle: true });
    return;
  }
  if (type === 'iterate') {
    await refreshAfterFilesystemChange();
    return;
  }
  if (type === 'comments') {
    const snapshot = currentSnapshot;
    if (!snapshot) return;
    try {
      const data = await window.sunset.readMarkdown(rootDirectory, snapshot.filePath);
      if (!data || currentSnapshot !== snapshot) return;
      commentsStore.set(commentStoreKey(snapshot.filePath), Array.isArray(data.comments) ? data.comments.slice() : []);
      snapshot.commentRevision = data.commentRevision;
      renderComments();
      updateCommentPane();
      applyCommentMarkers();
    } catch {
      /* 评论刷新失败保持原样 */
    }
  }
}

// ---------- 评论 ----------

function formatCommentTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (num) => String(num).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function blockQuote(block) {
  const body = block && block.querySelector ? (block.querySelector('.md-block-body') || block) : null;
  return String(body ? body.textContent || '' : '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function applyCommentMarkers() {
  const lines = getComments()
    .map((comment) => Number(comment.line))
    .filter((line) => Number.isFinite(line));
  markdownEl.querySelectorAll('.md-block').forEach((block) => {
    const start = Number(block.dataset.line);
    const end = Number(block.dataset.lineEnd);
    const hit = lines.some((line) => line >= start && line <= end);
    block.classList.toggle('has-comment', hit);
  });
}

function renderComments() {
  commentListEl.innerHTML = '';
  if (!currentSnapshot || !capabilityFlag(currentCapabilities, 'comment')) {
    commentCountEl.textContent = String(getComments().length);
    return;
  }
  const comments = getComments().slice().sort((a, b) => Number(a.line) - Number(b.line));
  commentCountEl.textContent = String(comments.length);
  if (!comments.length) {
    commentListEl.appendChild(el('div', 'comment-empty', '暂无评论'));
    return;
  }
  const allowsModify = canModifyCommentNow();
  for (const comment of comments) {
    const card = el('div', 'comment-card');
    card.tabIndex = 0;
    card.setAttribute('role', 'listitem');
    card.title = allowsModify ? '双击或回车编辑，右键或 Delete 删除' : '双击或回车编辑';
    card.addEventListener('click', () => focusLine(Number(comment.line) || 1));
    card.addEventListener('dblclick', (event) => {
      event.preventDefault();
      openEditPopover(comment);
    });
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openEditPopover(comment);
        return;
      }
      if (event.key === 'Delete') {
        event.preventDefault();
        removeComment(comment).catch(() => {});
      }
    });
    card.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (!canModifyCommentNow()) {
        showToast('当前状态不可删除评论');
        return;
      }
      if (window.SunsetRecords && typeof window.SunsetRecords.showActionMenu === 'function') {
        window.SunsetRecords.showActionMenu([
          { label: '删除', danger: true, onClick: () => removeComment(comment) }
        ], event.clientX, event.clientY);
      }
    });

    const meta = el('div', 'comment-meta');
    const identity = el('div', 'comment-identity');
    if (comment.role) identity.appendChild(el('span', 'comment-role', comment.role));
    if (comment.createdAt) {
      const time = el('span', 'comment-time', formatCommentTime(comment.createdAt));
      time.title = comment.updatedAt && comment.updatedAt !== comment.createdAt
        ? `创建 ${comment.createdAt} · 更新 ${comment.updatedAt}`
        : `创建 ${comment.createdAt}`;
      identity.appendChild(time);
    }
    meta.appendChild(identity);
    meta.appendChild(el('span', 'comment-line', `第 ${comment.line} 行`));
    card.appendChild(meta);
    card.appendChild(el('div', 'comment-quote', comment.quote || '（整行）'));
    card.appendChild(el('div', 'comment-text', comment.text || ''));
    commentListEl.appendChild(card);
  }
}

function findBlockByLine(line) {
  const blocks = Array.from(markdownEl.querySelectorAll('.md-block'));
  let fallback = null;
  for (const block of blocks) {
    const start = Number(block.dataset.line);
    const end = Number(block.dataset.lineEnd);
    if (!Number.isFinite(start)) continue;
    if (start <= line && line <= end) return block;
    if (start <= line) fallback = block;
  }
  return fallback || blocks[0] || null;
}

function flashBlock(block) {
  if (!block) return;
  block.classList.remove('flash');
  void block.offsetWidth;
  block.classList.add('flash');
  setTimeout(() => block.classList.remove('flash'), 1200);
}

function scrollToBlockCenter(block) {
  if (!block) return;
  const blockRect = block.getBoundingClientRect();
  const scrollRect = docScrollEl.getBoundingClientRect();
  const target = docScrollEl.scrollTop + blockRect.top - scrollRect.top - scrollRect.height / 2 + blockRect.height / 2;
  docScrollEl.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  flashBlock(block);
}

function focusLine(line) {
  const target = Math.max(1, Number(line) || 1);
  if (showSource) {
    const editor = getSourceEditor();
    if (editor) {
      let offset = 0;
      const text = editor.value;
      for (let i = 1; i < target; i += 1) {
        const next = text.indexOf('\n', offset);
        if (next < 0) break;
        offset = next + 1;
      }
      editor.focus();
      editor.setSelectionRange(offset, offset);
      const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 24.5;
      editor.scrollTop = Math.max(0, (target - 3) * lineHeight);
      return;
    }
  }
  const block = findBlockByLine(target);
  if (block) {
    scrollToBlockCenter(block);
    return;
  }
  if (currentSnapshot && currentSnapshot.totalLines > 1) {
    const ratio = Math.max(0, Math.min(1, (target - 1) / (currentSnapshot.totalLines - 1)));
    docScrollEl.scrollTop = ratio * Math.max(0, docScrollEl.scrollHeight - docScrollEl.clientHeight);
  }
}

async function removeComment(comment) {
  if (!canModifyCommentNow()) {
    showToast('当前状态不可删除评论');
    return;
  }
  const key = currentSnapshot ? commentStoreKey(currentSnapshot.filePath) : '';
  if (!key) return;
  const next = getComments().filter((item) => item !== comment && item.id !== comment.id);
  try {
    await persistComments(next);
    renderComments();
    updateCommentPane();
    applyCommentMarkers();
  } catch (error) {
    showToast(`保存评论失败：${errorText(error)}`);
    await refreshAfterFilesystemChange();
  }
}

async function persistComments(comments, expectedRevision = currentSnapshot?.commentRevision) {
  if (!currentSnapshot) return false;
  const snapshot = currentSnapshot;
  const key = commentStoreKey(snapshot.filePath);
  const payload = comments.map((item) => ({
    id: item.id,
    line: item.line,
    quote: item.quote,
    text: item.text,
    role: item.role
  }));
  const seq = ++commentSaveSeq;
  const result = await window.sunset.saveComments(rootDirectory, snapshot.filePath, payload, expectedRevision);
  if (seq !== commentSaveSeq) return false;
  if (currentSnapshot !== snapshot) return false;
  let list = [];
  if (Array.isArray(result)) list = result.slice();
  else if (result && Array.isArray(result.comments)) list = result.comments.slice();
  else list = payload.map((item) => ({ ...item }));
  commentsStore.set(key, list);
  snapshot.comments = list;
  snapshot.commentRevision = result.commentRevision;
  return true;
}

function hidePopover() {
  popoverEl.hidden = true;
  popoverState = null;
}

function positionPopover(x, y) {
  const rect = popoverEl.getBoundingClientRect();
  const anchorX = Number.isFinite(Number(x)) ? Number(x) : (window.innerWidth - rect.width) / 2;
  const anchorY = Number.isFinite(Number(y)) ? Number(y) : 120;
  const left = Math.max(12, Math.min(anchorX, window.innerWidth - rect.width - 12));
  const below = anchorY + 12;
  const top = Math.max(12, Math.min(
    below + rect.height > window.innerHeight - 12 ? anchorY - rect.height - 12 : below,
    window.innerHeight - rect.height - 12
  ));
  popoverEl.style.left = `${left}px`;
  popoverEl.style.top = `${top}px`;
}

function openPopover(block, x, y) {
  if (!currentSnapshot) return;
  if (!canAddCommentNow()) {
    showToast(commentBlockedMessage());
    return;
  }
  const line = Number(block && block.dataset ? block.dataset.line : 0) || 1;
  const quote = blockQuote(block);
  popoverState = { comment: null, line, quote, revision: currentSnapshot?.commentRevision };
  popoverMetaEl.textContent = `第 ${line} 行 · ${quote || '（整行）'}`;
  commentInputEl.value = '';
  commentSubmitEl.textContent = '添加';
  popoverEl.hidden = false;
  positionPopover(x, y);
  setTimeout(() => commentInputEl.focus(), 0);
}

function openEditPopover(comment) {
  if (!comment || !currentSnapshot) return;
  if (!canModifyCommentNow()) {
    showToast('当前状态不可修改评论');
    return;
  }
  const line = Number(comment.line) || 1;
  const quote = String(comment.quote || '');
  popoverState = { comment, line, quote, revision: currentSnapshot?.commentRevision };
  popoverMetaEl.textContent = `第 ${line} 行 · ${quote || '（整行）'}`;
  commentInputEl.value = comment.text || '';
  commentSubmitEl.textContent = '保存';
  popoverEl.hidden = false;
  positionPopover();
  setTimeout(() => {
    commentInputEl.focus();
    commentInputEl.select();
  }, 0);
}

async function submitComment() {
  if (!popoverState || !currentSnapshot) return;
  const text = commentInputEl.value.trim();
  if (!text) return;
  const { comment, line, quote, revision } = popoverState;
  if (comment && !canModifyCommentNow()) {
    showToast('当前状态不可修改评论');
    return;
  }
  if (!comment && !canAddCommentNow()) {
    showToast(commentBlockedMessage());
    return;
  }
  commentSubmitEl.disabled = true;
  try {
    const next = comment
      ? getComments().map((item) => item.id === comment.id ? { ...item, line, quote, text } : item)
      : [...getComments(), ensureCommentId({ line, quote, text, role: '用户', createdAt: '' })];
    await persistComments(next, revision);
    hidePopover();
    renderComments();
    updateCommentPane();
    applyCommentMarkers();
  } catch (error) {
    showToast(`保存评论失败：${errorText(error)}`);
    hidePopover();
    await refreshAfterFilesystemChange();
  } finally {
    commentSubmitEl.disabled = false;
  }
}

// ---------- 查找替换 ----------

function currentSearchOptions() {
  return {
    regex: searchRegexEl.getAttribute('aria-pressed') === 'true',
    caseSensitive: searchCaseEl.getAttribute('aria-pressed') === 'true',
    wholeWord: searchWordEl.getAttribute('aria-pressed') === 'true'
  };
}

function updateSearchReplaceAvailability() {
  const canReplace = canReplaceSource();
  searchTypeToggleEl.hidden = !canReplace;
  searchReplaceLabelEl.hidden = !canReplace;
  searchReplaceEl.disabled = !canReplace;
  searchReplaceAllEl.disabled = !canReplace;
  if (!canReplace) {
    searchReplaceRowEl.hidden = true;
    searchPanelEl.classList.remove('replace-mode');
  }
}

function updateSearchModeAvailability(withReplace) {
  const canReplace = canReplaceSource();
  const enabled = withReplace === true && canReplace;
  searchReplaceRowEl.hidden = !enabled;
  searchPanelEl.classList.toggle('replace-mode', enabled);
  searchReplaceEl.disabled = !canReplace;
  searchReplaceAllEl.disabled = !canReplace;
  return enabled;
}

function updateSearchStatus(text, danger) {
  searchStatusEl.textContent = text || '';
  searchStatusEl.classList.toggle('danger', danger === true);
}

function clearSearchHighlights() {
  markdownEl.querySelectorAll('mark.search-hit, mark.search-hit-current').forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
    parent.normalize();
  });
}

function markTextNode(node, ranges) {
  const text = node.nodeValue || '';
  const fragment = document.createDocumentFragment();
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) fragment.appendChild(document.createTextNode(text.slice(cursor, range.start)));
    const mark = el('mark', 'search-hit');
    mark.textContent = text.slice(range.start, range.end);
    fragment.appendChild(mark);
    cursor = range.end;
  }
  if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
  if (node.parentNode) node.parentNode.replaceChild(fragment, node);
}

function highlightPreviewMatches(regex) {
  if (!regex || showSource) return 0;
  const walker = document.createTreeWalker(markdownEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('script, style, svg, .line-number, .mermaid-block, mjx-container, mark')) {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });
  const nodes = [];
  let node = walker.nextNode();
  while (node) {
    nodes.push(node);
    node = walker.nextNode();
  }
  let count = 0;
  for (const textNode of nodes) {
    if (count >= SEARCH_MAX_MATCHES) break;
    const ranges = window.SunsetSearch.findRanges(textNode.nodeValue || '', regex, SEARCH_MAX_MATCHES - count);
    if (!ranges.length) continue;
    markTextNode(textNode, ranges);
    count += ranges.length;
  }
  return count;
}

function scrollSourceToRange(start, end) {
  const editor = getSourceEditor();
  if (!editor) return;
  const from = Math.max(0, Number(start) || 0);
  const to = Math.max(from, Number(end) || from);
  editor.setSelectionRange(from, to);
  const before = editor.value.slice(0, from);
  const line = before.split('\n').length;
  const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 24.5;
  editor.scrollTop = Math.max(0, (line - 3) * lineHeight);
}

function searchTargetText() {
  if (showSource) {
    const editor = getSourceEditor();
    if (editor) return editor.value;
  }
  return currentSource;
}

function selectionForSearch() {
  if (showSource) {
    const editor = getSourceEditor();
    if (!editor || editor.selectionStart === editor.selectionEnd) return '';
    const text = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    return text.length <= 200 ? text : '';
  }
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) return '';
  const text = selection.toString();
  if (!text || text.length > 200) return '';
  const anchor = selection.anchorNode;
  if (anchor && markdownEl.contains(anchor)) return text;
  return '';
}

function focusSearchMatch(index) {
  if (!searchMatches.length) {
    searchIndex = -1;
    updateSearchStatus('0/0', true);
    return;
  }
  const count = searchMatches.length;
  searchIndex = ((Number(index) % count) + count) % count;
  updateSearchStatus(`${searchIndex + 1}/${count}`);
  const match = searchMatches[searchIndex];
  if (showSource) {
    if (editingSource) {
      scrollSourceToRange(match.start, match.end);
      return;
    }
    const before = searchTargetText().slice(0, match.start);
    focusLine(before.split('\n').length);
    return;
  }
  const marks = Array.from(markdownEl.querySelectorAll('mark.search-hit, mark.search-hit-current'));
  marks.forEach((mark) => mark.classList.remove('search-hit-current'));
  const target = marks[Math.min(searchIndex, marks.length - 1)];
  if (target) {
    target.classList.add('search-hit-current');
    target.scrollIntoView({ block: 'center' });
  }
}

function runSearch() {
  clearSearchHighlights();
  searchRegex = null;
  searchMatches = [];
  searchIndex = -1;
  if (!currentSnapshot) {
    updateSearchStatus('');
    return;
  }
  const query = searchInputEl.value;
  if (!query) {
    updateSearchStatus('');
    return;
  }
  let regex = null;
  try {
    regex = window.SunsetSearch.buildRegExp(query, currentSearchOptions());
  } catch {
    updateSearchStatus('正则无效', true);
    return;
  }
  searchRegex = regex;
  searchMatches = window.SunsetSearch.findRanges(searchTargetText(), regex, SEARCH_MAX_MATCHES);
  if (!searchMatches.length) {
    updateSearchStatus('0/0', true);
    return;
  }
  if (!showSource) highlightPreviewMatches(regex);
  focusSearchMatch(0);
}

function refreshSearchIfOpen() {
  if (!searchPanelEl.hidden) runSearch();
}

function scheduleSearch() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    runSearch();
  }, 120);
}

function stepSearch(delta) {
  if (!searchMatches.length) return;
  focusSearchMatch(searchIndex + (Number(delta) || 0));
}

function openSearch(withReplace) {
  if (!currentSnapshot) {
    showToast('请先打开文档');
    return;
  }
  searchPanelEl.hidden = false;
  updateSearchReplaceAvailability();
  const enabled = updateSearchModeAvailability(withReplace === true);
  const selected = selectionForSearch();
  if (selected) searchInputEl.value = selected;
  runSearch();
  setTimeout(() => {
    if (enabled) searchReplaceInputEl.focus();
    else searchInputEl.focus();
  }, 0);
}

function resetSearchState() {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  searchRegex = null;
  searchMatches = [];
  searchIndex = -1;
  updateSearchStatus('');
  clearSearchHighlights();
}

function closeSearch() {
  searchPanelEl.hidden = true;
  searchPanelEl.classList.remove('replace-mode');
  searchReplaceRowEl.hidden = true;
  resetSearchState();
  updateSearchReplaceAvailability();
  const editor = getSourceEditor();
  if (editor) editor.focus();
}

function buildCurrentReplacement() {
  const options = currentSearchOptions();
  return {
    value: searchReplaceInputEl.value,
    literal: options.regex !== true
  };
}

function replaceCurrentSearchMatch() {
  if (!canReplaceSource()) {
    showToast('当前状态不可编辑');
    return;
  }
  const editor = getSourceEditor();
  if (!editor || !searchRegex || !searchMatches.length) return;
  const index = Math.max(0, searchIndex);
  const match = searchMatches[Math.min(index, searchMatches.length - 1)];
  const replacement = buildCurrentReplacement();
  const text = editor.value;
  let insert = replacement.value;
  if (!replacement.literal) {
    const single = new RegExp(searchRegex.source, searchRegex.flags.replace('g', ''));
    insert = text.slice(match.start, match.end).replace(single, replacement.value);
  }
  editor.value = text.slice(0, match.start) + insert + text.slice(match.end);
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  runSearch();
  if (searchMatches.length) focusSearchMatch(index);
  setTimeout(() => searchReplaceInputEl.focus(), 0);
}

function replaceAllSearchMatches() {
  if (!canReplaceSource()) {
    showToast('当前状态不可编辑');
    return;
  }
  const editor = getSourceEditor();
  if (!editor || !searchRegex) return;
  const count = searchMatches.length;
  const replacement = buildCurrentReplacement();
  const next = window.SunsetSearch.replaceAll(editor.value, searchRegex, replacement.value, {
    literal: replacement.literal
  });
  if (next !== editor.value) {
    editor.value = next;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
  runSearch();
  setTimeout(() => searchReplaceInputEl.focus(), 0);
  showToast(`已替换 ${count} 处`);
}

// ---------- 对话框 ----------

function showToast(message) {
  toastEl.textContent = message || '';
  toastEl.classList.add('toast');
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = null;
  }, 2800);
}

function showNewFileError(message) {
  if (!message) {
    newFileErrorEl.hidden = true;
    newFileErrorEl.textContent = '';
    return;
  }
  newFileErrorEl.textContent = message;
  newFileErrorEl.hidden = false;
}

function resolveNewFileParent(parent) {
  if (typeof parent === 'string' && parent) return parent;
  const node = parent && typeof parent === 'object' ? parent : selectedFolder;
  if (!node || !node.path) return rootDirectory;
  const segments = pathSegmentsUnderRoot(node.path);
  if (segments.length >= 2) return joinPath(rootDirectory, segments[0]);
  return node.path;
}

async function showNewFileDialog(parent, mode) {
  if (!rootDirectory) {
    showToast('请先通过「文件 → 打开目录」选择根目录');
    return null;
  }
  const normalizedMode = mode === 'directory' ? 'directory' : 'file';
  const parentPath = resolveNewFileParent(parent);
  if (!parentPath) {
    showToast('请先在左侧选择文件夹');
    return null;
  }
  let caps = null;
  try {
    caps = await window.sunset.getCapabilities(rootDirectory, parentPath, undefined);
  } catch (error) {
    showToast(errorText(error));
    return null;
  }
  if (!caps) {
    showToast('当前目录不支持新增内容');
    return null;
  }
  const canFile = capabilityFlag(caps, 'createFile')
    && capabilityState(caps, 'canCreateDocument') !== false;
  const canDirectory = capabilityFlag(caps, 'createDirectory');
  if (normalizedMode === 'directory' ? !canDirectory : !canFile) {
    showToast(normalizedMode === 'directory' ? '当前目录不支持新增目录' : '当前目录不支持新增文件');
    return null;
  }

  if (newFileResolver) {
    const previous = newFileResolver;
    newFileResolver = null;
    previous(null);
  }
  const displayName = stripPrefix(basename(parentPath));
  return new Promise((resolve) => {
    newFileResolver = resolve;
    pendingNewFile = { parentPath, mode: normalizedMode };
    newFileTitleEl.textContent = normalizedMode === 'directory' ? '新增目录' : '新增文件';
    newFileHintEl.textContent = `将在「${displayName}」下新增${normalizedMode === 'directory' ? '目录' : '文件'}`;
    newFileLabelEl.textContent = normalizedMode === 'directory' ? '目录名称' : '文件名称';
    newFileInputEl.value = '';
    showNewFileError('');
    newFileModalEl.hidden = false;
    setTimeout(() => newFileInputEl.focus(), 0);
  });
}

function hideNewFileDialog(value) {
  newFileModalEl.hidden = true;
  showNewFileError('');
  const resolver = newFileResolver;
  newFileResolver = null;
  const pending = pendingNewFile;
  pendingNewFile = null;
  if (resolver) resolver(value === undefined ? null : value);
  return pending;
}

async function submitNewFile() {
  if (!pendingNewFile) return;
  const name = newFileInputEl.value.trim();
  const mode = pendingNewFile.mode;
  if (!name) {
    showNewFileError(mode === 'directory' ? '请输入目录名称' : '请输入文件名称');
    return;
  }
  const pending = pendingNewFile;
  newFileSubmitEl.disabled = true;
  try {
    let result = null;
    if (mode === 'directory') {
      result = await window.sunset.createDirectory(rootDirectory, pending.parentPath, name);
    } else {
      result = await window.sunset.createMarkdown(rootDirectory, pending.parentPath, name);
    }
    const nodeName = mode === 'directory'
      ? String((result && (result.name || result.folderName)) || name)
      : String((result && (result.document || parseMarkdownFileName(result.fileName || '').base)) || name);
    hideNewFileDialog(nodeName);
    await refreshTree({ silent: true });
    const newPath = joinPath(pending.parentPath, nodeName);
    expandPathTo(newPath);
    const node = findNodeByPath(newPath);
    if (node) await selectFolderNode(node);
    showToast(mode === 'directory' ? `已创建目录 ${nodeName}` : `已创建 ${stripPrefix(nodeName)}`);
  } catch (error) {
    showNewFileError(errorText(error));
  } finally {
    newFileSubmitEl.disabled = false;
  }
}

function showDeleteConfirm(payload) {
  const data = payload || {};
  pendingConfirmId = data.id == null ? null : data.id;
  confirmTitleEl.textContent = '确认删除';
  confirmOkEl.textContent = '删除';
  confirmOkEl.className = 'btn danger';
  if (data.kind === 'memory-entry') {
    confirmMessageEl.textContent = `确认删除记忆「${data.title || data.name || data.entryId || ''}」？`;
    confirmDetailEl.textContent = '删除记忆条目后无法恢复。';
  } else {
    const category = stripPrefix(data.category || basename(data.folderPath || ''));
    const document = stripPrefix(data.document || '');
    const isCategory = Number(data.depth) <= 1 || !document;
    if (isCategory) {
      confirmMessageEl.textContent = `确认删除「${category}」？`;
      confirmDetailEl.textContent = '将删除该空分类目录，操作不可撤销。';
    } else {
      confirmMessageEl.textContent = `确认删除「${category}/${document}」？`;
      confirmDetailEl.textContent = '将递归删除该目录及所有版本与评论，操作不可撤销。';
    }
  }
  confirmModalEl.hidden = false;
  setTimeout(() => confirmOkEl.focus(), 0);
}

function pumpConfirmQueue() {
  if (confirmModalEl.hidden === false || pendingConfirmId !== null) return;
  if (!confirmQueue.length) return;
  showDeleteConfirm(confirmQueue.shift());
}

function handleDeleteConfirmRequest(payload) {
  if (!payload) return;
  confirmQueue.push(payload);
  pumpConfirmQueue();
}

function finishDeleteConfirm(id, confirmed) {
  const targetId = id == null ? pendingConfirmId : id;
  pendingConfirmId = null;
  confirmModalEl.hidden = true;
  if (targetId != null) {
    try {
      window.sunset.respondConfirmDelete(targetId, confirmed === true);
    } catch {
      /* ignore */
    }
  }
  pumpConfirmQueue();
}

function hideAboutModal() {
  aboutModalEl.hidden = true;
}

function openAbout() {
  const info = appInfo || {};
  const platformName = info.platform === 'win32'
    ? 'Windows'
    : (info.platform === 'darwin' ? 'macOS' : (info.platform || ''));
  aboutOsEl.textContent = platformName ? `${platformName} · ${info.arch || ''}` : '';
  aboutVersionEl.textContent = `Version ${info.version || '1.0.0'}`;
  aboutModalEl.hidden = false;
}

function showMcpError(message) {
  if (!message) {
    mcpErrorEl.hidden = true;
    mcpErrorEl.textContent = '';
    return;
  }
  mcpErrorEl.textContent = message;
  mcpErrorEl.hidden = false;
}

function hideMcpModal() {
  mcpModalEl.hidden = true;
  showMcpError('');
}

function updateMcpEnabledText() {
  mcpEnabledTextEl.textContent = mcpEnabledEl.checked ? '已启动' : '已停止';
}

function mcpIpLabel(ip) {
  if (ip === '0.0.0.0') return '0.0.0.0（全部网卡）';
  if (ip === '127.0.0.1') return '127.0.0.1（本机）';
  return ip;
}

async function showMcpSettings() {
  mcpIpEl.innerHTML = '';
  mcpPortEl.value = '';
  mcpEnabledEl.checked = false;
  updateMcpEnabledText();
  showMcpError('');
  mcpStatusEl.textContent = '正在读取服务状态…';
  mcpModalEl.hidden = false;
  setTimeout(() => mcpIpEl.focus(), 0);

  let mcp = null;
  try {
    mcp = await window.sunset.getMcpSettings();
  } catch (error) {
    mcpStatusEl.textContent = '读取服务状态失败';
    showMcpError(errorText(error));
    return;
  }
  const settings = mcp || {};
  const options = Array.isArray(settings.ipOptions) ? settings.ipOptions.slice() : ['127.0.0.1', '0.0.0.0'];
  if (settings.ip && !options.includes(settings.ip)) options.unshift(settings.ip);
  options.forEach((ip) => {
    const option = el('option', '', mcpIpLabel(ip));
    option.value = ip;
    mcpIpEl.appendChild(option);
  });
  mcpIpEl.value = settings.ip || '127.0.0.1';
  mcpPortEl.value = String(settings.port || 3927);
  mcpEnabledEl.checked = settings.running === true;
  updateMcpEnabledText();
  if (settings.running === true) {
    mcpStatusEl.textContent = `运行中 · ${settings.endpoint || `${settings.ip || ''}:${settings.port || ''}`}`;
  } else if (settings.enabled === false) {
    mcpStatusEl.textContent = '已停止';
  } else if (settings.error && settings.error !== '未打开工程目录') {
    mcpStatusEl.textContent = `未运行 · ${settings.error}`;
  } else {
    mcpStatusEl.textContent = '未运行';
  }
  setTimeout(() => mcpIpEl.focus(), 0);
}

async function saveMcpSettings() {
  if (savingMcp) return;
  const ip = mcpIpEl.value;
  const port = Number(mcpPortEl.value);
  showMcpError('');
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
    const result = await window.sunset.saveMcpSettings(ip, port, mcpEnabledEl.checked);
    if (result && result.error) {
      mcpEnabledEl.checked = result.running === true;
      updateMcpEnabledText();
      mcpStatusEl.textContent = `未运行 · ${result.error}`;
      showMcpError(result.error);
      return;
    }
    hideMcpModal();
    const running = result ? result.running === true : mcpEnabledEl.checked;
    if (running) {
      const endpoint = (result && result.endpoint) || `${ip}:${port}`;
      showToast(`MCP 服务已启动：${endpoint}`);
    } else {
      showToast('MCP 服务已停止');
    }
  } catch (error) {
    showMcpError(errorText(error));
  } finally {
    savingMcp = false;
    mcpSaveEl.disabled = false;
  }
}

// ---------- 工作区 ----------

function updateDirectoryStatus() {
  directoryStatusEl.textContent = rootDirectory || '未打开目录';
  directoryStatusEl.title = rootDirectory;
  directoryStatusEl.classList.toggle('open', Boolean(rootDirectory));
  setActionDisabled('close-directory', !rootDirectory);
}

async function applyRootDirectory(root) {
  rootDirectory = String(root || '');
  folderNodes = [];
  expandedPaths = new Set();
  treeInitialized = false;
  selectedFolder = null;
  currentSnapshot = null;
  currentSource = '';
  currentOutline = [];
  documentVersions = [];
  currentDocStatus = '';
  currentCapabilities = null;
  showSource = false;
  editingSource = false;
  commentsStore = new Map();
  folderLoadToken += 1;
  snapshotLoadToken += 1;
  renderToken += 1;
  capabilitiesLoadToken += 1;
  statusLoadToken += 1;
  updateDirectoryStatus();
  resetPreview(rootDirectory ? 'select' : 'closed');
  if (!rootDirectory) {
    renderTree();
    reportViewContext();
    return false;
  }
  showPreviewMessage('正在扫描文件夹…');
  const ok = await refreshTree();
  if (!ok) {
    resetPreview('文件夹不存在', '可能已被移动或删除。');
    return false;
  }
  resetPreview('select');
  reportViewContext();
  return true;
}

async function openDirectory() {
  if (!(await confirmLeaveEditing())) return;
  let result = null;
  try {
    result = await window.sunset.openDirectory();
  } catch (error) {
    showToast(errorText(error));
    return;
  }
  if (!result) return;
  const root = typeof result === 'string' ? result : (result.rootDir || result.dir || '');
  if (!root) return;
  const opened = await applyRootDirectory(root);
  if (opened) showToast('目录已打开');
}

async function closeDirectory() {
  if (!rootDirectory) return;
  if (!(await confirmLeaveEditing())) return;
  await applyRootDirectory('');
  resetPreview('closed');
  showToast('已关闭目录');
}

async function initDirectory() {
  if (!(await confirmLeaveEditing())) return;
  let folders = initialFolders;
  if (!Array.isArray(folders) || !folders.length) {
    try {
      folders = await window.sunset.getInitialFolders();
    } catch {
      folders = [];
    }
  }
  if (!Array.isArray(folders)) folders = [];

  let result = null;
  try {
    if (typeof window.sunset.initDirectory === 'function') {
      result = await window.sunset.initDirectory(folders);
    } else {
      const dir = await window.sunset.openDirectory();
      if (!dir) return;
      const root = typeof dir === 'string' ? dir : (dir.rootDir || dir.dir || '');
      if (root && typeof window.sunset.initializeFolders === 'function') {
        await window.sunset.initializeFolders(root, folders);
      }
      result = { dir: root };
    }
  } catch (error) {
    showToast(errorText(error));
    return;
  }
  if (!result) return;
  const root = typeof result === 'string' ? result : (result.dir || result.rootDir || '');
  if (result && result.error) showToast(errorText(result.error));
  if (!root) return;
  await applyRootDirectory(root);
  const created = result && Array.isArray(result.created) ? result.created.length : Number(result && result.created) || 0;
  showToast(created > 0 ? `已初始化目录结构（新建 ${created} 个分类）` : '已初始化目录结构');
}

async function iterateDocument() {
  if (!rootDirectory) {
    showToast('请先通过「文件 → 打开目录」选择根目录');
    return;
  }
  if (!currentSnapshot || !selectedFolder) {
    showToast('请先选择要迭代的文件夹');
    return;
  }
  if (!canIterateNow()) {
    showToast('当前状态不可迭代');
    return;
  }
  if (!(await confirmLeaveEditing())) return;
  const folderPath = snapshotFolderPath();
  try {
    const result = await window.sunset.iterateFolder(rootDirectory, folderPath);
    await refreshTree({ silent: true });
    const node = findNodeByPath(folderPath) || selectedFolder;
    selectedFolder = node;
    await loadFolder(node, { version: result.version, silent: true });
    showToast(`已迭代 ${result.fileName}（v${result.sourceVersion} → v${result.version}）`);
  } catch (error) {
    const message = errorText(error);
    showToast(message.includes('当前状态不可迭代') ? '当前状态不可迭代' : message);
  }
}

// ---------- 启动与视图恢复 ----------

async function restoreViewContext(context) {
  const ctx = context || {};
  let launchDirectory = ctx.launchDirectory || '';
  if (!launchDirectory) {
    try {
      launchDirectory = await window.sunset.getLaunchDirectory();
    } catch {
      launchDirectory = '';
    }
  }
  const initialRoot = ctx.rootDir || launchDirectory;
  if (!initialRoot) return false;

  let ok = await applyRootDirectory(initialRoot);
  if (!ok && launchDirectory && normalizeSlashes(trimTrailingSeparator(launchDirectory)).toLowerCase()
    !== normalizeSlashes(trimTrailingSeparator(initialRoot)).toLowerCase()) {
    ok = await applyRootDirectory(launchDirectory);
  }
  if (!ok) return false;

  let folderPath = ctx.folderPath || '';
  if (!folderPath && ctx.category) {
    folderPath = joinPath(rootDirectory, ctx.category, ctx.document || '');
  }
  if (!folderPath) {
    resetPreview('select');
    return true;
  }
  const node = findNodeByPath(folderPath);
  if (!node) {
    resetPreview('select');
    return true;
  }
  selectedFolder = node;
  expandPathTo(node.path);
  await loadFolder(node, {
    version: ctx.version != null && ctx.version !== '' ? ctx.version : null,
    silent: true
  });
  return true;
}

async function bootstrap() {
  renderSettings = loadRenderSettings();
  applyRenderSettings({ rerender: false });
  const savedTheme = window.SunsetTheme.loadTheme();
  window.SunsetTheme.applyTheme(savedTheme || 'dark');
  document.addEventListener('sunset-theme-changed', () => {
    if (currentSnapshot && !showSource) {
      const top = docScrollEl.scrollTop;
      renderMarkdown()
        .then(() => {
          docScrollEl.scrollTop = top;
        })
        .catch(() => {});
    }
  });

  try {
    appInfo = await window.sunset.getAppInfo();
  } catch {
    appInfo = { platform: 'win32', version: '1.0.0', arch: '' };
  }
  try {
    initialFolders = await window.sunset.getInitialFolders();
  } catch {
    initialFolders = [];
  }
  if (!Array.isArray(initialFolders)) initialFolders = [];

  if (window.SunsetRecords && typeof window.SunsetRecords.init === 'function') {
    window.SunsetRecords.init({
      getRootDirectory: () => rootDirectory,
      getSelectedFolder: () => selectedFolder,
      getCurrentSnapshot: () => currentSnapshot,
      loadFolder: (node, options) => loadFolder(node, options),
      selectFolderNode: (node, options) => selectFolderNode(node, options),
      showNewFileDialog: (parent, mode) => showNewFileDialog(parent, mode),
      refreshTree: () => refreshAfterFilesystemChange(),
      showToast,
      errorText
    });
  }

  if (window.sunset && typeof window.sunset.onMaximizedChange === 'function') {
    window.sunset.onMaximizedChange((maximized) => setMaximized(maximized === true));
  }
  if (window.sunset && typeof window.sunset.onCloseRequested === 'function') {
    window.sunset.onCloseRequested(() => {
      requestAppClose().catch(() => {});
    });
  }
  if (window.sunset && typeof window.sunset.onWorkspaceChanged === 'function') {
    window.sunset.onWorkspaceChanged((payload) => {
      handleWorkspaceChanged(payload).catch(() => {});
    });
  }
  if (window.sunset && typeof window.sunset.onDataChanged === 'function') {
    window.sunset.onDataChanged((payload) => {
      handleDataChanged(payload).catch(() => {});
    });
  }
  if (window.sunset && typeof window.sunset.onConfirmDelete === 'function') {
    window.sunset.onConfirmDelete((payload) => {
      handleDeleteConfirmRequest(payload);
    });
  }

  let context = null;
  try {
    context = await window.sunset.getLastViewContext();
  } catch {
    context = null;
  }
  let restored = false;
  try {
    restored = await restoreViewContext(context);
  } catch {
    restored = false;
  }
  updateDirectoryStatus();
  applyZoom(window.SunsetZoom.currentLevel());
  if (!restored) {
    resetPreview('initial');
    renderTree();
    reportViewContext();
  }
  waitForMathJax();
}

// ---------- 菜单与窗口 ----------

function closeMenus() {
  document.querySelectorAll('.menu.open').forEach((node) => node.classList.remove('open'));
  document.querySelectorAll('.submenu-parent.open').forEach((node) => node.classList.remove('open'));
}

function setMaximized(maximized) {
  winMaxEl.classList.toggle('maximized', maximized === true);
  winMaxEl.setAttribute('aria-label', maximized === true ? '还原' : '最大化');
}

async function runMenuCommand(action) {
  switch (action) {
    case 'open-directory':
      await openDirectory();
      break;
    case 'init-directory':
      await initDirectory();
      break;
    case 'close-directory':
      await closeDirectory();
      break;
    case 'new-file':
      await showNewFileDialog(selectedFolder, 'file');
      break;
    case 'iterate':
      await iterateDocument();
      break;
    case 'quit':
      await requestAppClose();
      break;
    case 'find':
      openSearch(false);
      break;
    case 'replace':
      openSearch(true);
      break;
    case 'mcp-settings':
      await showMcpSettings();
      break;
    case 'about':
      openAbout();
      break;
    default:
      break;
  }
}

// ---------- 分隔条 ----------

function bindSplitter(element, options) {
  const opts = options || {};
  let startX = 0;
  let startWidth = 0;
  let dragging = false;

  element.addEventListener('mousedown', (event) => {
    event.preventDefault();
    dragging = true;
    startX = event.clientX;
    startWidth = opts.getWidth();
    element.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });

  document.addEventListener('mousemove', (event) => {
    if (!dragging) return;
    const delta = opts.invert ? startX - event.clientX : event.clientX - startX;
    opts.setWidth(startWidth + delta);
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    element.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });
}

// ---------- 事件绑定 ----------

menubarEl.addEventListener('click', (event) => {
  const themeOption = event.target.closest('.theme-option');
  if (themeOption) {
    closeMenus();
    window.SunsetTheme.applyTheme(themeOption.dataset.theme);
    return;
  }
  const renderOption = event.target.closest('.render-option');
  if (renderOption) {
    closeMenus();
    toggleRenderSetting(renderOption.dataset.render);
    return;
  }
  const submenuTrigger = event.target.closest('.submenu-trigger');
  if (submenuTrigger) {
    event.stopPropagation();
    const parent = submenuTrigger.closest('.submenu-parent');
    if (!parent) return;
    const wasOpen = parent.classList.contains('open');
    document.querySelectorAll('.submenu-parent.open').forEach((node) => node.classList.remove('open'));
    if (!wasOpen) parent.classList.add('open');
    return;
  }
  const actionItem = event.target.closest('.menu-item[data-action]');
  if (actionItem) {
    if (actionItem.disabled) return;
    closeMenus();
    runMenuCommand(actionItem.dataset.action).catch((error) => showToast(errorText(error)));
    return;
  }
  const trigger = event.target.closest('.menu > .menu-trigger');
  if (trigger) {
    event.stopPropagation();
    const menu = trigger.parentElement;
    const wasOpen = menu.classList.contains('open');
    closeMenus();
    if (!wasOpen) {
      menu.classList.add('open');
      syncRenderSettingsMenu();
    }
  }
});

menubarEl.addEventListener('mouseover', (event) => {
  const trigger = event.target.closest('.menu > .menu-trigger');
  if (!trigger) return;
  if (!document.querySelector('.menu.open')) return;
  const menu = trigger.parentElement;
  if (menu.classList.contains('open')) return;
  closeMenus();
  menu.classList.add('open');
  syncRenderSettingsMenu();
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('#menubar')) closeMenus();
});

menubarEl.addEventListener('dblclick', (event) => {
  if (event.target.closest('.menu') || event.target.closest('.window-controls')) return;
  window.sunset.windowControls.toggleMaximize()
    .then((maximized) => setMaximized(maximized === true))
    .catch(() => {});
});

winMinEl.addEventListener('click', () => {
  window.sunset.windowControls.minimize();
});

winMaxEl.addEventListener('click', async () => {
  try {
    const maximized = await window.sunset.windowControls.toggleMaximize();
    setMaximized(maximized === true);
  } catch {
    /* ignore */
  }
});

winCloseEl.addEventListener('click', () => {
  requestAppClose().catch(() => {});
});

snapshotSelectEl.addEventListener('change', async () => {
  if (!currentSnapshot) return;
  const value = snapshotSelectEl.value;
  if (!value || String(value) === String(currentSnapshot.version)) return;
  if (!(await confirmLeaveEditing())) {
    snapshotSelectEl.value = String(currentSnapshot.version);
    return;
  }
  const target = resolveVersionTarget(value);
  if (!target) {
    snapshotSelectEl.value = String(currentSnapshot.version);
    return;
  }
  await loadSnapshot(target);
});

docStatusEl.addEventListener('change', async () => {
  const status = docStatusEl.value;
  if (!currentSnapshot || !status || status === currentDocStatus) {
    updateStatusSelect();
    return;
  }
  if (!(await confirmLeaveEditing())) {
    updateStatusSelect();
    return;
  }
  try {
    await window.sunset.setDocumentState(rootDirectory, currentSnapshot.filePath, status);
    showSource = false;
    editingSource = false;
    currentDocStatus = status;
    showToast(`已切换为${statusLabel(status)}状态`);
    await refreshVersionStatus();
    if (currentSnapshot) await renderMarkdown();
  } catch (error) {
    showToast(`切换状态失败：${errorText(error)}`);
    updateStatusSelect();
  }
});

iterateButtonEl.addEventListener('click', () => {
  iterateDocument().catch((error) => showToast(errorText(error)));
});

sourceToggleEl.addEventListener('click', () => {
  toggleSourceView().catch((error) => showToast(errorText(error)));
});

searchInputEl.addEventListener('input', scheduleSearch);
searchInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    stepSearch(event.shiftKey ? -1 : 1);
  }
});
searchNextEl.addEventListener('click', () => stepSearch(1));
searchPrevEl.addEventListener('click', () => stepSearch(-1));
searchCloseEl.addEventListener('click', closeSearch);

[searchRegexEl, searchCaseEl, searchWordEl].forEach((node) => {
  node.addEventListener('click', () => {
    const pressed = node.getAttribute('aria-pressed') !== 'true';
    node.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    node.classList.toggle('active', pressed);
    runSearch();
  });
});

searchTypeToggleEl.addEventListener('click', () => {
  if (!canReplaceSource()) return;
  const enabled = updateSearchModeAvailability(true);
  if (enabled) setTimeout(() => searchReplaceInputEl.focus(), 0);
});

searchReplaceLabelEl.addEventListener('click', () => {
  updateSearchModeAvailability(false);
  setTimeout(() => searchInputEl.focus(), 0);
});

searchReplaceEl.addEventListener('click', replaceCurrentSearchMatch);
searchReplaceAllEl.addEventListener('click', replaceAllSearchMatches);
searchReplaceInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    replaceCurrentSearchMatch();
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeSearch();
  }
});

sidebarTabs.forEach((tab) => {
  tab.addEventListener('click', () => setSidebarView(tab.dataset.view));
});

markdownEl.addEventListener('contextmenu', (event) => {
  if (showSource) return;
  const block = event.target.closest('.md-block');
  if (!block || !currentSnapshot) return;
  const typeId = (currentSnapshot && currentSnapshot.typeId)
    || (currentCapabilities && currentCapabilities.typeId)
    || '';
  if (typeId === 'project-memory' || currentCategoryName() === '项目记忆') {
    event.preventDefault();
    if (window.SunsetRecords && typeof window.SunsetRecords.showMemoryBlockMenu === 'function') {
      Promise.resolve(window.SunsetRecords.showMemoryBlockMenu(block, event))
        .catch((error) => showToast(errorText(error)));
    }
    return;
  }
  if (!capabilityFlag(currentCapabilities, 'comment')) return;
  event.preventDefault();
  openPopover(block, event.clientX, event.clientY);
});

markdownEl.addEventListener('dblclick', (event) => {
  if (showSource || !currentSnapshot) return;
  const block = event.target.closest('.md-block');
  if (!block) return;
  if (!capabilityFlag(currentCapabilities, 'comment')) return;
  const selection = window.getSelection();
  if (selection) selection.removeAllRanges();
  openPopover(block, event.clientX, event.clientY);
});

document.addEventListener('mousedown', (event) => {
  if (popoverEl.hidden) return;
  if (event.target.closest('#comment-popover')) return;
  hidePopover();
});

commentCancelEl.addEventListener('click', hidePopover);
commentSubmitEl.addEventListener('click', () => {
  submitComment().catch((error) => showToast(errorText(error)));
});
commentInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submitComment().catch((error) => showToast(errorText(error)));
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    hidePopover();
  }
});

confirmCancelEl.addEventListener('click', () => finishDeleteConfirm(pendingConfirmId, false));
confirmOkEl.addEventListener('click', () => finishDeleteConfirm(pendingConfirmId, true));
confirmModalEl.addEventListener('click', (event) => {
  if (event.target === confirmModalEl) finishDeleteConfirm(pendingConfirmId, false);
});

unsavedCancelEl.addEventListener('click', () => closeUnsavedDialog('cancel'));
unsavedDiscardEl.addEventListener('click', () => closeUnsavedDialog('discard'));
unsavedSaveEl.addEventListener('click', () => closeUnsavedDialog('save'));
unsavedModalEl.addEventListener('click', (event) => {
  if (event.target === unsavedModalEl) closeUnsavedDialog('cancel');
});

newFileCancelEl.addEventListener('click', () => hideNewFileDialog(null));
newFileSubmitEl.addEventListener('click', () => {
  submitNewFile().catch((error) => showToast(errorText(error)));
});
newFileInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitNewFile().catch((error) => showToast(errorText(error)));
  }
});
newFileModalEl.addEventListener('click', (event) => {
  if (event.target === newFileModalEl) hideNewFileDialog(null);
});

mcpCancelEl.addEventListener('click', hideMcpModal);
mcpSaveEl.addEventListener('click', () => {
  saveMcpSettings().catch((error) => showToast(errorText(error)));
});
mcpEnabledEl.addEventListener('change', updateMcpEnabledText);
mcpPortEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    saveMcpSettings().catch((error) => showToast(errorText(error)));
  }
});
mcpModalEl.addEventListener('click', (event) => {
  if (event.target === mcpModalEl) hideMcpModal();
});

aboutCloseEl.addEventListener('click', hideAboutModal);
aboutModalEl.addEventListener('click', (event) => {
  if (event.target === aboutModalEl) hideAboutModal();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!unsavedModalEl.hidden) {
      closeUnsavedDialog('cancel');
      return;
    }
    if (!searchPanelEl.hidden) {
      closeSearch();
      return;
    }
    if (!confirmModalEl.hidden) {
      finishDeleteConfirm(pendingConfirmId, false);
      return;
    }
    if (document.querySelector('.menu.open')) {
      closeMenus();
      return;
    }
    if (!newFileModalEl.hidden) {
      hideNewFileDialog(null);
      return;
    }
    if (!mcpModalEl.hidden) {
      hideMcpModal();
      return;
    }
    if (!aboutModalEl.hidden) {
      hideAboutModal();
      return;
    }
    if (!recordModalEl.hidden) {
      if (window.SunsetRecords && typeof window.SunsetRecords.closeDialog === 'function') {
        window.SunsetRecords.closeDialog();
      }
      return;
    }
    if (!popoverEl.hidden) {
      hidePopover();
      return;
    }
    if (!treeContextMenuEl.hidden) {
      if (window.SunsetRecords && typeof window.SunsetRecords.hideMenu === 'function') {
        window.SunsetRecords.hideMenu();
      }
    }
    return;
  }

  if (event.key === 'F3') {
    if (!searchPanelEl.hidden && searchMatches.length) {
      event.preventDefault();
      stepSearch(event.shiftKey ? -1 : 1);
    }
    return;
  }
  const modifier = event.ctrlKey || event.metaKey;
  if (!modifier) return;
  const key = event.key.toLowerCase();
  if (key === 'o') {
    event.preventDefault();
    openDirectory().catch((error) => showToast(errorText(error)));
    return;
  }
  if (key === 'f') {
    event.preventDefault();
    openSearch(false);
    return;
  }
  if (key === 'h') {
    event.preventDefault();
    openSearch(true);
  }
});

document.addEventListener('wheel', (event) => {
  if (!(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  if (event.deltaY === 0) return;
  const now = Date.now();
  if (now - wheelAt < 90) return;
  wheelAt = now;
  const next = window.SunsetZoom.stepLevel(event.deltaY < 0 ? 1 : -1);
  applyZoom(next);
}, { passive: false });

bindSplitter(splitterEl, {
  getWidth: () => sidebarEl.getBoundingClientRect().width,
  setWidth: (width) => {
    const value = Math.max(160, Math.min(460, width));
    sidebarEl.style.flexBasis = `${value}px`;
    sidebarEl.style.width = `${value}px`;
  }
});

bindSplitter(commentSplitterEl, {
  invert: true,
  getWidth: () => commentPaneEl.getBoundingClientRect().width,
  setWidth: (width) => {
    const value = Math.max(200, Math.min(560, width));
    commentPaneEl.style.flexBasis = `${value}px`;
    commentPaneEl.style.width = `${value}px`;
  }
});

bootstrap().catch((error) => {
  showToast(errorText(error));
});
