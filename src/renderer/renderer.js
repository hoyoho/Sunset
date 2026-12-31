const folderTreeEl = document.getElementById('folder-tree');
const directoryStatusEl = document.getElementById('directory-status');
const outlineEl = document.getElementById('outline');
const memoryPanelEl = document.getElementById('memory-panel');
const sidebarTabEls = document.querySelectorAll('.sidebar-tab');
const snapshotSelect = document.getElementById('snapshot-select');
const snapshotLabelEl = document.getElementById('snapshot-label');
const docStatusEl = document.getElementById('doc-status');
const statusNextEl = document.getElementById('status-next');
const commentToggleEl = document.getElementById('comment-toggle');
const docToolbar = document.querySelector('.doc-toolbar');
let changingStatus = false;
let commentOverride = null;
const iterateButtonEl = document.getElementById('iterate-button');
const sourceToggleEl = document.getElementById('source-toggle');
const sourceDirtyEl = document.getElementById('source-dirty');
const wysiwygToolbarEl = document.getElementById('wysiwyg-toolbar');
const wysiwygTableGroupEl = document.getElementById('wysiwyg-table-group');
const docScrollEl = document.getElementById('doc-scroll');
const markdownEl = document.getElementById('markdown');
const menubarEl = document.getElementById('menubar');
const unsavedModalEl = document.getElementById('unsaved-modal');
const unsavedMessageEl = document.getElementById('unsaved-message');
const unsavedDetailEl = document.getElementById('unsaved-detail');
const unsavedSaveEl = document.getElementById('unsaved-save');
const unsavedDiscardEl = document.getElementById('unsaved-discard');
const unsavedCancelEl = document.getElementById('unsaved-cancel');
let rootDirectory = null;
let initialFolders = [];
let sidebarView = 'files';
let selectedFolder = null;
let currentSnapshot = null;
let currentDocStatus = null;
let currentCapabilities = null;
let documentVersions = [];
let currentSource = '';
let showSource = false;
let assetCacheBust = 0;
const readingPositions = new Map();

function resolveActiveImageUrl(rawSrc) {
  if (!rootDirectory || !currentSnapshot?.filePath) return rawSrc || '';
  return (
    window.SunsetMarkdownView?.resolveDocumentAssetUrl?.(
      rootDirectory,
      currentSnapshot.filePath,
      rawSrc,
      assetCacheBust
    ) ?? rawSrc ?? ''
  );
}

function refreshRenderedAssets() {
  for (const img of markdownEl.querySelectorAll('img')) {
    const rawSrc = img.dataset.rawSrc;
    if (!rawSrc) continue;
    const nextUrl = resolveActiveImageUrl(rawSrc);
    if (nextUrl) {
      img.setAttribute('src', nextUrl);
    }
  }
}

async function insertDroppedOrPastedImageFile(file) {
  const targetRoot = rootDirectory;
  const targetFilePath = currentSnapshot?.filePath;
  if (!targetRoot || !targetFilePath || !window.sunset?.saveAssetByFile) {
    return null;
  }
  const mimeMap = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
  };
  const rawName = String(file.name || '').trim();
  const matchedExt = /\.(png|jpe?g|webp|gif|svg|bmp)$/i.exec(rawName);
  const mimeExt = mimeMap[String(file.type || '').toLowerCase()] || '';
  if (!matchedExt && !mimeExt) {
    showToast(`不支持的图片格式：${file.type || rawName || '未知'}`);
    return null;
  }

  let name = rawName;
  if (!name || !matchedExt || /^image\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
    const ext = mimeExt || (matchedExt ? `.${matchedExt[1].toLowerCase()}` : '.png');
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const rand = Math.random().toString(36).slice(2, 6);
    name = `img-${stamp}-${rand}${ext}`;
  }

  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });

    if (rootDirectory !== targetRoot || currentSnapshot?.filePath !== targetFilePath) {
      return null;
    }

    const dotIdx = name.lastIndexOf('.');
    const stem = dotIdx > 0 ? name.slice(0, dotIdx) : name;
    const ext = dotIdx > 0 ? name.slice(dotIdx) : '.png';

    let saved = null;
    let attemptName = name;
    for (let suffix = 1; suffix <= 20; suffix += 1) {
      if (suffix > 1) {
        attemptName =
          suffix < 20
            ? `${stem}-${suffix}${ext}`
            : `${stem}-${Date.now().toString(36)}${ext}`;
      }
      try {
        saved = await window.sunset.saveAssetByFile(targetRoot, targetFilePath, {
          name: attemptName,
          dataBase64: dataUrl,
          overwrite: false,
        });
        break;
      } catch (err) {
        if (/附件已存在/.test(errorText(err)) && suffix < 20) {
          continue;
        }
        throw err;
      }
    }
    if (!saved) return null;

    assetCacheBust += 1;
    showToast(`已插入附件：${saved.relativePath}`);
    return {
      src: saved.encodedRelativePath || saved.relativePath,
      alt: saved.name.replace(/\.[^.]+$/, ''),
    };
  } catch (error) {
    showToast(`插入附件失败：${errorText(error)}`);
    return null;
  }
}

function captureReadingPosition() {
  if (!currentSnapshot?.filePath || showSource || window.SunsetLogViewer?.isActive?.()) {
    return null;
  }
  return {
    key: currentSnapshot.filePath,
    top: docScrollEl.scrollTop,
  };
}

function commitReadingPosition(saved) {
  if (!saved?.key) return;
  readingPositions.delete(saved.key);
  readingPositions.set(saved.key, saved.top);
  if (readingPositions.size > 100) {
    readingPositions.delete(readingPositions.keys().next().value);
  }
}

function rememberReadingPosition() {
  commitReadingPosition(captureReadingPosition());
}
const folderLoadGuard = window.SunsetRequestGuard.create();
const snapshotLoadGuard = window.SunsetRequestGuard.create();
const statusLoadGuard = window.SunsetRequestGuard.create();
const capabilitiesLoadGuard = window.SunsetRequestGuard.create();
const renderGuard = window.SunsetRequestGuard.create();
const fsRefreshGuard = window.SunsetRequestGuard.create();
const snapshotSelectGuard = window.SunsetRequestGuard.create();
let iteratingDocument = false;

const editorCtrl = window.SunsetEditorController;
const treeView = window.SunsetTreeView;
const confirmModal = window.SunsetConfirmModal;
const shellChrome = window.SunsetShellChrome;
const fileDialogs = window.SunsetFileDialogs;
const docInteractions = window.SunsetDocInteractions;
const showToast = (message) => shellChrome.showToast(message);
const showNewFileDialog = (parent = selectedFolder, mode = 'file') =>
  fileDialogs.show(parent, mode);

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
function finishContentRender({ deferSearchRefresh = false } = {}) {
  editorCtrl.updateEditControls();
  if (sidebarView === 'outline') {
    renderOutline();
  }
  if (!deferSearchRefresh) {
    window.SunsetSearchPanel?.refreshIfOpen();
  }
}

