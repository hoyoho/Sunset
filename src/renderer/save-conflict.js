window.SunsetSaveConflict = (() => {
  const modal = document.getElementById('conflict-modal');
  const detail = document.getElementById('conflict-detail');
  const diff = document.getElementById('conflict-diff');
  const cancel = document.getElementById('conflict-cancel');
  const copy = document.getElementById('conflict-copy');
  let pending = null;

  function finish(choice) {
    if (!pending) return;
    const { resolve } = pending;
    pending = null;
    window.SunsetDialogs.close(modal);
    diff.replaceChildren();
    resolve(choice);
  }

  function choose(result, draft) {
    detail.textContent = '「' + result.fileName + '」已有外部修改。选择版本会应用到整个文件，建议先复制草稿。';
    const fragment = document.createDocumentFragment();
    for (const text of result.diff.split('\n')) {
      const line = document.createElement('span');
      line.className = text.startsWith('+') ? 'added' : text.startsWith('-') ? 'removed' : '';
      line.textContent = text + '\n';
      fragment.append(line);
    }
    diff.replaceChildren(fragment);
    copy.textContent = '复制草稿';
    window.SunsetDialogs.open(modal);
    diff.scrollTop = 0;
    cancel.focus();
    return new Promise((resolve) => { pending = { resolve, draft }; });
  }

  copy.addEventListener('click', async () => {
    try {
      await window.sunset.copyText(pending.draft);
      copy.textContent = '已复制';
    } catch {
      copy.textContent = '复制失败，请重试';
    }
  });
  document.getElementById('conflict-disk').addEventListener('click', () => finish('disk'));
  document.getElementById('conflict-local').addEventListener('click', () => finish('local'));
  cancel.addEventListener('click', () => finish('cancel'));
  modal.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      finish('cancel');
    }
  });
  return { choose };
})();
