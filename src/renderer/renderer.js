'use strict';

/* Sunset 渲染进程：菜单栏、目录树/大纲、Markdown 预览、快照、评论、查找替换与设置 */
(function () {
  const $ = (id) => document.getElementById(id);
  const STATUS_TEXT = { editable: '编辑', review: '评审', baseline: '基线', stale: '已陈旧' };
  const STORAGE = {
    theme: 'sunset.theme',
    zoomLevel: 'sunset-zoom-level',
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
    mode: 'preview',
    sourceDirty: false,
    sourceEditable: false,
    find: { matcher: null, matches: [], index: -1 },
    theme: 'dark',
    zoomLevel: 0,
    render: { breaks: false, wrapCode: false },
    mcp: null,
    contextTimer: null,
    toastTimer: null,
    searchTimer: null,
    wheelAt: 0,
    popover: null,
    confirmResolver: null,
    unsavedResolver: null,
    newFileResolver: null,
    newFileEmptyError: '请输入文件名称',
    recordSubmit: null,
    recordDefinition: null,
    emptyReason: 'initial'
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

  function countNewlines(text) {
    const matches = String(text || '').match(/\n/g);
    return matches ? matches.length : 0;
  }

  function toast(message) {
    const node = $('toast');
    node.textContent = message;
    node.className = 'toast';
    node.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      node.hidden = true;
      state.toastTimer = null;
    }, 2800);
  }

  function reportContext(context) {
    if (state.contextTimer) clearTimeout(state.contextTimer);
    state.contextTimer = setTimeout(() => {
      state.contextTimer = null;
      if (!state.rootDir) return;
      sunset.reportViewContext(context).catch(() => {});
    }, 300);
  }

  function syncDirectoryStatus() {
    const root = state.rootDir || '';
    const node = $('directory-status');
    node.textContent = root || '未打开目录';
    node.title = root;
  }

  // ---------- 菜单禁用态 ----------

  function setMenuDisabled(action, disabled) {
    const item = document.querySelector(`.menu-item[data-action="${action}"]`);
    if (!item) return;
    item.disabled = disabled === true;
    item.classList.toggle('disabled', disabled === true);
  }

  function canCreateFileNow() {
    if (!state.rootDir || !state.selected) return false;
    if (state.selected.kind === 'category') {
      const info = (state.detail && state.detail.info) || {};
      const caps = info.capabilities || {};
      return caps.createFile === true && !!(info.state && info.state.canCreateDocument);
    }
    if (state.selected.kind === 'document') {
      const info = (state.detail && state.detail.info) || {};
      const caps = (state.doc && state.doc.capabilities) || info.capabilities || {};
      return caps.createFile === true && !!(info.state && info.state.canCreateDocument);
    }
    return false;
  }

  function canIterateNow() {
    const doc = state.doc;
    if (!doc || !state.selected || state.selected.kind !== 'document') return false;
    const info = (state.detail && state.detail.info) || {};
    const rules = info.rules || {};
    const caps = doc.capabilities || {};
    const isMax = String(doc.version) === String(info.latestVersion);
    return !!(doc.versioned && caps.iterate && isMax && (rules.iterate || []).includes(doc.status));
  }

  function syncMenuDisabled() {
    setMenuDisabled('close-directory', !state.rootDir);
    setMenuDisabled('new-file', !canCreateFileNow());
    setMenuDisabled('iterate', !canIterateNow());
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

  function currentFileName() {
    if (state.doc && state.doc.fileName) return state.doc.fileName;
    if (state.selected && state.selected.document) return stripPrefix(state.selected.document);
    return '当前文档';
  }

  function askSaveChanges(action) {
    const closing = action === '关闭';
    return new Promise((resolve) => {
      if (state.unsavedResolver) {
        state.unsavedResolver('cancel');
        state.unsavedResolver = null;
      }
      $('unsaved-message').textContent = `「${currentFileName()}」还有未保存的修改。`;
      $('unsaved-detail').textContent = closing
        ? '保存后关闭窗口，或放弃本次修改。'
        : '保存后继续切换，或放弃本次修改。';
      $('unsaved-save').textContent = closing ? '保存并关闭' : '保存并继续';
      state.unsavedResolver = resolve;
      openBackdrop('unsaved-modal');
      setTimeout(() => $('unsaved-cancel').focus(), 0);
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
    let options;
    if (payload.kind === 'delete-entry') {
      options = {
        title: '确认删除',
        message: `确认删除记忆「${payload.title || payload.entryId || ''}」？`,
        detail: '删除记忆条目后无法恢复。',
        confirmText: '删除'
      };
    } else {
      const category = stripPrefix(payload.category || '');
      const isCategory = payload.depth === 1 || !payload.document;
      if (isCategory) {
        options = {
          title: '确认删除',
          message: `确认删除「${category}」？`,
          detail: '将删除该空分类目录，操作不可撤销。',
          confirmText: '删除'
        };
      } else {
        options = {
          title: '确认删除',
          message: `确认删除「${category}/${stripPrefix(payload.document)}」？`,
          detail: '将递归删除该目录及所有版本与评论，操作不可撤销。',
          confirmText: '删除'
        };
      }
    }
    confirmDialog(options).then((confirmed) => {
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
        if (item.disabled) return;
        closeMenus();
        runMenuAction(item.dataset.action).catch((error) => toast(formatError(error)));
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

  // ---------- 主题、渲染选项与缩放 ----------

  function applyTheme(theme) {
    state.theme = SunsetTheme.normalizeTheme(theme);
    SunsetTheme.applyTheme(document.documentElement, state.theme);
    try {
      localStorage.setItem(STORAGE.theme, state.theme);
    } catch {
      /* ignore */
    }
    syncMenuChecks();
    if (state.doc && state.mode === 'preview') renderPreviewContent({ preserveScroll: true }).catch(() => {});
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
    if (state.doc && state.mode === 'preview') renderPreviewContent({ preserveScroll: true }).catch(() => {});
  }

  function toggleRenderOption(key) {
    if (key !== 'breaks' && key !== 'wrapCode') return;
    state.render[key] = !state.render[key];
    applyRenderOptions();
  }

  function applyZoomLevel(level, persist) {
    state.zoomLevel = SunsetZoom.clampLevel(level);
    sunset.windowControls.setZoom(state.zoomLevel);
    if (persist !== false) {
      try {
        localStorage.setItem(STORAGE.zoomLevel, String(state.zoomLevel));
      } catch {
        /* ignore */
      }
    }
  }

  function bindWheelZoom() {
    document.addEventListener('wheel', (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      const now = Date.now();
      if (now - state.wheelAt < 90) return;
      state.wheelAt = now;
      const next = event.deltaY < 0
        ? SunsetZoom.increaseLevel(state.zoomLevel)
        : SunsetZoom.decreaseLevel(state.zoomLevel);
      if (next !== state.zoomLevel) applyZoomLevel(next, true);
    }, { passive: false });
  }

  // ---------- Markdown 渲染 ----------

  function mermaidTheme() {
    return state.theme === 'dark' ? 'dark' : 'default';
  }

  async function renderMermaid(container) {
    const codes = container.querySelectorAll('code.language-mermaid, code.lang-mermaid');
    if (!codes.length) return;
    const holders = [];
    codes.forEach((code) => {
      const pre = code.closest('pre') || code;
      const holder = el('div', 'mermaid-block');
      holder.dataset.code = code.textContent || '';
      holder.textContent = '正在渲染图表…';
      pre.replaceWith(holder);
      holders.push(holder);
    });
    if (!window.mermaid) {
      holders.forEach((holder) => {
        holder.classList.add('mermaid-error');
        holder.textContent = 'Mermaid 渲染失败：未加载 Mermaid';
      });
      return;
    }
    try {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: mermaidTheme(),
        fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif'
      });
    } catch {
      /* ignore initialize failures */
    }
    for (const holder of holders) {
      const code = holder.dataset.code || '';
      holder.classList.remove('mermaid-error');
      holder.textContent = code;
      try {
        await window.mermaid.run({ nodes: [holder] });
      } catch (error) {
        holder.textContent = '';
        holder.classList.add('mermaid-error');
        holder.appendChild(document.createTextNode(`Mermaid 渲染失败：${formatError(error)}`));
        const pre = el('pre');
        const codeNode = el('code', 'language-mermaid', code);
        pre.appendChild(codeNode);
        holder.appendChild(pre);
      }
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

  function buildPreviewBlocks(tokens) {
    const fragment = document.createDocumentFragment();
    let line = 1;
    for (const token of tokens) {
      const raw = token.raw || '';
      if (token.type === 'space') {
        line += countNewlines(raw);
        continue;
      }
      const start = line;
      const end = start + countNewlines(raw.replace(/\n+$/, ''));
      let html = '';
      try {
        html = marked.parser([token], { breaks: state.render.breaks === true });
      } catch {
        html = '';
      }
      if (html && String(html).trim()) {
        const block = el('div', 'md-block');
        block.dataset.startLine = String(start);
        block.dataset.endLine = String(end);
        const number = el('span', 'line-number', String(start));
        const body = el('div', 'md-block-body');
        body.innerHTML = DOMPurify.sanitize(html);
        block.append(number, body);
        fragment.appendChild(block);
      }
      line += countNewlines(raw);
    }
    return fragment;
  }

  async function renderPreviewContent(options) {
    const opts = options || {};
    const article = $('markdown');
    const scroll = $('doc-scroll');
    const previousScroll = scroll.scrollTop;
    if (!state.doc) {
      article.innerHTML = '';
      return;
    }
    const content = state.doc.content || '';
    let tokens;
    try {
      tokens = marked.lexer(content, { breaks: state.render.breaks === true });
    } catch {
      tokens = null;
    }
    article.className = `markdown${state.render.wrapCode === true ? ' wrap-code' : ''}`;
    article.innerHTML = '';
    if (!tokens) {
      const block = el('div', 'md-block');
      block.dataset.startLine = '1';
      block.dataset.endLine = '1';
      block.append(el('span', 'line-number', '1'));
      const body = el('div', 'md-block-body');
      body.appendChild(el('pre', '', content));
      block.appendChild(body);
      article.appendChild(block);
    } else {
      article.appendChild(buildPreviewBlocks(tokens));
    }
    article.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', (event) => event.preventDefault());
      link.setAttribute('rel', 'noreferrer');
    });
    await renderMermaid(article);
    await typesetMath(article);
    updateCommentMarkers();
    if (!$('search-panel').hidden) runSearch(false);
    if (opts.preserveScroll) scroll.scrollTop = previousScroll;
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

  function blockQuote(block) {
    const body = block.querySelector('.md-block-body') || block;
    return String(body.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  function findBlockForLine(line) {
    const article = $('markdown');
    const blocks = Array.from(article.querySelectorAll('.md-block'));
    let fallback = null;
    for (const block of blocks) {
      const start = Number(block.dataset.startLine);
      const end = Number(block.dataset.endLine);
      if (!Number.isFinite(start)) continue;
      if (start <= line && line <= end) return block;
      if (start <= line) fallback = block;
    }
    return fallback || blocks[0] || null;
  }

  function flashBlock(block) {
    if (!block) return;
    block.classList.remove('flash');
    // 强制重排以重新触发动画
    void block.offsetWidth;
    block.classList.add('flash');
    setTimeout(() => block.classList.remove('flash'), 1200);
  }

  function scrollToBlockCenter(block) {
    if (!block) return;
    const scroll = $('doc-scroll');
    const blockRect = block.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    const target = scroll.scrollTop + blockRect.top - scrollRect.top - scrollRect.height / 2 + blockRect.height / 2;
    scroll.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    flashBlock(block);
  }

  function updateCommentMarkers() {
    const article = $('markdown');
    if (!article) return;
    const lines = state.comments
      .map((comment) => Number(comment.line))
      .filter((line) => Number.isFinite(line));
    article.querySelectorAll('.md-block').forEach((block) => {
      const start = Number(block.dataset.startLine);
      const end = Number(block.dataset.endLine);
      const hit = lines.some((line) => line >= start && line <= end);
      block.classList.toggle('has-comment', hit);
    });
  }

  // ---------- 目录树 ----------

  function nodeKey(parts) {
    return parts.join('/');
  }

  function resetExpanded() {
    state.expanded.clear();
    state.expandedReady = false;
  }

  function ensureDefaultExpanded() {
    if (state.expandedReady) return;
    for (const node of state.tree) state.expanded.add(node.name);
    state.expandedReady = true;
  }

  function toggleExpand(key) {
    if (state.expanded.has(key)) state.expanded.delete(key);
    else state.expanded.add(key);
    renderTree();
  }

  function findTreeNode(key) {
    const parts = String(key || '').split('/').filter(Boolean);
    let nodes = state.tree;
    let found = null;
    for (const part of parts) {
      found = (nodes || []).find((node) => node.name === part) || null;
      if (!found) return null;
      nodes = found.children || [];
    }
    return found;
  }

  function renderTree() {
    const tree = $('folder-tree');
    tree.innerHTML = '';
    if (!state.tree.length) {
      tree.appendChild(el('div', 'tree-empty', state.rootDir ? '文件列表为空' : '未打开目录'));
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
      showTreeMenu(node, path, depth, event.clientX, event.clientY).catch((error) => toast(formatError(error)));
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
      if (state.selected) {
        if (state.selected.category) state.expanded.add(state.selected.category);
        if (state.selected.kind === 'document') state.expanded.add(state.selected.pathKey);
      }
      renderTree();
      syncMenuDisabled();
      return true;
    } catch (error) {
      if (!opts.silent) toast(formatError(error));
      const message = formatError(error);
      if (/不存在|ENOENT|not found/i.test(message)) {
        showDocMessage('文件夹不存在', '可能已被移动或删除。');
      } else {
        showDocMessage('扫描文件夹失败', message);
      }
      return false;
    }
  }

  function selectTreeNode(node, path, depth) {
    const key = nodeKey(path);
    const folderPath = joinPath(state.rootDir, ...path);
    if (depth === 0) {
      state.expanded.add(key);
      renderTree();
      openCategory(node.name, key, folderPath).catch((error) => toast(formatError(error)));
      return;
    }
    if (depth === 1) {
      openDocumentAt(folderPath, path[0], path[1], null).catch(() => {});
      return;
    }
    toggleExpand(key);
  }

  function copyNodeName(name) {
    return sunset.copyText(name)
      .then(() => toast(`已复制：${name}`))
      .catch((error) => toast(`复制失败：${formatError(error)}`));
  }

  function openInSystem(folderPath) {
    return sunset.openPath(folderPath).catch((error) => {
      toast(`打开目录失败：${formatError(error)}`);
    });
  }

  async function showTreeMenu(node, path, depth, x, y) {
    const folderPath = joinPath(state.rootDir, ...path);
    const displayName = stripPrefix(node.name);
    let detail = null;
    try {
      detail = await sunset.scanFolder(folderPath);
    } catch {
      detail = null;
    }
    const info = (detail && detail.info) || {};
    const caps = info.capabilities || {};
    const typeId = info.typeId || node.typeId;
    const action = detail && Array.isArray(detail.actions) ? detail.actions[0] : null;
    const items = [];

    if (action) {
      items.push({
        label: action.label || '增加条目',
        onClick: async () => {
          if (!detail || detail.kind !== 'document') {
            toast(typeId === 'project-memory'
              ? '该目录下没有记忆文档，请先创建文档'
              : '该目录下没有记录文档，请先创建文档');
            return;
          }
          if (typeId === 'project-memory') {
            const opened = await openDocumentAt(folderPath, path[0], path[path.length - 1], null);
            if (!opened) return;
            SunsetRecords.showActionMenu({
              kind: 'memory-add',
              folderPath,
              name: stripPrefix(state.selected && state.selected.document) || displayName,
              onSaved: async () => { await reloadCurrent({ silent: true }); }
            });
            return;
          }
          await openEntryFormAt(folderPath, path);
        }
      });
      items.push({ separator: true });
    }

    items.push({ label: '复制名称', onClick: () => copyNodeName(displayName) });
    items.push({ label: '本地查看', onClick: () => openInSystem(folderPath) });

    const canCreateFile = caps.createFile === true && !!(
      (depth === 0 && info.state && info.state.canCreateDocument)
      || (depth === 1 && detail && detail.kind === 'document' && (info.state === undefined || info.state.canCreateDocument !== false))
    );
    const canCreateDirectory = depth <= 1 && caps.createDirectory === true;
    if (canCreateFile) {
      const isDocumentNode = depth === 1 && detail && detail.kind === 'document';
      items.push({
        label: '新增文件',
        onClick: () => {
          if (isDocumentNode) {
            return openCreateDocument(path[0], joinPath(state.rootDir, path[0]), {
              parentName: stripPrefix(path[0])
            });
          }
          return openCreateDocument(node.name, folderPath, { parentName: displayName });
        }
      });
    }
    if (canCreateDirectory) {
      items.push({
        label: '新增目录',
        onClick: () => openCreateDirectory(folderPath, path, displayName)
      });
    }
    if (depth >= 1) {
      items.push({ separator: true });
      items.push({
        label: '删除目录',
        danger: true,
        onClick: () => deleteDirectoryNode(folderPath)
      });
    }
    openContextMenu(items, x, y);
  }

  async function openEntryFormAt(folderPath, path) {
    const opened = await openDocumentAt(folderPath, path[0], path[path.length - 1], null);
    if (!opened) return;
    openRecordForm();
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
          Promise.resolve(item.onClick()).catch((error) => toast(formatError(error)));
        });
      }
      menu.appendChild(row);
    }
    menu.hidden = false;
    menu.style.left = '0px';
    menu.style.top = '0px';
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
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
      box.appendChild(el('div', 'outline-empty', '暂无大纲'));
      return;
    }
    const headings = Array.from($('markdown').querySelectorAll('h1, h2, h3, h4, h5, h6'));
    if (!headings.length) {
      box.appendChild(el('div', 'outline-empty', '暂无大纲'));
      return;
    }
    headings.forEach((heading) => {
      const level = Number(heading.tagName.slice(1));
      const item = el('button', `outline-item level-${level}`, heading.textContent || '');
      item.type = 'button';
      item.addEventListener('click', () => {
        const block = heading.closest('.md-block');
        if (block) scrollToBlockCenter(block);
        else heading.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
      box.appendChild(item);
    });
  }

  // ---------- 空状态 ----------

  function showDocMessage(title, hint) {
    const article = $('markdown');
    article.className = 'markdown';
    article.innerHTML = '';
    const box = el('div', 'doc-message');
    box.appendChild(el('div', 'doc-message-title', title));
    if (hint) box.appendChild(el('div', 'doc-message-hint', hint));
    article.appendChild(box);
  }

  function resetDocPane(reason) {
    if (reason) state.emptyReason = reason;
    state.mode = 'preview';
    state.sourceDirty = false;
    state.sourceEditable = false;
    $('snapshot-label').hidden = true;
    const snapshot = $('snapshot-select');
    snapshot.hidden = true;
    snapshot.innerHTML = '';
    snapshot.disabled = true;
    $('source-dirty').hidden = true;
    $('source-dirty').removeAttribute('title');
    const status = $('doc-status');
    status.hidden = true;
    status.innerHTML = '';
    const iterate = $('iterate-button');
    iterate.hidden = true;
    iterate.disabled = true;
    iterate.classList.add('disabled');
    const sourceToggle = $('source-toggle');
    sourceToggle.hidden = false;
    sourceToggle.disabled = false;
    sourceToggle.classList.remove('active', 'disabled');
    sourceToggle.textContent = '源码';
    closeSearch();
    updateCommentPane();
    renderComments();
    renderOutline();
    if (state.emptyReason === 'closed') {
      showDocMessage('未打开目录', '请通过「文件 → 打开目录」选择根目录');
    } else if (state.emptyReason === 'select') {
      showDocMessage('请选择左侧文件夹');
    } else {
      showDocMessage('尚未打开目录');
    }
    syncMenuDisabled();
  }

  // ---------- 分类选择 ----------

  function applyCategoryToolbar() {
    $('snapshot-label').hidden = true;
    const select = $('snapshot-select');
    select.innerHTML = '';
    select.hidden = true;
    select.disabled = true;
    $('source-dirty').hidden = true;
    $('source-dirty').removeAttribute('title');
    $('doc-status').hidden = true;
    $('doc-status').innerHTML = '';
    const iterate = $('iterate-button');
    iterate.hidden = true;
    iterate.disabled = true;
    iterate.classList.add('disabled');
    const toggle = $('source-toggle');
    toggle.hidden = false;
    toggle.disabled = false;
    toggle.classList.remove('active', 'disabled');
    toggle.textContent = '源码';
    closeSearch();
  }

  async function openCategory(categoryName, key, folderPath) {
    if (!(await ensureNoUnsaved())) return;
    state.selected = {
      kind: 'category',
      pathKey: key,
      folderPath,
      category: categoryName,
      document: null
    };
    state.detail = null;
    state.doc = null;
    state.comments = [];
    state.mode = 'preview';
    state.sourceDirty = false;
    state.sourceEditable = false;
    state.emptyReason = 'select';
    renderTree();
    showDocMessage('正在扫描文件夹…');
    let detail = null;
    try {
      detail = await sunset.scanFolder(folderPath);
    } catch (error) {
      const message = formatError(error);
      showDocMessage(
        /不存在|ENOENT|not found/i.test(message) ? '文件夹不存在' : '扫描文件夹失败',
        /不存在|ENOENT|not found/i.test(message) ? '可能已被移动或删除。' : message
      );
      applyCategoryToolbar();
      updateCommentPane();
      renderComments();
      renderOutline();
      syncMenuDisabled();
      return;
    }
    state.detail = detail;
    applyCategoryToolbar();
    updateCommentPane();
    renderComments();
    renderOutline();
    const node = findTreeNode(key);
    if (node && Array.isArray(node.children) && node.children.length) {
      showDocMessage('请选择子文件夹');
    } else {
      showDocMessage('未找到可预览的文件');
    }
    renderTree();
    syncMenuDisabled();
    reportContext({
      kind: 'category',
      category: categoryName,
      folderPath,
      selectedPath: folderPath
    });
  }

  // ---------- 文档视图 ----------

  async function openDocumentAt(folderPath, category, document, version, options) {
    const opts = options || {};
    if (!opts.skipGuard && !(await ensureNoUnsaved())) return false;
    const previousScroll = opts.preserveScroll ? $('doc-scroll').scrollTop : null;
    let detail;
    try {
      detail = await sunset.scanFolder(folderPath);
    } catch (error) {
      if (!opts.silent) {
        const message = formatError(error);
        if (/不存在|ENOENT|not found/i.test(message)) {
          showDocMessage('文件夹不存在', '可能已被移动或删除。');
        } else {
          showDocMessage('扫描文件夹失败', message);
        }
      }
      return false;
    }
    try {
      if (detail.kind !== 'document') throw new Error('目标不是文档目录');
      const versions = detail.versions || [];
      if (!versions.length) {
        if (!opts.silent) showDocMessage('未找到可预览的文件');
        return false;
      }
      let target = null;
      if (version) target = versions.find((item) => String(item.version) === String(version)) || null;
      if (!target) target = versions[0];
      const filePath = target.filePath || joinPath(folderPath, target.fileName);
      const data = await sunset.readMarkdown(filePath, target.version);

      state.detail = detail;
      state.doc = data;
      state.comments = Array.isArray(data.comments) ? data.comments.slice() : [];
      state.mode = 'preview';
      state.sourceDirty = false;
      state.sourceEditable = false;
      state.emptyReason = 'select';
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
      await renderDocumentView();
      if (previousScroll !== null) $('doc-scroll').scrollTop = previousScroll;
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
      if (!opts.silent) {
        const message = formatError(error);
        if (/不存在|ENOENT|已被移动|已被删除/.test(message)) {
          showDocMessage('文件夹不存在', '可能已被移动或删除。');
        } else {
          showDocMessage('读取文件失败', message);
        }
      }
      return false;
    }
  }

  async function renderDocumentView() {
    const doc = state.doc;
    if (!doc) return;
    const article = $('markdown');
    article.className = 'markdown';
    const sourceToggle = $('source-toggle');
    sourceToggle.hidden = false;
    sourceToggle.disabled = false;
    sourceToggle.classList.remove('active', 'disabled');
    sourceToggle.textContent = '源码';
    $('source-dirty').hidden = true;
    $('source-dirty').removeAttribute('title');
    fillSnapshotSelect();
    updateDocumentToolbar();
    await renderPreviewContent();
    updateCommentPane();
    renderComments();
    if (!$('outline').hidden) renderOutline();
    syncDirectoryStatus();
    syncMenuDisabled();
  }

  function fillSnapshotSelect() {
    const select = $('snapshot-select');
    const label = $('snapshot-label');
    const versioned = !!(state.doc && state.doc.versioned);
    label.hidden = !versioned;
    select.hidden = !versioned;
    select.innerHTML = '';
    if (!versioned) {
      select.disabled = true;
      return;
    }
    const versions = (state.detail && state.detail.versions) || [];
    for (const item of versions) {
      const option = el('option', '', `v${item.version}`);
      option.value = item.version;
      if (String(item.version) === String(state.doc.version)) option.selected = true;
      select.appendChild(option);
    }
    select.disabled = versions.length === 0;
  }

  function updateDocumentToolbar() {
    const doc = state.doc;
    if (!doc) {
      syncMenuDisabled();
      return;
    }
    const info = (state.detail && state.detail.info) || {};
    const rules = info.rules || {};
    const caps = doc.capabilities || {};
    const isMax = String(doc.version) === String(info.latestVersion);
    const allows = (key) => Array.isArray(rules[key]) && rules[key].includes(doc.status);

    const sourceToggle = $('source-toggle');
    sourceToggle.hidden = false;
    sourceToggle.disabled = false;
    sourceToggle.classList.remove('disabled');
    sourceToggle.textContent = state.mode === 'source' ? '预览' : '源码';
    sourceToggle.classList.toggle('active', state.mode === 'source');

    const statusSelect = $('doc-status');
    statusSelect.innerHTML = '';
    const choices = info.statusChoices || [];
    const canSet = !!(info.state && info.state.canSetStatus);
    const isStale = doc.status === 'stale';
    const isBaseline = doc.status === 'baseline';
    let showStatus = false;
    let enabled = false;
    let statuses = [];
    if (isStale || isBaseline) {
      showStatus = true;
      enabled = false;
      statuses = [doc.status];
    } else if (canSet) {
      statuses = choices.length ? choices : [doc.status];
      showStatus = statuses.length > 0;
      enabled = statuses.length > 1;
    }
    if (showStatus) {
      statuses.forEach((status) => {
        const option = el('option', '', STATUS_TEXT[status] || status);
        option.value = status;
        if (status === doc.status) option.selected = true;
        statusSelect.appendChild(option);
      });
      statusSelect.disabled = !enabled;
      statusSelect.hidden = false;
    } else {
      statusSelect.hidden = true;
      statusSelect.disabled = true;
    }

    const iterate = $('iterate-button');
    iterate.hidden = doc.versioned !== true;
    const canIterate = !!(doc.versioned && caps.iterate && isMax && allows('iterate'));
    iterate.disabled = !canIterate;
    iterate.classList.toggle('disabled', !canIterate);

    syncSearchEditable(state.mode === 'source' && canEditSource());
    syncMenuDisabled();
  }

  function syncSearchEditable(editable) {
    const canReplace = editable === true;
    $('search-type-toggle').hidden = !canReplace;
    $('search-replace-label').hidden = !canReplace;
    if (!canReplace) $('search-replace-row').hidden = true;
  }

  function canEditSource() {
    const doc = state.doc;
    if (!doc) return false;
    const info = (state.detail && state.detail.info) || {};
    const caps = doc.capabilities || {};
    const isMax = String(doc.version) === String(info.latestVersion);
    if (!isMax) return false;
    if (caps.guiSourceEdit !== true) return false;
    if (doc.versioned && state.comments.length > 0) return false;
    return true;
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
      {
        skipGuard: true,
        silent: opts.silent === true,
        preserveScroll: opts.preserveScroll !== false
      }
    );
  }

  // ---------- 评论 ----------

  function commentRules() {
    return (state.detail && state.detail.info && state.detail.info.rules) || {};
  }

  function statusAllows(ruleKey) {
    if (!state.doc) return false;
    const rules = commentRules();
    return Array.isArray(rules[ruleKey]) && rules[ruleKey].includes(state.doc.status);
  }

  function addCommentBlockedMessage() {
    if (!state.doc) return '当前状态不可添加评论';
    if (state.doc.status === 'stale') return '非最大版本不可添加评论';
    if (state.doc.status === 'editable') return '编辑状态不可添加评论';
    if (state.doc.status === 'baseline') return '基线状态不可添加评论';
    return '当前状态不可添加评论';
  }

  function updateCommentPane() {
    const pane = document.querySelector('.comment-pane');
    const splitter = $('comment-splitter');
    const canComment = !!(state.doc && state.doc.commentable);
    pane.classList.toggle('collapsed', !canComment);
    splitter.hidden = !canComment;
    $('comment-count').textContent = String(state.comments.length);
  }

  function formatCommentTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (num) => String(num).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function renderComments() {
    const list = $('comment-list');
    list.innerHTML = '';
    if (!state.doc || !state.doc.commentable) return;
    if (!state.comments.length) {
      list.appendChild(el('div', 'comments-empty', '暂无评论'));
      return;
    }
    const allowsModify = statusAllows('modifyComment');
    const sorted = state.comments.slice().sort((a, b) => Number(a.line) - Number(b.line));
    for (const comment of sorted) {
      list.appendChild(renderCommentCard(comment, allowsModify));
    }
  }

  function renderCommentCard(comment, allowsModify) {
    const card = el('div', 'comment-card');
    card.tabIndex = 0;
    card.setAttribute('role', 'listitem');
    card.title = allowsModify ? '双击或回车编辑，右键或 Delete 删除' : '双击或回车编辑';
    card.addEventListener('click', () => locateComment(comment));
    card.addEventListener('dblclick', (event) => {
      event.preventDefault();
      editComment(comment);
    });
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        editComment(comment);
      } else if (event.key === 'Delete') {
        event.preventDefault();
        if (!statusAllows('modifyComment')) {
          toast('当前状态不可删除评论');
          return;
        }
        deleteComment(comment);
      }
    });
    card.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (!statusAllows('modifyComment')) {
        toast('当前状态不可删除评论');
        return;
      }
      openContextMenu([
        { label: '删除', danger: true, onClick: () => deleteComment(comment) }
      ], event.clientX, event.clientY);
    });

    const meta = el('div', 'comment-meta');
    if (comment.role) meta.appendChild(el('span', 'comment-role', comment.role));
    if (comment.createdAt) {
      const time = el('span', 'comment-time', formatCommentTime(comment.createdAt));
      time.title = comment.updatedAt && comment.updatedAt !== comment.createdAt
        ? `创建 ${comment.createdAt} · 更新 ${comment.updatedAt}`
        : `创建 ${comment.createdAt}`;
      meta.appendChild(time);
    }
    meta.appendChild(el('span', 'comment-line', `第 ${comment.line} 行`));
    card.appendChild(meta);
    card.appendChild(el('div', 'comment-quote', comment.quote || '（整行）'));
    card.appendChild(el('div', 'comment-text', comment.text || ''));
    return card;
  }

  function locateComment(comment) {
    const line = Number(comment.line) || 1;
    if (state.mode === 'source') {
      focusSourceLine(line);
      return;
    }
    const block = findBlockForLine(line);
    if (block) {
      scrollToBlockCenter(block);
      return;
    }
    if (state.doc && state.doc.totalLines > 1) {
      const scroll = $('doc-scroll');
      const ratio = Math.max(0, Math.min(1, (line - 1) / (state.doc.totalLines - 1)));
      scroll.scrollTop = ratio * Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    }
  }

  function showCommentComposer(block, x, y) {
    if (!state.doc || !state.doc.commentable) return;
    if (!statusAllows('addComment')) {
      toast(addCommentBlockedMessage());
      return;
    }
    const line = Number(block.dataset.startLine) || 1;
    openCommentPopover(null, {
      line,
      quote: blockQuote(block),
      x,
      y
    });
  }

  function openCommentPopover(comment, options) {
    if (!state.doc) return;
    const opts = options || {};
    const editing = !!comment;
    if (editing && !statusAllows('modifyComment')) {
      toast('当前状态不可修改评论');
      return;
    }
    const line = editing ? Number(comment.line) || 1 : (Number(opts.line) || 1);
    const quote = editing ? String(comment.quote || '') : String(opts.quote || '');
    state.popover = { comment, line, quote };
    $('popover-meta').textContent = `第 ${line} 行 · ${quote || '（整行）'}`;
    const input = $('comment-input');
    input.value = editing ? (comment.text || '') : '';
    $('comment-submit').textContent = editing ? '保存' : '添加';
    const popover = $('comment-popover');
    popover.hidden = false;
    positionPopover(popover, opts.x, opts.y);
    setTimeout(() => {
      input.focus();
      if (editing) input.select();
    }, 0);
  }

  function positionPopover(popover, x, y) {
    const rect = popover.getBoundingClientRect();
    const anchorX = Number.isFinite(Number(x)) ? Number(x) : (window.innerWidth - rect.width) / 2;
    const anchorY = Number.isFinite(Number(y)) ? Number(y) : 120;
    const left = Math.max(12, Math.min(anchorX, window.innerWidth - rect.width - 12));
    const below = anchorY + 12;
    const top = Math.max(12, Math.min(
      below + rect.height > window.innerHeight - 12 ? anchorY - rect.height - 12 : below,
      window.innerHeight - rect.height - 12
    ));
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  }

  function closeCommentPopover() {
    $('comment-popover').hidden = true;
    state.popover = null;
  }

  async function submitComment() {
    if (!state.popover || !state.doc) return;
    const text = $('comment-input').value.trim();
    if (!text) return;
    const { comment, line, quote } = state.popover;
    if (comment && !statusAllows('modifyComment')) {
      toast('当前状态不可修改评论');
      return;
    }
    if (!comment && !statusAllows('addComment')) {
      toast(addCommentBlockedMessage());
      return;
    }
    const submit = $('comment-submit');
    submit.disabled = true;
    try {
      if (comment) {
        comment.line = line;
        comment.quote = quote;
        comment.text = text;
      } else {
        state.comments.push({ line, quote, text, role: '用户', createdAt: '' });
      }
      await persistComments();
      closeCommentPopover();
      renderComments();
      updateCommentPane();
      updateCommentMarkers();
    } catch (error) {
      toast(`保存评论失败：${formatError(error)}`);
      closeCommentPopover();
      await reloadCurrent({ silent: true });
    } finally {
      submit.disabled = false;
    }
  }

  function editComment(comment) {
    if (!statusAllows('modifyComment')) {
      toast('当前状态不可修改评论');
      return;
    }
    openCommentPopover(comment);
  }

  async function deleteComment(comment) {
    if (!statusAllows('modifyComment')) {
      toast('当前状态不可删除评论');
      return;
    }
    state.comments = state.comments.filter((item) => item !== comment && item.id !== comment.id);
    try {
      await persistComments();
      renderComments();
      updateCommentPane();
      updateCommentMarkers();
    } catch (error) {
      toast(`保存评论失败：${formatError(error)}`);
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

  // ---------- 状态与迭代 ----------

  async function changeStatus(status) {
    if (!state.doc || !status || status === state.doc.status) return;
    if (!(await ensureNoUnsaved())) {
      $('doc-status').value = state.doc.status;
      return;
    }
    try {
      await sunset.setDocumentState(state.selected.filePath, status);
      toast(`已切换为${STATUS_TEXT[status] || status}状态`);
      await reloadCurrent({ silent: true });
    } catch (error) {
      toast(`切换状态失败：${formatError(error)}`);
      $('doc-status').value = state.doc.status;
    }
  }

  async function iterateCurrent() {
    if (!state.rootDir) {
      toast('请先通过「文件 → 打开目录」选择根目录');
      return;
    }
    if (!state.selected || state.selected.kind !== 'document') {
      toast('请先选择要迭代的文件夹');
      return;
    }
    if (!(await ensureNoUnsaved())) return;
    const info = (state.detail && state.detail.info) || {};
    const rules = info.rules || {};
    const caps = (state.doc && state.doc.capabilities) || {};
    const isMax = state.doc && String(state.doc.version) === String(info.latestVersion);
    const allowed = !!(state.doc && state.doc.versioned && caps.iterate && isMax && (rules.iterate || []).includes(state.doc.status));
    if (!allowed) {
      toast('当前状态不可迭代');
      return;
    }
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
      toast(`已迭代 ${result.fileName}（v${result.sourceVersion} → v${result.version}）`);
    } catch (error) {
      const message = formatError(error);
      toast(message.includes('当前状态不可迭代') ? '当前状态不可迭代' : message);
    }
  }

  // ---------- 源码模式 ----------

  function renderSourceGutter(textarea, gutter) {
    const count = String(textarea.value || '').split('\n').length;
    const fragment = document.createDocumentFragment();
    for (let i = 1; i <= count; i += 1) {
      fragment.appendChild(el('div', '', String(i)));
    }
    gutter.innerHTML = '';
    gutter.appendChild(fragment);
  }

  function markSourceDirty() {
    if (state.sourceDirty) return;
    state.sourceDirty = true;
    const badge = $('source-dirty');
    badge.hidden = false;
    badge.title = '有未保存的修改（Ctrl+S 保存）';
  }

  function enterSourceMode() {
    if (!state.doc) {
      const toggle = $('source-toggle');
      const active = toggle.classList.toggle('active');
      toggle.textContent = active ? '预览' : '源码';
      return;
    }
    const editable = canEditSource();
    state.mode = 'source';
    state.sourceEditable = editable;
    state.sourceDirty = false;
    const article = $('markdown');
    article.className = 'markdown source-mode';
    article.innerHTML = '';
    $('source-dirty').hidden = true;
    $('source-dirty').removeAttribute('title');
    $('source-toggle').classList.add('active');
    $('source-toggle').textContent = '预览';
    syncSearchEditable(editable);

    if (!editable) {
      const wrap = el('div', 'source-readonly');
      const lines = String(state.doc.content || '').replace(/\r\n?/g, '\n').split('\n');
      lines.forEach((text, index) => {
        const line = index + 1;
        const row = el('div', 'md-block source-line');
        row.dataset.startLine = String(line);
        row.dataset.endLine = String(line);
        const number = el('span', 'line-number', String(line));
        const body = el('div', 'md-block-body source-line-text', text);
        row.append(number, body);
        wrap.appendChild(row);
      });
      article.appendChild(wrap);
      updateCommentMarkers();
      return;
    }

    const wrap = el('div', 'source-editor-wrap');
    const gutter = el('div', 'source-editor-gutter');
    const textarea = el('textarea', 'source-editor');
    textarea.wrap = 'off';
    textarea.spellcheck = false;
    textarea.value = state.doc.content || '';
    wrap.append(gutter, textarea);
    article.appendChild(wrap);
    renderSourceGutter(textarea, gutter);
    textarea.addEventListener('input', () => {
      markSourceDirty();
      renderSourceGutter(textarea, gutter);
      gutter.scrollTop = textarea.scrollTop;
    });
    textarea.addEventListener('scroll', () => {
      gutter.scrollTop = textarea.scrollTop;
    });
    textarea.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, '\t')) {
        markSourceDirty();
        renderSourceGutter(textarea, gutter);
        gutter.scrollTop = textarea.scrollTop;
        return;
      }
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      textarea.setRangeText('\t', start, end, 'end');
      markSourceDirty();
      renderSourceGutter(textarea, gutter);
    });
    setTimeout(() => textarea.focus(), 0);
  }

  async function exitSourceMode() {
    state.mode = 'preview';
    state.sourceDirty = false;
    state.sourceEditable = false;
    $('source-dirty').hidden = true;
    $('source-dirty').removeAttribute('title');
    $('source-toggle').classList.remove('active');
    $('source-toggle').textContent = '源码';
    syncSearchEditable(false);
    if (state.doc) {
      await renderPreviewContent();
      updateCommentPane();
      renderComments();
      if (!$('outline').hidden) renderOutline();
      updateDocumentToolbar();
    }
  }

  async function saveSource() {
    if (!state.doc || state.mode !== 'source' || !state.sourceEditable) return false;
    const textarea = $('markdown').querySelector('textarea.source-editor');
    if (!textarea) return false;
    try {
      await sunset.writeMarkdown(state.selected.filePath, textarea.value, state.selected.version);
      state.doc.content = textarea.value;
      state.doc.totalLines = String(textarea.value).split('\n').length;
      state.sourceDirty = false;
      $('source-dirty').hidden = true;
      $('source-dirty').removeAttribute('title');
      if (!$('search-panel').hidden) runSearch(false);
      toast('已保存');
      return true;
    } catch (error) {
      toast(`保存失败：${formatError(error)}`);
      return false;
    }
  }

  function focusSourceLine(line) {
    const editor = $('markdown').querySelector('textarea.source-editor');
    if (editor) {
      const text = editor.value;
      let index = 0;
      for (let i = 1; i < line; i += 1) {
        const next = text.indexOf('\n', index);
        if (next < 0) break;
        index = next + 1;
      }
      editor.focus();
      editor.setSelectionRange(index, index);
      const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 24.5;
      editor.scrollTop = Math.max(0, (line - 3) * lineHeight);
      return;
    }
    const row = $('markdown').querySelector(`.source-line[data-start-line="${line}"]`);
    if (row) scrollToBlockCenter(row);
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
      const textarea = $('markdown').querySelector('textarea.source-editor');
      return textarea ? textarea.value : (state.doc ? state.doc.content : '');
    }
    return state.doc ? state.doc.content : '';
  }

  function clearSearchMarks() {
    $('markdown').querySelectorAll('mark.search-hit, mark.search-hit-current').forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      parent.normalize();
    });
  }

  function selectionForSearch() {
    if (state.mode === 'source') {
      const textarea = $('markdown').querySelector('textarea.source-editor');
      if (!textarea) return '';
      if (textarea.selectionStart !== textarea.selectionEnd) {
        const text = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd);
        if (text.length <= 200) return text;
      }
      return '';
    }
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return '';
    const text = selection.toString();
    if (!text || text.length > 200) return '';
    const anchor = selection.anchorNode;
    if (anchor && $('markdown').contains(anchor)) return text;
    return '';
  }

  function openSearch(withReplace) {
    if (!state.doc) {
      toast('请先打开文档');
      return;
    }
    const canReplace = state.mode === 'source' && canEditSource();
    syncSearchEditable(canReplace);
    $('search-panel').hidden = false;
    $('search-replace-row').hidden = !(withReplace === true && canReplace);
    const selected = selectionForSearch();
    if (selected) $('search-input').value = selected;
    setTimeout(() => $('search-input').focus(), 0);
    runSearch(true);
  }

  function closeSearch() {
    $('search-panel').hidden = true;
    $('search-replace-row').hidden = true;
    $('search-status').textContent = '';
    $('search-status').classList.remove('danger');
    state.find = { matcher: null, matches: [], index: -1 };
    clearSearchMarks();
    syncSearchEditable(state.mode === 'source' && canEditSource());
    const editor = $('markdown').querySelector('textarea.source-editor');
    if (editor) editor.focus();
  }

  function runSearch(resetIndex) {
    const query = $('search-input').value;
    const status = $('search-status');
    clearSearchMarks();
    status.classList.remove('danger');
    if (!query) {
      state.find = { matcher: null, matches: [], index: -1 };
      status.textContent = '';
      return;
    }
    let matcher;
    try {
      matcher = SunsetSearch.buildMatcher(query, searchOptions());
    } catch {
      status.textContent = '正则无效';
      status.classList.add('danger');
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
    if (!matches.length) {
      status.textContent = '0/0';
      status.classList.add('danger');
      return;
    }
    goToMatch(state.find.index);
  }

  function goToMatch(index) {
    const finding = state.find;
    if (!finding.matches.length) return;
    finding.index = ((index % finding.matches.length) + finding.matches.length) % finding.matches.length;
    $('search-status').textContent = `${finding.index + 1}/${finding.matches.length}`;
    if (state.mode === 'source') {
      const match = finding.matches[finding.index];
      const editor = $('markdown').querySelector('textarea.source-editor');
      if (!editor) return;
      editor.setSelectionRange(match.index, match.index + match.length);
      const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 24.5;
      editor.scrollTop = Math.max(0, (match.line - 3) * lineHeight);
      const active = document.activeElement;
      if (active !== $('search-input') && active !== $('search-replace-input')) editor.focus();
      return;
    }
    const marks = $('markdown').querySelectorAll('mark.search-hit, mark.search-hit-current');
    marks.forEach((mark) => {
      mark.classList.remove('search-hit-current');
      mark.classList.add('search-hit');
    });
    if (!marks.length) return;
    const mark = marks[Math.min(finding.index, marks.length - 1)];
    mark.classList.remove('search-hit');
    mark.classList.add('search-hit-current');
    mark.scrollIntoView({ block: 'center' });
  }

  function replaceCurrent() {
    const finding = state.find;
    if (!finding.matcher) return;
    if (state.mode !== 'source' || !state.sourceEditable) {
      toast('当前状态不可编辑');
      return;
    }
    if (finding.index < 0) return;
    const match = finding.matches[finding.index];
    const editor = $('markdown').querySelector('textarea.source-editor');
    if (!editor) return;
    const replacement = $('search-replace-input').value;
    const text = SunsetSearch.replacementText(finding.matcher, match.text, replacement);
    editor.setRangeText(text, match.index, match.index + match.length, 'end');
    markSourceDirty();
    const index = finding.index;
    runSearch(false);
    goToMatch(index);
    setTimeout(() => $('search-replace-input').focus(), 0);
  }

  function replaceAll() {
    const finding = state.find;
    if (!finding.matcher) return;
    if (state.mode !== 'source' || !state.sourceEditable) {
      toast('当前状态不可编辑');
      return;
    }
    const editor = $('markdown').querySelector('textarea.source-editor');
    if (!editor) return;
    const replacement = $('search-replace-input').value;
    const count = finding.matches.length;
    const next = SunsetSearch.replaceAll(editor.value, finding.matcher, replacement);
    if (next !== editor.value) {
      editor.value = next;
      markSourceDirty();
    }
    runSearch(true);
    setTimeout(() => $('search-replace-input').focus(), 0);
    toast(`已替换 ${count} 处`);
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
    state.recordDefinition = definition;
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
        toast(`已新增条目。检测到相似标题：${result.similar.join('；')}`);
      } else {
        toast('已新增条目');
      }
    });
  }

  // ---------- 新建与删除 ----------

  function promptNewFile(options) {
    const opts = options || {};
    return new Promise((resolve) => {
      if (state.newFileResolver) {
        state.newFileResolver(null);
        state.newFileResolver = null;
      }
      state.newFileEmptyError = opts.emptyError || '请输入文件名称';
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
      $('new-file-error').textContent = state.newFileEmptyError;
      $('new-file-error').hidden = false;
      return;
    }
    settleNewFile(value);
  }

  async function openCreateDocument(categoryName, folderPath, options) {
    const opts = options || {};
    if (!state.rootDir) {
      toast('请先通过「文件 → 打开目录」选择根目录');
      return;
    }
    let category = categoryName;
    let folder = folderPath;
    if (!folder) {
      if (state.selected && state.selected.kind === 'category') {
        category = state.selected.category;
        folder = state.selected.folderPath;
      } else if (state.selected && state.selected.kind === 'document') {
        category = state.selected.category;
        folder = joinPath(state.rootDir, state.selected.category);
      } else {
        toast('请先在左侧选择文件夹');
        return;
      }
    }
    const parentName = opts.parentName || stripPrefix(category);
    const name = await promptNewFile({
      title: '新增文件',
      hint: `将在「${parentName}」下新增文件`,
      label: '文件名称',
      emptyError: '请输入文件名称'
    });
    if (!name) return;
    try {
      const result = await sunset.createMarkdown(folder, name);
      await refreshTree({ silent: true });
      const docFolder = joinPath(folder, result.document);
      await openDocumentAt(docFolder, category, result.document, result.version, { skipGuard: true });
      toast(`已创建 ${stripPrefix(result.document)}`);
    } catch (error) {
      const message = formatError(error);
      if (/不允许新建文档|不支持.*创建|createDocument/.test(message)) {
        toast('当前目录不支持新增文件');
      } else {
        toast(message);
      }
    }
  }

  async function openCreateDirectory(folderPath, path, parentName) {
    const name = await promptNewFile({
      title: '新增目录',
      hint: `将在「${parentName}」下新增目录`,
      label: '目录名称',
      emptyError: '请输入目录名称'
    });
    if (!name) return;
    try {
      const result = await sunset.createDirectory(folderPath, name);
      state.expandedReady = true;
      state.expanded.add(nodeKey(path));
      await refreshTree({ silent: true });
      state.expanded.add(nodeKey(path));
      state.selected = {
        kind: 'directory',
        pathKey: nodeKey(path.concat(result.name)),
        folderPath: joinPath(folderPath, result.name),
        category: path[0],
        document: path[1] || null
      };
      renderTree();
      syncMenuDisabled();
      toast(`已创建目录 ${result.name}`);
    } catch (error) {
      const message = formatError(error);
      if (/不支持.*创建|createDirectory/.test(message)) {
        toast('当前状态不可新增目录');
      } else {
        toast(message);
      }
    }
  }

  async function deleteDirectoryNode(folderPath) {
    try {
      const result = await sunset.deleteDirectory(folderPath);
      if (result && result.cancelled) return;
      const removedPrefix = folderPath.replace(/[\\/]+$/, '');
      await refreshTree({ silent: true });
      if (state.selected && state.selected.folderPath
        && state.selected.folderPath.replace(/[\\/]+$/, '').startsWith(removedPrefix)) {
        state.selected = null;
        state.detail = null;
        state.doc = null;
        state.comments = [];
        resetDocPane('select');
      }
      toast('已删除目录');
    } catch (error) {
      toast(formatError(error));
    }
  }

  // ---------- MCP 设置 ----------

  function mcpIpLabel(ip) {
    if (ip === '0.0.0.0') return '0.0.0.0（全部网卡）';
    if (ip === '127.0.0.1') return '127.0.0.1（本机）';
    return ip;
  }

  function setMcpSwitch(running) {
    $('mcp-enabled').checked = running === true;
    $('mcp-enabled-text').textContent = running === true ? '已启动' : '已停止';
  }

  async function openMcpModal() {
    const ipSelect = $('mcp-ip');
    ipSelect.innerHTML = '';
    $('mcp-port').value = '';
    setMcpSwitch(false);
    $('mcp-error').hidden = true;
    $('mcp-error').textContent = '';
    $('mcp-status').textContent = '正在读取服务状态…';
    openBackdrop('mcp-modal');
    setTimeout(() => ipSelect.focus(), 0);
    let mcp;
    try {
      mcp = await sunset.getMcpSettings();
    } catch {
      $('mcp-status').textContent = '读取服务状态失败';
      $('mcp-error').textContent = '读取服务状态失败';
      $('mcp-error').hidden = false;
      return;
    }
    state.mcp = mcp;
    const options = Array.isArray(mcp.ipOptions) ? mcp.ipOptions.slice() : ['127.0.0.1', '0.0.0.0'];
    if (mcp.ip && !options.includes(mcp.ip)) options.unshift(mcp.ip);
    options.forEach((ip) => {
      const option = el('option', '', mcpIpLabel(ip));
      option.value = ip;
      ipSelect.appendChild(option);
    });
    ipSelect.value = mcp.ip || '127.0.0.1';
    $('mcp-port').value = String(mcp.port || 3927);
    setMcpSwitch(mcp.running === true);
    if (mcp.running === true) {
      $('mcp-status').textContent = `运行中 · ${mcp.endpoint || `${mcp.ip}:${mcp.port}`}`;
    } else if (mcp.enabled === false) {
      $('mcp-status').textContent = '已停止';
    } else if (mcp.error && mcp.error !== '未打开工程目录') {
      $('mcp-status').textContent = `未运行 · ${mcp.error}`;
    } else {
      $('mcp-status').textContent = '未运行';
    }
    setTimeout(() => ipSelect.focus(), 0);
  }

  async function saveMcpModal() {
    const ip = $('mcp-ip').value;
    const port = Number($('mcp-port').value);
    const error = $('mcp-error');
    error.hidden = true;
    error.textContent = '';
    if (!ip) {
      error.textContent = '请选择监听 IP';
      error.hidden = false;
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      error.textContent = '端口需为 1-65535 的整数';
      error.hidden = false;
      return;
    }
    const save = $('mcp-save');
    save.disabled = true;
    try {
      const result = await sunset.saveMcpSettings({ ip, port, enabled: $('mcp-enabled').checked });
      state.mcp = result;
      if (result && result.error) {
        setMcpSwitch(result.running === true);
        $('mcp-status').textContent = `未运行 · ${result.error}`;
        error.textContent = result.error;
        error.hidden = false;
        return;
      }
      closeBackdrop('mcp-modal');
      if (result && result.running === true) {
        toast(`MCP 服务已启动：${result.endpoint || `${ip}:${port}`}`);
      } else {
        toast('MCP 服务已停止');
      }
    } catch (err) {
      error.textContent = formatError(err);
      error.hidden = false;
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

  async function applyWorkspace(rootDir, options) {
    const opts = options || {};
    state.rootDir = rootDir || '';
    state.selected = null;
    state.detail = null;
    state.doc = null;
    state.comments = [];
    state.mode = 'preview';
    state.sourceDirty = false;
    state.sourceEditable = false;
    state.emptyReason = 'select';
    resetExpanded();
    syncDirectoryStatus();
    if (!state.rootDir) {
      resetDocPane('closed');
      return;
    }
    showDocMessage('正在扫描文件夹…');
    const scanned = await refreshTree();
    if (!scanned) return;
    applyZoomLevel(state.zoomLevel, false);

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
      state.selected = null;
      state.detail = null;
      state.doc = null;
      state.comments = [];
      state.emptyReason = 'select';
      resetDocPane('select');
    }
  }

  async function chooseDirectory(init) {
    try {
      if (!(await ensureNoUnsaved())) return;
      const result = init ? await sunset.initDirectory() : await sunset.openDirectory();
      if (!result) return;
      state.emptyReason = 'select';
      await applyWorkspace(result.rootDir, {});
      if (init && result.created) {
        toast(`已初始化目录结构（新建 ${result.created} 个分类）`);
      } else {
        toast('目录已打开');
      }
    } catch (error) {
      toast(formatError(error));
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
    state.mode = 'preview';
    state.sourceDirty = false;
    state.sourceEditable = false;
    resetExpanded();
    renderTree();
    resetDocPane('closed');
    syncDirectoryStatus();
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
      }
    });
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
      changeStatus($('doc-status').value).catch((error) => toast(formatError(error)));
    });

    $('iterate-button').addEventListener('click', () => {
      iterateCurrent().catch((error) => toast(formatError(error)));
    });

    $('source-toggle').addEventListener('click', async () => {
      if (!state.doc) {
        const toggle = $('source-toggle');
        const active = toggle.classList.toggle('active');
        toggle.textContent = active ? '预览' : '源码';
        return;
      }
      if (state.mode === 'source') {
        if (state.sourceDirty) {
          const saved = await saveSource();
          if (!saved) return;
        }
        await exitSourceMode();
        return;
      }
      enterSourceMode();
    });
  }

  function bindSearchPanel() {
    const input = $('search-input');
    input.addEventListener('input', () => {
      if (state.searchTimer) clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        state.searchTimer = null;
        runSearch(true);
      }, 120);
    });
    input.addEventListener('keydown', (event) => {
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
      if (!(state.mode === 'source' && state.sourceEditable)) return;
      $('search-replace-row').hidden = false;
      setTimeout(() => $('search-replace-input').focus(), 0);
    });
    $('search-replace-label').addEventListener('click', () => {
      $('search-replace-row').hidden = true;
      setTimeout(() => $('search-input').focus(), 0);
    });
    $('search-replace').addEventListener('click', () => { replaceCurrent(); });
    $('search-replace-all').addEventListener('click', () => { replaceAll(); });
    $('search-replace-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        replaceCurrent();
      }
    });
  }

  function bindSidebar() {
    document.querySelectorAll('.sidebar-tab').forEach((tab) => {
      tab.addEventListener('click', () => switchSidebarView(tab.dataset.view));
    });
    document.addEventListener('click', (event) => {
      if (!event.target.closest('#tree-context-menu')) closeContextMenu();
    });
  }

  function bindCommentGestures() {
    const article = $('markdown');
    article.addEventListener('contextmenu', (event) => {
      if (state.mode !== 'preview' || !state.doc) return;
      const block = event.target.closest('.md-block');
      if (!block) return;
      event.preventDefault();
      if (state.doc.typeId === 'project-memory') {
        const line = Number(block.dataset.startLine) || 1;
        SunsetRecords.showMemoryBlockMenu({
          folderPath: state.selected.folderPath,
          name: stripPrefix(state.selected.document),
          line,
          x: event.clientX,
          y: event.clientY,
          onSaved: async () => { await reloadCurrent({ silent: true }); }
        }).catch((error) => toast(formatError(error)));
        return;
      }
      if (!state.doc.commentable) return;
      showCommentComposer(block, event.clientX, event.clientY);
    });
    article.addEventListener('dblclick', (event) => {
      if (state.mode !== 'preview' || !state.doc || !state.doc.commentable) return;
      const block = event.target.closest('.md-block');
      if (!block) return;
      const selection = window.getSelection();
      if (selection) selection.removeAllRanges();
      showCommentComposer(block, event.clientX, event.clientY);
    });
    document.addEventListener('mousedown', (event) => {
      if ($('comment-popover').hidden) return;
      if (event.target.closest('#comment-popover')) return;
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
    $('unsaved-modal').addEventListener('click', (event) => {
      if (event.target === $('unsaved-modal')) settleUnsaved('cancel');
    });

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
      $('mcp-enabled-text').textContent = $('mcp-enabled').checked ? '已启动' : '已停止';
    });
    $('mcp-port').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveMcpModal();
      }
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
      if (event.key === 'Escape') {
        event.preventDefault();
        closeCommentPopover();
      }
    });
  }

  function bindKeyboard() {
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (!$('unsaved-modal').hidden) {
          settleUnsaved('cancel');
          return;
        }
        if (!$('search-panel').hidden) {
          closeSearch();
          return;
        }
        if (!$('confirm-modal').hidden) {
          settleConfirm(false);
          return;
        }
        if (document.querySelector('.menu.open')) {
          closeMenus();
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
        if (!$('comment-popover').hidden) {
          closeCommentPopover();
          return;
        }
        if (!$('tree-context-menu').hidden) {
          closeContextMenu();
        }
        return;
      }
      if (event.key === 'F3') {
        if (!$('search-panel').hidden && state.find.matches.length) {
          event.preventDefault();
          goToMatch(state.find.index + (event.shiftKey ? -1 : 1));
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
        state.detail = null;
        state.comments = [];
        resetDocPane('select');
        showDocMessage('文件夹不存在', '可能已被移动或删除。');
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
    try {
      const savedTheme = localStorage.getItem(STORAGE.theme);
      const savedLevelRaw = localStorage.getItem(STORAGE.zoomLevel);
      const savedLevel = savedLevelRaw === null ? 0 : Number(savedLevelRaw);
      const savedRender = JSON.parse(localStorage.getItem(STORAGE.render) || 'null');
      state.theme = SunsetTheme.normalizeTheme(savedTheme || 'dark');
      state.zoomLevel = SunsetZoom.clampLevel(savedLevel);
      if (savedRender && typeof savedRender === 'object') {
        state.render = { breaks: savedRender.breaks === true, wrapCode: savedRender.wrapCode === true };
      }
    } catch {
      state.theme = 'dark';
      state.zoomLevel = 0;
    }
    SunsetTheme.applyTheme(document.documentElement, state.theme);
    applyRenderOptions();

    SunsetRecords.init({
      toast,
      refresh: async () => { await reloadCurrent({ silent: true }); }
    });

    bindMenubar();
    bindSidebar();
    bindSplitters();
    bindToolbar();
    bindSearchPanel();
    bindCommentGestures();
    bindModals();
    bindKeyboard();
    bindWheelZoom();
    bindWindowEvents();

    try {
      state.info = await sunset.getAppInfo();
    } catch (error) {
      state.info = { platform: 'win32', version: '', arch: '' };
      toast(formatError(error));
    }
    applyZoomLevel(state.zoomLevel, true);

    let context = null;
    try {
      context = await sunset.getLastViewContext();
    } catch {
      context = null;
    }

    if (state.info && state.info.rootDir) {
      await applyWorkspace(state.info.rootDir, { context });
      if (state.info.startupError) toast(state.info.startupError);
    } else {
      state.emptyReason = 'initial';
      resetDocPane('initial');
      renderTree();
    }

    syncMenuDisabled();
    whenMathJaxReady();
  }

  boot().catch((error) => {
    toast(formatError(error));
  });
})();