function renderMarkdown({ preserveScroll = null } = {}) {
  const isCurrentRender = renderGuard.next();

  if (!currentSnapshot) {
    window.SunsetLogViewer?.destroy?.();
    editorCtrl.destroy();
    window.SunsetSearchPanel?.close();
    finishContentRender();
    return;
  }

  if (window.SunsetDiffView?.isActive()) {
    window.SunsetLogViewer?.destroy?.();
    editorCtrl.destroy();
    window.SunsetDiffView.render();
    return;
  }

  const desiredEditorKind = showSource
    ? (canEditSourceNow() ? 'source' : null)
    : (canEditWysiwygNow() ? 'wysiwyg' : null);

  if (!desiredEditorKind && editorCtrl.isDirty()) {
    editorCtrl.warnExternalChange('文档已转为只读。请先复制草稿，再切换文档或迭代新版本。');
    return;
  }

  if (desiredEditorKind) {
    window.SunsetLogViewer?.destroy?.();
    const active = editorCtrl.getActiveEditor();
    if (active && active.kind === desiredEditorKind) {
      editorCtrl.updateEditControls();
      return;
    }
    editorCtrl.ensureDraftFromCurrent();
    editorCtrl.mount(desiredEditorKind);
    return;
  }

  if (window.SunsetLogViewer?.isActiveFor?.(currentSnapshot.filePath)) {
    editorCtrl.leave();
    finishContentRender({ deferSearchRefresh: true });
    return;
  }

  window.SunsetLogViewer?.destroy?.();
  editorCtrl.leave();
  docScrollEl.classList.remove('is-message');
  markdownEl.classList.remove(
    'has-message',
    'is-editing',
    'is-wysiwyg',
    'is-source-editing',
    'is-source-view',
    'is-raw-log'
  );
  markdownEl.replaceChildren();

  const rawLog = isRawLogDocument();
  if (showSource || rawLog) {
    markdownEl.classList.add('is-source-view');
    if (rawLog) markdownEl.classList.add('is-raw-log');
    renderSource(currentSource);
    finishContentRender();
    if (preserveScroll) {
      docScrollEl.scrollTop = preserveScroll.top;
      docScrollEl.scrollLeft = preserveScroll.left || 0;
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
      const fragment = DOMPurify.sanitize(marked.parser([mdToken]), {
        RETURN_DOM_FRAGMENT: true,
        ALLOW_DATA_ATTR: false,
        SANITIZE_NAMED_PROPS: true,
        FORBID_TAGS: [
          'style',
          'form',
          'button',
          'textarea',
          'select',
          'option',
          'dialog',
          'iframe',
          'object',
          'embed',
          'audio',
          'video',
          'picture',
          'source',
          'base',
          'meta',
          'link',
          'svg',
          'image',
          'use',
        ],
        FORBID_ATTR: ['style', 'id', 'name', 'srcset', 'background'],
      });

      for (const el of fragment.querySelectorAll('[class]')) {
        if (el.tagName === 'CODE') {
          const langClasses = Array.from(el.classList).filter((c) =>
            /^language-[A-Za-z0-9_+-]+$/.test(c)
          );
          if (langClasses.length > 0) {
            el.className = langClasses.join(' ');
          } else {
            el.removeAttribute('class');
          }
        } else {
          el.removeAttribute('class');
        }
      }

      for (const input of fragment.querySelectorAll('input')) {
        if (String(input.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
          input.remove();
        } else {
          input.setAttribute('disabled', '');
        }
      }

      const hasContent =
        fragment &&
        fragment.childNodes.length > 0 &&
        (fragment.textContent.trim().length > 0 ||
          Boolean(fragment.querySelector('img, hr, table, input, br')));

      if (hasContent) {
        for (const img of fragment.querySelectorAll('img')) {
          const rawSrc = img.getAttribute('src') || '';
          img.dataset.rawSrc = rawSrc;
          const resolvedUrl = resolveActiveImageUrl(rawSrc);
          if (resolvedUrl) {
            img.setAttribute('src', resolvedUrl);
          } else {
            img.removeAttribute('src');
          }
        }
        for (const table of fragment.querySelectorAll('table')) {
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

        const block = createMarkdownBlock(
          line,
          (body) => {
            body.append(fragment);
          },
          endLine
        );
        markdownEl.append(block);
      }
    }

    line += newlines;
  }

  window.SunsetCommentsPanel?.applyCommentMarkers();
  finishContentRender({ deferSearchRefresh: Boolean(window.SunsetMarkdownView) });
  let userScrolled = false;
  let cleanupScrollWatch = null;
  if (preserveScroll) {
    docScrollEl.scrollTop = preserveScroll.top;
    docScrollEl.scrollLeft = preserveScroll.left || 0;
    const markUserScrolled = () => {
      userScrolled = true;
    };
    docScrollEl.addEventListener('wheel', markUserScrolled, { passive: true, once: true });
    docScrollEl.addEventListener('pointerdown', markUserScrolled, { passive: true, once: true });
    cleanupScrollWatch = () => {
      docScrollEl.removeEventListener('wheel', markUserScrolled);
      docScrollEl.removeEventListener('pointerdown', markUserScrolled);
    };
  }
  if (window.SunsetMarkdownView) {
    const highlightPromise = Promise.resolve(
      window.SunsetMarkdownView.highlightCodeBlocks?.(isCurrentRender)
    );
    const mermaidPromise = Promise.resolve(
      window.SunsetMarkdownView.renderMermaidBlocks(
        mermaidBlocks,
        isCurrentRender
      )
    ).finally(() => window.SunsetMarkdownView.typesetMath(isCurrentRender));

    Promise.allSettled([highlightPromise, mermaidPromise]).then(() => {
      cleanupScrollWatch?.();
      if (preserveScroll && isCurrentRender() && !userScrolled) {
        docScrollEl.scrollTop = preserveScroll.top;
        docScrollEl.scrollLeft = preserveScroll.left || 0;
      }
      if (isCurrentRender() && window.SunsetSearchPanel?.isOpen?.()) {
        window.SunsetSearchPanel.refreshIfOpen();
      }
    });
  } else {
    cleanupScrollWatch?.();
  }
}

function showDocMessage(title, hint) {
  window.SunsetLogViewer?.destroy?.();
  editorCtrl.leave();
  window.SunsetSearchPanel?.close();
  markdownEl.classList.remove(
    'is-editing',
    'is-wysiwyg',
    'is-source-editing',
    'is-source-view',
    'is-raw-log'
  );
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

function updateCommentPane() {
  const supported = Boolean(currentSnapshot && currentCapabilities?.capabilities?.comment);
  const count = window.SunsetCommentsPanel?.getComments().length || 0;
  const open = supported && (commentOverride ?? (currentDocStatus === 'review' || count > 0));
  document.body.classList.toggle('no-comments', !open);
  commentToggleEl.hidden = !supported;
  commentToggleEl.textContent = count ? '评论 ' + count : '评论';
  commentToggleEl.title = (open ? '收起' : '展开') + '评论栏 (Ctrl+Shift+Y)';
  commentToggleEl.setAttribute('aria-expanded', String(open));
}

function toggleComments() {
  if (commentToggleEl.hidden) return;
  commentOverride = document.body.classList.contains('no-comments');
  updateCommentPane();
}

commentToggleEl.addEventListener('click', toggleComments);

function applyCapabilitiesUi({ syncEditor = true } = {}) {
  renderStatusOptions(currentDocStatus);
  updateCommentPane();
  const versioned = currentCapabilities
    ? currentCapabilities.versioned !== false
    : true;
  if (snapshotLabelEl) snapshotLabelEl.hidden = !versioned;
  snapshotSelect.hidden = !versioned;

  updateWriteAvailability();
  editorCtrl.updateEditControls();
  window.SunsetCommentsPanel?.renderComments();
  if (syncEditor) editorCtrl.syncModeWithState(renderMarkdown);
}

async function refreshCapabilities() {
  const isCurrent = capabilitiesLoadGuard.next();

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
  } catch (error) {
    caps = null;
    if (isCurrent()) {
      showToast(`读取权限失败：${errorText(error)}`);
    }
  }

  if (!isCurrent()) return;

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
    iterate.hidden = isNonVersioned || (iterate === iterateButtonEl && !canIterate);
    iterate.disabled = !canIterate;
    iterate.classList.toggle('disabled', !canIterate);
  }
}

function renderStatusOptions(status) {
  docToolbar.hidden = !currentSnapshot;
  const visible = Boolean(currentSnapshot && status && currentCapabilities?.versioned);
  docStatusEl.hidden = !visible;
  const suffix = status === 'review' ? ' · 正文只读' : status !== 'editable' ? ' · 只读' : '';
  docStatusEl.textContent = visible ? statusLabel(status) + suffix : '';
  const state = currentCapabilities?.state;
  const next = state?.status === status ? state.nextStatus : null;
  statusNextEl.hidden = !visible || !next;
  statusNextEl.disabled = changingStatus;
  statusNextEl.textContent = next === 'review' ? '提交评审' : '确认基线';
  statusNextEl.title = next === 'review'
    ? '提交后正文锁定，可添加行级评论'
    : '确认后锁定正文和评论，需迭代新版本才能修改';
}

function updateStatusSelect(status) {
  // 提交评审或确认基线后，之前发出的状态查询不应覆盖新状态。
  statusLoadGuard.invalidate();
  if (status !== currentDocStatus) {
    commentOverride = null;
    if (status === 'review') document.body.classList.remove('focus-mode');
  }
  currentDocStatus = status || null;
  renderStatusOptions(currentDocStatus);
  if (status !== 'review') window.SunsetCommentsPanel?.hidePopover();
  updateWriteAvailability();
  editorCtrl.updateEditControls();
  return refreshCapabilities();
}

async function refreshVersionStatus() {
  const snapshot = currentSnapshot;
  const latestRequest = statusLoadGuard.next();
  const isCurrent = () => snapshot === currentSnapshot && latestRequest();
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
  } catch (error) {
    status = 'baseline';
    if (isCurrent()) {
      showToast(`读取文档状态失败：${errorText(error)}`);
    }
  }

  if (isCurrent()) await updateStatusSelect(status);
}

