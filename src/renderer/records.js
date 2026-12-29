(function () {
  const treeContextMenuEl = document.getElementById('tree-context-menu');
  const recordModalEl = document.getElementById('record-modal');
  const recordTitleEl = document.getElementById('record-title');
  const recordHintEl = document.getElementById('record-hint');
  const recordFormEl = document.getElementById('record-form');
  const recordErrorEl = document.getElementById('record-error');
  const recordSubmitEl = document.getElementById('record-submit');
  const recordCancelEl = document.getElementById('record-cancel');

  let deps = null;
  let pendingMode = 'record';
  let pendingRecord = null;
  let pendingMemory = null;
  let recordInputs = new Map();
  let submitting = false;
  let dialogSeq = 0;

  function hideMenu() {
    treeContextMenuEl.hidden = true;
    treeContextMenuEl.replaceChildren();
  }

  function positionMenu(x, y) {
    treeContextMenuEl.hidden = false;
    const rect = treeContextMenuEl.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    treeContextMenuEl.style.left = `${Math.max(8, left)}px`;
    treeContextMenuEl.style.top = `${Math.max(8, top)}px`;
  }

  function menuButton(label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu-item';
    button.textContent = label;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      hideMenu();
      onClick();
    });
    return button;
  }

  async function openDirectoryInExplorer(node) {
    const root = deps.getRootDirectory();
    if (!root) {
      deps.showToast('请先打开目录');
      return;
    }

    try {
      const error = await window.sunset.openPath(root, node.path);
      if (error) deps.showToast(`打开目录失败：${error}`);
    } catch (error) {
      deps.showToast(`打开目录失败：${deps.errorText(error)}`);
    }
  }

  async function copyNodeName(node) {
    try {
      await window.sunset.copyText(node.name);
      deps.showToast(`已复制：${node.name}`);
    } catch (error) {
      deps.showToast(`复制失败：${deps.errorText(error)}`);
    }
  }

  function showMenu(node, actions, forms, x, y, options = {}) {
    hideMenu();

    for (const action of actions) {
      treeContextMenuEl.append(
        menuButton(action.label, () => {
          if (action.kind === 'memory-add') {
            openMemoryDialog(node);
          } else {
            openRecordDialog(node, action, forms);
          }
        })
      );
    }

    const extraItems = [
      {
        label: '复制名称',
        onClick: () => copyNodeName(node),
      },
      {
        label: '本地查看',
        onClick: () => openDirectoryInExplorer(node),
      },
    ];
    if (options.canCreateFile) {
      extraItems.push({
        label: '新增文件',
        onClick: () => deps.showNewFileDialog(node),
      });
    }
    if (options.canCreateDirectory) {
      extraItems.push({
        label: '新增目录',
        onClick: () => deps.showNewFileDialog(node, 'directory'),
      });
    }
    if (options.canDelete) {
      extraItems.push({
        label: '删除目录',
        onClick: () => requestDeleteDirectory(node),
      });
    }

    if (extraItems.length > 0) {
      if (actions.length > 0) {
        const separator = document.createElement('div');
        separator.className = 'menu-separator';
        treeContextMenuEl.append(separator);
      }
      for (const item of extraItems) {
        treeContextMenuEl.append(menuButton(item.label, item.onClick));
      }
    }

    positionMenu(x, y);
  }

  function showActionMenu(actions, x, y) {
    hideMenu();
    for (const action of actions) {
      treeContextMenuEl.append(menuButton(action.label, action.onClick));
    }
    positionMenu(x, y);
  }

  let menuRequestSeq = 0;

  async function showContextMenu(node, event, meta = {}) {
    const root = deps.getRootDirectory();
    if (!root) return;
    const seq = ++menuRequestSeq;

    let caps = null;
    try {
      caps = await window.sunset.getCapabilities(root, node.path);
    } catch {
      caps = null;
    }
    if (seq !== menuRequestSeq || deps.getRootDirectory() !== root) return;

    const actions = caps?.actions || [];
    const depth = meta.depth || 0;
    const allowsCreateDirectory =
      caps?.capabilities?.createDirectory === true;
    const typeAllowsCreateFile = caps?.capabilities?.createFile !== false;
    const canCreateFile =
      typeAllowsCreateFile &&
      depth >= 1 &&
      (depth === 1 || allowsCreateDirectory);
    const canCreateDirectory = allowsCreateDirectory && depth >= 1;
    const canDelete = depth >= 2;

    showMenu(
      node,
      actions,
      caps?.forms || {},
      event.clientX,
      event.clientY,
      { canCreateFile, canCreateDirectory, canDelete }
    );
  }

  async function requestDeleteDirectory(node) {
    const root = deps.getRootDirectory();
    if (!root) {
      deps.showToast('请先打开目录');
      return;
    }

    try {
      await window.sunset.deleteDirectory(root, node.path);
      deps.showToast('已删除目录');
    } catch (error) {
      const message = deps.errorText(error);
      if (message.includes('用户取消删除')) return;
      deps.showToast(`删除失败：${message}`);
    }
  }

  async function showMemoryBlockMenu(block, event, hint = null) {
    const root = deps.getRootDirectory();
    const snapshot = deps.getCurrentSnapshot();
    const node = deps.getSelectedFolder();
    if (!root || !snapshot || !node) return;
    const seq = ++menuRequestSeq;

    let entries = [];
    try {
      const data = await window.sunset.memoryList(root, snapshot.filePath);
      entries = data.entries || [];
    } catch {
      return;
    }
    if (
      seq !== menuRequestSeq ||
      deps.getRootDirectory() !== root ||
      deps.getCurrentSnapshot()?.filePath !== snapshot.filePath
    ) {
      return;
    }

    let entry = null;
    if (block) {
      const line = Number(block.dataset.line);
      entry = entries.find(
        (item) => line >= item.line && line <= item.endLine
      );
    } else if (hint?.title) {
      const matched = entries.filter((item) => item.title === hint.title);
      const idx =
        Number.isInteger(hint.headingIndex) && hint.headingIndex >= 0
          ? hint.headingIndex
          : 0;
      entry = matched[idx] || matched[0] || null;
    }
    if (!entry) return;

    hideMenu();
    treeContextMenuEl.append(
      menuButton('删除', async () => {
        const confirmed = await window.SunsetConfirmModal.confirm({
          title: '确认删除记忆',
          message: `确认删除记忆「${entry.title}」？`,
          detail: '删除后不可恢复。',
          okLabel: '删除',
        });
        if (!confirmed || deps.getRootDirectory() !== root) return;
        if (deps.confirmLeaveEditing && !(await deps.confirmLeaveEditing())) return;
        if (deps.getRootDirectory() !== root) return;
        try {
          await window.sunset.memoryDelete(
            root,
            snapshot.filePath,
            entry.id
          );
          if (deps.getRootDirectory() !== root) return;
          deps.showToast('已删除记忆条目');
          await reloadNode(node);
        } catch (error) {
          deps.showToast(`删除失败：${deps.errorText(error)}`);
        }
      })
    );

    positionMenu(event.clientX, event.clientY);
  }

  function showError(message) {
    recordErrorEl.textContent = message;
    recordErrorEl.hidden = false;
  }

  function hideError() {
    recordErrorEl.hidden = true;
    recordErrorEl.textContent = '';
  }

  function closeDialog() {
    dialogSeq += 1;
    window.SunsetDialogs.close(recordModalEl);
    recordFormEl.replaceChildren();
    recordInputs = new Map();
    pendingRecord = null;
    pendingMemory = null;
    pendingMode = 'record';
    submitting = false;
    recordSubmitEl.disabled = false;
    hideError();
  }

  function renderForm(schema, values = {}) {
    recordFormEl.replaceChildren();
    recordInputs = new Map();

    for (const field of schema.fields) {
      const wrapper = document.createElement('label');
      wrapper.className = 'record-field' + (field.full ? ' full' : '');

      const label = document.createElement('span');
      label.className = 'modal-label';
      label.textContent = field.required ? `${field.label} *` : field.label;

      const input = document.createElement(
        field.textarea ? 'textarea' : 'input'
      );
      input.className = 'modal-input';
      input.dataset.key = field.key;
      if (field.textarea) input.rows = 3;
      else input.type = 'text';
      input.value = String(values[field.key] ?? field.default ?? '');

      wrapper.append(label, input);
      recordFormEl.append(wrapper);
      recordInputs.set(field.key, input);
    }

    const first = recordFormEl.querySelector('.modal-input');
    if (first) first.focus();
  }

  function collectValues(schema) {
    const values = {};
    const missing = [];

    for (const field of schema.fields) {
      const input = recordInputs.get(field.key);
      const value = input ? input.value.trim() : '';
      values[field.key] = value;
      if (field.required && !value) missing.push(field.label);
    }

    if (missing.length > 0) {
      showError(`请填写：${missing.join('、')}`);
      return null;
    }

    return values;
  }

  async function targetOf(node) {
    const root = deps.getRootDirectory();

    async function resolve(candidate) {
      const scan = await window.sunset.scanFolder(root, candidate.path);
      const versions = scan.versions || [];
      if (!scan.exists || versions.length === 0) return null;
      return { root, target: versions[0], node: candidate };
    }

    const direct = await resolve(node);
    if (direct) return direct;

    for (const child of node.children || []) {
      const found = await resolve(child);
      if (found) return found;
    }

    return null;
  }

  async function openRecordDialog(node, action, forms) {
    const root = deps.getRootDirectory();
    if (!root) {
      deps.showToast('请先打开目录');
      return;
    }

    const schema = forms[action.form];
    if (!schema) return;
    const seq = ++dialogSeq;

    let resolved;
    try {
      resolved = await targetOf(node);
    } catch (error) {
      if (seq === dialogSeq && deps.getRootDirectory() === root) {
        deps.showToast(`读取目录失败：${deps.errorText(error)}`);
      }
      return;
    }
    if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;

    if (!resolved) {
      deps.showToast('该目录下没有记录文档，请先创建文档');
      return;
    }

    let caps = null;
    try {
      caps = await window.sunset.getCapabilities(root, node.path);
    } catch {
      caps = null;
    }
    if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;

    pendingMode = 'record';
    pendingRecord = {
      root,
      node: resolved.node,
      schema,
      target: resolved.target,
      typeId: action.typeId || caps?.typeId || 'commit-record',
      label: action.label || schema.title,
    };
    pendingMemory = null;
    recordTitleEl.textContent = schema.title;
    recordHintEl.textContent = `将追加到「${resolved.node.name}」的 ${resolved.target.fileName}`;
    hideError();
    renderForm(schema, action.defaults || {});
    window.SunsetDialogs.open(recordModalEl);
  }

  async function openMemoryDialog(node) {
    const root = deps.getRootDirectory();
    if (!root) {
      deps.showToast('请先打开目录');
      return;
    }
    const seq = ++dialogSeq;

    let caps = null;
    try {
      caps = await window.sunset.getCapabilities(root, node.path);
    } catch {
      caps = null;
    }
    if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;

    const schema = caps?.forms?.['memory-entry'];
    if (!schema) return;

    let resolved;
    try {
      resolved = await targetOf(node);
    } catch (error) {
      if (seq === dialogSeq && deps.getRootDirectory() === root) {
        deps.showToast(`读取目录失败：${deps.errorText(error)}`);
      }
      return;
    }
    if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;

    if (!resolved) {
      deps.showToast('该目录下没有记忆文档，请先创建文档');
      return;
    }

    pendingMode = 'memory';
    pendingRecord = null;
    pendingMemory = {
      root,
      node: resolved.node,
      schema,
      target: resolved.target,
    };

    recordTitleEl.textContent = '增加记忆';
    recordHintEl.textContent = `「${resolved.node.name}」`;
    hideError();
    renderForm(schema, {});
    window.SunsetDialogs.open(recordModalEl);
  }

  async function reloadNode(node) {
    if (deps.confirmLeaveEditing && !(await deps.confirmLeaveEditing())) {
      return;
    }
    const selected = deps.getSelectedFolder();
    if (selected && selected.path === node.path) {
      await deps.loadFolder(node);
    } else {
      await deps.selectFolderNode(node);
    }
  }

  async function submitRecord() {
    if (submitting || !pendingRecord) return;

    const seq = dialogSeq;
    const { root, node, schema, target, typeId, label } = pendingRecord;
    if (!root || deps.getRootDirectory() !== root) return;
    const values = collectValues(schema);
    if (!values) return;

    submitting = true;
    recordSubmitEl.disabled = true;
    hideError();

    try {
      if (deps.confirmLeaveEditing && !(await deps.confirmLeaveEditing())) {
        return;
      }
      if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;

      const state = await window.sunset.getDocumentState(root, node.path);
      if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;
      if ((state.status || 'baseline') !== 'editable') {
        throw new Error('当前状态不可编辑，请先切换为编辑状态');
      }

      const entry = await window.sunset.recordAdd(
        root,
        target.filePath,
        typeId,
        values
      );
      if (deps.getRootDirectory() !== root) return;

      if (seq === dialogSeq) closeDialog();
      deps.showToast(
        entry?.id
          ? `已${label} ${entry.id}`
          : `已追加记录到 ${target.fileName}`
      );
      await reloadNode(node);
    } catch (error) {
      if (seq === dialogSeq && !recordModalEl.hidden) {
        showError(deps.errorText(error));
      } else if (deps.getRootDirectory() === root) {
        deps.showToast(`新增记录失败：${deps.errorText(error)}`);
      }
    } finally {
      if (seq === dialogSeq) {
        submitting = false;
        recordSubmitEl.disabled = false;
      }
    }
  }

  async function submitMemory() {
    if (submitting || !pendingMemory) return;

    const seq = dialogSeq;
    const { root, node, schema, target } = pendingMemory;
    if (!root || deps.getRootDirectory() !== root) return;
    const values = collectValues(schema);
    if (!values) return;

    submitting = true;
    recordSubmitEl.disabled = true;
    hideError();

    try {
      if (deps.confirmLeaveEditing && !(await deps.confirmLeaveEditing())) {
        return;
      }
      if (seq !== dialogSeq || deps.getRootDirectory() !== root) return;

      await window.sunset.memoryAdd(root, target.filePath, values);
      if (deps.getRootDirectory() !== root) return;

      if (seq === dialogSeq) closeDialog();
      deps.showToast('已增加记忆条目');
      await reloadNode(node);
    } catch (error) {
      if (seq === dialogSeq && !recordModalEl.hidden) {
        showError(deps.errorText(error));
      } else if (deps.getRootDirectory() === root) {
        deps.showToast(`新增记忆失败：${deps.errorText(error)}`);
      }
    } finally {
      if (seq === dialogSeq) {
        submitting = false;
        recordSubmitEl.disabled = false;
      }
    }
  }

  function submitDialog() {
    if (pendingMode === 'memory') submitMemory();
    else submitRecord();
  }

  function init(options) {
    deps = options;

    recordCancelEl.addEventListener('click', closeDialog);
    recordSubmitEl.addEventListener('click', submitDialog);
    recordModalEl.addEventListener('pointerdown', (event) => {
      if (event.target === recordModalEl) closeDialog();
    });

    document.addEventListener('pointerdown', (event) => {
      if (treeContextMenuEl.hidden) return;
      if (treeContextMenuEl.contains(event.target)) return;
      hideMenu();
    });

    window.addEventListener('resize', hideMenu);
  }

  window.SunsetRecords = {
    init,
    showActionMenu,
    showContextMenu,
    showMemoryBlockMenu,
    hideMenu,
    closeDialog,
  };
})();
