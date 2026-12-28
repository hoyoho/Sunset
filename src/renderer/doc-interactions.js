(() => {
  'use strict';

  let deps = null;
  let boundEl = null;

  function getTargetElement(event) {
    return event.target instanceof Element
      ? event.target
      : event.target?.parentElement || null;
  }

  function handleContextMenu(event) {
    const markdownEl = deps?.markdownEl;
    const editorCtrl = deps?.getEditorCtrl?.();
    const currentCapabilities = deps?.getCurrentCapabilities?.();
    const rootDirectory = deps?.getRootDirectory?.();
    const currentSnapshot = deps?.getCurrentSnapshot?.();

    const targetEl = getTargetElement(event);
    const mermaidSvg = targetEl?.closest('.mermaid-block svg, .pm-mermaid-preview svg');
    if (mermaidSvg) {
      event.preventDefault();
      const actions = [
        {
          label: '放大查看',
          onClick: () => window.SunsetMediaViewer?.openSvg(mermaidSvg),
        },
      ];
      const block = mermaidSvg.closest('.md-block');
      if (block && !editorCtrl?.isEditing() && deps?.canAddCommentNow?.()) {
        actions.push({
          label: '添加评论',
          onClick: () => window.SunsetCommentsPanel?.openPopover(block, event.clientX, event.clientY),
        });
      }
      window.SunsetRecords?.showActionMenu(actions, event.clientX, event.clientY);
      return;
    }

    const imgEl = targetEl?.closest('img');
    if (imgEl && (imgEl.currentSrc || imgEl.getAttribute('src'))) {
      const rawSrc = imgEl.dataset?.rawSrc || imgEl.getAttribute('src') || '';
      const isBroken = imgEl.complete && imgEl.naturalWidth === 0;
      const actions = [];
      if (!isBroken) {
        actions.push({
          label: '放大查看',
          onClick: () =>
            window.SunsetMediaViewer?.openImage(imgEl, {
              title: imgEl.alt?.trim() || undefined,
            }),
        });
      }
      if (rootDirectory && currentSnapshot?.filePath && rawSrc) {
        const diskPath = window.SunsetMarkdownView?.resolveDocumentAssetDiskPath?.(
          rootDirectory,
          currentSnapshot.filePath,
          rawSrc
        );
        if (diskPath) {
          actions.push({
            label: '本地打开',
            onClick: async () => {
              try {
                const err = await window.sunset.openPath(rootDirectory, diskPath);
                if (err) deps?.showToast?.(`打开附件失败：${err}`);
              } catch (error) {
                deps?.showToast?.(`打开附件失败：${deps?.errorText?.(error) || String(error)}`);
              }
            },
          });
        }
      }
      const block = imgEl.closest('.md-block');
      if (block && !editorCtrl?.isEditing() && deps?.canAddCommentNow?.()) {
        actions.push({
          label: '添加评论',
          onClick: () => window.SunsetCommentsPanel?.openPopover(block, event.clientX, event.clientY),
        });
      }
      if (actions.length > 0) {
        event.preventDefault();
        window.SunsetRecords?.showActionMenu(actions, event.clientX, event.clientY);
        return;
      }
    }

    if (
      currentCapabilities?.typeId === 'project-memory' &&
      editorCtrl?.getActiveEditor()?.kind === 'wysiwyg' &&
      markdownEl
    ) {
      if (editorCtrl.isDirty()) {
        event.preventDefault();
        deps?.showToast?.('当前有未保存修改，请先保存后再删除记忆条目');
        return;
      }
      const pmRoot = markdownEl.querySelector('.ProseMirror');
      let el = targetEl;
      while (el && el.parentElement !== pmRoot) {
        el = el.parentElement;
      }
      let headingEl = el;
      while (headingEl && headingEl.tagName !== 'H2') {
        headingEl = headingEl.previousElementSibling;
      }
      if (headingEl && headingEl.tagName === 'H2') {
        event.preventDefault();
        const title = headingEl.textContent.trim();
        const sameTitleHeadings = [...pmRoot.querySelectorAll('h2')].filter(
          (node) => node.textContent.trim() === title
        );
        const headingIndex = Math.max(0, sameTitleHeadings.indexOf(headingEl));
        window.SunsetRecords?.showMemoryBlockMenu(null, event, {
          title,
          headingIndex,
        });
      }
      return;
    }

    const block = targetEl?.closest('.md-block');
    if (!block) return;

    if (currentCapabilities?.typeId === 'project-memory') {
      event.preventDefault();
      window.SunsetRecords?.showMemoryBlockMenu(block, event);
      return;
    }

    if (!deps?.canAddCommentNow?.()) return;
    event.preventDefault();
    window.SunsetCommentsPanel?.openPopover(block, event.clientX, event.clientY);
  }

  function handleClick(event) {
    const editorCtrl = deps?.getEditorCtrl?.();
    const rootDirectory = deps?.getRootDirectory?.();
    const currentSnapshot = deps?.getCurrentSnapshot?.();
    const link = getTargetElement(event)?.closest('a[href]') || null;
    if (!link || editorCtrl?.isEditing()) return;
    const href = link.getAttribute('href') || '';
    if (!href || href.startsWith('#') || /^https?:\/\//i.test(href)) return;
    if (!rootDirectory || !currentSnapshot?.filePath) return;
    const diskPath = window.SunsetMarkdownView?.resolveDocumentAssetDiskPath?.(
      rootDirectory,
      currentSnapshot.filePath,
      href
    );
    if (!diskPath) return;
    event.preventDefault();
    window.sunset
      .openPath(rootDirectory, diskPath)
      .then((err) => {
        if (err) deps?.showToast?.(`打开附件失败：${err}`);
      })
      .catch((error) => {
        deps?.showToast?.(`打开附件失败：${deps?.errorText?.(error) || String(error)}`);
      });
  }

  function handleDoubleClick(event) {
    const editorCtrl = deps?.getEditorCtrl?.();
    if (editorCtrl?.isEditing()) return;
    if (!deps?.canAddCommentNow?.()) return;
    if (getTargetElement(event)?.closest('svg, img')) return;
    const block = getTargetElement(event)?.closest('.md-block');
    if (!block) return;
    event.preventDefault();
    window.SunsetCommentsPanel?.openPopover(block, event.clientX, event.clientY);
  }

  function init(options) {
    deps = options;
    const markdownEl = deps?.markdownEl;
    if (!markdownEl || boundEl === markdownEl) return;
    boundEl = markdownEl;
    markdownEl.addEventListener('contextmenu', handleContextMenu);
    markdownEl.addEventListener('click', handleClick);
    markdownEl.addEventListener('dblclick', handleDoubleClick);
  }

  window.SunsetDocInteractions = { init };
})();
