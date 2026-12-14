(function () {
  const RENDER_SETTINGS_KEY = 'sunset-render-settings';
  const DEFAULT_RENDER_SETTINGS = {
    breaks: false,
    wrapCode: false,
    showToolbar: true,
  };

  let deps = null;
  let renderSettings = loadRenderSettings();

  function loadRenderSettings() {
    try {
      const stored = JSON.parse(
        localStorage.getItem(RENDER_SETTINGS_KEY) || '{}'
      );
      return {
        breaks: stored.breaks === true,
        wrapCode: stored.wrapCode === true,
        showToolbar: stored.showToolbar !== false,
      };
    } catch {
      return { ...DEFAULT_RENDER_SETTINGS };
    }
  }

  function saveRenderSettings() {
    try {
      localStorage.setItem(RENDER_SETTINGS_KEY, JSON.stringify(renderSettings));
    } catch {
      // ignore storage errors
    }
  }

  function syncRenderSettingsMenu() {
    if (!deps?.menubarEl) return;
    for (const option of deps.menubarEl.querySelectorAll('.render-option')) {
      option.classList.toggle(
        'checked',
        renderSettings[option.dataset.render] === true
      );
    }
  }

  function applyRenderSettings({ rerender = false } = {}) {
    if (typeof marked !== 'undefined') {
      marked.setOptions({ gfm: true, breaks: renderSettings.breaks });
    }
    if (deps?.markdownEl) {
      deps.markdownEl.classList.toggle('wrap-code', renderSettings.wrapCode);
    }
    deps?.onRenderSettingsChanged?.({ ...renderSettings });
    syncRenderSettingsMenu();

    if (!rerender || !deps || deps.isShowingSource() || deps.isEditing?.()) return;
    const scrollTop = deps.docScrollEl.scrollTop;
    deps.renderMarkdown();
    deps.docScrollEl.scrollTop = scrollTop;
  }

  function toggleRenderSetting(key) {
    renderSettings = { ...renderSettings, [key]: !renderSettings[key] };
    saveRenderSettings();
    applyRenderSettings({ rerender: key === 'breaks' });
  }

  function getSettings() {
    return { ...renderSettings };
  }

  function isMermaidToken(token) {
    return (
      token.type === 'code' &&
      /^(mermaid|mmd)\b/i.test(String(token.lang || '').trim())
    );
  }

  function cssVar(name) {
    return getComputedStyle(document.body).getPropertyValue(name).trim();
  }

  function buildMermaidConfig() {
    return {
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: {
        background: cssVar('--bg'),
        primaryColor: cssVar('--bg-hover') || cssVar('--overlay'),
        primaryTextColor: cssVar('--text'),
        primaryBorderColor: cssVar('--border'),
        secondaryColor: cssVar('--overlay'),
        tertiaryColor: cssVar('--bg-code'),
        lineColor: cssVar('--text-muted'),
        textColor: cssVar('--text'),
        fontFamily: "'Segoe UI', 'Microsoft YaHei', system-ui, sans-serif",
        fontSize: '14px',
      },
      flowchart: { htmlLabels: false, useMaxWidth: true },
      sequence: { useMaxWidth: false },
    };
  }

  function configureMermaid() {
    if (!window.mermaid) return false;
    try {
      window.mermaid.initialize(buildMermaidConfig());
      return true;
    } catch {
      return false;
    }
  }

  function showMermaidError(container, code, message) {
    container.classList.add('mermaid-error');
    container.replaceChildren();

    const note = document.createElement('p');
    note.className = 'mermaid-error-text';
    note.textContent = message;

    const pre = document.createElement('pre');
    const codeEl = document.createElement('code');
    codeEl.textContent = code;
    pre.append(codeEl);

    container.append(note, pre);
  }

  async function renderMermaidBlocks(blocks, isCurrentRender) {
    if (!blocks.length) return;

    if (!configureMermaid()) {
      for (const { container, code } of blocks) {
        showMermaidError(container, code, '图表渲染器未加载');
      }
      return;
    }

    for (let index = 0; index < blocks.length; index += 1) {
      if (!isCurrentRender()) return;

      const { container, code } = blocks[index];

      try {
        const id = `sunset-mermaid-${Date.now()}-${index}`;
        const result = await window.mermaid.render(id, code);
        if (!isCurrentRender()) return;

        const svg =
          typeof result === 'string'
            ? result
            : result && typeof result.svg === 'string'
              ? result.svg
              : '';
        const cleanSvg = window.DOMPurify
          ? window.DOMPurify.sanitize(svg, {
              USE_PROFILES: { svg: true, svgFilters: true },
              ADD_TAGS: ['foreignObject'],
            })
          : svg;

        container.classList.remove('mermaid-error');
        container.innerHTML = cleanSvg;
      } catch (error) {
        if (!isCurrentRender()) return;
        const message = deps?.errorText ? deps.errorText(error) : String(error);
        showMermaidError(container, code, `图表渲染失败：${message}`);
      }
    }
  }

  function typesetMath(isCurrentRender) {
    if (!deps?.markdownEl || !isCurrentRender()) return;
    try {
      window.SunsetEditor?.renderPreviewMath?.(deps.markdownEl);
    } catch {
      // keep the original text when KaTeX fails
    }
  }

  async function highlightCodeBlocks(isCurrentRender) {
    if (!deps?.markdownEl || !window.SunsetEditor?.highlightPreviewCode) return;
    const codeNodes = deps.markdownEl.querySelectorAll('pre > code');
    const tasks = [];
    for (const codeEl of codeNodes) {
      const match = String(codeEl.className || '').match(/\blanguage-([^\s]+)/);
      if (!match) continue;
      const lang = match[1];
      if (/^(mermaid|mmd)$/i.test(lang)) continue;
      tasks.push(window.SunsetEditor.highlightPreviewCode(codeEl, lang, isCurrentRender));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  function init(options) {
    deps = options;
    applyRenderSettings();
  }

  window.SunsetMarkdownView = {
    init,
    applyRenderSettings,
    toggleRenderSetting,
    getSettings,
    isMermaidToken,
    configureMermaid,
    renderMermaidBlocks,
    highlightCodeBlocks,
    typesetMath,
  };
})();
