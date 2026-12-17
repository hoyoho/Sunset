(() => {
  'use strict';

  const SIDE_PANE_MIN_WIDTH = 200;
  const SIDE_PANE_MAX_WIDTH = 560;
  const ZOOM_WHEEL_INTERVAL_MS = 90;

  let deps = null;
  let toastTimer = null;
  let lastZoomWheelAt = 0;
  let initialized = false;

  const menubarEl = document.getElementById('menubar');
  const splitterEl = document.getElementById('splitter');
  const commentSplitterEl = document.getElementById('comment-splitter');
  const toastEl = document.getElementById('toast');
  const winMinEl = document.getElementById('win-min');
  const winMaxEl = document.getElementById('win-max');
  const winCloseEl = document.getElementById('win-close');
  const aboutModalEl = document.getElementById('about-modal');
  const aboutOsEl = document.getElementById('about-os');
  const aboutVersionEl = document.getElementById('about-version');
  const aboutCloseEl = document.getElementById('about-close');

  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 2800);
  }

  function closeMenus() {
    if (!menubarEl) return;
    for (const menu of menubarEl.querySelectorAll('.menu.open')) {
      menu.classList.remove('open');
    }
    for (const submenu of menubarEl.querySelectorAll('.submenu-parent.open')) {
      submenu.classList.remove('open');
    }
  }

  async function newWindow() {
    closeMenus();
    try {
      await window.sunset.windowControls.newWindow();
    } catch (error) {
      showToast('新建窗口失败：' + error.message);
    }
  }

  function enableSplitterDrag(splitter, property, fromRight, label) {
    if (!splitter) return;
    let dragging = false;
    const root = document.documentElement;
    const defaultWidth = parseFloat(getComputedStyle(root).getPropertyValue(property));
    const key = 'sunset' + property;
    function setWidth(requested, persist = true) {
      const width = Math.min(Math.max(requested, SIDE_PANE_MIN_WIDTH), SIDE_PANE_MAX_WIDTH);
      root.style.setProperty(property, `${width}px`);
      splitter.setAttribute('aria-valuenow', String(width));
      if (persist) {
        try { localStorage.setItem(key, String(width)); } catch { /* 仅在当前窗口生效 */ }
      }
    }
    splitter.tabIndex = 0;
    splitter.title = `${label}：拖动或按左右键调整，双击恢复默认宽度`;
    splitter.setAttribute('aria-label', label);
    splitter.setAttribute('aria-valuemin', SIDE_PANE_MIN_WIDTH);
    splitter.setAttribute('aria-valuemax', SIDE_PANE_MAX_WIDTH);
    let savedWidth;
    try { savedWidth = Number(localStorage.getItem(key)); } catch { /* 使用默认宽度 */ }
    setWidth(Number.isFinite(savedWidth) && savedWidth > 0 ? savedWidth : defaultWidth, false);
    splitter.addEventListener('dblclick', () => setWidth(defaultWidth));
    splitter.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
      event.preventDefault();
      const delta = (event.key === 'ArrowRight' ? 16 : -16) * (fromRight ? -1 : 1);
      setWidth(event.key === 'Home' ? defaultWidth : Number(splitter.getAttribute('aria-valuenow')) + delta);
    });

    splitter.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      dragging = true;
      splitter.setPointerCapture(event.pointerId);
      splitter.classList.add('dragging');
    });

    splitter.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      setWidth(fromRight ? window.innerWidth - event.clientX : event.clientX, false);
    });

    const stopDragging = () => {
      if (dragging) setWidth(Number(splitter.getAttribute('aria-valuenow')));
      dragging = false;
      splitter.classList.remove('dragging');
    };

    splitter.addEventListener('pointerup', stopDragging);
    splitter.addEventListener('pointercancel', stopDragging);
  }

  function toggleView(action) {
    if (action === 'toggle-focus') {
      if (!deps.getCurrentSnapshot()) return;
      const focused = document.body.classList.toggle('focus-mode');
      if (focused) showToast('已进入专注模式，按 F8 退出');
    } else {
      document.body.classList.remove('focus-mode');
      if (action === 'toggle-sidebar') {
        if (window.matchMedia('(max-width: 960px)').matches && !document.body.classList.contains('no-comments')) {
          deps.onToggleComments();
          document.body.classList.remove('sidebar-closed');
        } else {
          document.body.classList.toggle('sidebar-closed');
        }
      }
      if (action === 'toggle-comments') deps.onToggleComments();
    }
  }

  function hideAboutModal() {
    window.SunsetDialogs?.close(aboutModalEl);
  }

  async function openAbout() {
    let info = {};
    try {
      if (window.sunset && window.sunset.getAppInfo) {
        info = await window.sunset.getAppInfo();
      }
    } catch {
      info = {};
    }

    const platformName =
      info.platform === 'win32'
        ? 'Windows'
        : info.platform === 'darwin'
          ? 'macOS'
          : info.platform === 'linux'
            ? 'Linux'
            : 'Windows';
    const archName =
      info.arch === 'x64'
        ? 'x64'
        : info.arch === 'arm64'
          ? 'ARM64'
          : info.arch === 'ia32'
            ? 'x86'
            : info.arch || '';
    const os = `for ${platformName}${archName ? ` (${archName})` : ''}`;

    if (aboutOsEl) aboutOsEl.textContent = os;
    if (aboutVersionEl) aboutVersionEl.textContent = `version ${info.version || '1.0.0'}`;
    window.SunsetDialogs?.open(aboutModalEl);
    aboutCloseEl?.focus();
  }

  function applyZoom(level) {
    if (window.sunset && window.sunset.windowControls) {
      window.sunset.windowControls.setZoom(level);
    }
  }

  function bindEventsOnce() {
    if (initialized) return;
    initialized = true;

    enableSplitterDrag(splitterEl, '--sidebar-width', false, '文件侧栏宽度');
    enableSplitterDrag(commentSplitterEl, '--comment-width', true, '评论栏宽度');
    document.getElementById('show-sidebar').addEventListener('click', () => toggleView('toggle-sidebar'));

    if (menubarEl) {
      for (const trigger of menubarEl.querySelectorAll('.menu-trigger')) {
        trigger.addEventListener('click', (event) => {
          event.stopPropagation();
          const menu = trigger.closest('.menu');
          const isOpen = menu.classList.contains('open');
          closeMenus();
          if (!isOpen) menu.classList.add('open');
        });
      }

      menubarEl.addEventListener('mouseover', (event) => {
        if (!menubarEl.querySelector('.menu.open')) return;
        const menu = event.target.closest('.menu');
        if (!menu || menu.classList.contains('open')) return;
        closeMenus();
        menu.classList.add('open');
      });

      menubarEl.addEventListener('click', (event) => {
        const item = event.target.closest('.menu-item');
        if (!item) return;

        if (item.dataset.submenu) {
          event.stopPropagation();
          item.closest('.submenu-parent')?.classList.toggle('open');
          return;
        }

        if (item.dataset.theme) {
          window.SunsetTheme?.applyTheme(item.dataset.theme);
        } else if (item.dataset.render) {
          window.SunsetMarkdownView?.toggleRenderSetting(item.dataset.render);
        } else if (item.dataset.width) {
          window.SunsetMarkdownView?.setContentWidth(item.dataset.width);
        } else if (item.dataset.action?.startsWith('toggle-')) {
          toggleView(item.dataset.action);
        } else if (item.dataset.action === 'new-window') {
          newWindow();
        } else if (item.dataset.action === 'open-directory') {
          deps?.onOpenDirectory?.();
        } else if (item.dataset.action === 'init-directory') {
          deps?.onInitDirectory?.();
        } else if (item.dataset.action === 'close-directory') {
          deps?.onCloseDirectory?.();
        } else if (item.dataset.action === 'new-file') {
          deps?.onNewFile?.();
        } else if (item.dataset.action === 'iterate') {
          deps?.onIterate?.();
        } else if (item.dataset.action === 'find') {
          window.SunsetSearchPanel?.open();
        } else if (item.dataset.action === 'replace') {
          window.SunsetSearchPanel?.open({ replace: true });
        } else if (item.dataset.action === 'mcp-settings') {
          window.SunsetMcpModal?.open();
        } else if (item.dataset.action === 'embedding-settings') {
          window.SunsetEmbeddingModal?.open();
        } else if (item.dataset.action === 'about') {
          openAbout();
        } else if (item.dataset.action === 'quit') {
          deps?.onQuit?.();
        }

        closeMenus();
      });
    }

    document.addEventListener('click', closeMenus);

    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      const modal = window.SunsetDialogs?.top();
      if (modal) {
        if (modal === window.SunsetMediaViewer?.getElement()) {
          if (event.key === 'Escape') {
            event.preventDefault();
            window.SunsetMediaViewer.close();
          } else if (event.key === '+' || event.key === '=') {
            event.preventDefault();
            window.SunsetMediaViewer.zoomIn();
          } else if (event.key === '-' || event.key === '_') {
            event.preventDefault();
            window.SunsetMediaViewer.zoomOut();
          } else if (event.key === '0') {
            event.preventDefault();
            window.SunsetMediaViewer.resetView();
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          const editorCtrl = deps?.getEditorCtrl?.();
          const confirmModal = deps?.getConfirmModal?.();
          const newFileModalEl = deps?.getNewFileModalEl?.();
          if (editorCtrl && modal === editorCtrl.getUnsavedModalEl()) {
            editorCtrl.closeUnsavedDialog('cancel');
          } else if (modal === window.SunsetSaveConflict?.getElement()) {
            window.SunsetSaveConflict.cancel();
          } else if (confirmModal && modal === confirmModal.getElement()) {
            confirmModal.cancelCurrent();
          } else if (newFileModalEl && modal === newFileModalEl) {
            deps?.hideNewFileDialog?.();
          } else if (modal === window.SunsetMcpModal?.getElement()) {
            window.SunsetMcpModal.close();
          } else if (modal === window.SunsetEmbeddingModal?.getElement()) {
            window.SunsetEmbeddingModal.close();
          } else if (modal === aboutModalEl) {
            hideAboutModal();
          } else {
            window.SunsetRecords?.closeDialog();
          }
        }
        return;
      }

      const withModifier = event.ctrlKey || event.metaKey;
      const editorCtrl = deps?.getEditorCtrl?.();
      if (withModifier && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        if (!event.repeat) newWindow();
        return;
      }
      if (event.key === 'F8' && !withModifier && !event.altKey) {
        event.preventDefault();
        toggleView('toggle-focus');
        return;
      }
      if (withModifier && event.shiftKey && !event.altKey && ['b', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        toggleView(event.key.toLowerCase() === 'b' ? 'toggle-sidebar' : 'toggle-comments');
        return;
      }

      if (withModifier && !event.altKey && event.key.toLowerCase() === 's') {
        if (editorCtrl?.isEditing()) {
          event.preventDefault();
          editorCtrl.save();
          return;
        }
      }
      if (withModifier && !event.altKey && !event.shiftKey && (event.key === '/' || event.code === 'Slash')) {
        if (deps?.getCurrentSnapshot?.()) {
          event.preventDefault();
          deps?.onToggleSource?.();
          return;
        }
      }
      if (withModifier && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        window.SunsetSearchPanel?.open();
        return;
      }
      if (withModifier && !event.altKey && event.key.toLowerCase() === 'h') {
        event.preventDefault();
        window.SunsetSearchPanel?.open({ replace: true });
        return;
      }
      if (event.key === 'F3') {
        event.preventDefault();
        window.SunsetSearchPanel?.step(event.shiftKey ? -1 : 1);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        deps?.onOpenDirectory?.();
      }
      if (event.key === 'Escape') {
        if (window.SunsetSearchPanel?.isOpen()) {
          event.preventDefault();
          window.SunsetSearchPanel.close();
          return;
        }
        closeMenus();
        window.SunsetRecords?.hideMenu();
      }
    });

    // Ctrl + 滚轮缩放：整个窗口跟着 Chromium 的页面缩放走，
    // 这样正文、行号、侧栏比例一致，不用给每处字号再维护一套倍率。
    document.addEventListener(
      'wheel',
      (event) => {
        if (window.SunsetMediaViewer?.isOpen()) return;
        if (!event.ctrlKey && !event.metaKey) return;
        // 拦住默认的滚动 / 页面缩放
        event.preventDefault();
        if (event.deltaY === 0) return;

        // 触控板一次捏合会连发很多事件，节流成「一档一档」
        const now = Date.now();
        if (now - lastZoomWheelAt < ZOOM_WHEEL_INTERVAL_MS) return;
        lastZoomWheelAt = now;

        applyZoom(window.SunsetZoom.stepLevel(event.deltaY < 0 ? 1 : -1));
      },
      { passive: false }
    );

    aboutCloseEl?.addEventListener('click', hideAboutModal);
    aboutModalEl?.addEventListener('pointerdown', (event) => {
      if (event.target === aboutModalEl) hideAboutModal();
    });

    if (window.sunset && window.sunset.windowControls) {
      const controls = window.sunset.windowControls;

      const setMaximized = (maximized) => {
        if (!winMaxEl) return;
        winMaxEl.classList.toggle('maximized', Boolean(maximized));
        winMaxEl.setAttribute('aria-label', maximized ? '还原' : '最大化');
      };

      winMinEl?.addEventListener('click', () => controls.minimize());
      winMaxEl?.addEventListener('click', async () => {
        setMaximized(await controls.toggleMaximize());
      });
      winCloseEl?.addEventListener('click', () => deps?.onQuit?.());

      controls.onMaximizedChange(setMaximized);
      if (controls.onCloseRequested) {
        controls.onCloseRequested(() => deps?.onQuit?.());
      }
    }
  }

  function init(options) {
    deps = options;
    bindEventsOnce();
  }

  window.SunsetShellChrome = {
    init,
    showToast,
    closeMenus,
    openAbout,
    hideAboutModal,
    applyZoom,
    getAboutModalEl: () => aboutModalEl,
  };
})();
