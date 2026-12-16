(() => {
  'use strict';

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

  let deps = null;
  let activeEditor = null;
  let draftSource = '';
  let hasDraft = false;
  let editorDirty = false;
  let savingSource = false;
  let outlineRefreshTimer = null;
  let unsavedResolver = null;

  function isStructuredFieldDoc() {
    return deps.getCurrentCapabilities()?.editMode === 'structured';
  }

  function updateWysiwygToolbarState(fmt) {
    const toolbarEl = deps?.wysiwygToolbarEl;
    if (!toolbarEl) return;
    for (const btn of toolbarEl.querySelectorAll('.wysiwyg-btn[data-cmd]')) {
      const check = TOOLBAR_FORMAT_MAP[btn.dataset.cmd];
      if (!check) continue;
      const active = Boolean(fmt && check(fmt));
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    const tableGroupEl = deps.wysiwygTableGroupEl;
    if (tableGroupEl) {
      tableGroupEl.hidden = !(fmt && fmt.inTable);
      const structured = isStructuredFieldDoc();
      for (const cmd of ['table-add-col', 'table-del-col', 'table-delete']) {
        const btn = tableGroupEl.querySelector(`[data-cmd="${cmd}"]`);
        if (btn) btn.hidden = structured;
      }
    }
  }

  function destroy() {
    if (activeEditor) {
      activeEditor.destroy();
      activeEditor = null;
    }
    updateWysiwygToolbarState(null);
    if (deps?.wysiwygToolbarEl) deps.wysiwygToolbarEl.hidden = true;
    if (deps?.wysiwygTableGroupEl) deps.wysiwygTableGroupEl.hidden = true;
    deps?.markdownEl?.classList.remove('is-editing', 'is-wysiwyg', 'is-source-editing');
  }

  function updateEditControls() {
    if (!deps) return;
    const rawLog = Boolean(deps.isRawLogDocument?.());
    const showSource = deps.isShowingSource();
    if (rawLog) {
      deps.sourceToggleEl.hidden = true;
    } else {
      const visualLabel = deps.canEditWysiwygNow() ? '编辑' : '预览';
      deps.sourceToggleEl.hidden = false;
      deps.sourceToggleEl.textContent = showSource ? visualLabel : '源码';
      deps.sourceToggleEl.title = showSource
        ? `切换到${visualLabel}视图 (Ctrl+/)`
        : '切换到源码视图 (Ctrl+/)';
      deps.sourceToggleEl.classList.toggle('active', showSource);
    }

    if (deps.wysiwygToolbarEl) {
      const showToolbar =
        window.SunsetMarkdownView?.getSettings?.().showToolbar !== false;
      deps.wysiwygToolbarEl.hidden = !(
        !rawLog &&
        showToolbar &&
        !showSource &&
        activeEditor?.kind === 'wysiwyg'
      );
    }

    window.SunsetDiffView?.updateToggle();
    window.SunsetSearchPanel?.updateAvailability();
  }

  function scheduleOutlineRefresh() {
    if (deps.getSidebarView() !== 'outline') return;
    if (outlineRefreshTimer) clearTimeout(outlineRefreshTimer);
    outlineRefreshTimer = setTimeout(() => {
      outlineRefreshTimer = null;
      if (deps.getSidebarView() === 'outline') deps.renderOutline();
    }, 150);
  }

  function isEditing() {
    return Boolean(activeEditor);
  }

  function isDirty() {
    return Boolean(activeEditor && editorDirty);
  }

  function canReplaceSource() {
    if (!activeEditor) return false;
    return activeEditor.kind === 'source'
      ? deps.canEditSourceNow()
      : deps.canEditWysiwygNow();
  }

  function updateSourceDirty() {
    if (!deps?.sourceDirtyEl) return;
    const dirty = isDirty();
    deps.sourceDirtyEl.hidden = !dirty;
    deps.sourceDirtyEl.title = dirty ? '点击保存修改 (Ctrl+S)' : '';
  }

  function resetDraft() {
    hasDraft = false;
    editorDirty = false;
    draftSource = '';
  }

  function ensureDraftFromCurrent() {
    if (!activeEditor && !hasDraft) {
      draftSource = deps.getCurrentSource();
      editorDirty = false;
    }
    hasDraft = true;
  }

  function captureDraftForToggle() {
    draftSource = editorDirty ? activeEditor.getValue() : deps.getCurrentSource();
    hasDraft = true;
    destroy();
  }

  function leave() {
    resetDraft();
    destroy();
    updateSourceDirty();
  }

  async function save() {
    const snapshot = deps.getCurrentSnapshot();
    if (!isEditing() || !snapshot) return true;
    if (savingSource) return false;

    const editor = activeEditor;
    const root = deps.getRootDirectory();
    const content = editorDirty ? editor.getValue() : deps.getCurrentSource();

    savingSource = true;
    try {
      await window.sunset.writeMarkdown(root, snapshot.filePath, content);
      // 不重建编辑器：保持光标、滚动位置和撤销历史
      if (deps.getCurrentSnapshot() === snapshot && deps.getRootDirectory() === root) {
        deps.setCurrentSource(content);
        const latestEditorValue =
          activeEditor === editor ? editor.getValue() : null;
        if (latestEditorValue === null || latestEditorValue === content) {
          draftSource = content;
          editorDirty = false;
          if (activeEditor === editor) editor?.markClean?.();
        } else {
          draftSource = latestEditorValue;
          editorDirty = latestEditorValue !== deps.getCurrentSource();
        }
        updateSourceDirty();
        deps.renderOutline();
      }
      deps.showToast('已保存');
      return true;
    } catch (error) {
      deps.showToast(`保存失败：${deps.errorText(error)}`);
      return false;
    } finally {
      savingSource = false;
    }
  }

  function mount(kind) {
    destroy();
    if (!window.SunsetEditor) {
      deps.showToast('编辑器内核未加载，请运行 npm run vendor');
      updateEditControls();
      return;
    }

    deps.docScrollEl.classList.remove('is-message');
    deps.markdownEl.classList.remove('has-message', 'is-source-view', 'is-raw-log');
    deps.markdownEl.classList.add('is-editing');
    deps.markdownEl.replaceChildren();

    const renderSettings = window.SunsetMarkdownView?.getSettings?.() || {};
    const wrapCode = renderSettings.wrapCode === true;
    const breaks = renderSettings.breaks === true;

    if (kind === 'source') {
      deps.markdownEl.classList.add('is-source-editing');
      const host = document.createElement('div');
      host.className = 'source-editor-wrap cm-source-wrap';
      deps.markdownEl.append(host);

      activeEditor = window.SunsetEditor.createSourceEditor({
        mountEl: host,
        initialValue: draftSource,
        wrapCode,
        onChange: () => {
          if (!activeEditor) return;
          draftSource = activeEditor.getValue();
          editorDirty = draftSource !== deps.getCurrentSource();
          updateSourceDirty();
          scheduleOutlineRefresh();
          if (window.SunsetSearchPanel?.isOpen()) window.SunsetSearchPanel.schedule();
        },
        onSave: () => {
          save();
        },
        onToggleSource: () => {
          if (deps.getCurrentSnapshot()) deps.sourceToggleEl.click();
        },
      });
    } else {
      deps.markdownEl.classList.add('is-wysiwyg');
      const host = document.createElement('div');
      host.className = 'wysiwyg-editor-host';
      deps.markdownEl.append(host);

      activeEditor = window.SunsetEditor.createWysiwygEditor({
        mountEl: host,
        initialMarkdown: draftSource,
        initialDirty: editorDirty,
        wrapCode,
        breaks,
        resolveImageSrc: deps.resolveImageSrc,
        onInsertImageFile: deps.onInsertImageFile,
        onChange: (dirty = true) => {
          editorDirty = Boolean(dirty);
          updateSourceDirty();
          scheduleOutlineRefresh();
          if (window.SunsetSearchPanel?.isOpen()) window.SunsetSearchPanel.schedule();
        },
        onSave: () => {
          save();
        },
        onFormatStateChange: (fmt) => {
          updateWysiwygToolbarState(fmt);
        },
      });
    }

    if (!window.SunsetSearchPanel?.isOpen()) activeEditor.focus();
    updateSourceDirty();
    deps.finishContentRender();
  }

  function syncModeWithState(renderMarkdown) {
    if (!deps.getCurrentSnapshot() || window.SunsetDiffView?.isActive()) return;

    const desiredKind = deps.isShowingSource()
      ? (deps.canEditSourceNow() ? 'source' : null)
      : (deps.canEditWysiwygNow() ? 'wysiwyg' : null);
    const currentKind = activeEditor ? activeEditor.kind : null;

    if (desiredKind === currentKind) return;

    // 若因评论锁或状态变更导致不能继续编辑：有未保存修改时绝不静默丢弃
    if (!desiredKind && activeEditor) {
      if (isDirty()) {
        updateEditControls();
        deps.showToast('文档状态或权限已变更，当前存在未保存修改，请先保存或放弃后刷新');
        return;
      }
      leave();
      renderMarkdown();
      return;
    }

    // 若状态/权限就绪且当前无未保存编辑，自动切换进对应编辑器
    if (desiredKind && !activeEditor) {
      renderMarkdown();
    }
  }

  // 有未保存修改时的三选一：保存 / 放弃 / 取消。
  function askUnsavedChanges(message, options = {}) {
    // 已经有一个在等答复（比如外部改动触发的），这次切换直接作废
    if (unsavedResolver) return Promise.resolve('busy');

    deps.unsavedMessageEl.textContent = message;
    deps.unsavedDetailEl.textContent =
      options.detail || '保存后继续切换，或放弃本次修改。';
    deps.unsavedSaveEl.textContent = options.saveLabel || '保存并继续';
    window.SunsetDialogs.open(deps.unsavedModalEl);
    deps.unsavedCancelEl.focus();

    return new Promise((resolve) => {
      unsavedResolver = resolve;
    });
  }

  function closeUnsavedDialog(choice) {
    if (!unsavedResolver) return;

    const resolve = unsavedResolver;
    unsavedResolver = null;
    window.SunsetDialogs.close(deps.unsavedModalEl);
    resolve(choice);
  }

  // 切换文档 / 快照 / 目录 / 关窗前的守门：返回 false 表示用户取消了这次动作。
  async function confirmLeaveEditing(options) {
    if (!isEditing()) return true;

    if (!isDirty()) {
      leave();
      return true;
    }

    const snapshot = deps.getCurrentSnapshot();
    const name = snapshot ? snapshot.fileName : '当前文档';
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
      const saved = await save();
      if (!saved) return false;
    }

    leave();
    return true;
  }

  function handleToolbarClick(event) {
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
  }

  function init(options) {
    deps = options;
    deps.sourceDirtyEl?.addEventListener('click', () => {
      if (isDirty()) save();
    });
    deps.wysiwygToolbarEl?.addEventListener('click', handleToolbarClick);
    deps.unsavedSaveEl?.addEventListener('click', () => closeUnsavedDialog('save'));
    deps.unsavedDiscardEl?.addEventListener('click', () => closeUnsavedDialog('discard'));
    deps.unsavedCancelEl?.addEventListener('click', () => closeUnsavedDialog('cancel'));
    deps.unsavedModalEl?.addEventListener('pointerdown', (event) => {
      if (event.target === deps.unsavedModalEl) closeUnsavedDialog('cancel');
    });
  }

  window.SunsetEditorController = {
    init,
    getActiveEditor: () => activeEditor,
    getLiveSource: () => (isDirty() ? activeEditor.getValue() : deps.getCurrentSource()),
    isEditing,
    isDirty,
    canReplaceSource,
    mount,
    destroy,
    leave,
    save,
    resetDraft,
    ensureDraftFromCurrent,
    captureDraftForToggle,
    updateEditControls,
    updateSourceDirty,
    syncModeWithState,
    confirmLeaveEditing,
    closeUnsavedDialog,
    getUnsavedModalEl: () => deps?.unsavedModalEl || null,
  };
})();