statusNextEl.addEventListener('click', async () => {
  const status = currentCapabilities?.state?.nextStatus;
  if (!status || changingStatus || !currentSnapshot || !selectedFolder || !rootDirectory) return;
  const targetRoot = rootDirectory;
  const targetFolder = selectedFolder.path;
  const snapshot = currentSnapshot;
  const isCurrent = () => rootDirectory === targetRoot &&
    selectedFolder?.path === targetFolder && currentSnapshot === snapshot;
  changingStatus = true;
  statusNextEl.disabled = true;
  try {
    const review = status === 'review';
    if (!(await confirmModal.confirm({
      title: review ? '提交评审' : '确认基线',
      primary: true,
      message: '「' + snapshot.fileName + '」将进入' + statusLabel(status) + '状态。',
      detail: review
        ? '正文将锁定，可在原文上右键添加评论。再次编辑需迭代新版本。'
        : '正文和评论将锁定。后续修改需迭代新版本。',
      okLabel: review ? '提交评审' : '确认基线',
    })) || !isCurrent()) return;
    if (editorCtrl.isDirty() && !(await editorCtrl.confirmLeaveEditing({
      detail: '切换状态前需要保存或放弃当前修改。',
      saveLabel: '保存并切换',
    }))) return;
    if (!isCurrent()) return;
    const result = await window.sunset.setDocumentState(targetRoot, targetFolder, status, snapshot.filePath);
    if (!isCurrent()) return;
    await updateStatusSelect(result.status);
    if (isCurrent()) {
      renderMarkdown();
      showToast('已切换为' + statusLabel(result.status) + '状态');
    }
  } catch (error) {
    if (!isCurrent()) return;
    showToast('切换状态失败：' + errorText(error));
    await refreshVersionStatus();
    if (isCurrent() && !editorCtrl.isDirty()) renderMarkdown();
  } finally {
    changingStatus = false;
    statusNextEl.disabled = false;
  }
});

function isRawLogSnapshot(snapshot, caps) {
  if (!snapshot) return false;
  if (/\.jsonl$/i.test(snapshot.filePath || '')) return true;
  if (/\.md$/i.test(snapshot.filePath || '')) return false;
  return caps?.typeId === 'session-archive';
}

function isRawLogDocument() {
  if (!currentSnapshot) return false;
  if (/\.jsonl$/i.test(currentSnapshot.filePath || '')) return true;
  if (/\.md$/i.test(currentSnapshot.filePath || '')) return false;
  return currentCapabilities?.typeId === 'session-archive';
}

