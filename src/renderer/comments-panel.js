(function () {
  const commentListEl = document.getElementById('comment-list');
  const commentCountEl = document.getElementById('comment-count');
  const popoverEl = document.getElementById('comment-popover');
  const popoverMetaEl = document.getElementById('popover-meta');
  const commentInputEl = document.getElementById('comment-input');
  const commentSubmitEl = document.getElementById('comment-submit');
  const commentCancelEl = document.getElementById('comment-cancel');

  const commentsStore = new Map();
  const saveSeqByKey = new Map();

  let deps = null;
  let pendingComment = null;
  let editingCommentId = null;

  function storeKey() {
    const snapshot = deps?.getCurrentSnapshot();
    return snapshot ? snapshot.filePath : 'none';
  }

  function getComments() {
    const key = storeKey();
    if (!commentsStore.has(key)) commentsStore.set(key, []);
    return commentsStore.get(key);
  }

  function setComments(filePath, comments) {
    commentsStore.set(filePath || 'none', Array.isArray(comments) ? comments : []);
  }

  function clearComments() {
    commentsStore.clear();
    saveSeqByKey.clear();
    hidePopover();
  }

  function applyCommentMarkers() {
    const markdownEl = deps?.markdownEl;
    if (!markdownEl) return;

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

  function findBlockByLine(line) {
    const markdownEl = deps?.markdownEl;
    if (!markdownEl) return null;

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
    const editor = deps?.getActiveEditor?.();
    if (editor && typeof editor.focusLine === 'function') {
      editor.focusLine(line, deps?.getCurrentSource?.() || '');
      return;
    }

    const block = findBlockByLine(line);
    if (!block) return;
    block.scrollIntoView({
      block: 'center',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    });
    block.classList.remove('flash');
    void block.offsetWidth;
    block.classList.add('flash');
    setTimeout(() => block.classList.remove('flash'), 1200);
  }

  async function persistComments(previousSnapshot) {
    const rootDir = deps?.getRootDirectory();
    const snapshot = deps?.getCurrentSnapshot();
    if (!window.sunset || !rootDir || !snapshot) return;

    const key = storeKey();
    const seq = (saveSeqByKey.get(key) || 0) + 1;
    saveSeqByKey.set(key, seq);
    try {
      const result = await window.sunset.saveComments(
        rootDir,
        snapshot.filePath,
        getComments()
      );
      if (seq !== saveSeqByKey.get(key)) return;
      if (Array.isArray(result?.comments)) {
        commentsStore.set(key, result.comments);
        if (key === storeKey()) {
          renderComments();
          applyCommentMarkers();
        }
      }
    } catch (error) {
      if (seq !== saveSeqByKey.get(key)) return;
      if (Array.isArray(previousSnapshot)) {
        commentsStore.set(key, previousSnapshot);
        if (key === storeKey()) {
          renderComments();
          applyCommentMarkers();
        }
      }
      deps.showToast(`保存评论失败：${deps.errorText(error)}`);
    }
  }

  function removeComment(comment) {
    if (!deps?.canModifyCommentNow()) {
      deps?.showToast('当前状态不可删除评论');
      return;
    }

    const list = getComments();
    const index = list.findIndex((item) => item.id === comment.id);
    if (index === -1) return;
    const previous = list.map((item) => ({ ...item }));
    list.splice(index, 1);
    commentsStore.set(storeKey(), list);
    renderComments();
    applyCommentMarkers();
    persistComments(previous);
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
    const caps = deps?.getCurrentCapabilities();
    if (caps?.capabilities?.comment === false) return;
    if (!deps?.canAddCommentNow()) {
      deps?.showToast(deps.commentBlockedMessage());
      return;
    }

    const line = Number(block.dataset.line);
    const body = block.querySelector('.md-block-body') || block;
    let quote = '';
    if (body.querySelector('.mermaid-block')) {
      quote = '（Mermaid 图表）';
    } else {
      quote = (body.textContent || '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 60);
    }

    editingCommentId = null;
    pendingComment = { line, quote, filePath: storeKey() };
    commentSubmitEl.textContent = '添加';
    popoverMetaEl.textContent = `第 ${line} 行 · ${quote || '（整行）'}`;
    commentInputEl.value = '';
    popoverEl.hidden = false;
    positionPopover(x, y);
    commentInputEl.focus();
  }

  function openEditPopover(comment, x, y) {
    const caps = deps?.getCurrentCapabilities();
    if (caps?.capabilities?.comment === false) return;
    if (!deps?.canModifyCommentNow()) {
      deps?.showToast('当前状态不可修改评论');
      return;
    }

    editingCommentId = comment.id;
    pendingComment = { line: comment.line, quote: comment.quote, filePath: storeKey() };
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
      if (!deps?.canModifyCommentNow()) {
        deps?.showToast('当前状态不可修改评论');
        hidePopover();
        return;
      }
    } else if (!deps?.canAddCommentNow()) {
      deps?.showToast(deps.commentBlockedMessage());
      hidePopover();
      return;
    }

    if (!pendingComment) return;
    if (pendingComment.filePath && pendingComment.filePath !== storeKey()) {
      hidePopover();
      return;
    }
    const text = commentInputEl.value.trim();
    if (!text) {
      commentInputEl.focus();
      return;
    }

    const list = getComments();
    const previous = list.map((item) => ({ ...item }));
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
    commentsStore.set(storeKey(), list);

    hidePopover();
    renderComments();
    applyCommentMarkers();
    persistComments(previous);
  }

  function renderComments() {
    const comments = getComments();
    commentCountEl.textContent = String(comments.length);
    commentListEl.replaceChildren();

    if (comments.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'comment-empty';
      empty.textContent = deps?.canAddCommentNow() ? '右键点击正文即可添加评论' : '暂无评论';
      commentListEl.append(empty);
      deps?.updateEditControls();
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

      const editable = Boolean(deps?.canModifyCommentNow());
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
        if (!deps?.canModifyCommentNow()) {
          deps?.showToast('当前状态不可删除评论');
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

    deps?.updateEditControls();
  }

  function bindEvents() {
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
  }

  function init(options) {
    deps = options;
    bindEvents();
  }

  window.SunsetCommentsPanel = {
    init,
    getComments,
    setComments,
    clearComments,
    applyCommentMarkers,
    renderComments,
    hidePopover,
    openPopover,
    focusLine,
  };
})();
