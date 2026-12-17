(() => {
  'use strict';

  const DEFAULT_TITLE = '确认删除';
  const DEFAULT_OK_LABEL = '删除';

  const modalEl = document.getElementById('confirm-modal');
  const titleEl = document.getElementById('confirm-title');
  const messageEl = document.getElementById('confirm-message');
  const detailEl = document.getElementById('confirm-detail');
  const okEl = document.getElementById('confirm-ok');
  const cancelEl = document.getElementById('confirm-cancel');

  let activeItem = null;
  const queue = [];

  function showItem(item) {
    activeItem = item;
    if (titleEl) titleEl.textContent = item.title || DEFAULT_TITLE;
    if (okEl) okEl.textContent = item.okLabel || DEFAULT_OK_LABEL;
    okEl.classList.toggle('primary', Boolean(item.primary));
    okEl.classList.toggle('danger', !item.primary);
    if (messageEl) messageEl.textContent = item.message || '';
    if (detailEl) detailEl.textContent = item.detail || '';

    window.SunsetDialogs.open(modalEl);
    cancelEl?.focus();
  }

  function finish(confirmed) {
    if (!activeItem) return;
    const item = activeItem;
    activeItem = null;
    window.SunsetDialogs.close(modalEl);

    if (item.kind === 'ipc') {
      if (window.sunset && window.sunset.respondConfirmDelete) {
        window.sunset.respondConfirmDelete(item.id, Boolean(confirmed));
      }
    } else if (typeof item.resolve === 'function') {
      item.resolve(Boolean(confirmed));
    }

    if (queue.length > 0) {
      showItem(queue.shift());
    }
  }

  function enqueue(item) {
    if (activeItem) {
      queue.push(item);
      return;
    }
    showItem(item);
  }

  function handleDeleteRequest(request) {
    if (!request || typeof request.id !== 'number') return;

    let message;
    let detail;
    if (request.kind === 'memory-entry') {
      message = `确认删除记忆「${request.title || request.entryId}」？`;
      detail = '删除后不可恢复。';
    } else {
      const target = request.document
        ? `${request.category}/${request.document}`
        : request.category;
      message = `确认删除「${target}」？`;
      detail = request.document
        ? '将递归删除该目录及所有版本与评论，操作不可撤销。'
        : '将删除该空分类目录，操作不可撤销。';
    }

    enqueue({
      kind: 'ipc',
      id: request.id,
      title: DEFAULT_TITLE,
      okLabel: DEFAULT_OK_LABEL,
      message,
      detail,
    });
  }

  function confirm(options = {}) {
    return new Promise((resolve) => {
      enqueue({
        kind: 'promise',
        primary: options.primary === true,
        title: options.title || DEFAULT_TITLE,
        okLabel: options.okLabel || DEFAULT_OK_LABEL,
        message: options.message || '',
        detail: options.detail || '',
        resolve,
      });
    });
  }

  okEl?.addEventListener('click', () => finish(true));
  cancelEl?.addEventListener('click', () => finish(false));
  modalEl?.addEventListener('pointerdown', (event) => {
    if (event.target === modalEl) finish(false);
  });

  window.SunsetConfirmModal = {
    handleDeleteRequest,
    confirm,
    cancelCurrent: () => finish(false),
    getElement: () => modalEl,
  };
})();