// 基础编辑能力判断（与源码/预览无关）：类型允许 + 最新版本 + 无评论锁。
function hasBaseEditPermission() {
  if (!currentSnapshot || isRawLogDocument()) return false;
  if (currentDocStatus !== 'editable') return false;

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

// 源码和所见即所得共用编辑状态、最新版本与评论锁校验。
function canEditSourceNow() {
  return hasBaseEditPermission();
}

function canEditWysiwygNow() {
  return hasBaseEditPermission();
}

async function requestAppClose() {
  const canClose = await editorCtrl.confirmLeaveEditing({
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

let lastOutlineKey = '';

function renderOutline() {
  const activeEditor = editorCtrl.getActiveEditor();
  const useWysiwygAst =
    Boolean(currentSnapshot) &&
    !isRawLogDocument() &&
    activeEditor?.kind === 'wysiwyg' &&
    typeof activeEditor.getOutline === 'function';

  let items = [];
  if (useWysiwygAst) {
    items = activeEditor.getOutline();
  } else {
    const source = editorCtrl.getLiveSource();
    if (currentSnapshot && source && !isRawLogDocument()) {
      items = window.sunsetMarkdown.parseOutline(source);
    }
  }

  if (items.length === 0) {
    if (lastOutlineKey === 'empty' && outlineEl.childElementCount === 1) return;
    lastOutlineKey = 'empty';
    outlineEl.replaceChildren();
    const empty = document.createElement('p');
    empty.className = 'outline-empty';
    empty.textContent = '暂无大纲';
    outlineEl.append(empty);
    return;
  }

  const mode = useWysiwygAst ? 'ast' : 'line';
  const fileKey = currentSnapshot?.filePath || '';
  const structureKey = `${fileKey}\n${mode}\n${items.map((item) => `${item.level}:${item.text}`).join('\n')}`;

  if (structureKey === lastOutlineKey) {
    const buttons = outlineEl.querySelectorAll('.outline-item');
    if (buttons.length === items.length) {
      for (let i = 0; i < items.length; i += 1) {
        if (useWysiwygAst) {
          buttons[i].dataset.pos = String(items[i].pos);
          delete buttons[i].dataset.line;
        } else {
          buttons[i].dataset.line = String(items[i].line);
          delete buttons[i].dataset.pos;
        }
      }
      return;
    }
  }

  lastOutlineKey = structureKey;
  outlineEl.replaceChildren();
  const baseLevel = Math.min(...items.map((item) => item.level));

  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'outline-item';
    if (useWysiwygAst) {
      button.dataset.pos = String(item.pos);
    } else {
      button.dataset.line = String(item.line);
    }
    button.textContent = item.text;
    button.title = item.text;
    button.style.setProperty(
      '--outline-level',
      String(item.level - baseLevel)
    );
    button.addEventListener('click', () => {
      outlineEl.querySelector('[aria-current]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'location');
      if (button.dataset.pos !== undefined) {
        const curEditor = editorCtrl.getActiveEditor();
        if (curEditor?.kind === 'wysiwyg' && typeof curEditor.scrollToPos === 'function') {
          curEditor.scrollToPos(Number(button.dataset.pos), { flash: true });
          return;
        }
      }
      const lineNum = Number(button.dataset.line);
      if (Number.isFinite(lineNum)) {
        window.SunsetCommentsPanel?.focusLine(lineNum);
      }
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
    treeView.render();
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

async function resolveSnapshotStatusAndCapabilities(snapshot) {
  const targetRoot = rootDirectory;
  const targetFolderPath = selectedFolder?.path;
  if (!snapshot || !targetRoot || !targetFolderPath || documentVersions.length === 0) {
    return { status: null, caps: null };
  }

  let status;
  if (snapshot.version !== documentVersions[0].version) {
    status = 'stale';
  } else {
    try {
      const state = await window.sunset.getDocumentState(
        targetRoot,
        targetFolderPath
      );
      status = state.status || 'baseline';
    } catch (error) {
      status = 'baseline';
      showToast(`读取文档状态失败：${errorText(error)}`);
    }
  }

  if (rootDirectory !== targetRoot || selectedFolder?.path !== targetFolderPath) {
    return { status: null, caps: null };
  }

  let caps = null;
  try {
    caps = await window.sunset.getCapabilities(
      targetRoot,
      targetFolderPath,
      status
    );
  } catch (error) {
    caps = null;
    showToast(`读取权限失败：${errorText(error)}`);
  }

  return { status, caps };
}

async function loadSnapshot(snapshot) {
  if (!window.sunset || !rootDirectory) return;
  const savedReadingPos = captureReadingPosition();
  if (!(await editorCtrl.confirmLeaveEditing())) {
    // 用户取消了切换，把快照下拉拨回当前文档的版本
    if (currentSnapshot) snapshotSelect.value = currentSnapshot.version;
    return;
  }

  commitReadingPosition(savedReadingPos);
  const isCurrent = snapshotLoadGuard.next();
  try {
    const meta = await resolveSnapshotStatusAndCapabilities(snapshot);
    if (!isCurrent()) return;

    const useLogViewer =
      isRawLogSnapshot(snapshot, meta.caps) &&
      Boolean(window.SunsetLogViewer) &&
      typeof window.sunset.readLogWindow === 'function';

    const switchedDoc = currentSnapshot?.filePath !== snapshot.filePath;
    if (switchedDoc || currentDocStatus !== meta.status) {
      commentOverride = null;
    }

    if (useLogViewer) {
      currentSnapshot = snapshot;
      if (snapshotSelect && snapshot?.version) {
        snapshotSelect.value = snapshot.version;
      }
      currentSource = '';
      editorCtrl.resetDraft();
      editorCtrl.destroy();
      currentDocStatus = meta.status || null;
      currentCapabilities = meta.caps;
      statusLoadGuard.invalidate();
      capabilitiesLoadGuard.invalidate();
      window.SunsetCommentsPanel?.hidePopover();
      window.SunsetCommentsPanel?.setComments(snapshot.filePath, []);
      applyCapabilitiesUi({ syncEditor: false });
      const opened = await window.SunsetLogViewer.open(rootDirectory, snapshot.filePath, {
        fromEnd: false,
      });
      if (!isCurrent()) return;
      if (!opened && !window.SunsetLogViewer.isActiveFor(snapshot.filePath)) return;
      renderOutline();
      reportViewContext();
      return;
    }

    window.SunsetLogViewer?.destroy?.();
    const result = await window.sunset.readMarkdown(rootDirectory, snapshot.filePath);
    if (!isCurrent()) return;
    currentSnapshot = snapshot;
    if (snapshotSelect && snapshot?.version) {
      snapshotSelect.value = snapshot.version;
    }
    currentSource =
      typeof result?.content === 'string' ? result.content : '';
    editorCtrl.resetDraft();
    editorCtrl.destroy();
    currentDocStatus = meta.status || null;
    currentCapabilities = meta.caps;
    statusLoadGuard.invalidate();
    capabilitiesLoadGuard.invalidate();
    if (switchedDoc || currentDocStatus !== 'review') {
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
    if (!isCurrent()) return;
    window.SunsetLogViewer?.destroy?.();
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

async function loadFolder(node, { rememberPosition = true } = {}) {
  const isCurrent = folderLoadGuard.next();
  snapshotLoadGuard.invalidate();
  if (rememberPosition) rememberReadingPosition();

  // 调用方（selectFolderNode）已经确认过未保存的修改，这里只做清理
  window.SunsetLogViewer?.destroy?.();
  editorCtrl.leave();
  window.SunsetDiffView?.setActive(false);
  window.SunsetSearchPanel?.close();
  markdownEl.replaceChildren();

  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  window.SunsetCommentsPanel?.hidePopover();
  updateStatusSelect(null);
  renderSnapshotOptions([]);
  window.SunsetCommentsPanel?.renderComments();
  renderOutline();
  reportViewContext();

  if (!window.sunset || !rootDirectory) return;

  const loadingTimer = setTimeout(() => {
    if (isCurrent()) showDocMessage('正在扫描文件夹…', '');
  }, 120);

  try {
    const result = await window.sunset.scanFolder(rootDirectory, node.path);
    if (!isCurrent()) return;

    if (!result || !result.exists) {
      clearTimeout(loadingTimer);
      updateStatusSelect(null);
      showDocMessage('文件夹不存在', '可能已被移动或删除。');
      return;
    }

    const versions = result.versions || [];
    documentVersions = versions;
    renderSnapshotOptions(versions);

    if (versions.length === 0) {
      clearTimeout(loadingTimer);
      await updateStatusSelect(null);
      if (!isCurrent()) return;
      showFolderPrompt(node);
      return;
    }
    await loadSnapshot(versions[0]);
  } catch (error) {
    clearTimeout(loadingTimer);
    if (!isCurrent()) return;
    showDocMessage('扫描文件夹失败', errorText(error));
  } finally {
    clearTimeout(loadingTimer);
  }
}

async function selectFolderNode(node, { toggle = false } = {}) {
  const savedReadingPos = captureReadingPosition();
  if (!(await editorCtrl.confirmLeaveEditing())) return;
  commitReadingPosition(savedReadingPos);

  if (toggle && node.children.length > 0) {
    treeView.toggleExpanded(node.path);
  }

  selectedFolder = node;
  treeView.render();
  await loadFolder(node, { rememberPosition: false });
}

function onFolderClick(node) {
  selectFolderNode(node, { toggle: true });
}

function showFolderPrompt(node) {
  showDocMessage('');
  window.SunsetWorkspaceHome.folder(markdownEl, node, currentCapabilities, showNewFileDialog);
}

function resetPreview(loading = false) {
  document.body.classList.remove('focus-mode', 'sidebar-closed');
  folderLoadGuard.invalidate();
  snapshotLoadGuard.invalidate();
  window.SunsetLogViewer?.destroy?.();
  window.SunsetDiffView?.setActive(false);
  currentSnapshot = null;
  currentSource = '';
  documentVersions = [];
  updateStatusSelect(null);
  renderSnapshotOptions([]);
  if (loading) showDocMessage('正在读取工程目录…');
  else renderWorkspaceHome();
  window.SunsetCommentsPanel?.renderComments();
  renderOutline();
}

function renderWorkspaceHome() {
  showDocMessage('');
  window.SunsetWorkspaceHome.render(markdownEl, rootDirectory, treeView.getNodes(), {
    open: openDirectory, init: initDirectory, create: showNewFileDialog,
    memory: () => setSidebarView('memory'),
  });
}

async function refreshAfterFilesystemChange() {
  if (!rootDirectory || !selectedFolder) return;
  if (editorCtrl.isDirty()) {
    refreshRenderedAssets();
    const snapshot = currentSnapshot;
    if (!snapshot || editorCtrl.isSaving()) return;
    try {
      const disk = await window.sunset.readMarkdown(rootDirectory, snapshot.filePath);
      if (snapshot === currentSnapshot && disk.content !== currentSource && hasBaseEditPermission()) {
        editorCtrl.warnExternalChange();
      }
    } catch {
      if (snapshot === currentSnapshot) editorCtrl.warnExternalChange('暂时无法读取文件，请先复制草稿。');
    }
    return;
  }

  const isCurrent = fsRefreshGuard.next();
  const targetRoot = rootDirectory;
  const targetFolderPath = selectedFolder.path;

  const node = treeView.findNodeByPath(targetFolderPath);
  if (!node) {
    selectedFolder = null;
    resetPreview();
    reportViewContext();
    return;
  }
  selectedFolder = node;

  let result;
  try {
    result = await window.sunset.scanFolder(targetRoot, node.path);
  } catch {
    return;
  }
  if (
    !isCurrent() ||
    rootDirectory !== targetRoot ||
    selectedFolder?.path !== targetFolderPath ||
    editorCtrl.isDirty()
  ) {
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
    await updateStatusSelect(null);
    if (!isCurrent() || selectedFolder?.path !== targetFolderPath) return;
    renderOutline();
    showFolderPrompt(node);
    return;
  }

  const currentPath = currentSnapshot?.filePath?.toLowerCase();
  const target =
    versions.find(
      (item) => item.filePath.toLowerCase() === currentPath
    ) || versions[0];
  snapshotSelect.value = target.version;

  // 同一版本正文未变时保留快照，避免打断状态确认或销毁编辑器的撤销历史。
  const snapshot = currentSnapshot;
  if (snapshot && target.version === snapshot.version && target.filePath === snapshot.filePath) {
    if (window.SunsetLogViewer?.isActiveFor?.(target.filePath)) {
      await window.SunsetLogViewer.refreshOnExternalChange();
      if (!isCurrent() || currentSnapshot !== snapshot || rootDirectory !== targetRoot) return;
      await refreshVersionStatus();
      return;
    }
    try {
      const latest = await window.sunset.readMarkdown(targetRoot, target.filePath);
      if (
        !isCurrent() ||
        currentSnapshot !== snapshot ||
        rootDirectory !== targetRoot ||
        selectedFolder?.path !== targetFolderPath ||
        editorCtrl.isDirty()
      ) {
        return;
      }
      const diskContent = typeof latest?.content === 'string' ? latest.content : '';
      const comments = Array.isArray(latest?.comments) ? latest.comments : [];
      if (diskContent === currentSource) {
        window.SunsetCommentsPanel?.setComments(target.filePath, comments);
        window.SunsetCommentsPanel?.renderComments();
        window.SunsetCommentsPanel?.applyCommentMarkers();
        refreshRenderedAssets();
        await refreshVersionStatus();
        if (currentSnapshot === snapshot && window.SunsetDiffView?.isActive()) renderMarkdown();
        return;
      }

      // 同一版本被 MCP / 外部编辑修改时就地增量渲染，保持滚动位置与编辑上下文不跳回开头。
      const prevScrollTop = docScrollEl.scrollTop;
      const prevScrollLeft = docScrollEl.scrollLeft;
      currentSource = diskContent;
      window.SunsetCommentsPanel?.setComments(target.filePath, comments);
      if (window.SunsetDiffView?.isActive()) {
        renderMarkdown();
        docScrollEl.scrollTop = prevScrollTop;
        docScrollEl.scrollLeft = prevScrollLeft;
      } else if (editorCtrl.isEditing()) {
        editorCtrl.applyExternalContent(diskContent);
        window.SunsetCommentsPanel?.renderComments();
        refreshRenderedAssets();
        renderOutline();
        window.SunsetSearchPanel?.refreshIfOpen();
      } else {
        window.SunsetCommentsPanel?.renderComments();
        renderMarkdown({ preserveScroll: { top: prevScrollTop, left: prevScrollLeft } });
        renderOutline();
      }
      await refreshVersionStatus();
      return;
    } catch {
      // fall through to full loadSnapshot
    }
  }

  await loadSnapshot(target);
}

async function handleWorkspaceChanged(payload) {
  if (!payload) return;
  const targetRoot = rootDirectory;

  if (payload.kind === 'mcp') {
    if (payload.rootDir === targetRoot) {
      showToast(payload.error
        ? 'MCP 未启动，请在「设置 → MCP 服务」中检查：' + payload.error
        : '已为此工程分配 ' + payload.endpoint + '，请同步更新 AI 客户端配置');
    }
    return;
  }

  await treeView.refresh();
  if (rootDirectory !== targetRoot) return;
  window.SunsetMemoryPanel?.refreshIfVisible();

  if (payload.kind === 'fs') {
    assetCacheBust += 1;
    await refreshAfterFilesystemChange();
    return;
  }

  if (payload.kind === 'delete') {
    if (
      selectedFolder &&
      !treeView.findNodeByPath(selectedFolder.path)
    ) {
      if (editorCtrl.isDirty()) {
        editorCtrl.warnExternalChange('文档已被移除。请先复制草稿，再切换文档。');
        return;
      }
      selectedFolder = null;
      resetPreview();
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

  if (payload.kind === 'iterate') {
    const snapshot = currentSnapshot;
    const folderPath = selectedFolder.path;
    let scan;
    try {
      scan = await window.sunset.scanFolder(targetRoot, folderPath);
    } catch {
      return;
    }
    if (
      rootDirectory === targetRoot &&
      snapshot &&
      currentSnapshot === snapshot &&
      scan.versions?.length
    ) {
      documentVersions = scan.versions;
      renderSnapshotOptions(documentVersions);
      snapshotSelect.value = snapshot.version;
      await refreshVersionStatus();
    }
    return;
  }

  if (payload.kind === 'asset') {
    if (
      currentSnapshot &&
      (!payload.version || currentSnapshot.version === payload.version)
    ) {
      assetCacheBust += 1;
      refreshRenderedAssets();
    }
    return;
  }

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
      if (window.SunsetLogViewer?.isActiveFor?.(currentSnapshot.filePath)) {
        await window.SunsetLogViewer.refreshOnExternalChange();
        await refreshVersionStatus();
        return;
      }
      if (editorCtrl.isDirty()) {
        if (payload.kind === 'comments') {
          const targetSnapshot = currentSnapshot;
          try {
            const result = await window.sunset.readMarkdown(
              targetRoot,
              targetSnapshot.filePath
            );
            if (
              rootDirectory !== targetRoot ||
              currentSnapshot !== targetSnapshot
            ) {
              return;
            }
            const comments = Array.isArray(result?.comments)
              ? result.comments
              : [];
            window.SunsetCommentsPanel?.setComments(
              targetSnapshot.filePath,
              comments
            );
            window.SunsetCommentsPanel?.renderComments();
          } catch {
            // ignore transient read errors while editing
          }
          showToast('收到外部新评论，当前文档存在未保存修改');
        } else {
          editorCtrl.warnExternalChange();
        }
        return;
      }
      if (payload.kind === 'comments' || payload.kind === 'source') {
        const targetSnapshot = currentSnapshot;
        try {
          const result = await window.sunset.readMarkdown(
            targetRoot,
            targetSnapshot.filePath
          );
          if (
            rootDirectory !== targetRoot ||
            currentSnapshot !== targetSnapshot
          ) {
            return;
          }
          const diskContent =
            typeof result?.content === 'string' ? result.content : '';
          const comments = Array.isArray(result?.comments)
            ? result.comments
            : [];
          if (diskContent === currentSource) {
            window.SunsetCommentsPanel?.setComments(
              targetSnapshot.filePath,
              comments
            );
            window.SunsetCommentsPanel?.renderComments();
            window.SunsetCommentsPanel?.applyCommentMarkers();
            await refreshVersionStatus();
            return;
          }
        } catch {
          // fall through to full reload
        }
      }
      if (editorCtrl.isDirty()) {
        editorCtrl.warnExternalChange();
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

sourceToggleEl.addEventListener('click', () => {
  if (!currentSnapshot || isRawLogDocument() || editorCtrl.isSaving()) return;
  if (editorCtrl.isDirty() && !hasBaseEditPermission()) {
    editorCtrl.warnExternalChange('文档已转为只读。请先复制草稿，再切换文档或迭代新版本。');
    return;
  }
  window.SunsetDiffView?.setActive(false);
  if (editorCtrl.isEditing()) editorCtrl.captureDraftForToggle();
  showSource = !showSource;
  window.SunsetCommentsPanel?.hidePopover();
  renderMarkdown();
  editorCtrl.updateEditControls();
});

snapshotSelect.addEventListener('change', () => {
  if (!selectedFolder || !rootDirectory) return;

  const version = snapshotSelect.value;
  if (!version) return;

  const current = currentSnapshot;
  if (current && current.version === version) return;

  const isCurrent = snapshotSelectGuard.next();
  const targetRoot = rootDirectory;
  const targetFolderPath = selectedFolder.path;

  window.sunset
    .scanFolder(targetRoot, targetFolderPath)
    .then((result) => {
      if (
        !isCurrent() ||
        rootDirectory !== targetRoot ||
        selectedFolder?.path !== targetFolderPath
      ) {
        return;
      }
      const versions = result.versions || [];
      documentVersions = versions;
      renderSnapshotOptions(versions);
      const next = versions.find((item) => item.version === version);
      if (next) {
        snapshotSelect.value = next.version;
        loadSnapshot(next);
      } else if (currentSnapshot) {
        snapshotSelect.value = currentSnapshot.version;
      }
    })
    .catch((error) => {
      if (!isCurrent()) return;
      if (currentSnapshot) snapshotSelect.value = currentSnapshot.version;
      showToast(`切换快照失败：${errorText(error)}`);
    });
});

async function openDirectory(recentDir) {
  if (!window.sunset) return;
  const dirPath = recentDir ? await window.sunset.openRecent(recentDir) : await window.sunset.openDirectory();
  if (!dirPath) return;
  if (!(await editorCtrl.confirmLeaveEditing())) {
    // 取消切换时释放刚选中的目录，其他窗口仍可打开它。
    window.sunset.cancelOpenDirectory?.();
    reportViewContext();
    return;
  }

  await showDirectory(dirPath);
}

async function showDirectory(dir) {
  rootDirectory = dir;
  selectedFolder = null;
  treeView.reset();
  setSidebarView('files');
  editorCtrl.leave();
  window.SunsetCommentsPanel?.clearComments();
  window.SunsetCommentsPanel?.hidePopover();
  window.SunsetMemoryPanel?.reset?.();
  resetPreview(true);
  updateDirectoryStatus();
  // 目录扫描可能很慢，先让主进程切换 MCP、记忆和文件监听的目标。
  reportViewContext();
  await treeView.refresh();
  if (rootDirectory !== dir || selectedFolder) return;
  renderWorkspaceHome();
}

async function closeDirectory() {
  if (!rootDirectory) return;
  if (!(await editorCtrl.confirmLeaveEditing())) return;

  rootDirectory = null;
  selectedFolder = null;
  treeView.reset();
  showSource = false;
  editorCtrl.leave();
  window.SunsetDiffView?.setActive(false);
  window.SunsetCommentsPanel?.clearComments();
  window.SunsetCommentsPanel?.hidePopover();
  window.SunsetMemoryPanel?.reset?.();

  resetPreview();
  editorCtrl.updateEditControls();
  updateDirectoryStatus();
  reportViewContext();
  await treeView.refresh();
  window.SunsetMemoryPanel?.refreshIfVisible();
  showToast('已关闭目录');
}

function updateDirectoryStatus() {
  const project = rootDirectory?.split(/[\\/]/).filter(Boolean).at(-1);
  document.title = project ? project + ' · Sunset' : 'Sunset';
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

async function initDirectory(sample = false) {
  if (!window.sunset) return;
  if (!(await editorCtrl.confirmLeaveEditing())) return;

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
    result = await window.sunset.initDirectory(initialFolders, sample);
  }

  if (!result) return;
  if (result.error) {
    showToast('初始化失败：' + result.error);
    if (currentSnapshot) renderMarkdown();
    return;
  }

  await showDirectory(result.dir);
  if (rootDirectory !== result.dir || selectedFolder) return;
  const example = result.examplePath && treeView.findNodeByPath(result.examplePath);
  if (example) {
    treeView.expandPathTo(example.path);
    await selectFolderNode(example);
    showToast('已创建独立的示例工程');
  } else {
    showToast('初始化完成，新增 ' + result.created.length + ' 个分类，保留 ' + result.existed.length + ' 个已有分类');
  }
}

async function iterateDocument() {
  if (iteratingDocument) return;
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
  if (!(await editorCtrl.confirmLeaveEditing())) return;

  const targetRoot = rootDirectory;
  const targetFolderPath = selectedFolder.path;
  iteratingDocument = true;
  try {
    const result = await window.sunset.iterateFolder(
      targetRoot,
      targetFolderPath
    );

    showToast(
      `已迭代 ${result.fileName}（v${result.sourceVersion} → v${result.version}）`
    );

    if (rootDirectory !== targetRoot || selectedFolder?.path !== targetFolderPath) {
      return;
    }

    const scan = await window.sunset.scanFolder(
      targetRoot,
      targetFolderPath
    );
    if (rootDirectory !== targetRoot || selectedFolder?.path !== targetFolderPath) {
      return;
    }
    const versions = scan.versions || [];
    documentVersions = versions;
    renderSnapshotOptions(versions);

    const version = versions.find(
      (item) => item.version === result.version
    );
    if (version) {
      window.SunsetDiffView?.setActive(false);
      snapshotSelect.value = version.version;
      await loadSnapshot(version);
    }
  } catch (error) {
    showToast(`迭代失败：${errorText(error)}`);
  } finally {
    iteratingDocument = false;
  }
}

async function restoreViewContext(context) {
  if (!context || typeof context.rootDir !== 'string') return false;

  rootDirectory = context.rootDir;
  selectedFolder = null;
  currentSnapshot = null;
  currentSource = '';
  treeView.reset();

  await treeView.refresh();
  if (rootDirectory !== context.rootDir) return true;
  resetPreview();

  if (!context.folderPath) {
    reportViewContext();
    return true;
  }

  const node = treeView.findNodeByPath(context.folderPath);
  if (!node) {
    reportViewContext();
    return true;
  }

  treeView.expandPathTo(node.path);
  await selectFolderNode(node);
  if (rootDirectory !== context.rootDir || selectedFolder?.path !== node.path) {
    return true;
  }

  if (context.version) {
    try {
      const scan = await window.sunset.scanFolder(rootDirectory, node.path);
      if (rootDirectory !== context.rootDir || selectedFolder?.path !== node.path) {
        return true;
      }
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
          await showDirectory(launchDirectory);
          restored = true;
        }
      } catch {
        // ignore launch directory errors
      }
    }
  }

  if (!restored) {
    treeView.render();
    resetPreview();
  }

  updateDirectoryStatus();
}

if (window.sunset && typeof window.sunset.onConfirmDelete === 'function') {
  window.sunset.onConfirmDelete((request) => {
    confirmModal.handleDeleteRequest(request);
  });
}

if (window.sunset && typeof window.sunset.onWorkspaceChanged === 'function') {
  window.sunset.onWorkspaceChanged((payload) => {
    handleWorkspaceChanged(payload);
  });
}

treeView.init({
  folderTreeEl,
  getRootDirectory: () => rootDirectory,
  getSelectedFolder: () => selectedFolder,
  pathSegmentsUnderRoot,
  onFolderClick,
  showContextMenu: (node, event, opts) =>
    window.SunsetRecords.showContextMenu(node, event, opts),
  hideMenu: () => window.SunsetRecords.hideMenu(),
  errorText,
  showToast,
});

editorCtrl.init({
  markdownEl,
  docScrollEl,
  sourceToggleEl,
  sourceDirtyEl,
  wysiwygToolbarEl,
  wysiwygTableGroupEl,
  unsavedModalEl,
  unsavedMessageEl,
  unsavedDetailEl,
  unsavedSaveEl,
  unsavedDiscardEl,
  unsavedCancelEl,
  getRootDirectory: () => rootDirectory,
  getCurrentSnapshot: () => currentSnapshot,
  getCurrentCapabilities: () => currentCapabilities,
  getCurrentSource: () => currentSource,
  setCurrentSource: (value) => {
    currentSource = value;
  },
  isShowingSource: () => showSource,
  isRawLogDocument,
  canEditSourceNow,
  canEditWysiwygNow,
  getSidebarView: () => sidebarView,
  resolveImageSrc: resolveActiveImageUrl,
  onInsertImageFile: insertDroppedOrPastedImageFile,
  onOpenLink: (href) => {
    if (!href) return false;
    if (/^https?:\/\//i.test(href)) {
      window.open(href, '_blank', 'noopener');
      return true;
    }
    if (href.startsWith('#') || !rootDirectory || !currentSnapshot?.filePath) {
      return false;
    }
    const diskPath = window.SunsetMarkdownView?.resolveDocumentAssetDiskPath?.(
      rootDirectory,
      currentSnapshot.filePath,
      href
    );
    if (!diskPath) return false;
    window.sunset
      .openPath(rootDirectory, diskPath)
      .then((err) => {
        if (err) showToast(`打开附件失败：${err}`);
      })
      .catch((error) => {
        showToast(`打开附件失败：${errorText(error)}`);
      });
    return true;
  },
  refreshVersionStatus,
  renderOutline,
  finishContentRender,
  showToast,
  errorText,
});

if (window.SunsetMarkdownView) {
  window.SunsetMarkdownView.init({
    menubarEl,
    markdownEl,
    docScrollEl,
    isShowingSource: () => showSource || isRawLogDocument(),
    isEditing: () => editorCtrl.isEditing(),
    onRenderSettingsChanged: (settings) => {
      const active = editorCtrl.getActiveEditor();
      active?.setWrapCode?.(settings.wrapCode);
      if (active?.kind === 'wysiwyg') {
        active.setBreaks?.(
          settings.breaks,
          editorCtrl.isDirty() ? undefined : currentSource
        );
      }
      window.SunsetLogViewer?.recalibrateLayout?.();
      editorCtrl.updateEditControls();
    },
    renderMarkdown,
    errorText,
  });
}

if (window.SunsetLogViewer) {
  window.SunsetLogViewer.init({
    markdownEl,
    docScrollEl,
    createMarkdownBlock,
    finishContentRender,
    showToast,
    errorText,
  });
}

if (window.SunsetSearchPanel) {
  window.SunsetSearchPanel.init({
    markdownEl,
    docScrollEl,
    getCurrentSnapshot: () => currentSnapshot,
    getActiveEditor: () => editorCtrl.getActiveEditor(),
    canReplaceSource: () => editorCtrl.canReplaceSource(),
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
    isEditing: () => editorCtrl.isEditing(),
    setShowSource: (value) => {
      showSource = Boolean(value);
    },
    confirmLeaveEditing: (opts) => editorCtrl.confirmLeaveEditing(opts),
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
    getActiveEditor: () => editorCtrl.getActiveEditor(),
    getCurrentSource: () => editorCtrl.getLiveSource(),
    canAddCommentNow,
    canModifyCommentNow,
    commentBlockedMessage,
    updateEditControls: () => {
      updateCommentPane();
      editorCtrl.updateEditControls();
    },
    showToast,
    errorText,
  });
}

if (window.SunsetRecords) {
  window.SunsetRecords.init({
    getRootDirectory: () => rootDirectory,
    getSelectedFolder: () => selectedFolder,
    getCurrentSnapshot: () => currentSnapshot,
    confirmLeaveEditing: (opts) => editorCtrl.confirmLeaveEditing(opts),
    loadFolder,
    selectFolderNode,
    showNewFileDialog,
    showToast,
    errorText,
  });
}

if (window.SunsetMemoryPanel && memoryPanelEl) {
  const memoryJumpGuard = window.SunsetRequestGuard.create();

  const focusMemoryEntry = (target) => {
    if (!target || typeof target !== 'object') return;
    const source = editorCtrl.getLiveSource() || currentSource;
    const targetLine =
      window.sunsetMarkdown?.findMemoryEntryLine?.(source, target) ??
      (Number.isInteger(Number(target.line)) && Number(target.line) >= 1
        ? Number(target.line)
        : null);
    if (!targetLine) return;
    window.SunsetCommentsPanel?.focusLine(targetLine);
    let outlineBtn = outlineEl?.querySelector(
      `.outline-item[data-line="${targetLine}"]`
    );
    if (!outlineBtn && outlineEl) {
      const targetLineText = String(source || '')
        .replace(/\r\n?/g, '\n')
        .split('\n')[targetLine - 1]
        ?.trim();
      const headingMatch = targetLineText?.match(/^#{1,6}\s+(.*)$/);
      const headingText = headingMatch
        ? headingMatch[1].replace(/\s+#+\s*$/, '').trim()
        : '';
      if (headingText) {
        outlineBtn = [...outlineEl.querySelectorAll('.outline-item')].find(
          (btn) => btn.textContent.trim() === headingText
        );
      }
    }
    if (outlineBtn) {
      outlineEl.querySelector('[aria-current]')?.removeAttribute('aria-current');
      outlineBtn.setAttribute('aria-current', 'location');
    }
  };

  window.SunsetMemoryPanel.init({
    panelEl: memoryPanelEl,
    getRootDirectory: () => rootDirectory,
    openMemoryDocument: async (category, documentName, target = null) => {
      if (!rootDirectory) return;
      const isCurrent = memoryJumpGuard.next();
      const targetRoot = rootDirectory;
      const normalized = `${category}/${documentName}`.replace(/\\/g, '/');
      const findByRel = (nodes) => {
        for (const node of nodes || []) {
          const rel = pathSegmentsUnderRoot(node.path).join('/');
          if (rel === normalized) return node;
          const nested = findByRel(node.children);
          if (nested) return nested;
        }
        return null;
      };
      let match = findByRel(treeView.getNodes());
      if (!match) {
        await treeView.refresh();
        if (!isCurrent() || rootDirectory !== targetRoot) return;
        match = findByRel(treeView.getNodes());
      }
      if (!match) {
        showToast('未找到对应的文档');
        return;
      }

      // 同一文档已打开且未处于对比视图时，直接平滑滚动并高亮目标条目，避免重载编辑器
      if (
        selectedFolder &&
        selectedFolder.path === match.path &&
        currentSnapshot &&
        !window.SunsetDiffView?.isActive()
      ) {
        treeView.expandPathTo(match.path);
        focusMemoryEntry(target);
        return;
      }

      treeView.expandPathTo(match.path);
      await selectFolderNode(match);
      if (
        !isCurrent() ||
        rootDirectory !== targetRoot ||
        selectedFolder?.path !== match.path ||
        !currentSnapshot
      ) {
        return;
      }
      if (target) {
        requestAnimationFrame(() => {
          if (
            isCurrent() &&
            rootDirectory === targetRoot &&
            selectedFolder?.path === match.path &&
            currentSnapshot
          ) {
            focusMemoryEntry(target);
          }
        });
      }
    },
    showToast,
    errorText,
  });
}

shellChrome.init({
  onOpenDirectory: openDirectory,
  onToggleComments: toggleComments,
  onInitDirectory: initDirectory,
  onCloseDirectory: closeDirectory,
  onNewFile: () => showNewFileDialog(),
  onIterate: iterateDocument,
  onQuit: requestAppClose,
  onToggleSource: () => sourceToggleEl.click(),
  getEditorCtrl: () => editorCtrl,
  getConfirmModal: () => confirmModal,
  getNewFileModalEl: () => fileDialogs.getElement(),
  hideNewFileDialog: () => fileDialogs.hide(),
  getCurrentSnapshot: () => currentSnapshot,
});

fileDialogs.init({
  getRootDirectory: () => rootDirectory,
  getSelectedFolder: () => selectedFolder,
  getCurrentDocStatus: () => currentDocStatus,
  expandAndRefreshTree: async (parentPath) => {
    treeView.expandPath(parentPath);
    await treeView.refresh();
  },
  onFileCreated: async (parentPath, folderPath) => {
    treeView.expandPath(parentPath);
    await treeView.refresh();
    const node = treeView.findNodeByPath(folderPath);
    if (node) {
      await selectFolderNode(node);
    }
  },
  showToast,
  errorText,
});

docInteractions.init({
  markdownEl,
  getRootDirectory: () => rootDirectory,
  getCurrentSnapshot: () => currentSnapshot,
  getCurrentCapabilities: () => currentCapabilities,
  getEditorCtrl: () => editorCtrl,
  canAddCommentNow,
  showToast,
  errorText,
});

document.addEventListener('sunset-theme-changed', () => {
  if (editorCtrl.isEditing() || !currentSnapshot) return;
  renderMarkdown();
});

window.SunsetTheme.applyTheme(window.SunsetTheme.loadTheme() || 'dark');
shellChrome.applyZoom(window.SunsetZoom.currentLevel());
bootstrap();
