(function (global) {
  'use strict';

  // ---------- 通用表单工具（记录表单） ----------

  function createField(field, values) {
    const wrapper = document.createElement('div');
    wrapper.className = `form-field${field.full ? ' full' : ''}`;
    const label = document.createElement('label');
    label.className = 'form-label';
    label.textContent = field.label;
    if (field.required) {
      const star = document.createElement('span');
      star.className = 'required-star';
      star.textContent = '*';
      label.appendChild(star);
    }
    if (Array.isArray(field.owner) && field.owner.length) {
      const owners = document.createElement('span');
      owners.className = 'owner-badges';
      for (const owner of field.owner) {
        const badge = document.createElement('span');
        badge.className = 'owner-badge';
        badge.textContent = owner;
        owners.appendChild(badge);
      }
      label.appendChild(owners);
    }
    wrapper.appendChild(label);

    const value = values && values[field.key] !== undefined ? values[field.key] : (field.default || '');
    const input = document.createElement(field.textarea ? 'textarea' : 'input');
    if (!field.textarea) input.type = 'text';
    if (field.textarea) input.rows = 4;
    input.className = 'form-input';
    input.name = field.key;
    input.value = value ?? '';
    if (field.description) input.placeholder = field.description;
    wrapper.appendChild(input);

    if (field.description) {
      const hint = document.createElement('div');
      hint.className = 'form-hint';
      hint.textContent = field.description;
      wrapper.appendChild(hint);
    }
    return wrapper;
  }

  function createFormElement(formDefinition, values) {
    const form = document.createElement('form');
    form.className = 'record-form';
    form.dataset.typeId = formDefinition.typeId || '';
    for (const field of formDefinition.fields || []) {
      form.appendChild(createField(field, values));
    }
    return form;
  }

  function collectValues(formElement) {
    const values = {};
    for (const element of formElement.querySelectorAll('[name]')) {
      values[element.name] = element.value;
    }
    return values;
  }

  function validate(formDefinition, values) {
    const missing = [];
    for (const field of formDefinition.fields || []) {
      if (!field.required) continue;
      const value = values[field.key];
      if (value === undefined || String(value).trim() === '') missing.push(field.label);
    }
    return missing;
  }

  function fillValues(formElement, values) {
    for (const element of formElement.querySelectorAll('[name]')) {
      if (values[element.name] !== undefined) element.value = values[element.name];
    }
  }

  // ---------- 记忆 GUI ----------

  const deps = {
    toast: () => {},
    refresh: async () => {}
  };

  const memory = {
    mode: 'add',
    folderPath: '',
    name: '',
    entry: null,
    onSaved: null,
    saving: false
  };

  const ui = {
    modal: null,
    title: null,
    hint: null,
    error: null,
    titleInput: null,
    typeInput: null,
    tagsInput: null,
    contentInput: null,
    submit: null,
    cancel: null,
    menu: null
  };

  function formatError(error) {
    let message = error && error.message ? error.message : String(error || '操作失败');
    message = message.replace(/^Error invoking remote method '[^']*':\s*/, '');
    message = message.replace(/^(Error|TypeError|RangeError):\s*/, '');
    return message;
  }

  function makeField(labelText, options) {
    const opts = options || {};
    const wrapper = document.createElement('div');
    wrapper.className = `form-field${opts.full ? ' full' : ''}`;
    const label = document.createElement('label');
    label.className = 'form-label';
    label.textContent = labelText;
    if (opts.required) {
      const star = document.createElement('span');
      star.className = 'required-star';
      star.textContent = '*';
      label.appendChild(star);
    }
    const input = document.createElement(opts.textarea ? 'textarea' : 'input');
    if (!opts.textarea) input.type = 'text';
    if (opts.textarea) input.rows = 4;
    input.className = 'form-input';
    input.name = opts.name || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    wrapper.append(label, input);
    return { wrapper, input };
  }

  function ensureUi() {
    if (ui.modal) return;

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'memory-modal';
    backdrop.hidden = true;

    const modal = document.createElement('div');
    modal.className = 'modal memory-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'memory-title');

    const title = document.createElement('h2');
    title.className = 'modal-title';
    title.id = 'memory-title';
    title.textContent = '增加记忆';

    const hint = document.createElement('p');
    hint.className = 'modal-hint';
    hint.id = 'memory-hint';

    const form = document.createElement('div');
    form.className = 'memory-form';
    const titleField = makeField('标题', { name: 'title', required: true, full: true });
    const typeField = makeField('类型', { name: 'type' });
    const tagsField = makeField('标签', { name: 'tags' });
    const contentField = makeField('内容', { name: 'content', required: true, full: true, textarea: true });
    form.append(titleField.wrapper, typeField.wrapper, tagsField.wrapper, contentField.wrapper);

    const error = document.createElement('p');
    error.className = 'modal-error';
    error.id = 'memory-error';
    error.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn';
    cancel.id = 'memory-cancel';
    cancel.textContent = '取消';
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'btn primary';
    submit.id = 'memory-submit';
    submit.textContent = '确认';
    actions.append(cancel, submit);

    modal.append(title, hint, form, error, actions);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    ui.modal = backdrop;
    ui.title = title;
    ui.hint = hint;
    ui.error = error;
    ui.titleInput = titleField.input;
    ui.typeInput = typeField.input;
    ui.tagsInput = tagsField.input;
    ui.contentInput = contentField.input;
    ui.submit = submit;
    ui.cancel = cancel;

    cancel.addEventListener('click', closeDialog);
    submit.addEventListener('click', () => { submitMemory().catch(() => {}); });
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) closeDialog();
    });
    ui.titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitMemory().catch(() => {});
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !ui.modal.hidden) {
        closeDialog();
        event.stopImmediatePropagation();
      }
    });
  }

  function init(next) {
    if (next) {
      if (typeof next.toast === 'function') deps.toast = next.toast;
      if (typeof next.refresh === 'function') deps.refresh = next.refresh;
    }
    ensureUi();
    document.addEventListener('click', (event) => {
      if (!ui.menu) return;
      if (event.target.closest('#memory-context-menu')) return;
      hideMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && ui.menu) {
        hideMenu();
        event.stopImmediatePropagation();
      }
    });
  }

  function openMemoryDialog(options) {
    ensureUi();
    const opts = options || {};
    memory.mode = opts.mode === 'edit' ? 'edit' : 'add';
    memory.folderPath = opts.folderPath || '';
    memory.name = opts.name || '';
    memory.entry = opts.entry || null;
    memory.onSaved = typeof opts.onSaved === 'function' ? opts.onSaved : null;
    memory.saving = false;

    const entry = memory.entry;
    const fields = (entry && entry.fields) || {};
    ui.title.textContent = memory.mode === 'edit' ? '修改记忆' : '增加记忆';
    ui.hint.textContent = `「${memory.name}」`;
    ui.error.hidden = true;
    ui.error.textContent = '';
    ui.titleInput.value = entry ? (entry.title || '') : '';
    ui.typeInput.value = fields.type !== undefined ? fields.type : ((entry && entry.type) || '');
    ui.tagsInput.value = fields.tags !== undefined
      ? fields.tags
      : (entry && Array.isArray(entry.tags) ? entry.tags.join(', ') : '');
    ui.contentInput.value = fields.content !== undefined ? fields.content : '';
    ui.submit.disabled = false;
    ui.modal.hidden = false;
    setTimeout(() => {
      ui.titleInput.focus();
      if (memory.mode === 'edit') ui.titleInput.select();
    }, 0);
  }

  function closeDialog() {
    if (!ui.modal) return;
    ui.modal.hidden = true;
    memory.saving = false;
    memory.entry = null;
    memory.onSaved = null;
  }

  async function submitMemory() {
    if (!ui.modal || ui.modal.hidden || memory.saving) return;
    const title = ui.titleInput.value.trim();
    const type = ui.typeInput.value.trim();
    const tags = ui.tagsInput.value.trim();
    const content = ui.contentInput.value.trim();
    const missing = [];
    if (!title) missing.push('标题');
    if (!content) missing.push('内容');
    if (missing.length) {
      ui.error.textContent = `请填写：${missing.join('、')}`;
      ui.error.hidden = false;
      return;
    }
    memory.saving = true;
    ui.submit.disabled = true;
    ui.error.hidden = true;
    try {
      const fields = { title, type, tags, content };
      if (memory.mode === 'edit') {
        await global.sunset.memoryUpdate(memory.folderPath, memory.entry.id, fields);
      } else {
        await global.sunset.memoryAdd(memory.folderPath, fields);
      }
      const onSaved = memory.onSaved;
      const mode = memory.mode;
      closeDialog();
      if (onSaved) await onSaved();
      else await deps.refresh();
      deps.toast(mode === 'edit' ? '已修改记忆条目' : '已增加记忆条目');
    } catch (error) {
      ui.error.textContent = formatError(error);
      ui.error.hidden = false;
    } finally {
      memory.saving = false;
      if (ui.submit) ui.submit.disabled = false;
    }
  }

  function hideMenu() {
    if (!ui.menu) return;
    ui.menu.remove();
    ui.menu = null;
  }

  function positionMenu(menu, x, y) {
    menu.style.left = '0px';
    menu.style.top = '0px';
    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(Number(x) || 0, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(Number(y) || 0, window.innerHeight - rect.height - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function showContextMenu(items, x, y) {
    hideMenu();
    const menu = document.createElement('div');
    menu.className = 'tree-context-menu';
    menu.id = 'memory-context-menu';
    for (const item of items || []) {
      if (!item) continue;
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        menu.appendChild(sep);
        continue;
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `ctx-item${item.danger ? ' danger' : ''}`;
      row.textContent = item.label || '';
      row.addEventListener('click', () => {
        hideMenu();
        Promise.resolve(item.onClick && item.onClick()).catch((error) => {
          deps.toast(formatError(error));
        });
      });
      menu.appendChild(row);
    }
    document.body.appendChild(menu);
    ui.menu = menu;
    positionMenu(menu, x, y);
    return menu;
  }

  function showActionMenu(options) {
    const opts = options || {};
    if (opts.kind === 'memory-add') {
      openMemoryDialog({ mode: 'add', folderPath: opts.folderPath, name: opts.name, onSaved: opts.onSaved });
    }
  }

  async function showMemoryBlockMenu(options) {
    const opts = options || {};
    let entries = [];
    try {
      const result = await global.sunset.memoryList(opts.folderPath, { includeContent: true });
      entries = Array.isArray(result && result.entries) ? result.entries : [];
    } catch {
      entries = [];
    }
    const line = Number(opts.line);
    const entry = entries.find((item) => Number(item.line) <= line && line <= Number(item.endLine));
    if (!entry) return false;
    showContextMenu([
      {
        label: '修改',
        onClick: () => {
          openMemoryDialog({
            mode: 'edit',
            folderPath: opts.folderPath,
            name: opts.name,
            entry,
            onSaved: opts.onSaved
          });
        }
      },
      {
        label: '删除',
        danger: true,
        onClick: async () => {
          if (!window.confirm(`确认删除记忆「${entry.title}」？`)) return;
          try {
            await global.sunset.memoryDelete(opts.folderPath, entry.id);
            if (opts.onSaved) await opts.onSaved();
            else await deps.refresh();
            deps.toast('已删除记忆条目');
          } catch (error) {
            deps.toast(`删除失败：${formatError(error)}`);
          }
        }
      }
    ], opts.x, opts.y);
    return true;
  }

  const api = {
    init,
    createFormElement,
    collectValues,
    validate,
    fillValues,
    showContextMenu,
    showActionMenu,
    showMemoryBlockMenu,
    openMemoryDialog,
    submitMemory,
    hideMenu,
    closeDialog
  };
  global.SunsetRecords = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
