const folderTreeEl = document.getElementById('folder-tree');
const directoryStatusEl = document.getElementById('directory-status');
const outlineEl = document.getElementById('outline');
const memoryPanelEl = document.getElementById('memory-panel');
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
const wysiwygToolbarEl = document.getElementById('wysiwyg-toolbar');
const wysiwygTableGroupEl = document.getElementById('wysiwyg-table-group');
const docScrollEl = document.getElementById('doc-scroll');
const markdownEl = document.getElementById('markdown');
const menubarEl = document.getElementById('menubar');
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
const aboutModalEl = document.getElementById('about-modal');
const aboutOsEl = document.getElementById('about-os');
const aboutVersionEl = document.getElementById('about-version');
const aboutCloseEl = document.getElementById('about-close');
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
let activeEditor = null;
let draftSource = '';
let hasDraft = false;
let editorDirty = false;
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
let pendingConfirmId = null;
const confirmQueue = [];

function errorText(error) {
  return String(error && error.message ? error.message : error).replace(
    /^Error invoking remote method '[^']+':\s*(Error:\s*)?/,
    ''
  );
}

function normalizePosixPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function pathSegmentsUnderRoot(targetPath) {
  if (!rootDirectory || !targetPath) return [];

  const root = normalizePosixPath(rootDirectory);
  const target = normalizePosixPath(targetPath);

  if (!target.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return [];
  return target.slice(root.length + 1).split('/').filter(Boolean);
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
  window.SunsetCommentsPanel?.applyCommentMarkers();
}

// 内容渲染完成的统一收尾：同步工具栏/搜索可用性，并重建搜索高亮。
// 任何重建 markdownEl 内容的路径，结束时都要走这里，
// 否则旧的 <mark> 会指向已经被替换掉的节点。
function finishContentRender() {
  updateEditControls();
  window.SunsetSearchPanel?.refreshIfOpen();
}

function renderMarkdown() {
  const renderId = ++renderToken;

  if (!currentSnapshot) {
    destroyActiveEditor();
    window.SunsetSearchPanel?.close();
    finishContentRender();
    return;
  }

  if (window.SunsetDiffView?.isActive()) {
    destroyActiveEditor();
    window.SunsetDiffView.render();
    return;
  }

  const desiredEditorKind = showSource
    ? (canEditSourceNow() ? 'source' : null)
    : (canEditWysiwygNow() ? 'wysiwyg' : null);

  if (desiredEditorKind) {
    if (activeEditor && activeEditor.kind === desiredEditorKind) {
      updateEditControls();
      return;
    }
    if (!activeEditor && !hasDraft) {
      draftSource = currentSource;
      editorDirty = false;
    }
    hasDraft = true;
    mountActiveEditor(desiredEditorKind);
    return;
  }

  destroyActiveEditor();
  hasDraft = false;
  editorDirty = false;
  draftSource = '';
  updateSourceDirty();
  docScrollEl.classList.remove('is-message');
  markdownEl.classList.remove('has-message', 'is-editing', 'is-wysiwyg', 'is-source-editing');
  markdownEl.replaceChildren();

  if (showSource) {
    renderSource(currentSource);
    finishContentRender();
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

    if (window.SunsetMarkdownView?.isMermaidToken(mdToken)) {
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
              const headers = table.tHead?.rows[0]?.cells;
              if (
                headers?.length === 2 &&
                headers[0].textContent.trim() === '字段' &&
                headers[1].textContent.trim() === '内容'
              ) {
                table.classList.add('field-table');
              }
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

  window.SunsetCommentsPanel?.applyCommentMarkers();
  finishContentRender();
  const isCurrentRender = () => renderId === renderToken;
  if (window.SunsetMarkdownView) {
    window.SunsetMarkdownView.highlightCodeBlocks?.(isCurrentRender);
    window.SunsetMarkdownView.renderMermaidBlocks(
      mermaidBlocks,
      isCurrentRender
    ).finally(() => window.SunsetMarkdownView.typesetMath(isCurrentRender));
  }
}

function showDocMessage(title, hint) {
  destroyActiveEditor();
  window.SunsetSearchPanel?.close();
  markdownEl.classList.remove('is-editing', 'is-wysiwyg', 'is-source-editing');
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

function applyCapabilitiesUi({ syncEditor = true } = {}) {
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
  window.SunsetCommentsPanel?.renderComments();
  if (syncEditor) syncEditorModeWithState();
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
    window.SunsetCommentsPanel?.hidePopover();
  }

  // 只有切到旧快照（stale）时强制退出编辑，因为写入只允许最大版本。
  if (status === 'stale' && isEditing()) {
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

  // 若正在编辑且有未保存修改时切换为非编辑态，先确认保存或放弃
  if (isSourceDirty() && status !== 'editable') {
    const ok = await confirmLeaveEditing({
      detail: '切换状态前需要保存或放弃当前修改。',
      saveLabel: '保存并切换',
    });
    if (!ok) {
      docStatusEl.value = currentDocStatus || 'editable';
      return;
    }
  }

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

// 基础编辑能力判断（与源码/预览无关）：类型允许 + 最新版本 + 无评论锁。
function hasBaseEditPermission() {
  if (!currentSnapshot) return false;

  const caps = currentCapabilities?.capabilities || {};
  // guiSourceEdit 由主进程按文档类型算好：自由文本看 writeSource，
  // 非版本化结构化文档看 writeEntries。版本化结构化文档仍不开放。
  if (caps.guiSourceEdit !== true) return false;

  const freeTextNonVersioned =
    currentCapabilities?.versioned === false &&
    currentCapabilities?.editMode === 'free-text';
  const commentCount = window.SunsetCommentsPanel?.getComments().length || 0;
  if (!freeTextNonVersioned && commentCount > 0) return false;

  const latest = documentVersions[0];
  if (!latest) return false;

  return (
    latest.filePath.toLowerCase() === currentSnapshot.filePath.toLowerCase()
  );
}

// 源码模式允许编辑（保留原逻辑：不受编辑/评审/基线状态限制，仅受版本与评论锁限制）
function canEditSourceNow() {
  return hasBaseEditPermission();
}

// 预览态自动进入 WYSIWYG：所有允许 GUI 编辑且处于 editable 状态的文档（含自由文本与非版本化结构化文档如项目记忆/代码提交/问题跟踪）均自动开启。
// review / baseline / stale 或存在评论锁、或版本化结构化文档自动保持只读带行号视图。
function canEditWysiwygNow() {
  if (!hasBaseEditPermission()) return false;
  return currentDocStatus === 'editable';
}

function isEditing() {
  return Boolean(activeEditor);
}

// 是否允许替换：编辑器处于激活状态且仍具编辑权限。
function canReplaceSource() {
  if (!activeEditor) return false;
  return activeEditor.kind === 'source' ? canEditSourceNow() : canEditWysiwygNow();
}

function syncEditorModeWithState() {
  if (!currentSnapshot || window.SunsetDiffView?.isActive()) return;

  const desiredKind = showSource
    ? (canEditSourceNow() ? 'source' : null)
    : (canEditWysiwygNow() ? 'wysiwyg' : null);
  const currentKind = activeEditor ? activeEditor.kind : null;

  if (desiredKind === currentKind) return;

  // 若因评论锁或状态变更导致不能继续编辑，安全退出并重绘只读视图
  if (!desiredKind && activeEditor) {
    leaveSourceEditing();
    renderMarkdown();
    return;
  }

  // 若状态/权限就绪且当前无未保存编辑，自动切换进对应编辑器
  if (desiredKind && !activeEditor) {
    renderMarkdown();
  }
}

const TOOLBAR_FORMAT_MAP = {
  h1: (fmt) => fmt.heading === 1,
  h2: (fmt) => fmt.heading === 2,
  h3: (fmt) => fmt.heading === 3,
  paragraph: (fmt) => fmt.paragraph,
  bold: (fmt) => fmt.bold,
  italic: (fmt) => fmt.italic,
  strike: (fmt) => fmt.strike,
  code: (fmt) => fmt.code,
  blockquote: (fmt) => fmt.blockquote,
  'bullet-list': (fmt) => fmt.bulletList,
  'ordered-list': (fmt) => fmt.orderedList,
  'task-list': (fmt) => fmt.taskList,
  'code-block': (fmt) => fmt.codeBlock,
};

function isStructuredFieldDoc() {
  return currentCapabilities?.editMode === 'structured';
}

function updateWysiwygToolbarState(fmt) {
  if (!wysiwygToolbarEl) return;
  for (const btn of wysiwygToolbarEl.querySelectorAll('.wysiwyg-btn[data-cmd]')) {
    const check = TOOLBAR_FORMAT_MAP[btn.dataset.cmd];
    if (!check) continue;
    const active = Boolean(fmt && check(fmt));
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  if (wysiwygTableGroupEl) {
    wysiwygTableGroupEl.hidden = !(fmt && fmt.inTable);
    const structured = isStructuredFieldDoc();
    for (const cmd of ['table-add-col', 'table-del-col', 'table-delete']) {
      const btn = wysiwygTableGroupEl.querySelector(`[data-cmd="${cmd}"]`);
      if (btn) btn.hidden = structured;
    }
  }
}

function destroyActiveEditor() {
  if (activeEditor) {
    activeEditor.destroy();
    activeEditor = null;
  }
  updateWysiwygToolbarState(null);
  if (wysiwygToolbarEl) wysiwygToolbarEl.hidden = true;
  if (wysiwygTableGroupEl) wysiwygTableGroupEl.hidden = true;
  markdownEl.classList.remove('is-editing', 'is-wysiwyg', 'is-source-editing');
}

function updateEditControls() {
  const visualLabel = canEditWysiwygNow() ? '编辑' : '预览';
  sourceToggleEl.hidden = false;
  sourceToggleEl.textContent = showSource ? visualLabel : '源码';
  sourceToggleEl.title = showSource
    ? `切换到${visualLabel}视图 (Ctrl+/)`
    : '切换到源码视图 (Ctrl+/)';
  sourceToggleEl.classList.toggle('active', showSource);

  if (wysiwygToolbarEl) {
    const showToolbar =
      window.SunsetMarkdownView?.getSettings?.().showToolbar !== false;
    wysiwygToolbarEl.hidden = !(
      showToolbar &&
      !showSource &&
      activeEditor?.kind === 'wysiwyg'
    );
  }

  window.SunsetDiffView?.updateToggle();
  window.SunsetSearchPanel?.updateAvailability();
}

function mountActiveEditor(kind) {
  destroyActiveEditor();
  if (!window.SunsetEditor) {
    showToast('编辑器内核未加载，请运行 npm run vendor');
    updateEditControls();
    return;
  }

  docScrollEl.classList.remove('is-message');
  markdownEl.classList.remove('has-message');
  markdownEl.classList.add('is-editing');
  markdownEl.replaceChildren();

  const renderSettings = window.SunsetMarkdownView?.getSettings?.() || {};
  const wrapCode = renderSettings.wrapCode === true;
  const breaks = renderSettings.breaks === true;

  if (kind === 'source') {
    markdownEl.classList.add('is-source-editing');
    const host = document.createElement('div');
    host.className = 'source-editor-wrap cm-source-wrap';
    markdownEl.append(host);

    activeEditor = window.SunsetEditor.createSourceEditor({
      mountEl: host,
      initialValue: draftSource,
      wrapCode,
      onChange: () => {
        if (!activeEditor) return;
        draftSource = activeEditor.getValue();
        editorDirty = draftSource !== currentSource;
        updateSourceDirty();
        if (window.SunsetSearchPanel?.isOpen()) window.SunsetSearchPanel.schedule();
      },
      onSave: () => {
        saveSourceEditing();
      },
      onToggleSource: () => {
        if (currentSnapshot) sourceToggleEl.click();
      },
    });
  } else {
    markdownEl.classList.add('is-wysiwyg');
    const host = document.createElement('div');
    host.className = 'wysiwyg-editor-host';
    markdownEl.append(host);

    activeEditor = window.SunsetEditor.createWysiwygEditor({
      mountEl: host,
      initialMarkdown: draftSource,
      initialDirty: editorDirty,
      wrapCode,
      breaks,
      onChange: (dirty = true) => {
        editorDirty = Boolean(dirty);
        updateSourceDirty();
        if (window.SunsetSearchPanel?.isOpen()) window.SunsetSearchPanel.schedule();
      },
      onSave: () => {
        saveSourceEditing();
      },
      onFormatStateChange: (fmt) => {
        updateWysiwygToolbarState(fmt);
      },
    });
  }

  if (!window.SunsetSearchPanel?.isOpen()) activeEditor.focus();
  updateSourceDirty();
  finishContentRender();
}

function updateSourceDirty() {
  const dirty = isSourceDirty();
  sourceDirtyEl.hidden = !dirty;
  sourceDirtyEl.title = dirty ? '点击保存修改 (Ctrl+S)' : '';
}

sourceDirtyEl?.addEventListener('click', () => {
  if (isSourceDirty()) {
    saveSourceEditing();
  }
});

function isSourceDirty() {
  return Boolean(activeEditor && editorDirty);
}

function leaveSourceEditing() {
  hasDraft = false;
  editorDirty = false;
  draftSource = '';
  destroyActiveEditor();
  updateSourceDirty();
}

async function saveSourceEditing() {
  if (!isEditing() || !currentSnapshot) return true;

  const content = editorDirty ? activeEditor.getValue() : currentSource;

  try {
    await window.sunset.writeMarkdown(
      rootDirectory,
      currentSnapshot.filePath,
      content
    );
    // 不重建编辑器：保持光标、滚动位置和撤销历史
    currentSource = content;
    draftSource = content;
    editorDirty = false;
    activeEditor?.markClean?.();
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
  if (!isEditing()) return true;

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
    if (activeEditor) activeEditor.focus();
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
      window.SunsetCommentsPanel?.focusLine(item.line);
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
  if (memoryPanelEl) memoryPanelEl.hidden = view !== 'memory';

  if (view === 'outline') {
    renderOutline();
  } else if (view === 'memory') {
    window.SunsetMemoryPanel?.refresh();
  } else {
    renderTree();
  }
}

for (const tab of sidebarTabEls) {
  tab.addEventListener('click', () => setSidebarView(tab.dataset.view));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...sidebarTabEls];
    const currentIdx = tabs.indexOf(tab);
    let next = tab;
    if (event.key === 'Home') next = tabs[0];
    else if (event.key === 'End') next = tabs[tabs.length - 1];
    else if (event.key === 'ArrowRight') next = tabs[(currentIdx + 1) % tabs.length];
    else if (event.key === 'ArrowLeft') next = tabs[(currentIdx - 1 + tabs.length) % tabs.length];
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

async function resolveSnapshotStatusAndCapabilities(snapshot) {
  if (!snapshot || !selectedFolder || documentVersions.length === 0) {
    return { status: null, caps: null };
  }

  let status;
  if (snapshot.version !== documentVersions[0].version) {
    status = 'stale';
  } else {
    try {
      const state = await window.sunset.getDocumentState(
        rootDirectory,
        selectedFolder.path
      );
      status = state.status || 'baseline';
    } catch {
      status = 'baseline';
    }
  }

  let caps = null;
  try {
    caps = await window.sunset.getCapabilities(
      rootDirectory,
      selectedFolder.path,
      status
    );
  } catch {
    caps = null;
  }

  return { status, caps };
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
    const [result, meta] = await Promise.all([
      window.sunset.readMarkdown(rootDirectory, snapshot.filePath),
      resolveSnapshotStatusAndCapabilities(snapshot),
    ]);
    if (token !== snapshotLoadToken) return;

    currentSnapshot = snapshot;
    currentSource =
      typeof result?.content === 'string' ? result.content : '';
    hasDraft = false;
    draftSource = '';
    editorDirty = false;
    destroyActiveEditor();
    currentDocStatus = meta.status || null;
    currentCapabilities = meta.caps;
    ++capabilitiesLoadToken;
    if (currentDocStatus !== 'review') {
      window.SunsetCommentsPanel?.hidePopover();
    }
    const comments = Array.isArray(result?.comments) ? result.comments : [];
    window.SunsetCommentsPanel?.setComments(snapshot.filePath, comments);
    applyCapabilitiesUi({ syncEditor: false });
    renderMarkdown();
    if (!showSource && !window.SunsetDiffView?.isActive()) {
      docScrollEl.scrollTop = readingPositions.get(snapshot.filePath) || 0;
    }
    renderOutline();
    reportViewContext();
  } catch (error) {
    if (token !== snapshotLoadToken) return;
    currentSnapshot = null;
    currentSource = '';
    window.SunsetCommentsPanel?.hidePopover();
    showDocMessage('读取文件失败', errorText(error));
    window.SunsetCommentsPanel?.renderComments();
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
  window.SunsetDiffView?.setActive(false);

  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  window.SunsetCommentsPanel?.hidePopover();
  updateStatusSelect(null);
  renderSnapshotOptions([]);
  showDocMessage('正在扫描文件夹…', '');
  window.SunsetCommentsPanel?.renderComments();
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
  window.SunsetDiffView?.setActive(false);
  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  updateStatusSelect(null);
  renderSnapshotOptions([]);
  showDocMessage(title, hint);
  window.SunsetCommentsPanel?.renderComments();
  renderOutline();
}

async function refreshAfterFilesystemChange() {
  if (!rootDirectory || !selectedFolder) return;
  if (isSourceDirty()) return;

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
    window.SunsetCommentsPanel?.hidePopover();
    updateStatusSelect(null);
    updateEditControls();
    window.SunsetCommentsPanel?.renderComments();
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

  if (payload.kind === 'checkpoint') {
    window.SunsetMemoryPanel?.refreshIfVisible();
    return;
  }

  await refreshTree();
  window.SunsetMemoryPanel?.refreshIfVisible();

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
  const category =
    segments.length > 1
      ? segments.slice(0, -1).join('/')
      : (segments[0] ?? null);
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
      if (isSourceDirty()) {
        if (payload.kind === 'comments') {
          try {
            const result = await window.sunset.readMarkdown(
              rootDirectory,
              currentSnapshot.filePath
            );
            const comments = Array.isArray(result?.comments)
              ? result.comments
              : [];
            window.SunsetCommentsPanel?.setComments(
              currentSnapshot.filePath,
              comments
            );
            window.SunsetCommentsPanel?.renderComments();
          } catch {
            // ignore transient read errors while editing
          }
          await refreshVersionStatus();
        } else {
          showToast('外部已更新当前文档，请先保存或放弃本地修改后刷新');
        }
        return;
      }
      await loadSnapshot(currentSnapshot);
    } else {
      await refreshVersionStatus();
    }
    return;
  }

  await refreshVersionStatus();
}

iterateButtonEl.addEventListener('click', () => {
  iterateDocument();
});

wysiwygToolbarEl?.addEventListener('click', (event) => {
  const btn = event.target.closest('.wysiwyg-btn');
  if (!btn || !activeEditor || activeEditor.kind !== 'wysiwyg') return;
  const cmd = btn.dataset.cmd;
  switch (cmd) {
    case 'h1': activeEditor.setHeading(1); break;
    case 'h2': activeEditor.setHeading(2); break;
    case 'h3': activeEditor.setHeading(3); break;
    case 'paragraph': activeEditor.setParagraph(); break;
    case 'bold': activeEditor.toggleBold(); break;
    case 'italic': activeEditor.toggleItalic(); break;
    case 'strike': activeEditor.toggleStrike(); break;
    case 'code': activeEditor.toggleInlineCode(); break;
    case 'blockquote': activeEditor.toggleBlockquote(); break;
    case 'bullet-list': activeEditor.toggleBulletList(); break;
    case 'ordered-list': activeEditor.toggleOrderedList(); break;
    case 'task-list': activeEditor.insertTaskList(); break;
    case 'code-block': activeEditor.insertCodeBlock(); break;
    case 'math-block': activeEditor.insertMathBlock(); break;
    case 'table': activeEditor.insertTable(3, 3); break;
    case 'hr': activeEditor.insertHr(); break;
    case 'table-add-row': activeEditor.addTableRow(); break;
    case 'table-add-col': activeEditor.addTableColumn(); break;
    case 'table-del-row': activeEditor.deleteTableRow(); break;
    case 'table-del-col': activeEditor.deleteTableColumn(); break;
    case 'table-delete': activeEditor.deleteTable(); break;
  }
});

sourceToggleEl.addEventListener('click', async () => {
  window.SunsetDiffView?.setActive(false);

  if (showSource) {
    // 源码 → 预览：如果预览态也支持 WYSIWYG，直接同步草稿无缝互切；
    // 否则（如基线/评审/结构化文档的只读预览）先保存源码再退出编辑。
    if (activeEditor?.kind === 'source') {
      if (canEditWysiwygNow()) {
        draftSource = editorDirty ? activeEditor.getValue() : currentSource;
        hasDraft = true;
        showSource = false;
        destroyActiveEditor();
      } else {
        if (editorDirty) {
          const ok = await confirmLeaveEditing({
            detail: '当前文档为只读预览态，切回预览前请选择保存或放弃本次源码修改。',
            saveLabel: '保存并切回',
          });
          if (!ok) {
            updateEditControls();
            return;
          }
        } else {
          leaveSourceEditing();
        }
        showSource = false;
      }
    } else {
      showSource = false;
    }
  } else {
    // 预览/WYSIWYG → 源码：若当前在 WYSIWYG 编辑中，同步草稿到 CodeMirror 6
    if (activeEditor?.kind === 'wysiwyg' && canEditSourceNow()) {
      draftSource = editorDirty ? activeEditor.getValue() : currentSource;
      hasDraft = true;
      showSource = true;
      destroyActiveEditor();
    } else {
      showSource = true;
    }
  }

  window.SunsetCommentsPanel?.hidePopover();
  renderMarkdown();
  updateEditControls();
});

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
  if (
    currentCapabilities?.typeId === 'project-memory' &&
    activeEditor?.kind === 'wysiwyg'
  ) {
    if (isSourceDirty()) {
      event.preventDefault();
      showToast('当前有未保存修改，请先保存后再删除记忆条目');
      return;
    }
    const pmRoot = markdownEl.querySelector('.ProseMirror');
    let el = event.target instanceof Element ? event.target : event.target?.parentElement;
    while (el && el.parentElement !== pmRoot) {
      el = el.parentElement;
    }
    let headingEl = el;
    while (headingEl && headingEl.tagName !== 'H2') {
      headingEl = headingEl.previousElementSibling;
    }
    if (headingEl && headingEl.tagName === 'H2') {
      event.preventDefault();
      window.SunsetRecords.showMemoryBlockMenu(null, event, {
        title: headingEl.textContent.trim(),
      });
    }
    return;
  }

  const block = event.target.closest('.md-block');
  if (!block) return;
  event.preventDefault();

  if (currentCapabilities?.typeId === 'project-memory') {
    window.SunsetRecords.showMemoryBlockMenu(block, event);
    return;
  }

  window.SunsetCommentsPanel?.openPopover(block, event.clientX, event.clientY);
});

markdownEl.addEventListener('dblclick', (event) => {
  const block = event.target.closest('.md-block');
  if (!block) return;
  event.preventDefault();
  window.SunsetCommentsPanel?.openPopover(block, event.clientX, event.clientY);
});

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
  window.SunsetMemoryPanel?.refreshIfVisible();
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
  window.SunsetDiffView?.setActive(false);
  window.SunsetCommentsPanel?.clearComments();
  window.SunsetCommentsPanel?.hidePopover();

  resetPreview('未打开目录', '请通过「文件 → 打开目录」选择根目录');
  updateEditControls();
  await refreshTree();
  window.SunsetMemoryPanel?.refreshIfVisible();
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
    window.SunsetMarkdownView?.toggleRenderSetting(item.dataset.render);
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
    window.SunsetSearchPanel?.open();
  } else if (item.dataset.action === 'replace') {
    window.SunsetSearchPanel?.open({ replace: true });
  } else if (item.dataset.action === 'mcp-settings') {
    window.SunsetMcpModal?.open();
  } else if (item.dataset.action === 'embedding-settings') {
    window.SunsetEmbeddingModal?.open();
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
      else if (modal === window.SunsetMcpModal?.getElement()) {
        window.SunsetMcpModal.close();
      } else if (modal === window.SunsetEmbeddingModal?.getElement()) {
        window.SunsetEmbeddingModal.close();
      } else if (modal === aboutModalEl) hideAboutModal();
      else window.SunsetRecords.closeDialog();
    }
    return;
  }
  const withModifier = event.ctrlKey || event.metaKey;

  if (withModifier && !event.altKey && event.key.toLowerCase() === 's') {
    if (isEditing()) {
      event.preventDefault();
      saveSourceEditing();
      return;
    }
  }
  if (withModifier && !event.altKey && !event.shiftKey && (event.key === '/' || event.code === 'Slash')) {
    if (currentSnapshot) {
      event.preventDefault();
      sourceToggleEl.click();
      return;
    }
  }
  if (withModifier && !event.altKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    window.SunsetSearchPanel?.open();
    return;
  }
  if (withModifier && !event.altKey && event.key.toLowerCase() === 'h') {
    event.preventDefault();
    window.SunsetSearchPanel?.open({ replace: true });
    return;
  }
  if (event.key === 'F3') {
    event.preventDefault();
    window.SunsetSearchPanel?.step(event.shiftKey ? -1 : 1);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    openDirectory();
  }
  if (event.key === 'Escape') {
    if (window.SunsetSearchPanel?.isOpen()) {
      event.preventDefault();
      window.SunsetSearchPanel.close();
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

if (window.SunsetMarkdownView) {
  window.SunsetMarkdownView.init({
    menubarEl,
    markdownEl,
    docScrollEl,
    isShowingSource: () => showSource,
    isEditing,
    onRenderSettingsChanged: (settings) => {
      activeEditor?.setWrapCode?.(settings.wrapCode);
      if (activeEditor?.kind === 'wysiwyg') {
        activeEditor.setBreaks?.(
          settings.breaks,
          editorDirty ? undefined : currentSource
        );
      }
      updateEditControls();
    },
    renderMarkdown,
    errorText,
  });
}

if (window.SunsetSearchPanel) {
  window.SunsetSearchPanel.init({
    markdownEl,
    docScrollEl,
    getCurrentSnapshot: () => currentSnapshot,
    getActiveEditor: () => activeEditor,
    canReplaceSource,
    showToast,
  });
}

if (window.SunsetMcpModal) {
  window.SunsetMcpModal.init({
    showToast,
    errorText,
  });
}

if (window.SunsetEmbeddingModal) {
  window.SunsetEmbeddingModal.init({
    showToast,
    errorText,
  });
}

if (window.SunsetDiffView) {
  window.SunsetDiffView.init({
    markdownEl,
    docScrollEl,
    getRootDirectory: () => rootDirectory,
    getCurrentSnapshot: () => currentSnapshot,
    getDocumentVersions: () => documentVersions,
    isShowingSource: () => showSource,
    isEditing,
    setShowSource: (value) => {
      showSource = Boolean(value);
    },
    confirmLeaveEditing,
    renderMarkdown,
    finishContentRender,
    showDocMessage,
    errorText,
  });
}

if (window.SunsetCommentsPanel) {
  window.SunsetCommentsPanel.init({
    markdownEl,
    getRootDirectory: () => rootDirectory,
    getCurrentSnapshot: () => currentSnapshot,
    getCurrentCapabilities: () => currentCapabilities,
    getActiveEditor: () => activeEditor,
    getCurrentSource: () => (activeEditor && editorDirty ? activeEditor.getValue() : currentSource),
    canAddCommentNow,
    canModifyCommentNow,
    commentBlockedMessage,
    updateEditControls,
    showToast,
    errorText,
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

if (window.SunsetMemoryPanel && memoryPanelEl) {
  window.SunsetMemoryPanel.init({
    panelEl: memoryPanelEl,
    getRootDirectory: () => rootDirectory,
    openMemoryDocument: async (category, documentName) => {
      if (!rootDirectory) return;
      const normalized = `${category}/${documentName}`.replace(/\\/g, '/');
      const match = (function findByRel(nodes) {
        for (const node of nodes || []) {
          const rel = pathSegmentsUnderRoot(node.path).join('/');
          if (rel === normalized) return node;
          const nested = findByRel(node.children);
          if (nested) return nested;
        }
        return null;
      })(folderNodes);
      if (match) {
        expandPathTo(folderNodes, match.path);
        await selectFolderNode(match);
      } else {
        await refreshTree();
      }
    },
    showToast,
    errorText,
  });
}

document.addEventListener('sunset-theme-changed', () => {
  if (isEditing() || !currentSnapshot) return;
  renderMarkdown();
});

window.SunsetTheme.applyTheme(window.SunsetTheme.loadTheme() || 'dark');
applyZoom(window.SunsetZoom.currentLevel());
bootstrap();
