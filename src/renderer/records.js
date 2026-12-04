(function () {
  'use strict';

  // ---------- 静态 DOM ----------

  const treeContextMenuEl = document.getElementById('tree-context-menu');
  const recordModalEl = document.getElementById('record-modal');
  const recordFormEl = document.getElementById('record-form');
  const recordTitleEl = document.getElementById('record-title');
  const recordHintEl = document.getElementById('record-hint');
  const recordErrorEl = document.getElementById('record-error');
  const recordCancelEl = document.getElementById('record-cancel');
  const recordSubmitEl = document.getElementById('record-submit');

  // ---------- 依赖 ----------

  const deps = {
    getRootDirectory: () => '',
    getSelectedFolder: () => null,
    getCurrentSnapshot: () => null,
    loadFolder: async () => {},
    selectFolderNode: async () => {},
    showNewFileDialog: async () => {},
    refreshTree: async () => {},
    showToast: () => {},
    errorText: (error) => (error && error.message ? error.message : String(error || '操作失败'))
  };

  let depsBound = false;

  // ---------- 菜单 ----------

  function hideMenu() {
    if (!treeContextMenuEl) return;
    treeContextMenuEl.hidden = true;
    treeContextMenuEl.innerHTML = '';
  }

  function positionMenu(menu, x, y) {
    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(Number(x) || 0, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(Number(y) || 0, window.innerHeight - rect.height - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function menuButton(label, onClick, options) {
    const opts = options || {};
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `menu-item${opts.danger ? ' danger' : ''}`;
    button.textContent = label || '';
    if (opts.disabled) {
      button.disabled = true;
      return button;
    }
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      hideMenu();
      Promise.resolve()
        .then(onClick)
        .catch((error) => deps.showToast(deps.errorText(error)));
    });
    return button;
  }

  function menuSeparator() {
    const separator = document.createElement('div');
    separator.className = 'menu-separator';
    return separator;
  }

  function renderMenuItems(items) {
    hideMenu();
    if (!treeContextMenuEl) return;
    treeContextMenuEl.hidden = false;
    for (const item of items || []) {
      if (!item) continue;
      if (item.separator) {
        treeContextMenuEl.appendChild(menuSeparator());
        continue;
      }
      if (item.title) {
        const title = document.createElement('div');
        title.className = 'menu-label';
        title.textContent = item.title;
        treeContextMenuEl.appendChild(title);
        continue;
      }
      treeContextMenuEl.appendChild(menuButton(item.label, item.onClick, item));
    }
    treeContextMenuEl.style.left = '0px';
    treeContextMenuEl.style.top = '0px';
  }

  function showActionMenu(actions, x, y) {
    const items = Array.isArray(actions) ? actions : [];
    renderMenuItems(items);
    if (treeContextMenuEl && !treeContextMenuEl.hidden) positionMenu(treeContextMenuEl, x, y);
    return treeContextMenuEl;
  }

  // ---------- 目录动作 ----------

  function nodeName(node) {
    if (!node) return '';
    return String(node.name || '');
  }

  async function copyNodeName(name) {
    try {
      await window.sunset.copyText(name);
      deps.showToast(`已复制：${name}`);
    } catch (error) {
      deps.showToast(`复制失败：${deps.errorText(error)}`);
    }
  }

  async function openDirectoryInExplorer(node) {
    const root = deps.getRootDirectory();
    if (!root || !node || !node.path) return;
    const result = await window.sunset.openPath(root, node.path);
    if (typeof result === 'string' && result.trim()) {
      deps.showToast(`打开失败：${result}`);
    }
  }

  async function requestDeleteDirectory(node) {
    const root = deps.getRootDirectory();
    if (!root || !node || !node.path) return;
    try {
      await window.sunset.deleteDirectory(root, node.path);
      await deps.refreshTree();
      deps.showToast('已删除目录');
    } catch (error) {
      const message = deps.errorText(error);
      if (/用户取消删除/.test(message)) return;
      deps.showToast(`删除失败：${message}`);
    }
  }

  // ---------- 文档定位 ----------

  async function targetOf(node) {
    if (!node || !node.path) return null;
    const root = deps.getRootDirectory();
    if (!root) return null;
    let self = null;
    try {
      self = await window.sunset.scanFolder(root, node.path);
    } catch {
      self = null;
    }
    if (self && self.exists && Array.isArray(self.versions) && self.versions.length) {
      return { root, target: self.versions[0], node };
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      const found = await targetOf(child);
      if (found) return found;
    }
    return null;
  }

  async function reloadNode(node) {
    if (!node || !node.path) return;
    const selected = deps.getSelectedFolder();
    if (selected && selected.path === node.path) {
      await deps.loadFolder(node);
    } else {
      await deps.selectFolderNode(node);
    }
  }

  // ---------- 记录/记忆表单 ----------

  let pendingMode = null;
  let pendingRecord = null;
  let pendingMemory = null;
  let recordInputs = {};
  let submitting = false;

  function showError(message) {
    if (!recordErrorEl) return;
    recordErrorEl.textContent = message || '';
    recordErrorEl.hidden = false;
  }

  function hideError() {
    if (!recordErrorEl) return;
    recordErrorEl.textContent = '';
    recordErrorEl.hidden = true;
  }

  function openDialog() {
    if (!recordModalEl) return;
    recordModalEl.hidden = false;
  }

  function closeDialog() {
    if (recordModalEl) recordModalEl.hidden = true;
    pendingMode = null;
    pendingRecord = null;
    pendingMemory = null;
    submitting = false;
    if (recordSubmitEl) recordSubmitEl.disabled = false;
  }

  function renderForm(schema, values) {
    if (!recordFormEl) return;
    recordFormEl.innerHTML = '';
    recordInputs = {};
    const fields = (schema && Array.isArray(schema.fields)) ? schema.fields : [];
    const initial = values || {};
    let firstInput = null;
    for (const field of fields) {
      const wrapper = document.createElement('div');
      wrapper.className = `record-field${field.full ? ' full' : ''}`;

      const label = document.createElement('label');
      label.className = 'modal-label';
      label.textContent = field.label || field.key;
      if (field.required) {
        const star = document.createElement('span');
        star.className = 'required-star';
        star.textContent = ' *';
        label.appendChild(star);
      }
      wrapper.appendChild(label);

      const input = document.createElement(field.textarea ? 'textarea' : 'input');
      if (!field.textarea) input.type = 'text';
      if (field.textarea) input.rows = 3;
      input.className = 'modal-input';
      input.dataset.key = field.key;
      input.name = field.key;
      input.autocomplete = 'off';
      input.spellcheck = false;
      const value = initial[field.key] !== undefined
        ? initial[field.key]
        : (field.default !== undefined ? field.default : '');
      input.value = value === undefined || value === null ? '' : String(value);
      wrapper.appendChild(input);

      recordFormEl.appendChild(wrapper);
      recordInputs[field.key] = input;
      if (!firstInput) firstInput = input;
    }
    if (firstInput) setTimeout(() => firstInput.focus(), 0);
  }

  function collectValues(schema) {
    const fields = (schema && Array.isArray(schema.fields)) ? schema.fields : [];
    const values = {};
    const missing = [];
    for (const field of fields) {
      const input = recordInputs[field.key] || recordFormEl.querySelector(`[data-key="${field.key}"]`);
      const value = input ? String(input.value || '').trim() : '';
      values[field.key] = value;
      if (field.required && !value) missing.push(field.label || field.key);
    }
    if (missing.length) {
      showError(`请填写：${missing.join('、')}`);
      return null;
    }
    return values;
  }

  async function openRecordDialog(action, node, caps) {
    const forms = (caps && caps.forms) || {};
    const schema = forms[action.form];
    if (!schema) {
      deps.showToast('当前目录没有可用的记录表单');
      return;
    }
    const target = await targetOf(node);
    if (!target) {
      const typeId = action.typeId || (caps && caps.typeId) || '';
      deps.showToast(typeId === 'project-memory'
        ? '该目录下没有记忆文档，请先创建文档'
        : '该目录下没有记录文档，请先创建文档');
      return;
    }
    pendingMode = 'record';
    pendingMemory = null;
    pendingRecord = {
      schema,
      target,
      node: target.node,
      action,
      typeId: action.typeId || (caps && caps.typeId) || 'commit-record'
    };
    recordTitleEl.textContent = schema.title || '新增记录';
    recordHintEl.textContent = `目标文档：${target.target.fileName}`;
    hideError();
    renderForm(schema, {});
    recordSubmitEl.disabled = false;
    openDialog();
  }

  async function openMemoryDialog(mode, entry, node) {
    const root = deps.getRootDirectory();
    if (!root || !node) return;
    let caps = null;
    try {
      caps = await window.sunset.getCapabilities(root, node.path);
    } catch (error) {
      deps.showToast(deps.errorText(error));
      return;
    }
    const schema = caps && caps.forms && caps.forms['memory-entry'];
    if (!schema) {
      deps.showToast('当前目录没有可用的记忆表单');
      return;
    }
    const target = await targetOf(node);
    if (!target) {
      deps.showToast('该目录下没有记忆文档，请先创建文档');
      return;
    }
    pendingMode = 'memory';
    pendingRecord = null;
    pendingMemory = {
      schema,
      target,
      node: target.node,
      entry: entry || null,
      edit: mode === 'edit'
    };
    recordTitleEl.textContent = pendingMemory.edit ? '修改记忆' : '增加记忆';
    recordHintEl.textContent = `目标文档：${target.target.fileName}`;
    hideError();
    renderForm(schema, entry && entry.fields ? entry.fields : {});
    recordSubmitEl.disabled = false;
    openDialog();
  }

  // ---------- 提交 ----------

  async function submitRecord() {
    const pending = pendingRecord;
    if (!pending || submitting) return;
    const values = collectValues(pending.schema);
    if (!values) return;
    submitting = true;
    recordSubmitEl.disabled = true;
    hideError();
    try {
      let state = null;
      try {
        state = await window.sunset.getDocumentState(pending.target.root, pending.node.path);
      } catch {
        state = null;
      }
      const status = state && state.status ? state.status : 'baseline';
      if (status !== 'editable') {
        throw new Error('当前状态不可编辑，请先切换为编辑状态');
      }
      const result = await window.sunset.recordAdd(
        pending.target.root,
        pending.target.target.filePath,
        pending.typeId,
        values
      );
      const entry = result && result.entry;
      const targetFileName = pending.target.target.fileName;
      const label = (pending.action && pending.action.label) || '增加条目';
      closeDialog();
      if (entry && entry.id) {
        deps.showToast(`已${label} ${entry.id}`);
      } else {
        deps.showToast(`已追加记录到 ${targetFileName}`);
      }
      await reloadNode(pending.node);
    } catch (error) {
      showError(deps.errorText(error));
    } finally {
      submitting = false;
      if (recordSubmitEl) recordSubmitEl.disabled = false;
    }
  }

  async function submitMemory() {
    const pending = pendingMemory;
    if (!pending || submitting) return;
    const values = collectValues(pending.schema);
    if (!values) return;
    submitting = true;
    recordSubmitEl.disabled = true;
    hideError();
    try {
      if (pending.edit && pending.entry) {
        await window.sunset.memoryUpdate(
          pending.target.root,
          pending.target.target.filePath,
          pending.entry.id,
          values
        );
      } else {
        await window.sunset.memoryAdd(
          pending.target.root,
          pending.target.target.filePath,
          values
        );
      }
      closeDialog();
      deps.showToast(pending.edit ? '已修改记忆条目' : '已增加记忆条目');
      await reloadNode(pending.node);
    } catch (error) {
      showError(deps.errorText(error));
    } finally {
      submitting = false;
      if (recordSubmitEl) recordSubmitEl.disabled = false;
    }
  }

  async function submitDialog() {
    if (submitting) return;
    if (pendingMode === 'memory') {
      await submitMemory();
    } else {
      await submitRecord();
    }
  }

  // ---------- 记忆块菜单 ----------

  async function showMemoryBlockMenu(block, event) {
    if (!block || !event) return false;
    const root = deps.getRootDirectory();
    const snapshot = deps.getCurrentSnapshot();
    const node = deps.getSelectedFolder();
    if (!root || !snapshot || !snapshot.filePath) return false;
    const line = Number(block.dataset.line);
    if (!Number.isFinite(line)) return false;

    let entries = [];
    try {
      const result = await window.sunset.memoryList(root, snapshot.filePath);
      if (Array.isArray(result)) entries = result;
      else if (result && Array.isArray(result.entries)) entries = result.entries;
    } catch {
      entries = [];
    }
    const entry = entries.find((item) => Number(item.line) <= line && line <= Number(item.endLine));
    if (!entry) return false;

    showActionMenu([
      {
        label: '修改',
        onClick: () => openMemoryDialog('edit', entry, node)
      },
      {
        label: '删除',
        danger: true,
        onClick: async () => {
          if (!window.confirm(`确认删除记忆「${entry.title}」？`)) return;
          try {
            await window.sunset.memoryDelete(root, snapshot.filePath, entry.id);
            deps.showToast('已删除记忆条目');
            await reloadNode(node);
          } catch (error) {
            deps.showToast(`删除失败：${deps.errorText(error)}`);
          }
        }
      }
    ], event.clientX, event.clientY);
    return true;
  }

  // ---------- 树菜单 ----------

  function showMenu(node, caps, meta, x, y) {
    const depth = Number(meta && meta.depth) || 0;
    const capabilities = (caps && caps.capabilities) || {};
    const actions = (caps && Array.isArray(caps.actions)) ? caps.actions : [];
    const items = [];

    for (const action of actions) {
      if (!action) continue;
      if (action.separator) {
        items.push({ separator: true });
        continue;
      }
      const label = action.label || '增加条目';
      if (action.kind === 'memory-add') {
        items.push({ label, onClick: () => openMemoryDialog('add', null, node) });
      } else {
        items.push({ label, onClick: () => openRecordDialog(action, node, caps) });
      }
    }
    if (items.length) items.push({ separator: true });

    const name = nodeName(node);
    items.push({ label: '复制名称', onClick: () => copyNodeName(name) });
    items.push({ label: '本地查看', onClick: () => openDirectoryInExplorer(node) });

    const canCreateFile = capabilities.createFile === true
      && depth >= 1
      && (depth === 1 || capabilities.createDirectory === true);
    const canCreateDirectory = capabilities.createDirectory === true && depth >= 1;
    if (canCreateFile || canCreateDirectory) {
      items.push({ separator: true });
      if (canCreateFile) {
        items.push({ label: '新增文件', onClick: () => deps.showNewFileDialog(node, 'file') });
      }
      if (canCreateDirectory) {
        items.push({ label: '新增目录', onClick: () => deps.showNewFileDialog(node, 'directory') });
      }
    }

    if (capabilities.delete === true && depth >= 2) {
      items.push({ separator: true });
      items.push({ label: '删除目录', danger: true, onClick: () => requestDeleteDirectory(node) });
    }

    showActionMenu(items, x, y);
  }

  async function showContextMenu(node, event, meta) {
    hideMenu();
    if (!node || !node.path) return;
    const root = deps.getRootDirectory();
    if (!root) return;
    const x = event ? event.clientX : 0;
    const y = event ? event.clientY : 0;
    const status = meta && meta.status;
    let caps = null;
    try {
      caps = await window.sunset.getCapabilities(root, node.path, status);
    } catch (error) {
      deps.showToast(deps.errorText(error));
      return;
    }
    showMenu(node, caps || {}, meta || {}, x, y);
  }

  // ---------- 初始化 ----------

  function init(options) {
    const opts = options || {};
    if (typeof opts.getRootDirectory === 'function') deps.getRootDirectory = opts.getRootDirectory;
    if (typeof opts.getSelectedFolder === 'function') deps.getSelectedFolder = opts.getSelectedFolder;
    if (typeof opts.getCurrentSnapshot === 'function') deps.getCurrentSnapshot = opts.getCurrentSnapshot;
    if (typeof opts.loadFolder === 'function') deps.loadFolder = opts.loadFolder;
    if (typeof opts.selectFolderNode === 'function') deps.selectFolderNode = opts.selectFolderNode;
    if (typeof opts.showNewFileDialog === 'function') deps.showNewFileDialog = opts.showNewFileDialog;
    if (typeof opts.showToast === 'function') deps.showToast = opts.showToast;
    if (typeof opts.errorText === 'function') deps.errorText = opts.errorText;

    if (depsBound) return;
    depsBound = true;

    if (recordCancelEl) recordCancelEl.addEventListener('click', closeDialog);
    if (recordSubmitEl) {
      recordSubmitEl.addEventListener('click', () => {
        submitDialog().catch((error) => showError(deps.errorText(error)));
      });
    }
    if (recordModalEl) {
      recordModalEl.addEventListener('click', (event) => {
        if (event.target === recordModalEl) closeDialog();
      });
    }
    document.addEventListener('pointerdown', (event) => {
      if (!treeContextMenuEl || treeContextMenuEl.hidden) return;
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
    closeDialog
  };
})();
