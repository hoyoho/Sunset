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
    for (let i = rootInfo.parts.length; i < combined.parts.length; i += 1) {
      if (combined.parts[i].replace(/[. ]+$/, '').toLowerCase() === '.sunset') {
        return null;
      }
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
      suppressErrorRendering: true,
      dompurifyConfig: {
        FORBID_TAGS: [
          'style',
          'iframe',
          'object',
          'embed',
          'img',
          'image',
          'feImage',
          'use',
          'form',
          'input',
          'button',
          'textarea',
          'select',
          'option',
          'dialog',
          'audio',
          'video',
          'picture',
          'source',
        ],
        FORBID_ATTR: ['srcset', 'background', 'srcdoc', 'xlink:href'],
        ALLOW_DATA_ATTR: false,
      },
      secure: [
        'secure',
        'securityLevel',
        'startOnLoad',
        'maxTextSize',
        'maxEdges',
        'suppressErrorRendering',
        'dompurifyConfig',
        'theme',
        'themeCSS',
        'themeVariables',
        'htmlLabels',
        'fontFamily',
        'deterministicIds',
        'deterministicIDSeed',
      ],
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

  function normalizeCssForScan(raw) {
    let s = String(raw || '');
    s = s.replace(/\/\*[\s\S]*?\*\//g, '');
    // Decode CSS hex escapes (\6f -> o) and remove redundant backslash escapes before scanning
    s = s.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
    s = s.replace(/\\([^\r\n])/g, '$1');
    return s;
  }

  function isSafeCssValue(val) {
    const norm = normalizeCssForScan(val).toLowerCase();
    if (/expression\s*\(|image-set\s*\(|-moz-binding|behavior\s*:/.test(norm)) return false;
    if (/url\s*\(\s*(['"]?)(?!#)/.test(norm)) return false;
    return true;
  }

  function consumeCssEscapeEnd(str, backslashIdx) {
    let j = backslashIdx + 1;
    if (j >= str.length) return backslashIdx;
    if (/[0-9a-fA-F]/.test(str[j])) {
      let count = 0;
      while (j < str.length && count < 6 && /[0-9a-fA-F]/.test(str[j])) {
        j += 1;
        count += 1;
      }
      if (j < str.length && /[ \t\r\n\f]/.test(str[j])) {
        if (str[j] === '\r' && str[j + 1] === '\n') j += 1;
        j += 1;
      }
      return j - 1;
    }
    return j;
  }

  function hasTopLevelSiblingEscape(rest) {
    let paren = 0;
    let bracket = 0;
    let quote = '';
    let seenSpace = false;
    for (let i = 0; i < rest.length; i += 1) {
      const ch = rest[i];
      if (quote) {
        if (ch === '\\') {
          i = consumeCssEscapeEnd(rest, i);
          continue;
        }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '\\') {
        i = consumeCssEscapeEnd(rest, i);
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') {
        paren += 1;
        continue;
      }
      if (ch === ')') {
        if (paren > 0) paren -= 1;
        continue;
      }
      if (ch === '[') {
        bracket += 1;
        continue;
      }
      if (ch === ']') {
        if (bracket > 0) bracket -= 1;
        continue;
      }
      if (paren > 0 || bracket > 0) continue;
      if (/\s/.test(ch)) {
        seenSpace = true;
        continue;
      }
      if (ch === '~' || ch === '+') return true;
      if (ch === '>' || seenSpace) return false;
    }
    return false;
  }

  function splitTopLevelSelectors(rawSelectors) {
    const src = String(rawSelectors || '');
    const parts = [];
    let current = '';
    let paren = 0;
    let bracket = 0;
    let quote = '';
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') {
          const endIdx = consumeCssEscapeEnd(src, i);
          current += src.slice(i, endIdx + 1);
          i = endIdx;
          continue;
        }
        current += ch;
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '\\') {
        const endIdx = consumeCssEscapeEnd(src, i);
        current += src.slice(i, endIdx + 1);
        i = endIdx;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '(') {
        paren += 1;
        current += ch;
        continue;
      }
      if (ch === ')') {
        if (paren === 0) return [];
        paren -= 1;
        current += ch;
        continue;
      }
      if (ch === '[') {
        bracket += 1;
        current += ch;
        continue;
      }
      if (ch === ']') {
        if (bracket === 0) return [];
        bracket -= 1;
        current += ch;
        continue;
      }
      if (ch === ',' && paren === 0 && bracket === 0) {
        const trimmed = current.trim();
        if (trimmed) parts.push(trimmed);
        current = '';
        continue;
      }
      current += ch;
    }
    if (paren !== 0 || bracket !== 0 || quote) return [];
    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    return parts;
  }

  function scopeSelectorList(rawSelectors, prefix) {
    return splitTopLevelSelectors(rawSelectors)
      .filter((sel) => {
        // 阻止 ~ / + / > 开头或 #svgId:not(#x) ~ * 等顶层兄弟组合器逃逸到 SVG 外部 DOM
        if (/^[~+>]/.test(sel)) return false;
        if (sel.startsWith(prefix)) {
          const rest = sel.slice(prefix.length);
          if (hasTopLevelSiblingEscape(rest)) return false;
        }
        return true;
      })
      .map((sel) => {
        if (
          sel === prefix ||
          sel.startsWith(`${prefix} `) ||
          sel.startsWith(`${prefix}>`) ||
          sel.startsWith(`${prefix}:`) ||
          sel.startsWith(`${prefix}.`) ||
          sel.startsWith(`${prefix}[`)
        ) {
          return sel;
        }
        if (/^(?:html|body|:root)\b/i.test(sel)) {
          return prefix;
        }
        return `${prefix} ${sel}`;
      })
      .join(', ');
  }

  function sanitizeCssDeclarations(styleDecl) {
    const out = [];
    for (let i = 0; i < styleDecl.length; i += 1) {
      const prop = String(styleDecl[i] || '').toLowerCase();
      if (
        !prop ||
        (prop.startsWith('--') && !prop.startsWith('--mermaid-')) ||
        prop === 'z-index' ||
        prop === 'behavior' ||
        prop === '-moz-binding'
      ) {
        continue;
      }
      const val = styleDecl.getPropertyValue(prop);
      if (!isSafeCssValue(val)) continue;
      if (
        prop === 'position' &&
        !/^(?:static|relative|absolute)$/i.test(normalizeCssForScan(val).trim())
      ) {
        continue;
      }
      const prio = styleDecl.getPropertyPriority(prop);
      out.push(`${prop}: ${val}${prio ? ` !${prio}` : ''};`);
    }
    return out.join(' ');
  }

  function serializeScopedCssRules(ruleList, prefix) {
    const chunks = [];
    for (const rule of Array.from(ruleList || [])) {
      if (rule.type === 1 && rule.selectorText && rule.style) {
        const scopedSel = scopeSelectorList(rule.selectorText, prefix);
        const decls = sanitizeCssDeclarations(rule.style);
        if (scopedSel && decls) chunks.push(`${scopedSel} { ${decls} }`);
      } else if ((rule.type === 4 || rule.type === 12) && rule.cssRules) {
        // @media (4) / @supports (12): recursively scope inner rules
        const inner = serializeScopedCssRules(rule.cssRules, prefix);
        if (inner) {
          const cond = rule.conditionText || rule.media?.mediaText || '';
          const atName = rule.type === 4 ? '@media' : '@supports';
          if (cond) chunks.push(`${atName} ${cond} { ${inner} }`);
        }
      } else if (rule.type === 7 && rule.name && rule.cssRules) {
        // @keyframes (7): preserve Mermaid edge animations with sanitized declarations
        const frames = [];
        for (const frame of Array.from(rule.cssRules || [])) {
          if (frame.keyText && frame.style) {
            const decls = sanitizeCssDeclarations(frame.style);
            if (decls) frames.push(`${frame.keyText} { ${decls} }`);
          }
        }
        if (frames.length > 0 && /^[a-zA-Z0-9_-]+$/.test(rule.name)) {
          chunks.push(`@keyframes ${rule.name} { ${frames.join(' ')} }`);
        }
      }
    }
    return chunks.join('\n');
  }

  function sanitizeCssBlock(cssText, scopeId) {
    const raw = String(cssText || '');
    const prefix = scopeId ? `#${scopeId}` : '';
    if (!prefix || typeof CSSStyleSheet !== 'function') {
      return '';
    }
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(raw);
      return serializeScopedCssRules(sheet.cssRules, prefix);
    } catch {
      return '';
    }
  }

  function sanitizeInlineStyle(styleText) {
    if (typeof document === 'undefined') return '';
    try {
      const probe = document.createElement('div');
      probe.style.cssText = String(styleText || '');
      return sanitizeCssDeclarations(probe.style);
    } catch {
      return '';
    }
  }

  const MERMAID_DOMPURIFY_CONFIG = {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    ALLOW_DATA_ATTR: false,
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
      'picture',
      'source',
      'iframe',
      'object',
      'embed',
      'img',
      'image',
      'feImage',
      'use',
    ],
    FORBID_ATTR: ['srcset', 'background'],
  };

  let mermaidScopeCounter = 0;

  function escapeRegexLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function namespaceSvgIds(svgEl, nsPrefix) {
    const idMap = new Map();
    const allEls = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
    let localSeq = 0;
    for (const el of allEls) {
      const oldId = (el.getAttribute('id') || '').trim();
      if (!oldId) continue;
      const nextId = oldId.startsWith(nsPrefix)
        ? oldId
        : `${nsPrefix}${++localSeq}-${oldId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
      idMap.set(oldId, nextId);
      el.setAttribute('id', nextId);
    }
    if (idMap.size === 0) return;

    const sortedIds = [...idMap.keys()].sort((a, b) => b.length - a.length);
    const idPattern = sortedIds.map(escapeRegexLiteral).join('|');
    const cssIdRe = new RegExp(`#(${idPattern})(?=[^a-zA-Z0-9_-]|$)`, 'g');
    const urlRefRe = new RegExp(`url\\((['"]?)#(${idPattern})\\1\\)`, 'g');

    for (const styleEl of Array.from(svgEl.querySelectorAll('style'))) {
      if (styleEl.textContent) {
        styleEl.textContent = styleEl.textContent
          .replace(urlRefRe, (_m, q, id) => `url(${q}#${idMap.get(id)}${q})`)
          .replace(cssIdRe, (_m, id) => `#${idMap.get(id)}`);
      }
    }

    for (const el of allEls) {
      for (const attr of Array.from(el.attributes)) {
        const val = attr.value;
        if (!val || !val.includes('#')) continue;
        let nextVal = val.replace(urlRefRe, (_m, q, id) => `url(${q}#${idMap.get(id)}${q})`);
        if (attr.name === 'href' || attr.name === 'xlink:href') {
          const hashTarget = nextVal.startsWith('#') ? nextVal.slice(1) : '';
          if (hashTarget && idMap.has(hashTarget)) {
            nextVal = `#${idMap.get(hashTarget)}`;
          }
        }
        if (nextVal !== val) {
          el.setAttribute(attr.name, nextVal);
        }
      }
    }
  }

  function hardenMermaidFragment(fragment) {
    if (!fragment) return null;
    const svgEl = fragment.querySelector ? fragment.querySelector('svg') : null;
    if (!svgEl) return null;
    const nsPrefix = `sunset-mmd-${++mermaidScopeCounter}-`;
    if (!(svgEl.getAttribute('id') || '').trim()) {
      svgEl.setAttribute('id', `${nsPrefix}root`);
    }
    namespaceSvgIds(svgEl, nsPrefix);
    const svgId = (svgEl.getAttribute('id') || '').trim();
    for (const styleEl of Array.from(fragment.querySelectorAll('style'))) {
      if (styleEl.closest('foreignObject, foreignobject')) {
        styleEl.remove();
        continue;
      }
      styleEl.textContent = sanitizeCssBlock(styleEl.textContent, svgId);
    }
    for (const el of fragment.querySelectorAll('*')) {
      const tag = String(el.localName || el.tagName || '').toLowerCase();
      if (tag === 'a') continue;
      for (const attr of Array.from(el.attributes)) {
        const attrName = String(attr.name || '').toLowerCase();
        const localName = String(attr.localName || '').toLowerCase();
        if (attrName !== 'href' && attrName !== 'xlink:href' && localName !== 'href') {
          continue;
        }
        const val = String(attr.value || '').trim();
        if (!val.startsWith('#')) {
          if (attr.namespaceURI) {
            el.removeAttributeNS(attr.namespaceURI, attr.localName);
          } else {
            el.removeAttribute(attr.name);
          }
        }
      }
    }
    for (const el of fragment.querySelectorAll('[style]')) {
      const cleaned = sanitizeInlineStyle(el.getAttribute('style'));
      if (cleaned.trim()) {
        el.setAttribute('style', cleaned);
      } else {
        el.removeAttribute('style');
      }
    }
    return fragment;
  }

  function sanitizeMermaidSvgToFragment(svg) {
    if (!window.DOMPurify) return null;
    const fragment = window.DOMPurify.sanitize(svg, {
      ...MERMAID_DOMPURIFY_CONFIG,
      RETURN_DOM_FRAGMENT: true,
    });
    return hardenMermaidFragment(fragment);
  }

  function sanitizeMermaidSvg(svg) {
    if (!window.DOMPurify) return '';
    if (typeof document !== 'undefined') {
      const fragment = sanitizeMermaidSvgToFragment(svg);
      if (!fragment) return '';
      const wrapper = document.createElement('div');
      wrapper.append(fragment);
      return wrapper.innerHTML;
    }
    return window.DOMPurify.sanitize(svg, MERMAID_DOMPURIFY_CONFIG);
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
        const fragment = sanitizeMermaidSvgToFragment(svg);
        if (!fragment) {
          showMermaidError(container, code, '图表安全净化组件未加载');
          continue;
        }

        container.classList.remove('mermaid-error');
        container.replaceChildren(fragment);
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
    sanitizeMermaidSvgToFragment,
    renderMermaidBlocks,
    highlightCodeBlocks,
    typesetMath,
    resolveDocumentAssetDiskPath,
    resolveDocumentAssetUrl,
  };
})();
