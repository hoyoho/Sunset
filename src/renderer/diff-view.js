(function () {
  const diffToggleEl = document.getElementById('diff-toggle');

  let deps = null;
  let active = false;
  let diffRequestToken = 0;

  function previousVersionOf(versions, snapshot) {
    if (!Array.isArray(versions) || versions.length < 2 || !snapshot) {
      return null;
    }
    const index = versions.findIndex(
      (item) => item.version === snapshot.version
    );
    return index >= 0 && index + 1 < versions.length
      ? versions[index + 1]
      : null;
  }

  function isAvailable() {
    if (!deps) return false;
    return Boolean(
      previousVersionOf(deps.getDocumentVersions(), deps.getCurrentSnapshot())
    );
  }

  function setActive(flag) {
    const next = Boolean(flag) && isAvailable();
    if (!next && active) diffRequestToken += 1;
    active = next;
    updateToggle();
  }

  function updateToggle() {
    if (!diffToggleEl) return;
    const available = isAvailable();
    if (!available) active = false;
    diffToggleEl.hidden = !available;
    diffToggleEl.classList.toggle('active', active);
    diffToggleEl.textContent = active ? '退出对比' : '对比';
  }

  function renderDiffView(fromVersion, toVersion, result) {
    const markdownEl = deps.markdownEl;
    const docScrollEl = deps.docScrollEl;
    docScrollEl.classList.remove('is-message');
    markdownEl.classList.remove('has-message', 'is-editing');
    markdownEl.replaceChildren();

    const wrapper = document.createElement('div');
    wrapper.className = 'diff-view';

    const header = document.createElement('div');
    header.className = 'diff-summary';

    const range = document.createElement('span');
    range.className = 'diff-range';
    range.textContent = `v${fromVersion} → v${toVersion}`;

    const stats = document.createElement('div');
    stats.className = 'diff-stats';

    const addedBadge = document.createElement('span');
    addedBadge.className = 'diff-stat add';
    addedBadge.textContent = `+${result.stats?.added ?? 0}`;

    const removedBadge = document.createElement('span');
    removedBadge.className = 'diff-stat remove';
    removedBadge.textContent = `-${result.stats?.removed ?? 0}`;

    stats.append(addedBadge, removedBadge);
    header.append(range, stats);
    wrapper.append(header);

    const hunks = Array.isArray(result.hunks) ? result.hunks : [];
    if (hunks.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'diff-empty';
      empty.textContent = '与上一版本内容完全一致';
      wrapper.append(empty);
      markdownEl.append(wrapper);
      return;
    }

    for (const hunk of hunks) {
      const hunkEl = document.createElement('section');
      hunkEl.className = 'diff-hunk';

      const hunkHeader = document.createElement('div');
      hunkHeader.className = 'diff-hunk-header';
      hunkHeader.textContent = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
      hunkEl.append(hunkHeader);

      for (const item of hunk.lines || []) {
        const row = document.createElement('div');
        row.className = `diff-line ${item.type}`;

        const oldNum = document.createElement('span');
        oldNum.className = 'diff-num';
        oldNum.textContent =
          item.oldLine === null || item.oldLine === undefined
            ? ''
            : String(item.oldLine);

        const newNum = document.createElement('span');
        newNum.className = 'diff-num';
        newNum.textContent =
          item.newLine === null || item.newLine === undefined
            ? ''
            : String(item.newLine);

        const sign = document.createElement('span');
        sign.className = 'diff-sign';
        sign.textContent =
          item.type === 'add' ? '+' : item.type === 'remove' ? '-' : ' ';

        const code = document.createElement('span');
        code.className = 'diff-text';
        code.textContent = item.text || ' ';

        row.append(oldNum, newNum, sign, code);
        hunkEl.append(row);
      }

      wrapper.append(hunkEl);
    }

    markdownEl.append(wrapper);
  }

  async function render() {
    if (!deps || !active) return;

    const rootDir = deps.getRootDirectory();
    const snapshot = deps.getCurrentSnapshot();
    const prev = previousVersionOf(deps.getDocumentVersions(), snapshot);
    if (!rootDir || !snapshot || !prev) {
      setActive(false);
      deps.renderMarkdown();
      return;
    }

    const token = ++diffRequestToken;
    deps.showDocMessage('正在对比版本…', `v${prev.version} → v${snapshot.version}`);

    try {
      const result = await window.sunset.diffMarkdown(
        rootDir,
        prev.filePath,
        snapshot.filePath
      );
      if (
        token !== diffRequestToken ||
        !active ||
        deps.getCurrentSnapshot() !== snapshot ||
        deps.getRootDirectory() !== rootDir
      ) {
        return;
      }
      renderDiffView(prev.version, snapshot.version, result);
      deps.finishContentRender();
    } catch (error) {
      if (
        token !== diffRequestToken ||
        !active ||
        deps.getCurrentSnapshot() !== snapshot ||
        deps.getRootDirectory() !== rootDir
      ) {
        return;
      }
      active = false;
      updateToggle();
      deps.showDocMessage('对比失败', deps.errorText(error));
    }
  }

  function bindEvents() {
    if (!diffToggleEl) return;
    diffToggleEl.addEventListener('click', async () => {
      if (!isAvailable()) return;
      if (!active && deps.isEditing()) {
        if (!(await deps.confirmLeaveEditing())) return;
        deps.setShowSource(false);
      } else if (!active && deps.isShowingSource()) {
        deps.setShowSource(false);
      }
      active = !active;
      updateToggle();
      deps.renderMarkdown();
    });
  }

  function init(options) {
    deps = options;
    bindEvents();
  }

  window.SunsetDiffView = {
    init,
    isActive: () => active,
    setActive,
    updateToggle,
    render,
  };
})();
