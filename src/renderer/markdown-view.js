(function () {
  const RENDER_SETTINGS_KEY = 'sunset-render-settings';
  const CONTENT_WIDTH_VALUES = {
    standard: '860px',
    wide: '1120px',
    'extra-wide': '1440px',
    full: 'none',
  };
  const DEFAULT_RENDER_SETTINGS = {
    breaks: false,
    wrapCode: false,
    showToolbar: true,
    contentWidth: 'standard',
  };

  function normalizeContentWidth(value) {
    return Object.prototype.hasOwnProperty.call(CONTENT_WIDTH_VALUES, value)
      ? value
      : 'standard';
  }

  let deps = null;
  let renderSettings = loadRenderSettings();
  let cjkMarkedInstalled = false;

  function ensureMarkedCjkTokenizer() {
    if (cjkMarkedInstalled || typeof marked === 'undefined') return;
    const tokenizer = window.SunsetEditor?.createMarkedCjkTokenizer?.();
    if (!tokenizer) return;
    marked.use({ tokenizer });
    cjkMarkedInstalled = true;
  }

  function normalizeDiskSegments(rawPath) {
    const normalized = String(rawPath ?? '').replace(/\\/g, '/');
    const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(normalized);
    const unc = normalized.startsWith('//');
    const prefix = driveMatch ? driveMatch[1] : unc ? '//' : normalized.startsWith('/') ? '/' : '';
    const rest = driveMatch ? (driveMatch[2] || '') : unc ? normalized.slice(2) : normalized.replace(/^\/+/, '');
    const parts = [];
    for (const seg of rest.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 0 && parts[parts.length - 1] !== '..') {
          parts.pop();
        } else if (!prefix) {
          parts.push('..');
        }
      } else {
        parts.push(seg);
      }
    }
    return { prefix, parts };
  }

  function joinNormalizedDiskPath(prefix, parts) {
    if (prefix === '/') return `/${parts.join('/')}`;
    if (prefix === '//') return `//${parts.join('/')}`;
    if (prefix) return `${prefix}/${parts.join('/')}`;
    return parts.join('/');
  }

  function resolveDocumentAssetDiskPath(rootDir, docFilePath, rawRef) {
    if (!rootDir || !docFilePath || typeof rawRef !== 'string') return null;
    let ref = rawRef.trim();
    if (!ref || ref.startsWith('#')) return null;
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(ref) || ref.startsWith('//')) return null;

    ref = ref.split('?')[0].trim();
    const hashIdx = ref.indexOf('#');
    if (hashIdx >= 0) {
      const prefixHasExt = /\.[a-zA-Z0-9]{1,10}$/.test(ref.slice(0, hashIdx));
      const suffixHasExt = /\.[a-zA-Z0-9]{1,10}$/.test(ref.slice(hashIdx + 1));
      if (prefixHasExt || !suffixHasExt) {
        ref = ref.slice(0, hashIdx);
      }
    }
    ref = ref.trim();
    if (!ref) return null;
    if (/%[0-9A-Fa-f]{2}/.test(ref)) {
      try {
        ref = decodeURIComponent(ref);
      } catch {
        // keep raw ref if malformed percent-encoding
      }
    }

    const rootInfo = normalizeDiskSegments(rootDir);
    const docInfo = normalizeDiskSegments(docFilePath);
    const baseParts = docInfo.parts.slice(0, -1);
    const refParts = ref.replace(/\\/g, '/').split('/');
    const combined = normalizeDiskSegments(
      joinNormalizedDiskPath(docInfo.prefix, [...baseParts, ...refParts])
    );

    if (rootInfo.prefix.toLowerCase() !== combined.prefix.toLowerCase()) return null;
    if (combined.parts.length <= rootInfo.parts.length) return null;
    const isWin = /^[A-Za-z]:$/.test(rootInfo.prefix) || rootInfo.prefix === '//';
    for (let i = 0; i < rootInfo.parts.length; i += 1) {
      const a = isWin ? rootInfo.parts[i].toLowerCase() : rootInfo.parts[i];
      const b = isWin ? combined.parts[i].toLowerCase() : combined.parts[i];
      if (a !== b) return null;
    }

    return joinNormalizedDiskPath(combined.prefix, combined.parts);
  }

  function resolveDocumentAssetUrl(rootDir, docFilePath, rawSrc, cacheBust = 0) {
    if (typeof rawSrc !== 'string') return '';
    const trimmed = rawSrc.trim();
    if (!trimmed) return '';
    if (/^(data|blob):/i.test(trimmed)) return trimmed;
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
      return '';
    }

    const diskPath = resolveDocumentAssetDiskPath(rootDir, docFilePath, trimmed);
    if (!diskPath) return '';

    const match = /^([A-Za-z]:)\/(.*)$/.exec(diskPath);
    let url;
    if (match) {
      const encoded = match[2]
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      url = `file:///${match[1]}/${encoded}`;
    } else if (diskPath.startsWith('//')) {
      const encoded = diskPath
        .slice(2)
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      url = `file://${encoded}`;
    } else {
      const encoded = diskPath
        .replace(/^\/+/, '')
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      url = `file:///${encoded}`;
    }
    return cacheBust > 0 ? `${url}?v=${cacheBust}` : url;
  }

  function loadRenderSettings() {
    try {
      const stored = JSON.parse(
        localStorage.getItem(RENDER_SETTINGS_KEY) || '{}'
      );
      return {
        breaks: stored.breaks === true,
        wrapCode: stored.wrapCode === true,
        showToolbar: stored.showToolbar !== false,
        contentWidth: normalizeContentWidth(stored.contentWidth),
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
    for (const option of deps.menubarEl.querySelectorAll('.width-option')) {
      option.classList.toggle(
        'checked',
        option.dataset.width === renderSettings.contentWidth
      );
    }
  }

  function applyRenderSettings({ rerender = false } = {}) {
    if (typeof marked !== 'undefined') {
      ensureMarkedCjkTokenizer();
      marked.setOptions({ gfm: true, breaks: renderSettings.breaks });
    }
    const widthKey = normalizeContentWidth(renderSettings.contentWidth);
    const widthCss = CONTENT_WIDTH_VALUES[widthKey];
    if (deps?.markdownEl) {
      deps.markdownEl.classList.toggle('wrap-code', renderSettings.wrapCode);
      deps.markdownEl.style?.setProperty('--doc-max-width', widthCss);
      if (deps.markdownEl.dataset) {
        deps.markdownEl.dataset.contentWidth = widthKey;
      }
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

  function setContentWidth(widthKey) {
    const normalized = normalizeContentWidth(widthKey);
    if (renderSettings.contentWidth === normalized) return;
    renderSettings = { ...renderSettings, contentWidth: normalized };
    saveRenderSettings();
    applyRenderSettings({ rerender: false });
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
      htmlLabels: true,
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
      flowchart: { useMaxWidth: true, wrappingWidth: 200 },
      sequence: { useMaxWidth: false },
    };
  }

  function sanitizeMermaidSvg(svg) {
    if (!window.DOMPurify) return svg;
    return window.DOMPurify.sanitize(svg, {
      USE_PROFILES: { html: true, svg: true, svgFilters: true },
      ADD_TAGS: ['foreignObject'],
      ADD_ATTR: ['dominant-baseline'],
      HTML_INTEGRATION_POINTS: { foreignobject: true },
      FORBID_TAGS: [
        'form',
        'input',
        'button',
        'textarea',
        'select',
        'option',
        'dialog',
        'audio',
        'video',
        'iframe',
        'object',
        'embed',
      ],
    });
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
        const cleanSvg = sanitizeMermaidSvg(svg);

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
    setContentWidth,
    CONTENT_WIDTH_VALUES,
    getSettings,
    isMermaidToken,
    configureMermaid,
    sanitizeMermaidSvg,
    renderMermaidBlocks,
    highlightCodeBlocks,
    typesetMath,
    resolveDocumentAssetDiskPath,
    resolveDocumentAssetUrl,
  };
})();
