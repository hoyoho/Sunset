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
  let cachedToolbarEl = null;
  let cachedFormatButtons = [];
  let cachedTableHideButtons = [];
  let lastFormatValues = null;
  let lastTableGroupHidden = null;
  let lastTableStructured = null;
  const notice = document.getElementById('edit-notice');
  const noticeText = document.getElementById('edit-notice-text');

  function warnExternalChange(message = '磁盘内容已更新。保存时会合并不同位置的修改，冲突时请核对差异。') {
    if (!isDirty()) return;
    noticeText.textContent = message;
    notice.hidden = false;
  }

  function isStructuredFieldDoc() {
    return deps.getCurrentCapabilities()?.editMode === 'structured';
  }

  function ensureToolbarCache() {
    const toolbarEl = deps?.wysiwygToolbarEl || null;
    if (toolbarEl === cachedToolbarEl) return toolbarEl;
    cachedToolbarEl = toolbarEl;
    cachedFormatButtons = [];
    cachedTableHideButtons = [];
    lastFormatValues = null;
    lastTableGroupHidden = null;
    lastTableStructured = null;
    if (!toolbarEl) return null;
    for (const btn of toolbarEl.querySelectorAll('.wysiwyg-btn[data-cmd]')) {
      const check = TOOLBAR_FORMAT_MAP[btn.dataset.cmd];
      if (check) cachedFormatButtons.push({ btn, check });
    }
    const tableGroupEl = deps?.wysiwygTableGroupEl;
    if (tableGroupEl) {
      for (const cmd of ['table-add-col', 'table-del-col', 'table-delete']) {
        const btn = tableGroupEl.querySelector(`[data-cmd="${cmd}"]`);
        if (btn) cachedTableHideButtons.push(btn);
      }
    }
    return toolbarEl;
  }

  function updateWysiwygToolbarState(fmt) {
    const toolbarEl = ensureToolbarCache();
    if (!toolbarEl) return;

    if (!lastFormatValues || lastFormatValues.length !== cachedFormatButtons.length) {
      lastFormatValues = new Array(cachedFormatButtons.length).fill(null);
    }
    for (let i = 0; i < cachedFormatButtons.length; i += 1) {
      const { btn, check } = cachedFormatButtons[i];
      const active = Boolean(fmt && check(fmt));
      if (lastFormatValues[i] !== active) {
        lastFormatValues[i] = active;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }

    const tableGroupEl = deps.wysiwygTableGroupEl;
    if (tableGroupEl) {
      const nextHidden = !(fmt && fmt.inTable);
      if (lastTableGroupHidden !== nextHidden) {
        lastTableGroupHidden = nextHidden;
        tableGroupEl.hidden = nextHidden;
      }
      const structured = isStructuredFieldDoc();
      if (lastTableStructured !== structured) {
        lastTableStructured = structured;
        for (const btn of cachedTableHideButtons) {
          btn.hidden = structured;
        }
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
    if (!dirty) notice.hidden = true;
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
    if (outlineRefreshTimer) {
      clearTimeout(outlineRefreshTimer);
      outlineRefreshTimer = null;
    }
    resetDraft();
    destroy();
    updateSourceDirty();
  }

  async function save() {
    const snapshot = deps.getCurrentSnapshot();
    if (!isDirty() || !snapshot) return true;
    if (savingSource) return false;

    const editor = activeEditor;
    const root = deps.getRootDirectory();
    const content = editor.getValue();
    const stillCurrent = () =>
      deps.getCurrentSnapshot() === snapshot && deps.getRootDirectory() === root &&
      activeEditor === editor;

    savingSource = true;
    try {
      const write = (base, exact = false) =>
        window.sunset.writeMarkdown(root, snapshot.filePath, content, base, exact);
      let result = await write(deps.getCurrentSource());
      while (result.conflict) {
        if (!stillCurrent()) return false;
        if (editor.getValue() !== content) {
          warnExternalChange('文档已被外部修改且与当前草稿存在冲突，请重新按 Ctrl+S 保存以处理差异。');
          return false;
        }
        warnExternalChange('有重叠修改，草稿尚未写入。再次保存可查看两份内容的差异。');
        const choice = await window.SunsetSaveConflict.choose(result, content);
        if (choice === 'cancel' || !stillCurrent() || editor.getValue() !== content) return false;
        if (choice === 'disk') {
          const latest = await window.sunset.readMarkdown(root, snapshot.filePath);
          if (!stillCurrent() || editor.getValue() !== content) return false;
          const latestComments = Array.isArray(latest?.comments) ? latest.comments : [];
          window.SunsetCommentsPanel?.setComments(snapshot.filePath, latestComments);
          window.SunsetCommentsPanel?.renderComments();
          window.SunsetCommentsPanel?.applyCommentMarkers();
          result = { reloaded: true, content: latest.content };
          break;
        }
        // 只允许覆盖用户刚才看到的磁盘版本。再次变化时需重新核对。
        result = await write(result.diskContent, true);
      }
      if (!stillCurrent()) return false;
      const saved = result.content ?? content;
      if (editor.getValue() !== content) {
        // 保存期间继续输入时保留新草稿，不能把未显示的合并结果当作草稿基准。
        if (saved === content) {
          deps.setCurrentSource(saved);
          editor.setCleanValue?.(saved);
        }
        editorDirty = true;
        updateSourceDirty();
        deps.showToast(
          saved !== content
            ? '已合并外部修改并保存，当前草稿仍含后续输入，请再次按 Ctrl+S 同步'
            : '已保存上一次修改，当前仍有未保存内容'
        );
        return false;
      }
      if (saved !== content) {
        const prevTop = deps?.docScrollEl?.scrollTop ?? 0;
        const prevLeft = deps?.docScrollEl?.scrollLeft ?? 0;
        editor.setValue(saved, { silent: true, preserveView: true });
        if (deps?.docScrollEl) {
          deps.docScrollEl.scrollTop = prevTop;
          deps.docScrollEl.scrollLeft = prevLeft;
        }
      }
      deps.setCurrentSource(saved);
      draftSource = saved;
      editorDirty = false;
      editor.markClean?.();
      updateSourceDirty();
      deps.renderOutline();
      window.SunsetSearchPanel?.refreshIfOpen();
      if (result.reloaded) {
        await deps.refreshVersionStatus?.();
      }
      deps.showToast(result.reloaded ? '已载入磁盘版本' : result.merged ? '已合并外部修改并保存' : '已保存');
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
        cleanValue: deps.getCurrentSource(),
        initialDirty: editorDirty,
        wrapCode,
        onChange: (dirty = true) => {
          if (!activeEditor) return;
          editorDirty = Boolean(dirty);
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
        cleanMarkdown: deps.getCurrentSource(),
        initialDirty: editorDirty,
        wrapCode,
        breaks,
        onOpenLink: deps.onOpenLink,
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

  function applyExternalContent(nextContent) {
    if (!activeEditor || isDirty()) return false;
    const text = String(nextContent ?? '');
    const scrollEl = deps?.docScrollEl;
    const prevTop = scrollEl ? scrollEl.scrollTop : 0;
    const prevLeft = scrollEl ? scrollEl.scrollLeft : 0;
    activeEditor.setValue(text, { silent: true, preserveView: true });
    draftSource = text;
    hasDraft = true;
    editorDirty = false;
    updateSourceDirty();
    if (scrollEl) {
      scrollEl.scrollTop = prevTop;
      scrollEl.scrollLeft = prevLeft;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (activeEditor) {
            scrollEl.scrollTop = prevTop;
            scrollEl.scrollLeft = prevLeft;
          }
        });
      }
    }
    return true;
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
        warnExternalChange('文档已转为只读。请先复制草稿，再切换文档或迭代新版本。');
        return;
      }
      const prevScroll = deps?.docScrollEl
        ? { top: deps.docScrollEl.scrollTop, left: deps.docScrollEl.scrollLeft }
        : null;
      leave();
      renderMarkdown({ preserveScroll: prevScroll });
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
    if (savingSource) return false;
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
    document.getElementById('draft-copy').addEventListener('click', async () => {
      if (!isDirty()) return;
      try {
        await window.sunset.copyText(activeEditor.getValue());
        deps.showToast('已复制草稿');
      } catch (error) {
        deps.showToast('复制失败：' + deps.errorText(error));
      }
    });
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
    isSaving: () => savingSource,
    warnExternalChange,
    canReplaceSource,
    mount,
    destroy,
    leave,
    save,
    resetDraft,
    ensureDraftFromCurrent,
    captureDraftForToggle,
    applyExternalContent,
    updateEditControls,
    updateSourceDirty,
    syncModeWithState,
    confirmLeaveEditing,
    closeUnsavedDialog,
    getUnsavedModalEl: () => deps?.unsavedModalEl || null,
  };
})();
