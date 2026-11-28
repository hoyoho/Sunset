'use strict';

/* Sunset 渲染进程：菜单栏、目录树/大纲、Markdown 预览、快照、评论、查找替换与设置 */
(function () {
  const $ = (id) => document.getElementById(id);
  const STATUS_TEXT = { editable: '编辑', review: '评审', baseline: '基线', stale: '已陈旧' };
  const STORAGE = {
    theme: 'sunset.theme',
    zoom: 'sunset.zoom',
    expanded: 'sunset.expanded',
    sidebar: 'sunset.sidebarWidth',
    comment: 'sunset.commentWidth',
    render: 'sunset.render'
  };

  const state = {
    info: null,
    rootDir: '',
    tree: [],
    expanded: new Set(),
    expandedReady: false,
    selected: null,
    detail: null,
    doc: null,
    comments: [],
    memoryEntries: [],
    mode: 'preview',
    sourceDirty: false,
    find: { matcher: null, matches: [], index: -1 },
    theme: 'dark',
    zoom: 1,
    render: { breaks: false, wrapCode: false },
    mcp: null,
    contextTimer: null,
    toastTimer: null,
    popover: null,
    confirmResolver: null,
    unsavedResolver: null,
    newFileResolver: null,
    recordSubmit: null
  };

  const pendingConfirms = [];

  // ---------- 基础工具 ----------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function basename(target) {
    const text = String(target || '').replace(/[\\/]+$/, '');
    const index = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
    return index >= 0 ? text.slice(index + 1) : text;
  }

  function stripPrefix(name) {
    return String(name || '').replace(/^\d+_/, '') || String(name || '');
  }

  function joinPath() {
    const sep = state.info && state.info.platform === 'win32' ? '\\' : '/';
    let result = '';
    for (let i = 0; i < arguments.length; i += 1) {
      const part = arguments[i];
      if (part === undefined || part === null || part === '') continue;
      const text = String(part);
      if (!result) {
        result = text.replace(/[\\/]+$/, '');
      } else {
        result = `${result.replace(/[\\/]+$/, '')}${sep}${text.replace(/^[\\/]+/, '')}`;
      }
    }
    return result;
  }

  function formatError(error) {
    let message = error && error.message ? error.message : String(error || '操作失败');
    message = message.replace(/^Error invoking remote method '[^']*':\s*/, '');
    message = message.replace(/^(Error|TypeError|RangeError):\s*/, '');
    return message;
  }

  function toast(message, kind, duration) {
    const node = $('toast');
    node.textContent = message;
    node.className = `toast${kind ? ` ${kind}` : ''}`;
    node.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      node.hidden = true;
      state.toastTimer = null;
    }, duration || (kind === 'error' ? 5200 : 2600));
  }

  function reportContext(context) {
    if (state.contextTimer) clearTimeout(state.contextTimer);
    state.contextTimer = setTimeout(() => {
      state.contextTimer = null;
      if (!state.rootDir) return;
      sunset.reportViewContext(context).catch(() => {});
    }, 300);
  }

  function setDirectoryStatus(text) {
    $('directory-status').textContent = text || '未打开目录';
  }

  // ---------- 弹窗基础 ----------

  function openBackdrop(id) {
    const node = $(id);
    node.hidden = false;
    return node;
  }

  function closeBackdrop(id) {
    const node = $(id);
    if (node) node.hidden = true;
  }

  function confirmDialog(options) {
    const opts = options || {};
    return new Promise((resolve) => {
      if (state.confirmResolver) {
        state.confirmResolver(false);
        state.confirmResolver = null;
      }
      $('confirm-title').textContent = opts.title || '请确认';
      $('confirm-message').textContent = opts.message || '';
      $('confirm-detail').textContent = opts.detail || '';
      $('confirm-ok').textContent = opts.confirmText || '确定';
      $('confirm-ok').className = `btn ${opts.danger === false ? 'primary' : 'danger'}`;
      state.confirmResolver = resolve;
      openBackdrop('confirm-modal');
      setTimeout(() => $('confirm-ok').focus(), 0);
    });
  }

  function settleConfirm(value) {
    const resolver = state.confirmResolver;
    state.confirmResolver = null;
    closeBackdrop('confirm-modal');
    if (resolver) resolver(value);
  }

  function askSaveChanges(action) {
    return new Promise((resolve) => {
      if (state.unsavedResolver) {
        state.unsavedResolver('cancel');
        state.unsavedResolver = null;
      }
      $('unsaved-message').textContent = '当前文档的源码修改尚未保存。';
      $('unsaved-detail').textContent = `选择“保存并${action || '继续'}”会先写入磁盘；选择“放弃修改”会丢弃本次编辑。`;
      $('unsaved-save').textContent = `保存并${action || '继续'}`;
      state.unsavedResolver = resolve;
      openBackdrop('unsaved-modal');
    });
  }

  function settleUnsaved(value) {
    const resolver = state.unsavedResolver;
    state.unsavedResolver = null;
    closeBackdrop('unsaved-modal');
    if (resolver) resolver(value);
  }

  async function ensureNoUnsaved() {
    if (state.mode !== 'source' || !state.sourceDirty) return true;
    const choice = await askSaveChanges('继续');
    if (choice === 'cancel') return false;
    if (choice === 'discard') return true;
    return saveSource();
  }

  function pumpConfirmModal() {
    if (state.confirmResolver || pendingConfirms.length === 0) return;
    const payload = pendingConfirms.shift();
    const isEntry = payload.kind === 'delete-entry';
    let target;
    if (isEntry) {
      target = `项目记忆「${payload.title || payload.entryId || ''}」`;
    } else {
      const category = stripPrefix(payload.category || '');
      const document = payload.document ? ` / ${stripPrefix(payload.document)}` : '';
      target = `「${category}${document}」`;
    }
    confirmDialog({
      title: '确认删除',
      message: `确定要删除${target}吗？`,
      detail: isEntry ? '删除记忆条目后无法恢复。' : '该目录会移入 .sunset/trash 回收站，可在设置中清理回收站。',
      confirmText: '删除'
    }).then((confirmed) => {
      sunset.respondConfirmDelete(payload.id, confirmed);
      pumpConfirmModal();
    });
  }

  // ---------- 菜单栏 ----------

  function closeMenus() {
    document.querySelectorAll('.menu.open').forEach((node) => node.classList.remove('open'));
    document.querySelectorAll('.submenu-parent.open').forEach((node) => node.classList.remove('open'));
  }

  function syncMenuChecks() {
    document.querySelectorAll('.theme-option').forEach((node) => {
      node.classList.toggle('checked', node.dataset.theme === state.theme);
    });
    document.querySelectorAll('.render-option').forEach((node) => {
      node.classList.toggle('checked', state.render[node.dataset.render] === true);
    });
  }

  function bindMenubar() {
    document.querySelectorAll('.menu > .menu-trigger').forEach((trigger) => {
      trigger.addEventListener('click', (event) => {
        event.stopPropagation();
        const menu = trigger.parentElement;
        const wasOpen = menu.classList.contains('open');
        closeMenus();
        if (!wasOpen) {
          menu.classList.add('open');
          syncMenuChecks();
        }
      });
      trigger.addEventListener('mouseenter', () => {
        if (document.querySelector('.menu.open')) {
          closeMenus();
          trigger.parentElement.classList.add('open');
          syncMenuChecks();
        }
      });
    });

    document.querySelectorAll('.submenu-trigger').forEach((trigger) => {
      trigger.addEventListener('click', (event) => {
        event.stopPropagation();
        const parent = trigger.parentElement;
        const wasOpen = parent.classList.contains('open');
        document.querySelectorAll('.submenu-parent.open').forEach((node) => node.classList.remove('open'));
        if (!wasOpen) parent.classList.add('open');
      });
      trigger.addEventListener('mouseenter', () => {
        document.querySelectorAll('.submenu-parent.open').forEach((node) => node.classList.remove('open'));
        trigger.parentElement.classList.add('open');
      });
    });

    document.querySelectorAll('.menu-item[data-action]').forEach((item) => {
      item.addEventListener('click', () => {
        closeMenus();
        runMenuAction(item.dataset.action).catch((error) => toast(formatError(error), 'error'));
      });
    });

    document.querySelectorAll('.theme-option').forEach((item) => {
      item.addEventListener('click', () => {
        closeMenus();
        applyTheme(item.dataset.theme);
      });
    });

    document.querySelectorAll('.render-option').forEach((item) => {
      item.addEventListener('click', () => {
        closeMenus();
        toggleRenderOption(item.dataset.render);
      });
    });

    document.addEventListener('click', (event) => {
      if (!event.target.closest('.menubar')) closeMenus();
    });

    $('win-min').addEventListener('click', () => sunset.windowControls.minimize());
    $('win-max').addEventListener('click', () => sunset.windowControls.toggleMaximize());
    $('win-close').addEventListener('click', () => requestClose().catch(() => {}));
    $('menubar').addEventListener('dblclick', (event) => {
      if (event.target.closest('.menu') || event.target.closest('.window-controls')) return;
      sunset.windowControls.toggleMaximize();
    });
  }

  async function runMenuAction(action) {
    switch (action) {
      case 'open-directory':
        await chooseDirectory(false);
        break;
      case 'init-directory':
        await chooseDirectory(true);
        break;
      case 'close-directory':
        await closeDirectory();
        break;
      case 'new-file':
        await openCreateDocument();
        break;
      case 'iterate':
        await iterateCurrent();
        break;
      case 'quit':
        await requestClose();
        break;
      case 'find':
        openSearch(false);
        break;
      case 'replace':
        openSearch(true);
        break;
      case 'mcp-settings':
        await openMcpModal();
        break;
      case 'about':
        openAbout();
        break;
      default:
        break;
    }
  }

  // ---------- 主题与渲染选项 ----------

  function applyTheme(theme) {
    state.theme = SunsetTheme.normalizeTheme(theme);
    SunsetTheme.applyTheme(document.documentElement, state.theme);
    try {
      localStorage.setItem(STORAGE.theme, state.theme);
    } catch {
      /* ignore */
    }
    syncMenuChecks();
    if (state.doc && state.mode === 'preview') renderPreviewContent().catch(() => {});
  }

  function applyRenderOptions() {
    document.body.classList.toggle('render-breaks', state.render.breaks === true);
    document.body.classList.toggle('render-wrap-code', state.render.wrapCode === true);
    try {
      localStorage.setItem(STORAGE.render, JSON.stringify(state.render));
    } catch {
      /* ignore */
    }
    syncMenuChecks();
    if (state.doc && state.mode === 'preview') renderPreviewContent().catch(() => {});
  }

  function toggleRenderOption(key) {
    if (key !== 'breaks' && key !== 'wrapCode') return;
    state.render[key] = !state.render[key];
    applyRenderOptions();
  }

  function applyZoom(zoom, persist) {
    state.zoom = SunsetZoom.clampZoom(zoom);
    if (state.info) sunset.windowControls.setZoom(SunsetZoom.zoomToLevel(state.zoom));
    if (persist !== false) {
      try {
        localStorage.setItem(STORAGE.zoom, String(state.zoom));
      } catch {
        /* ignore */
      }
    }
  }

  // ---------- Markdown 渲染 ----------

  function mermaidTheme() {
    return state.theme === 'dark' ? 'dark' : 'default';
  }

  async function renderMermaid(container) {
    if (!window.mermaid) return;
    const blocks = container.querySelectorAll('code.language-mermaid, code.lang-mermaid');
    if (!blocks.length) return;
    blocks.forEach((code) => {
      const pre = code.closest('pre') || code;
      const holder = el('div', 'mermaid');
      holder.textContent = code.textContent || '';
      pre.replaceWith(holder);
    });
    try {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: mermaidTheme(),
        fontFamily: '"Segoe UI", "Microsoft YaHei UI", sans-serif'
      });
      await window.mermaid.run({
        nodes: Array.from(container.querySelectorAll('.mermaid')),
        suppressErrors: true
      });
    } catch (error) {
      container.querySelectorAll('.mermaid').forEach((node) => {
        if (!node.querySelector('svg')) {
          node.classList.add('mermaid-error');
          node.textContent = `Mermaid 渲染失败：${formatError(error)}`;
        }
      });
    }
  }

  async function typesetMath(container) {
    const mathJax = window.MathJax;
    if (!mathJax || !mathJax.startup || !mathJax.startup.promise) return;
    try {
      await mathJax.startup.promise;
      if (typeof mathJax.typesetClear === 'function') mathJax.typesetClear([container]);
      await mathJax.typesetPromise([container]);
    } catch {
      /* 数学公式渲染失败不阻断文档 */
    }
  }

  async function renderPreviewContent() {
    const article = $('markdown');
    if (!state.doc) {
      article.innerHTML = '';
      return;
    }
    const content = state.doc.content || '';
    let html = '';
    try {
      html = marked.parse(content, { breaks: state.render.breaks === true });
    } catch {
      html = `<pre>${content.replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch]))}</pre>`;
    }
    article.innerHTML = DOMPurify.sanitize(html);
    article.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', (event) => event.preventDefault());
      link.setAttribute('rel', 'noreferrer');
    });
    await renderMermaid(article);
    await typesetMath(article);
    if (state.doc && state.doc.typeId === 'project-memory') await renderMemoryPanel();
    if (!$('search-panel').hidden) runSearch(false);
  }

  function whenMathJaxReady(attempt) {
    const tries = typeof attempt === 'number' ? attempt : 0;
    const mathJax = window.MathJax;
    if (!mathJax || !mathJax.startup || !mathJax.startup.promise) {
      if (tries < 40) setTimeout(() => whenMathJaxReady(tries + 1), 400);
      return;
    }
    mathJax.startup.promise.then(() => {
      if (state.doc && state.mode === 'preview') typesetMath($('markdown'));
    }).catch(() => {});
  }

  // ---------- 目录树 ----------

  function nodeKey(parts) {
    return parts.join('/');
  }

  function loadExpanded() {
    state.expanded.clear();
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE.expanded) || 'null');
    } catch {
      saved = null;
    }
    if (Array.isArray(saved)) {
      saved.forEach((key) => state.expanded.add(String(key)));
      state.expandedReady = true;
    } else {
      state.expandedReady = false;
    }
  }

  function saveExpanded() {
    try {
      localStorage.setItem(STORAGE.expanded, JSON.stringify(Array.from(state.expanded)));
    } catch {
      /* ignore */
    }
  }

  function ensureDefaultExpanded() {
    if (state.expandedReady) return;
    for (const node of state.tree) state.expanded.add(node.name);
    state.expandedReady = true;
    saveExpanded();
  }

  function toggleExpand(key) {
    if (state.expanded.has(key)) state.expanded.delete(key);
    else state.expanded.add(key);
    saveExpanded();
    renderTree();
  }

  function renderTree() {
    const tree = $('folder-tree');
    tree.innerHTML = '';
    if (!state.tree.length) {
      tree.appendChild(el('div', 'tree-empty', state.rootDir ? '目录为空' : '尚未打开目录'));
      return;
    }
    for (const node of state.tree) {
      tree.appendChild(renderTreeNode(node, 0, []));
    }
  }

  function renderTreeNode(node, depth, parents) {
    const path = parents.concat(node.name);
    const key = nodeKey(path);
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const expanded = state.expanded.has(key);
    const wrapper = el('div', 'tree-node');
    const row = el('div', `tree-row${depth === 0 ? ' category' : ''}`);
    row.dataset.path = key;
    row.title = path.map((item) => stripPrefix(item)).join(' / ');
    if (state.selected && state.selected.pathKey === key) row.classList.add('active');

    const toggle = el('button', `tree-toggle${hasChildren ? '' : ' leaf'}`, hasChildren ? (expanded ? '▾' : '▸') : '');
    toggle.type = 'button';
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      if (hasChildren) toggleExpand(key);
    });

    const icon = el('span', 'tree-icon', depth === 0 ? '▰' : (hasChildren ? '▱' : '·'));
    const label = el('span', 'tree-label', stripPrefix(node.name));
    row.append(toggle, icon, label);
    row.addEventListener('click', () => selectTreeNode(node, path, depth));
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      showTreeMenu(node, path, depth, event.clientX, event.clientY).catch(() => {});
    });

    wrapper.appendChild(row);
    if (hasChildren) {
      const children = el('div', `tree-children${expanded ? '' : ' collapsed'}`);
      for (const child of node.children) {
        children.appendChild(renderTreeNode(child, depth + 1, path));
      }
      wrapper.appendChild(children);
    }
    return wrapper;
  }

  async function refreshTree(options) {
    const opts = options || {};
    try {
      const result = await sunset.listFolders();
      state.tree = result.tree || [];
      ensureDefaultExpanded();
      if (state.selected && state.selected.kind === 'document') {
        state.expanded.add(state.selected.category);
      }
      renderTree();
    } catch (error) {
      if (!opts.silent) toast(formatError(error), 'error');
    }
  }

  function selectTreeNode(node, path, depth) {
    const key = nodeKey(path);
    const folderPath = joinPath(state.rootDir, ...path);
    if (depth === 0) {
      state.expanded.add(key);
      saveExpanded();
      renderTree();
      openCategory(node.name, key, folderPath).catch((error) => toast(formatError(error), 'error'));
      return;
    }
    if (depth === 1) {
      state.expanded.add(key);
      saveExpanded();
      renderTree();
      openDocumentAt(folderPath, path[0], path[1], null).catch(() => {});
      return;
    }
    toggleExpand(key);
  }

  async function showTreeMenu(node, path, depth, x, y) {
    const folderPath = joinPath(state.rootDir, ...path);
    let capabilityInfo = null;
    try {
      capabilityInfo = await sunset.getCapabilities(folderPath);
    } catch {
      capabilityInfo = null;
    }
    const caps = (capabilityInfo && capabilityInfo.capabilities) || {};
    const items = [];

    if (depth === 0) {
      items.push({ title: stripPrefix(node.name) });
      items.push({ label: '新建文档', onClick: () => openCreateDocument(node.name, folderPath) });
      if (caps.createDirectory) {
        items.push({ label: '新建子目录', onClick: () => openCreateDirectory(node.name, folderPath) });
      }
      items.push({ separator: true });
      items.push({ label: '在资源管理器中打开', onClick: () => sunset.openPath(folderPath) });
      items.push({ separator: true });
      items.push({ label: '一级分类不可删除', disabled: true });
    } else if (depth === 1) {
      items.push({ title: stripPrefix(path[0]) });
      items.push({ label: '打开文档', onClick: () => openDocumentAt(folderPath, path[0], path[1], null) });
      if (caps.createDirectory) {
        items.push({ label: '新建子目录', onClick: () => openCreateDirectory(path[0], folderPath) });
      }
      items.push({ separator: true });
      items.push({ label: '在资源管理器中打开', onClick: () => sunset.openPath(folderPath) });
      items.push({ separator: true });
      items.push({ label: '删除文档', danger: true, onClick: () => deleteDocument(folderPath) });
    } else {
      items.push({ title: path.map((item) => stripPrefix(item)).join(' / ') });
      items.push({ label: '在资源管理器中打开', onClick: () => sunset.openPath(folderPath) });
      items.push({ label: '刷新目录', onClick: () => refreshTree() });
    }
    openContextMenu(items, x, y);
  }

  function closeContextMenu() {
    const menu = $('tree-context-menu');
    menu.hidden = true;
    menu.innerHTML = '';
  }

  function openContextMenu(items, x, y) {
    const menu = $('tree-context-menu');
    menu.innerHTML = '';
    for (const item of items || []) {
      if (!item) continue;
      if (item.separator) {
        menu.appendChild(el('div', 'ctx-sep'));
        continue;
      }
      if (item.title) {
        menu.appendChild(el('div', 'ctx-title', item.title));
        continue;
      }
      const row = el('button', `ctx-item${item.danger ? ' danger' : ''}${item.disabled ? ' disabled' : ''}`);
      row.type = 'button';
      row.appendChild(el('span', '', item.label || ''));
      if (item.hint) row.appendChild(el('span', '', item.hint));
      if (item.disabled) {
        row.disabled = true;
      } else {
        row.addEventListener('click', () => {
          closeContextMenu();
          Promise.resolve(item.onClick()).catch((error) => toast(formatError(error), 'error'));
        });
      }
      menu.appendChild(row);
    }
    menu.hidden = false;
    menu.style.left = '0px';
    menu.style.top = '0px';
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  }

  // ---------- 侧栏 tabs 与大纲 ----------

  function switchSidebarView(view) {
    document.querySelectorAll('.sidebar-tab').forEach((tab) => {
      const active = tab.dataset.view === view;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('folder-tree').hidden = view !== 'files';
    $('outline').hidden = view !== 'outline';
    if (view === 'outline') renderOutline();
  }

  function renderOutline() {
    const box = $('outline');
    box.innerHTML = '';
    if (!state.doc) {
      box.appendChild(el('div', 'outline-empty', '打开文档后显示大纲'));
      return;
    }
    const headings = Array.from($('markdown').querySelectorAll('h1, h2, h3, h4, h5, h6'));
    if (!headings.length) {
      box.appendChild(el('div', 'outline-empty', '当前文档没有标题'));
      return;
    }
    headings.forEach((heading) => {
      const level = Number(heading.tagName.slice(1));
      const item = el('button', `outline-item level-${level}`, heading.textContent || '');
      item.type = 'button';
      item.addEventListener('click', () => heading.scrollIntoView({ block: 'start', behavior: 'smooth' }));
      box.appendChild(item);
    });
  }

  // ---------- 分类视图 ----------

  function findTreeChildren(categoryName) {
    const node = state.tree.find((item) => item.name === categoryName);
    return node && Array.isArray(node.children) ? node.children : [];
  }

  async function openCategory(categoryName, key, folderPath) {
    if (!(await ensureNoUnsaved())) return;
    try {
      const detail = await sunset.scanFolder(folderPath);
      state.selected = {
        kind: 'category',
        pathKey: key,
        folderPath,
        category: categoryName,
        document: null
      };
      state.detail = detail;
      state.doc = null;
      state.comments = [];
      state.memoryEntries = [];
      state.mode = 'preview';
      state.sourceDirty = false;
      renderCategoryView(detail);
      applyCategoryToolbar(detail);
      renderTree();
      renderOutline();
      reportContext({
        kind: 'category',
        category: categoryName,
        folderPath,
        selectedPath: folderPath
      });
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  function renderCategoryView(detail) {
    const article = $('markdown');
    article.className = 'markdown';
    article.innerHTML = '';
    const info = detail.info || {};
    const view = el('div', 'category-view');
    const card = el('div', 'category-card');
    card.appendChild(el('h2', '', stripPrefix(info.category || '')));
    const children = findTreeChildren(info.category);
    card.appendChild(el('p', '', `${info.label || info.typeId || '目录'} · 共 ${children.length} 个文档`));

    const actions = el('div', 'category-actions');
    if (info.state && info.state.canCreateDocument) {
      const button = el('button', 'btn primary', '新建文档');
      button.addEventListener('click', () => openCreateDocument(info.category, state.selected.folderPath));
      actions.appendChild(button);
    }
    if (info.capabilities && info.capabilities.createDirectory) {
      const button = el('button', 'btn', '新建子目录');
      button.addEventListener('click', () => openCreateDirectory(info.category, state.selected.folderPath));
      actions.appendChild(button);
    }
    const open = el('button', 'btn', '在资源管理器中打开');
    open.addEventListener('click', () => sunset.openPath(state.selected.folderPath).catch((error) => toast(formatError(error), 'error')));
    actions.appendChild(open);
    card.appendChild(actions);

    if (children.length) {
      const list = el('ul', 'category-list');
      for (const child of children) {
        const item = el('li', '', stripPrefix(child.name));
        item.addEventListener('click', () => {
          const folder = joinPath(state.selected.folderPath, child.name);
          openDocumentAt(folder, info.category, child.name, null).catch(() => {});
        });
        list.appendChild(item);
      }
      card.appendChild(list);
    } else {
      card.appendChild(el('p', '', '该分类还没有文档，可点击“新建文档”开始。'));
    }

    if (Array.isArray(info.mcpTools) && info.mcpTools.length) {
      card.appendChild(el('p', '', `MCP 工具：${info.mcpTools.join('、')}`));
    }
    view.appendChild(card);
    article.appendChild(view);
    updateCommentPane();
  }

  function applyCategoryToolbar(detail) {
    const info = detail.info || {};
    const select = $('snapshot-select');
    select.innerHTML = '';
    const option = el('option', '', stripPrefix(info.category || ''));
    option.value = '';
    select.appendChild(option);
    select.disabled = true;
    $('source-dirty').hidden = true;
    $('doc-status').hidden = true;
    $('iterate-button').hidden = true;
    $('source-toggle').hidden = true;
    $('source-toggle').classList.remove('active');
    closeSearch();
  }

  // ---------- 文档视图 ----------

  async function openDocumentAt(folderPath, category, document, version, options) {
    const opts = options || {};
    if (!opts.skipGuard && !(await ensureNoUnsaved())) return false;
    try {
      const detail = await sunset.scanFolder(folderPath);
      if (detail.kind !== 'document') throw new Error('目标不是文档目录');
      const versions = detail.versions || [];
      if (!versions.length) throw new Error('文档没有可用的 Markdown 文件');
      let target = null;
      if (version) target = versions.find((item) => String(item.version) === String(version)) || null;
      if (!target) target = versions[0];
      const filePath = target.filePath || joinPath(folderPath, target.fileName);
      const data = await sunset.readMarkdown(filePath, target.version);

      state.detail = detail;
      state.doc = data;
      state.comments = Array.isArray(data.comments) ? data.comments.slice() : [];
      state.memoryEntries = [];
      state.mode = 'preview';
      state.sourceDirty = false;
      state.selected = {
        kind: 'document',
        pathKey: `${category}/${document}`,
        folderPath,
        category,
        document,
        version: data.version,
        filePath
      };
      state.expanded.add(category);
      saveExpanded();
      await renderDocumentView();
      renderTree();
      reportContext({
        kind: 'document',
        category,
        document,
        version: data.version,
        folderPath,
        selectedPath: filePath
      });
      return true;
    } catch (error) {
      if (!opts.silent) toast(formatError(error), 'error');
      return false;
    }
  }

  async function renderDocumentView() {
    const doc = state.doc;
    if (!doc) return;
    const article = $('markdown');
    article.className = 'markdown';
    $('source-toggle').hidden = false;
    $('source-toggle').classList.remove('active');
    $('source-toggle').textContent = '源码';
    $('source-dirty').hidden = true;
    fillSnapshotSelect();
    updateDocumentToolbar();
    await renderPreviewContent();
    if (doc.typeId === 'project-memory') await loadMemoryEntries({ silent: true });
    else state.memoryEntries = [];
    updateCommentPane();
    renderComments();
    if (!$('outline').hidden) renderOutline();
    setDirectoryStatus(`${stripPrefix(doc.category)} / ${stripPrefix(doc.document)} · v${doc.version}`);
  }

  function fillSnapshotSelect() {
    const select = $('snapshot-select');
    const versions = (state.detail && state.detail.versions) || [];
    select.innerHTML = '';
    if (!versions.length) {
      select.disabled = true;
      return;
    }
    for (const item of versions) {
      const option = el('option', '', `v${item.version} · ${item.label || STATUS_TEXT[item.status] || item.status}`);
      option.value = item.version;
      if (String(item.version) === String(state.doc.version)) option.selected = true;
      select.appendChild(option);
    }
    select.disabled = versions.length <= 1;
  }

  function updateDocumentToolbar() {
    const doc = state.doc;
    const info = (state.detail && state.detail.info) || {};
    const rules = info.rules || {};
    const caps = doc.capabilities || {};
    const isMax = String(doc.version) === String(info.latestVersion);
    const allows = (key) => Array.isArray(rules[key]) && rules[key].includes(doc.status);
    const sourceAllowed = doc.structured && !doc.versioned ? allows('writeEntries') : allows('writeSource');

    const statusSelect = $('doc-status');
    statusSelect.innerHTML = '';
    const choices = info.statusChoices || [];
    const canSet = !!(info.state && info.state.canSetStatus);
    const editable = isMax && canSet && choices.length > 1;
    choices.forEach((status) => {
      const option = el('option', '', STATUS_TEXT[status] || status);
      option.value = status;
      if (status === doc.status) option.selected = true;
      statusSelect.appendChild(option);
    });
    if (!choices.length) {
      const option = el('option', '', doc.statusLabel || STATUS_TEXT[doc.status] || doc.status);
      option.value = doc.status || '';
      statusSelect.appendChild(option);
    }
    statusSelect.disabled = !editable;
    statusSelect.hidden = false;

    const iterate = $('iterate-button');
    const canIterate = !!(caps.iterate && allows('iterate') && isMax);
    iterate.hidden = !canIterate;
    iterate.disabled = !canIterate;
    iterate.classList.toggle('disabled', !canIterate);

    const sourceToggle = $('source-toggle');
    const canSource = !!(caps.guiSourceEdit && sourceAllowed && isMax);
    sourceToggle.hidden = !canSource;
    sourceToggle.disabled = !canSource;
    sourceToggle.classList.toggle('disabled', !canSource);
    syncSearchEditable(canSource);
  }

  function syncSearchEditable(editable) {
    const canReplace = editable === undefined ? isDocumentEditable() : editable === true;
    const toggle = $('search-type-toggle');
    const label = $('search-replace-label');
    toggle.hidden = !canReplace;
    label.hidden = !canReplace;
    if (!canReplace) $('search-replace-row').hidden = true;
  }

  function isDocumentEditable() {
    const doc = state.doc;
    if (!doc) return false;
    const info = (state.detail && state.detail.info) || {};
    const rules = info.rules || {};
    const caps = doc.capabilities || {};
    const isMax = String(doc.version) === String(info.latestVersion);
    const allows = (key) => Array.isArray(rules[key]) && rules[key].includes(doc.status);
    const sourceAllowed = doc.structured && !doc.versioned ? allows('writeEntries') : allows('writeSource');
    return !!(caps.guiSourceEdit && sourceAllowed && isMax);
  }

  async function renderMemoryPanel() {
    if (!state.doc || state.doc.typeId !== 'project-memory' || state.mode !== 'preview') return;
    const article = $('markdown');
    const panel = el('div', 'memory-panel');
    const head = el('div', 'memory-head');
    head.appendChild(el('span', 'memory-title', '项目记忆条目'));
    const add = el('button', 'btn', '新增记忆');
    add.addEventListener('click', () => openMemoryForm(null));
    head.appendChild(add);
    panel.appendChild(head);
    const list = el('div', 'memory-list');
    if (!state.memoryEntries.length) {
      list.appendChild(el('div', 'entry-empty', '还没有项目记忆条目。'));
    } else {
      for (const entry of state.memoryEntries) list.appendChild(renderMemoryCard(entry));
    }
    panel.appendChild(list);
    article.appendChild(panel);
  }

  function renderMemoryCard(entry) {
    const card = el('div', 'memory-card');
    const head = el('div', 'memory-card-head');
    head.appendChild(el('div', 'memory-card-title', entry.title || entry.id));
    const actions = el('div', 'memory-card-actions');
    const edit = el('button', 'mini-button', '编辑');
    edit.addEventListener('click', () => openMemoryForm(entry));
    const remove = el('button', 'mini-button', '删除');
    remove.addEventListener('click', () => deleteMemoryEntry(entry));
    actions.append(edit, remove);
    head.appendChild(actions);
    card.appendChild(head);

    const fields = entry.fields || {};
    const meta = el('div', 'memory-meta');
    if (fields.type) meta.appendChild(el('span', 'tag-chip', fields.type));
    const tags = Array.isArray(entry.tags) ? entry.tags : [];
    tags.forEach((tag) => meta.appendChild(el('span', 'tag-chip', tag)));
    meta.appendChild(el('span', 'tag-chip', `L${entry.line}`));
    card.appendChild(meta);

    if (fields.content) card.appendChild(el('div', 'memory-content', fields.content));
    return card;
  }

  async function loadMemoryEntries(options) {
    if (!state.doc || state.doc.typeId !== 'project-memory' || !state.selected) return;
    try {
      const result = await sunset.memoryList(state.selected.folderPath, { includeContent: true });
      state.memoryEntries = Array.isArray(result.entries) ? result.entries : [];
    } catch (error) {
      state.memoryEntries = [];
      if (!(options && options.silent)) toast(formatError(error), 'error');
    }
    await renderMemoryPanel();
  }

  async function reloadCurrent(options) {
    const opts = options || {};
    if (!state.selected || state.selected.kind !== 'document') return false;
    const selected = state.selected;
    return openDocumentAt(
      selected.folderPath,
      selected.category,
      selected.document,
      opts.version || selected.version,
      { skipGuard: true, silent: opts.silent === true }
    );
  }

  // ---------- 评论 ----------

  function updateCommentPane() {
    const pane = document.querySelector('.comment-pane');
    const splitter = $('comment-splitter');
    const canComment = !!(state.doc && state.doc.commentable);
    pane.classList.toggle('collapsed', !canComment);
    splitter.hidden = !canComment;
    $('comment-count').textContent = String(state.comments.length);
  }

  function renderComments() {
    const list = $('comment-list');
    list.innerHTML = '';
    if (!state.doc || !state.doc.commentable) return;
    if (!state.comments.length) {
      list.appendChild(el('div', 'comments-empty', '暂无评论\n选中正文即可添加评论'));
      return;
    }
    const rules = (state.detail && state.detail.info && state.detail.info.rules) || {};
    const allowsModify = Array.isArray(rules.modifyComment) && rules.modifyComment.includes(state.doc.status);
    for (const comment of state.comments) {
      list.appendChild(renderCommentCard(comment, allowsModify));
    }
  }

  function renderCommentCard(comment, allowsModify) {
    const card = el('div', 'comment-card');
    card.addEventListener('click', () => locateComment(comment));
    const meta = el('div', 'comment-meta');
    meta.appendChild(el('span', 'comment-role', comment.role || '用户'));
    meta.appendChild(el('span', 'comment-line', `L${comment.line}`));
    card.appendChild(meta);
    if (comment.quote) card.appendChild(el('div', 'comment-quote', comment.quote));
    card.appendChild(el('div', 'comment-text', comment.text || ''));

    if (allowsModify) {
      const actions = el('div', 'comment-actions');
      const edit = el('button', 'mini-button', '编辑');
      edit.addEventListener('click', (event) => {
        event.stopPropagation();
        openCommentPopover(comment);
      });
      const remove = el('button', 'mini-button', '删除');
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        deleteComment(comment);
      });
      actions.append(edit, remove);
      card.appendChild(actions);
    }
    return card;
  }

  function locateComment(comment) {
    const quote = String(comment.quote || '').trim();
    if (state.mode === 'source') {
      const editor = $('markdown').querySelector('textarea');
      if (!editor) return;
      const index = quote ? editor.value.indexOf(quote) : -1;
      if (index >= 0) {
        editor.focus();
        editor.setSelectionRange(index, index + quote.length);
        const line = editor.value.slice(0, index).split('\n').length;
        const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 18;
        editor.scrollTop = Math.max(0, (line - 3) * lineHeight);
      } else {
        focusSourceLine(comment.line);
      }
      return;
    }
    if (quote && selectTextInPreview(quote)) return;
    if (state.doc && state.doc.totalLines > 1) {
      const scroll = $('doc-scroll');
      const ratio = Math.max(0, Math.min(1, (Number(comment.line) - 1) / (state.doc.totalLines - 1)));
      scroll.scrollTop = ratio * Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    }
    if (!quote) toast('该评论没有引用文本，已按行号定位');
  }

  function selectTextInPreview(quote) {
    const article = $('markdown');
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node) {
      const index = node.nodeValue ? node.nodeValue.indexOf(quote) : -1;
      if (index >= 0) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + quote.length);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const rect = range.getBoundingClientRect();
        const base = $('doc-scroll').getBoundingClientRect();
        $('doc-scroll').scrollTop += rect.top - base.top - base.height / 3;
        return true;
      }
      node = walker.nextNode();
    }
    const firstLine = quote.split('\n')[0];
    if (firstLine && firstLine !== quote) return selectTextInPreview(firstLine);
    return false;
  }

  function openCommentPopover(comment, overrideQuote) {
    if (!state.doc) return;
    const selectionQuote = comment
      ? comment.quote
      : String(overrideQuote === undefined ? (window.getSelection() ? window.getSelection().toString() : '') : overrideQuote || '').trim();
    const line = comment ? comment.line : lineForQuote(selectionQuote);
    state.popover = { comment, line, quote: selectionQuote };
    $('popover-meta').textContent = `L${line}${selectionQuote ? ` · ${selectionQuote.slice(0, 40)}` : ''}`;
    $('comment-input').value = comment ? comment.text || '' : '';
    const popover = $('comment-popover');
    popover.hidden = false;
    const rect = $('doc-scroll').getBoundingClientRect();
    popover.style.left = `${Math.max(12, Math.min(rect.left + rect.width / 2 - 140, window.innerWidth - 300))}px`;
    popover.style.top = `${Math.max(60, rect.top + 80)}px`;
    setTimeout(() => $('comment-input').focus(), 0);
  }

  function closeCommentPopover() {
    $('comment-popover').hidden = true;
    state.popover = null;
  }

  async function submitComment() {
    if (!state.popover || !state.doc) return;
    const text = $('comment-input').value.trim();
    if (!text) {
      toast('评论内容不能为空', 'error');
      return;
    }
    const { comment, line, quote } = state.popover;
    const submit = $('comment-submit');
    submit.disabled = true;
    try {
      if (comment) {
        comment.line = line;
        comment.quote = quote;
        comment.text = text;
      } else {
        state.comments.push({ line, quote, text, role: '用户', createdAt: '', isNew: true });
      }
      await persistComments();
      closeCommentPopover();
      renderComments();
      updateCommentPane();
      toast(comment ? '评论已更新' : '评论已添加', 'success');
    } catch (error) {
      toast(formatError(error), 'error');
    } finally {
      submit.disabled = false;
    }
  }

  async function deleteComment(comment) {
    const confirmed = await confirmDialog({
      title: '删除评论',
      message: `确定删除 L${comment.line} 的评论吗？`,
      detail: comment.quote ? `引用：${comment.quote.slice(0, 80)}` : '',
      confirmText: '删除'
    });
    if (!confirmed) return;
    state.comments = state.comments.filter((item) => item !== comment && item.id !== comment.id);
    try {
      await persistComments();
      renderComments();
      updateCommentPane();
      toast('评论已删除', 'success');
    } catch (error) {
      toast(formatError(error), 'error');
      await reloadCurrent({ silent: true });
    }
  }

  async function persistComments() {
    const payload = state.comments.map((item) => ({
      id: item.id,
      line: item.line,
      quote: item.quote,
      text: item.text,
      role: item.role
    }));
    const result = await sunset.saveComments(state.selected.filePath, payload);
    state.comments = Array.isArray(result.comments) ? result.comments : [];
    if (state.doc) state.doc.comments = state.comments;
  }

  function lineForQuote(quote) {
    if (!state.doc || !quote) return 1;
    const index = state.doc.content.indexOf(quote);
    if (index < 0) return 1;
    return state.doc.content.slice(0, index).split('\n').length;
  }

  // ---------- 状态与迭代 ----------

  async function changeStatus(status) {
    if (!state.doc || !status || status === state.doc.status) return;
    if (status === 'baseline') {
      const confirmed = await confirmDialog({
        title: '设置为基线',
        message: '基线状态不可回退，确定继续吗？',
        detail: '设置后只能继续流转到更高等级，不能再修改源码或条目。',
        confirmText: '设为基线'
      });
      if (!confirmed) {
        $('doc-status').value = state.doc.status;
        return;
      }
    }
    try {
      await sunset.setDocumentState(state.selected.filePath, status);
      toast(`状态已更新为 ${STATUS_TEXT[status] || status}`, 'success');
      await reloadCurrent({ silent: true });
    } catch (error) {
      toast(formatError(error), 'error');
      $('doc-status').value = state.doc.status;
    }
  }

  async function iterateCurrent() {
    if (!state.selected || state.selected.kind !== 'document') {
      toast('请先打开一个文档');
      return;
    }
    const confirmed = await confirmDialog({
      title: '迭代文档',
      message: `将基于 v${state.doc.version} 创建一个新的可编辑版本，确定继续吗？`,
      confirmText: '迭代',
      danger: false
    });
    if (!confirmed) return;
    try {
      const result = await sunset.iterateFolder(state.selected.folderPath);
      await refreshTree({ silent: true });
      await openDocumentAt(
        state.selected.folderPath,
        state.selected.category,
        state.selected.document,
        result.version,
        { skipGuard: true }
      );
      toast(`已创建 v${result.version}`, 'success');
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  // ---------- 源码编辑 ----------

  function enterSourceMode() {
    if (!state.doc) return;
    state.mode = 'source';
    state.sourceDirty = false;
    const article = $('markdown');
    article.className = 'markdown source-mode';
    article.innerHTML = '';
    const textarea = el('textarea', 'source-textarea');
    textarea.spellcheck = false;
    textarea.value = state.doc.content;
    textarea.addEventListener('input', () => {
      if (!state.sourceDirty) {
        state.sourceDirty = true;
        $('source-dirty').hidden = false;
      }
    });
    article.appendChild(textarea);
    $('source-toggle').classList.add('active');
    $('source-toggle').textContent = '预览';
    $('source-dirty').hidden = true;
    textarea.focus();
  }

  function exitSourceMode() {
    state.mode = 'preview';
    state.sourceDirty = false;
    $('source-dirty').hidden = true;
    $('source-toggle').classList.remove('active');
    $('source-toggle').textContent = '源码';
    if (state.doc) renderPreviewContent().catch(() => {});
  }

  async function saveSource() {
    if (!state.doc || state.mode !== 'source') return false;
    const textarea = $('markdown').querySelector('textarea');
    if (!textarea) return false;
    try {
      await sunset.writeMarkdown(state.selected.filePath, textarea.value, state.selected.version);
      state.sourceDirty = false;
      $('source-dirty').hidden = true;
      toast('已保存', 'success');
      const version = state.selected.version;
      await reloadCurrent({ version });
      return true;
    } catch (error) {
      toast(formatError(error), 'error');
      return false;
    }
  }

  function focusSourceLine(line) {
    const editor = $('markdown').querySelector('textarea');
    if (!editor) return;
    const text = editor.value;
    let index = 0;
    for (let i = 1; i < line; i += 1) {
      const next = text.indexOf('\n', index);
      if (next < 0) break;
      index = next + 1;
    }
    editor.focus();
    editor.setSelectionRange(index, index);
    const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 18;
    editor.scrollTop = Math.max(0, (line - 3) * lineHeight);
  }

  // ---------- 查找替换 ----------

  function searchOptions() {
    return {
      caseSensitive: $('search-case').getAttribute('aria-pressed') === 'true',
      regex: $('search-regex').getAttribute('aria-pressed') === 'true',
      wholeWord: $('search-word').getAttribute('aria-pressed') === 'true'
    };
  }

  function searchContent() {
    if (state.mode === 'source') {
      const textarea = $('markdown').querySelector('textarea');
      return textarea ? textarea.value : '';
    }
    return state.doc ? state.doc.content : '';
  }

  function clearSearchMarks() {
    $('markdown').querySelectorAll('mark.search-hit').forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      parent.normalize();
    });
  }

  function openSearch(withReplace) {
    if (!state.doc) {
      toast('请先打开一个文档');
      return;
    }
    const canReplace = isDocumentEditable();
    syncSearchEditable(canReplace);
    $('search-panel').hidden = false;
    // 默认只显示查找；仅可编辑状态才允许展开替换
    $('search-replace-row').hidden = !(withReplace === true && canReplace);
    setTimeout(() => $('search-input').focus(), 0);
    runSearch(true);
  }

  function closeSearch() {
    $('search-panel').hidden = true;
    $('search-replace-row').hidden = true;
    $('search-status').textContent = '';
    state.find = { matcher: null, matches: [], index: -1 };
    clearSearchMarks();
    syncSearchEditable();
  }

  function runSearch(resetIndex) {
    const query = $('search-input').value;
    clearSearchMarks();
    if (!query) {
      state.find = { matcher: null, matches: [], index: -1 };
      $('search-status').textContent = '';
      return;
    }
    let matcher;
    try {
      matcher = SunsetSearch.buildMatcher(query, searchOptions());
    } catch (error) {
      $('search-status').textContent = '!';
      state.find = { matcher: null, matches: [], index: -1 };
      return;
    }
    const matches = SunsetSearch.findMatches(searchContent(), matcher);
    state.find = {
      matcher,
      matches,
      index: matches.length ? (resetIndex || state.find.index < 0 ? 0 : Math.min(state.find.index, matches.length - 1)) : -1
    };
    if (state.mode === 'preview' && state.doc) {
      SunsetSearch.highlightElement($('markdown'), matcher, 'search-hit');
    }
    $('search-status').textContent = `${matches.length ? state.find.index + 1 : 0}/${matches.length}`;
    if (matches.length) goToMatch(state.find.index);
  }

  function goToMatch(index) {
    const finding = state.find;
    if (!finding.matches.length) return;
    finding.index = ((index % finding.matches.length) + finding.matches.length) % finding.matches.length;
    $('search-status').textContent = `${finding.index + 1}/${finding.matches.length}`;
    if (state.mode === 'source') {
      const match = finding.matches[finding.index];
      const editor = $('markdown').querySelector('textarea');
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(match.index, match.index + match.length);
      const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 18;
      editor.scrollTop = Math.max(0, (match.line - 3) * lineHeight);
      return;
    }
    const marks = $('markdown').querySelectorAll('mark.search-hit');
    marks.forEach((mark) => mark.classList.remove('current'));
    if (!marks.length) return;
    const mark = marks[Math.min(finding.index, marks.length - 1)];
    mark.classList.add('current');
    mark.scrollIntoView({ block: 'center' });
  }

  async function replaceCurrent() {
    const finding = state.find;
    if (!finding.matcher) {
      toast('请先输入查找内容', 'error');
      return;
    }
    const replacement = $('search-replace-input').value;
    if (state.mode === 'source') {
      if (finding.index < 0) return;
      const match = finding.matches[finding.index];
      const editor = $('markdown').querySelector('textarea');
      if (!editor) return;
      editor.setRangeText(replacement, match.index, match.index + match.length, 'end');
      state.sourceDirty = true;
      $('source-dirty').hidden = false;
      runSearch(true);
      return;
    }
    if (!state.doc || !state.doc.capabilities || !state.doc.capabilities.guiSourceEdit) {
      toast('当前文档不支持在预览中替换，请切换到源码模式', 'error');
      return;
    }
    try {
      const next = SunsetSearch.replaceFirst(state.doc.content, finding.matcher, replacement);
      if (next === state.doc.content) {
        toast('没有可替换的匹配');
        return;
      }
      await sunset.writeMarkdown(state.selected.filePath, next, state.selected.version);
      await reloadCurrent({ silent: true });
      runSearch(true);
      toast('已替换 1 处', 'success');
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  async function replaceAll() {
    const finding = state.find;
    if (!finding.matcher) {
      toast('请先输入查找内容', 'error');
      return;
    }
    const replacement = $('search-replace-input').value;
    if (state.mode === 'source') {
      const editor = $('markdown').querySelector('textarea');
      if (!editor) return;
      const next = SunsetSearch.replaceAll(editor.value, finding.matcher, replacement);
      if (next !== editor.value) {
        editor.value = next;
        state.sourceDirty = true;
        $('source-dirty').hidden = false;
      }
      runSearch(true);
      return;
    }
    if (!state.doc || !state.doc.capabilities || !state.doc.capabilities.guiSourceEdit) {
      toast('当前文档不支持在预览中替换，请切换到源码模式', 'error');
      return;
    }
    try {
      const next = SunsetSearch.replaceAll(state.doc.content, finding.matcher, replacement);
      if (next === state.doc.content) {
        toast('没有可替换的匹配');
        return;
      }
      await sunset.writeMarkdown(state.selected.filePath, next, state.selected.version);
      await reloadCurrent({ silent: true });
      runSearch(true);
      toast('已全部替换', 'success');
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  // ---------- 记录与记忆表单 ----------

  function openRecordModal(definition, values, onSubmit) {
    $('record-title').textContent = definition.title || '新增记录';
    $('record-hint').textContent = definition.hint || '';
    const form = $('record-form');
    form.innerHTML = '';
    form.appendChild(SunsetRecords.createFormElement(definition, values || {}));
    $('record-error').hidden = true;
    $('record-error').textContent = '';
    state.recordSubmit = onSubmit;
    openBackdrop('record-modal');
    const firstInput = form.querySelector('input, textarea');
    if (firstInput) setTimeout(() => firstInput.focus(), 0);
  }

  async function submitRecordModal() {
    if (!state.recordSubmit) return;
    const definition = state.recordDefinition;
    const form = $('record-form').querySelector('form');
    if (!form || !definition) return;
    const values = SunsetRecords.collectValues(form);
    const missing = SunsetRecords.validate(definition, values);
    if (missing.length) {
      $('record-error').textContent = `请填写：${missing.join('、')}`;
      $('record-error').hidden = false;
      return;
    }
    const submit = $('record-submit');
    submit.disabled = true;
    try {
      await state.recordSubmit(values);
      closeBackdrop('record-modal');
      state.recordSubmit = null;
    } catch (error) {
      $('record-error').textContent = formatError(error);
      $('record-error').hidden = false;
    } finally {
      submit.disabled = false;
    }
  }

  function openRecordForm() {
    if (!state.doc || !state.selected) return;
    const info = (state.detail && state.detail.info) || {};
    const definition = info.forms && info.forms[0];
    if (!definition) {
      toast('当前文档没有可用的条目表单');
      return;
    }
    state.recordDefinition = definition;
    openRecordModal(definition, {}, async (values) => {
      const result = await sunset.recordAdd(state.selected.folderPath, values);
      await reloadCurrent({ silent: true });
      if (result && Array.isArray(result.similar) && result.similar.length) {
        toast(`已新增条目。检测到相似标题：${result.similar.join('；')}`, 'info', 6000);
      } else {
        toast('已新增条目', 'success');
      }
    });
  }

  function openMemoryForm(entry) {
    if (!state.doc || !state.selected) return;
    const info = (state.detail && state.detail.info) || {};
    const definition = info.forms && info.forms[0];
    if (!definition) {
      toast('当前文档没有可用的记忆表单');
      return;
    }
    const values = { title: entry ? entry.title : '' };
    if (entry && entry.fields) Object.assign(values, entry.fields);
    state.recordDefinition = definition;
    openRecordModal(definition, values, async (resultValues) => {
      if (entry) {
        await sunset.memoryUpdate(state.selected.folderPath, entry.id, resultValues);
        toast('记忆已更新', 'success');
      } else {
        await sunset.memoryAdd(state.selected.folderPath, resultValues);
        toast('记忆已新增', 'success');
      }
      await reloadCurrent({ silent: true });
      await loadMemoryEntries({ silent: true });
    });
  }

  async function deleteMemoryEntry(entry) {
    const confirmed = await confirmDialog({
      title: '删除记忆条目',
      message: `确定删除「${entry.title || entry.id}」吗？`,
      detail: '删除后无法恢复。',
      confirmText: '删除'
    });
    if (!confirmed) return;
    try {
      await sunset.memoryDelete(state.selected.folderPath, entry.id);
      toast('记忆条目已删除', 'success');
      await reloadCurrent({ silent: true });
      await loadMemoryEntries({ silent: true });
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  // ---------- 新建与删除 ----------

  function promptNewFile(options) {
    const opts = options || {};
    return new Promise((resolve) => {
      if (state.newFileResolver) {
        state.newFileResolver(null);
        state.newFileResolver = null;
      }
      $('new-file-title').textContent = opts.title || '新增文件';
      $('new-file-hint').textContent = opts.hint || '';
      $('new-file-label').textContent = opts.label || '文件名称';
      $('new-file-input').value = '';
      $('new-file-error').hidden = true;
      $('new-file-error').textContent = '';
      state.newFileResolver = resolve;
      openBackdrop('new-file-modal');
      setTimeout(() => $('new-file-input').focus(), 0);
    });
  }

  function settleNewFile(value) {
    const resolver = state.newFileResolver;
    state.newFileResolver = null;
    closeBackdrop('new-file-modal');
    if (resolver) resolver(value);
  }

  function submitNewFile() {
    const value = $('new-file-input').value.trim();
    if (!value) {
      $('new-file-error').textContent = '名称不能为空';
      $('new-file-error').hidden = false;
      return;
    }
    settleNewFile(value);
  }

  async function openCreateDocument(categoryName, folderPath) {
    let category = categoryName;
    let folder = folderPath;
    if (!folder) {
      if (state.selected && state.selected.kind === 'category') {
        category = state.selected.category;
        folder = state.selected.folderPath;
      } else if (state.selected && state.selected.kind === 'document') {
        category = state.selected.category;
        folder = joinPath(state.rootDir, state.selected.category);
      } else if (state.tree.length) {
        category = state.tree[0].name;
        folder = joinPath(state.rootDir, category);
      } else {
        toast('请先打开目录', 'error');
        return;
      }
    }
    const name = await promptNewFile({
      title: '新增文件',
      hint: `将在「${stripPrefix(category)}」下创建文档目录与 Markdown 文件。`,
      label: '文件名称'
    });
    if (!name) return;
    try {
      const result = await sunset.createMarkdown(folder, name);
      await refreshTree({ silent: true });
      const docFolder = joinPath(folder, result.document);
      await openDocumentAt(docFolder, category, result.document, result.version, { skipGuard: true });
      toast(`已创建 ${stripPrefix(result.document)}`, 'success');
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  async function openCreateDirectory(categoryName, folderPath) {
    const name = await promptNewFile({
      title: '新建子目录',
      hint: '目录创建后可在系统资源管理器中放入文件。',
      label: '目录名称'
    });
    if (!name) return;
    try {
      await sunset.createDirectory(folderPath, name);
      await refreshTree({ silent: true });
      toast(`已创建目录 ${name}`, 'success');
      if (state.selected && state.selected.folderPath === folderPath && state.selected.kind === 'category') {
        await openCategory(categoryName, state.selected.pathKey, folderPath);
      }
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  async function deleteDocument(folderPath) {
    try {
      const result = await sunset.deleteDirectory(folderPath);
      if (result && result.cancelled) return;
      await refreshTree({ silent: true });
      if (state.selected && state.selected.folderPath === folderPath) {
        state.selected = null;
        state.doc = null;
        state.detail = null;
        state.comments = [];
        state.memoryEntries = [];
        showEmptyState();
      }
      toast('文档已移入回收站', 'success');
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  // ---------- MCP 设置 ----------

  async function openMcpModal() {
    let mcp = null;
    try {
      mcp = await sunset.getMcpSettings();
    } catch (error) {
      toast(formatError(error), 'error');
      return;
    }
    state.mcp = mcp;
    const ipSelect = $('mcp-ip');
    ipSelect.innerHTML = '';
    const options = Array.isArray(mcp.ipOptions) ? mcp.ipOptions.slice() : ['127.0.0.1', '0.0.0.0'];
    if (mcp.ip && !options.includes(mcp.ip)) options.unshift(mcp.ip);
    options.forEach((ip) => {
      const option = el('option', '', ip);
      option.value = ip;
      ipSelect.appendChild(option);
    });
    ipSelect.value = mcp.ip || '127.0.0.1';
    $('mcp-port').value = String(mcp.port || 3927);
    $('mcp-enabled').checked = mcp.enabled !== false;
    $('mcp-enabled-text').textContent = mcp.enabled !== false ? '已启动' : '已关闭';
    $('mcp-error').hidden = true;
    $('mcp-error').textContent = '';
    $('mcp-status').textContent = mcp.running
      ? `运行中 · ${mcp.endpoint || `${mcp.ip}:${mcp.port}`}`
      : (mcp.error && mcp.error !== '未打开工程目录' ? `未运行 · ${mcp.error}` : '未运行');
    openBackdrop('mcp-modal');
  }

  async function saveMcpModal() {
    const ip = $('mcp-ip').value;
    const port = Number($('mcp-port').value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      $('mcp-error').textContent = '端口必须是 1-65535 的整数';
      $('mcp-error').hidden = false;
      return;
    }
    const save = $('mcp-save');
    save.disabled = true;
    try {
      state.mcp = await sunset.saveMcpSettings({ ip, port, enabled: $('mcp-enabled').checked });
      closeBackdrop('mcp-modal');
      toast('MCP 设置已保存', 'success');
    } catch (error) {
      $('mcp-error').textContent = formatError(error);
      $('mcp-error').hidden = false;
    } finally {
      save.disabled = false;
    }
  }

  // ---------- 关于 ----------

  function openAbout() {
    const info = state.info || {};
    const platform = info.platform === 'win32' ? 'Windows' : (info.platform === 'darwin' ? 'macOS' : (info.platform || ''));
    $('about-os').textContent = platform ? `${platform} · ${info.arch || ''}` : '';
    $('about-version').textContent = `Version ${info.version || '1.0.0'}`;
    openBackdrop('about-modal');
  }

  // ---------- 视图与启动 ----------

  function showEmptyState() {
    const article = $('markdown');
    article.className = 'markdown';
    article.innerHTML = '';
    const box = el('div', 'empty-state');
    box.appendChild(el('h2', '', 'Sunset'));
    box.appendChild(el('p', '', '本地优先的工程文档工作台：分类清晰的目录、版本化的基线、可评审的评论，以及安全可审计的 Agent 协作。'));
    const actions = el('div', 'empty-actions');
    const open = el('button', 'btn primary', '打开目录');
    open.addEventListener('click', () => chooseDirectory(false));
    const init = el('button', 'btn', '初始化目录');
    init.addEventListener('click', () => chooseDirectory(true));
    actions.append(open, init);
    box.appendChild(actions);
    article.appendChild(box);

    $('snapshot-select').innerHTML = '';
    $('snapshot-select').disabled = true;
    $('source-dirty').hidden = true;
    $('doc-status').hidden = true;
    $('iterate-button').hidden = true;
    $('source-toggle').hidden = true;
    closeSearch();
    updateCommentPane();
    renderComments();
    renderOutline();
  }

  async function applyWorkspace(rootDir, options) {
    const opts = options || {};
    state.rootDir = rootDir || '';
    state.selected = null;
    state.detail = null;
    state.doc = null;
    state.comments = [];
    state.memoryEntries = [];
    state.mode = 'preview';
    state.sourceDirty = false;
    state.expandedReady = false;
    loadExpanded();
    setDirectoryStatus(state.rootDir ? basename(state.rootDir) : '未打开目录');
    if (!state.rootDir) {
      showEmptyState();
      return;
    }
    await refreshTree();
    applyZoom(state.zoom, false);

    const context = opts.context;
    let restored = false;
    if (context && context.kind === 'document' && context.folderPath) {
      restored = await openDocumentAt(
        context.folderPath,
        context.category,
        context.document,
        context.version,
        { skipGuard: true, silent: true }
      );
    } else if (context && context.kind === 'category' && context.folderPath) {
      await openCategory(context.category, context.category, context.folderPath);
      restored = true;
    }
    if (!restored) {
      const first = state.tree[0];
      if (first) {
        state.expanded.add(first.name);
        saveExpanded();
        renderTree();
        await openCategory(first.name, first.name, joinPath(state.rootDir, first.name));
      } else {
        showEmptyState();
      }
    }
  }

  async function chooseDirectory(init) {
    try {
      const result = init ? await sunset.initDirectory() : await sunset.openDirectory();
      if (!result) return;
      await applyWorkspace(result.rootDir, {});
      if (init && result.created) {
        toast(`已初始化目录结构（新建 ${result.created} 个分类）`, 'success');
      } else {
        toast('目录已打开', 'success');
      }
    } catch (error) {
      toast(formatError(error), 'error');
    }
  }

  async function closeDirectory() {
    if (!state.rootDir) return;
    if (!(await ensureNoUnsaved())) return;
    state.rootDir = '';
    state.tree = [];
    state.selected = null;
    state.detail = null;
    state.doc = null;
    state.comments = [];
    state.memoryEntries = [];
    state.mode = 'preview';
    state.sourceDirty = false;
    renderTree();
    showEmptyState();
    setDirectoryStatus('未打开目录');
    toast('已关闭目录');
  }

  // ---------- 分隔条拖拽 ----------

  function bindSplitter(element, options) {
    const opts = options || {};
    let startX = 0;
    let startWidth = 0;
    let dragging = false;

    element.addEventListener('mousedown', (event) => {
      event.preventDefault();
      dragging = true;
      startX = event.clientX;
      startWidth = opts.getWidth();
      element.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', (event) => {
      if (!dragging) return;
      const delta = opts.invert ? startX - event.clientX : event.clientX - startX;
      opts.setWidth(startWidth + delta);
    });

    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      element.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      opts.persist();
    });
  }

  function bindSplitters() {
    const sidebar = document.querySelector('.sidebar');
    bindSplitter($('splitter'), {
      getWidth: () => sidebar.getBoundingClientRect().width,
      setWidth: (width) => {
        const value = Math.max(160, Math.min(460, width));
        sidebar.style.flexBasis = `${value}px`;
        sidebar.style.width = `${value}px`;
      },
      persist: () => {
        try {
          localStorage.setItem(STORAGE.sidebar, String(Math.round(sidebar.getBoundingClientRect().width)));
        } catch {
          /* ignore */
        }
      }
    });

    const pane = document.querySelector('.comment-pane');
    bindSplitter($('comment-splitter'), {
      invert: true,
      getWidth: () => pane.getBoundingClientRect().width,
      setWidth: (width) => {
        const value = Math.max(200, Math.min(560, width));
        pane.style.flexBasis = `${value}px`;
        pane.style.width = `${value}px`;
      },
      persist: () => {
        try {
          localStorage.setItem(STORAGE.comment, String(Math.round(pane.getBoundingClientRect().width)));
        } catch {
          /* ignore */
        }
      }
    });
  }

  function restoreLayout() {
    try {
      const sidebar = Number(localStorage.getItem(STORAGE.sidebar));
      if (Number.isFinite(sidebar) && sidebar > 0) {
        const node = document.querySelector('.sidebar');
        node.style.flexBasis = `${sidebar}px`;
        node.style.width = `${sidebar}px`;
      }
      const comment = Number(localStorage.getItem(STORAGE.comment));
      if (Number.isFinite(comment) && comment > 0) {
        const node = document.querySelector('.comment-pane');
        node.style.flexBasis = `${comment}px`;
        node.style.width = `${comment}px`;
      }
    } catch {
      /* ignore */
    }
  }

  // ---------- 事件绑定 ----------

  function bindToolbar() {
    $('snapshot-select').addEventListener('change', () => {
      if (!state.selected || state.selected.kind !== 'document') return;
      const value = $('snapshot-select').value;
      if (!value || String(value) === String(state.selected.version)) return;
      openDocumentAt(
        state.selected.folderPath,
        state.selected.category,
        state.selected.document,
        value
      ).catch(() => {});
    });

    $('doc-status').addEventListener('change', () => {
      changeStatus($('doc-status').value).catch((error) => toast(formatError(error), 'error'));
    });

    $('iterate-button').addEventListener('click', () => {
      iterateCurrent().catch((error) => toast(formatError(error), 'error'));
    });

    $('source-toggle').addEventListener('click', () => {
      if (!state.doc) return;
      if (state.mode === 'source') {
        if (state.sourceDirty) {
          askSaveChanges('切换').then((choice) => {
            if (choice === 'cancel') return;
            if (choice === 'save') saveSource().then((ok) => { if (ok) exitSourceMode(); });
            else exitSourceMode();
          });
          return;
        }
        exitSourceMode();
        return;
      }
      enterSourceMode();
    });
  }

  function bindSearchPanel() {
    $('search-input').addEventListener('input', () => runSearch(true));
    $('search-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        goToMatch(state.find.index + (event.shiftKey ? -1 : 1));
      }
    });
    $('search-next').addEventListener('click', () => goToMatch(state.find.index + 1));
    $('search-prev').addEventListener('click', () => goToMatch(state.find.index - 1));
    $('search-close').addEventListener('click', closeSearch);
    ['search-regex', 'search-case', 'search-word'].forEach((id) => {
      $(id).addEventListener('click', () => {
        const node = $(id);
        node.setAttribute('aria-pressed', node.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
        runSearch(true);
      });
    });
    $('search-type-toggle').addEventListener('click', () => {
      $('search-replace-row').hidden = false;
      setTimeout(() => $('search-replace-input').focus(), 0);
    });
    $('search-replace-label').addEventListener('click', () => {
      $('search-replace-row').hidden = true;
    });
    $('search-replace').addEventListener('click', () => { replaceCurrent(); });
    $('search-replace-all').addEventListener('click', () => { replaceAll(); });
  }

  function bindSidebar() {
    document.querySelectorAll('.sidebar-tab').forEach((tab) => {
      tab.addEventListener('click', () => switchSidebarView(tab.dataset.view));
    });
    document.addEventListener('click', (event) => {
      if (!event.target.closest('#tree-context-menu')) closeContextMenu();
    });
  }

  function bindCommentSelection() {
    const article = $('markdown');
    article.addEventListener('mouseup', () => {
      if (state.mode !== 'preview') return;
      if (!state.doc || !state.doc.commentable) return;
      if (!$('comment-popover').hidden) return;
      const selection = window.getSelection();
      const quote = String(selection ? selection.toString() : '').trim();
      if (!quote) return;
      const rules = (state.detail && state.detail.info && state.detail.info.rules) || {};
      const allowsAdd = Array.isArray(rules.addComment) && rules.addComment.includes(state.doc.status);
      if (!allowsAdd) return;
      openCommentPopover(null);
    });
    article.addEventListener('dblclick', (event) => {
      const heading = event.target.closest('h1, h2, h3, h4, h5, h6');
      if (!heading) return;
      const quote = String(heading.textContent || '').trim();
      if (!quote || !state.doc || !state.doc.commentable) return;
      const rules = (state.detail && state.detail.info && state.detail.info.rules) || {};
      const allowsAdd = Array.isArray(rules.addComment) && rules.addComment.includes(state.doc.status);
      if (!allowsAdd || !$('comment-popover').hidden) return;
      window.getSelection().removeAllRanges();
      openCommentPopover(null, quote);
    });
    document.addEventListener('mousedown', (event) => {
      if ($('comment-popover').hidden) return;
      if (event.target.closest('#comment-popover')) return;
      if (event.target.closest('#markdown') && window.getSelection().toString().trim()) return;
      closeCommentPopover();
    });
  }

  function bindModals() {
    $('confirm-cancel').addEventListener('click', () => settleConfirm(false));
    $('confirm-ok').addEventListener('click', () => settleConfirm(true));
    $('confirm-modal').addEventListener('click', (event) => {
      if (event.target === $('confirm-modal')) settleConfirm(false);
    });

    $('unsaved-cancel').addEventListener('click', () => settleUnsaved('cancel'));
    $('unsaved-discard').addEventListener('click', () => settleUnsaved('discard'));
    $('unsaved-save').addEventListener('click', () => settleUnsaved('save'));

    $('new-file-cancel').addEventListener('click', () => settleNewFile(null));
    $('new-file-submit').addEventListener('click', submitNewFile);
    $('new-file-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitNewFile();
      }
    });

    $('mcp-cancel').addEventListener('click', () => closeBackdrop('mcp-modal'));
    $('mcp-save').addEventListener('click', () => { saveMcpModal(); });
    $('mcp-enabled').addEventListener('change', () => {
      $('mcp-enabled-text').textContent = $('mcp-enabled').checked ? '已启动' : '已关闭';
    });

    $('about-close').addEventListener('click', () => closeBackdrop('about-modal'));
    $('about-modal').addEventListener('click', (event) => {
      if (event.target === $('about-modal')) closeBackdrop('about-modal');
    });

    $('record-cancel').addEventListener('click', () => {
      state.recordSubmit = null;
      closeBackdrop('record-modal');
    });
    $('record-submit').addEventListener('click', () => { submitRecordModal(); });

    $('comment-cancel').addEventListener('click', closeCommentPopover);
    $('comment-submit').addEventListener('click', () => { submitComment(); });
    $('comment-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        submitComment();
      }
    });
  }

  function bindKeyboard() {
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (!$('tree-context-menu').hidden) {
          closeContextMenu();
          return;
        }
        if (!$('comment-popover').hidden) {
          closeCommentPopover();
          return;
        }
        if (document.querySelector('.menu.open')) {
          closeMenus();
          return;
        }
        if (!$('confirm-modal').hidden) {
          settleConfirm(false);
          return;
        }
        if (!$('unsaved-modal').hidden) {
          settleUnsaved('cancel');
          return;
        }
        if (!$('new-file-modal').hidden) {
          settleNewFile(null);
          return;
        }
        if (!$('mcp-modal').hidden) {
          closeBackdrop('mcp-modal');
          return;
        }
        if (!$('about-modal').hidden) {
          closeBackdrop('about-modal');
          return;
        }
        if (!$('record-modal').hidden) {
          state.recordSubmit = null;
          closeBackdrop('record-modal');
          return;
        }
        if (!$('search-panel').hidden) {
          closeSearch();
        }
        return;
      }
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        chooseDirectory(false);
        return;
      }
      if (event.ctrlKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        openSearch(false);
        return;
      }
      if (event.ctrlKey && event.key.toLowerCase() === 'h') {
        event.preventDefault();
        openSearch(true);
        return;
      }
      if (event.ctrlKey && event.key.toLowerCase() === 's') {
        if (state.mode === 'source') {
          event.preventDefault();
          saveSource();
        }
      }
    });
  }

  async function requestClose() {
    if (state.mode === 'source' && state.sourceDirty) {
      const choice = await askSaveChanges('关闭');
      if (choice === 'cancel') return;
      if (choice === 'save') {
        const saved = await saveSource();
        if (!saved) return;
      }
    }
    sunset.windowControls.close();
  }

  function bindWindowEvents() {
    sunset.windowControls.onMaximizedChange((maximized) => {
      document.body.classList.toggle('maximized', maximized === true);
    });
    sunset.windowControls.onCloseRequested(() => {
      requestClose().catch(() => {});
    });
    sunset.onConfirmDelete((payload) => {
      pendingConfirms.push(payload);
      pumpConfirmModal();
    });
    sunset.onWorkspaceChanged(() => {
      handleExternalChange().catch(() => {});
    });
  }

  async function handleExternalChange() {
    await refreshTree({ silent: true });
    if (!state.selected) return;
    if (state.mode === 'source' && state.sourceDirty) {
      toast('检测到外部变更，当前有未保存修改');
      return;
    }
    if (state.selected.kind === 'document') {
      const ok = await reloadCurrent({ silent: true });
      if (!ok) {
        state.selected = null;
        state.doc = null;
        showEmptyState();
        toast('当前文档已被外部修改或删除');
      }
      return;
    }
    if (state.selected.kind === 'category') {
      await openCategory(state.selected.category, state.selected.pathKey, state.selected.folderPath);
    }
  }

  // ---------- 启动 ----------

  async function boot() {
    loadExpanded();
    try {
      const savedTheme = localStorage.getItem(STORAGE.theme);
      const savedZoom = localStorage.getItem(STORAGE.zoom);
      const savedRender = JSON.parse(localStorage.getItem(STORAGE.render) || 'null');
      state.theme = SunsetTheme.normalizeTheme(savedTheme || 'dark');
      state.zoom = SunsetZoom.clampZoom(savedZoom === null ? 1 : savedZoom);
      if (savedRender && typeof savedRender === 'object') {
        state.render = { breaks: savedRender.breaks === true, wrapCode: savedRender.wrapCode === true };
      }
    } catch {
      state.theme = 'dark';
      state.zoom = 1;
    }
    SunsetTheme.applyTheme(document.documentElement, state.theme);
    applyRenderOptions();
    restoreLayout();

    bindMenubar();
    bindSidebar();
    bindSplitters();
    bindToolbar();
    bindSearchPanel();
    bindCommentSelection();
    bindModals();
    bindKeyboard();
    bindWindowEvents();

    try {
      state.info = await sunset.getAppInfo();
    } catch (error) {
      state.info = { platform: 'win32', version: '', arch: '' };
      toast(formatError(error), 'error');
    }
    applyZoom(state.zoom, false);

    let context = null;
    try {
      context = await sunset.getLastViewContext();
    } catch {
      context = null;
    }

    if (state.info.rootDir) {
      await applyWorkspace(state.info.rootDir, { context });
      if (state.info.startupError) toast(state.info.startupError, 'error', 6000);
    } else {
      showEmptyState();
    }

    whenMathJaxReady();
  }

  boot().catch((error) => {
    toast(formatError(error), 'error', 6000);
  });
})();
