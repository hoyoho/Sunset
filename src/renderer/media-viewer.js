(function () {
  const modalEl = document.getElementById('media-viewer-modal');
  const titleEl = document.getElementById('media-viewer-title');
  const zoomOutBtn = document.getElementById('media-viewer-zoom-out');
  const zoomResetBtn = document.getElementById('media-viewer-zoom-reset');
  const zoomInBtn = document.getElementById('media-viewer-zoom-in');
  const fitBtn = document.getElementById('media-viewer-fit');
  const actualBtn = document.getElementById('media-viewer-actual');
  const closeBtn = document.getElementById('media-viewer-close');
  const stageEl = document.getElementById('media-viewer-stage');
  const contentEl = document.getElementById('media-viewer-content');

  const MIN_SCALE = 0.2;
  const MAX_SCALE = 8;
  const ZOOM_STEP = 1.2;
  const WHEEL_STEP = 1.15;
  let viewerSeq = 0;

  const state = {
    scale: 1,
    tx: 0,
    ty: 0,
    baseWidth: 0,
    baseHeight: 0,
    mode: 'image',
    fitScale: 1,
  };

  let drag = null;

  function clampScale(value) {
    if (!Number.isFinite(value) || value <= 0) return 1;
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
  }

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function basenameFromSrc(raw) {
    const clean = String(raw || '').split('#')[0].split('?')[0].trim();
    if (!clean || /^(data|blob):/i.test(clean)) return '';
    const lastSlash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    const seg = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  }

  function applyTransform() {
    if (!contentEl) return;
    contentEl.style.transform = `translate(${state.tx}px, ${state.ty}px) scale(${state.scale})`;
    if (zoomResetBtn) {
      zoomResetBtn.textContent = `${Math.round(state.scale * 100)}%`;
    }
  }

  function computeFitScale(maxCap) {
    const stageW = stageEl?.clientWidth || window.innerWidth;
    const stageH = stageEl?.clientHeight || window.innerHeight;
    const extraW = state.mode === 'svg' ? 50 : 0;
    const extraH = state.mode === 'svg' ? 42 : 0;
    const baseW = (state.baseWidth > 0 ? state.baseWidth : 400) + extraW;
    const baseH = (state.baseHeight > 0 ? state.baseHeight : 300) + extraH;
    const ratio = Math.min((stageW * 0.88) / baseW, (stageH * 0.88) / baseH, maxCap);
    return clampScale(ratio);
  }

  function fitToStage() {
    const maxCap = state.mode === 'svg' ? 2 : 1;
    state.fitScale = computeFitScale(maxCap);
    state.scale = state.fitScale;
    state.tx = 0;
    state.ty = 0;
    applyTransform();
  }

  function actualSize() {
    state.scale = 1;
    state.tx = 0;
    state.ty = 0;
    applyTransform();
  }

  function resetView() {
    fitToStage();
  }

  function zoomTo(nextScale, anchorX = 0, anchorY = 0) {
    const clamped = clampScale(nextScale);
    if (clamped === state.scale) return;
    const ratio = clamped / state.scale;
    state.tx = anchorX - (anchorX - state.tx) * ratio;
    state.ty = anchorY - (anchorY - state.ty) * ratio;
    state.scale = clamped;
    applyTransform();
  }

  function zoomIn() {
    zoomTo(state.scale * ZOOM_STEP);
  }

  function zoomOut() {
    zoomTo(state.scale / ZOOM_STEP);
  }

  function isOpen() {
    return Boolean(modalEl && !modalEl.hidden);
  }

  function getElement() {
    return modalEl || null;
  }

  function close() {
    if (!modalEl || modalEl.hidden) return;
    drag = null;
    stageEl?.classList.remove('is-dragging');
    window.SunsetDialogs?.close(modalEl);
    contentEl?.replaceChildren();
  }

  function openModalWithTitle(title) {
    if (!modalEl) return false;
    if (titleEl) {
      titleEl.textContent = title;
      titleEl.title = title;
    }
    if (modalEl.hidden) {
      window.SunsetDialogs?.open(modalEl);
    }
    return true;
  }

  function measureSvgSize(svgEl) {
    const vb = svgEl.viewBox?.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      return { width: vb.width, height: vb.height };
    }
    const rect = svgEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height };
    }
    return { width: 640, height: 420 };
  }

  function rewriteClonedSvgIds(clone) {
    const seq = ++viewerSeq;
    const suffix = `-mv${seq}`;
    const idMap = new Map();

    if (clone.hasAttribute('id')) {
      const oldId = clone.getAttribute('id');
      if (oldId) idMap.set(oldId, `${oldId}${suffix}`);
    }
    for (const el of clone.querySelectorAll('[id]')) {
      const oldId = el.getAttribute('id');
      if (oldId && !idMap.has(oldId)) {
        idMap.set(oldId, `${oldId}${suffix}`);
      }
    }
    if (idMap.size === 0) return;

    if (clone.hasAttribute('id')) {
      const oldId = clone.getAttribute('id');
      if (oldId && idMap.has(oldId)) clone.setAttribute('id', idMap.get(oldId));
    }
    for (const el of clone.querySelectorAll('[id]')) {
      const oldId = el.getAttribute('id');
      if (oldId && idMap.has(oldId)) el.setAttribute('id', idMap.get(oldId));
    }

    const sortedIds = [...idMap.keys()].sort((a, b) => b.length - a.length);
    const cssIdRe = new RegExp(`#(${sortedIds.map(escapeRegExp).join('|')})(?=[^a-zA-Z0-9_-]|$)`, 'g');
    const urlRefRe = new RegExp(
      `url\\((['"]?)#(${sortedIds.map(escapeRegExp).join('|')})\\1\\)`,
      'g'
    );

    for (const styleNode of clone.querySelectorAll('style')) {
      if (styleNode.textContent) {
        styleNode.textContent = styleNode.textContent
          .replace(urlRefRe, (_m, q, id) => `url(${q}#${idMap.get(id)}${q})`)
          .replace(cssIdRe, (_m, id) => `#${idMap.get(id)}`);
      }
    }

    const allEls = [clone, ...clone.querySelectorAll('*')];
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

  function openSvg(svgEl, { title = 'Mermaid 图表' } = {}) {
    if (!svgEl || !contentEl || !modalEl) return;
    const { width, height } = measureSvgSize(svgEl);
    const clone = svgEl.cloneNode(true);
    rewriteClonedSvgIds(clone);

    clone.style.removeProperty('max-width');
    clone.style.removeProperty('width');
    clone.style.removeProperty('height');
    clone.setAttribute('width', String(width));
    clone.setAttribute('height', String(height));

    const card = document.createElement('div');
    card.className = 'media-viewer-svg-card';
    card.append(clone);

    contentEl.replaceChildren(card);
    state.mode = 'svg';
    state.baseWidth = width;
    state.baseHeight = height;
    if (openModalWithTitle(title)) {
      fitToStage();
    }
  }

  function openImage(imgEl, { title } = {}) {
    if (!imgEl || !contentEl || !modalEl) return;
    const src = imgEl.currentSrc || imgEl.src;
    if (!src) return;

    const rawSrc = imgEl.dataset?.rawSrc || imgEl.getAttribute('src') || src;
    const displayTitle =
      title || imgEl.alt?.trim() || basenameFromSrc(rawSrc) || '图片预览';

    const previewImg = document.createElement('img');
    previewImg.className = 'media-viewer-image';
    previewImg.src = src;
    previewImg.alt = imgEl.alt || '';
    previewImg.draggable = false;
    previewImg.addEventListener(
      'error',
      () => {
        if (!isOpen() || !previewImg.isConnected) return;
        const errEl = document.createElement('div');
        errEl.className = 'media-viewer-error';
        errEl.textContent = '图片加载失败';
        contentEl.replaceChildren(errEl);
      },
      { once: true }
    );

    const rect = imgEl.getBoundingClientRect();
    let width = imgEl.naturalWidth || rect.width || 640;
    let height = imgEl.naturalHeight || rect.height || 420;
    const needsLoadMeasure = !imgEl.naturalWidth || !imgEl.naturalHeight;

    contentEl.replaceChildren(previewImg);
    state.mode = 'image';
    state.baseWidth = width;
    state.baseHeight = height;

    if (needsLoadMeasure) {
      previewImg.addEventListener(
        'load',
        () => {
          if (!isOpen() || !previewImg.isConnected) return;
          if (previewImg.naturalWidth > 0 && previewImg.naturalHeight > 0) {
            state.baseWidth = previewImg.naturalWidth;
            state.baseHeight = previewImg.naturalHeight;
            fitToStage();
          }
        },
        { once: true }
      );
    }

    if (openModalWithTitle(displayTitle)) {
      fitToStage();
    }
  }

  zoomOutBtn?.addEventListener('click', zoomOut);
  zoomResetBtn?.addEventListener('click', resetView);
  zoomInBtn?.addEventListener('click', zoomIn);
  fitBtn?.addEventListener('click', fitToStage);
  actualBtn?.addEventListener('click', actualSize);
  closeBtn?.addEventListener('click', close);

  modalEl?.addEventListener(
    'wheel',
    (event) => {
      if (!isOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY === 0) return;

      const clampedDelta = Math.max(-120, Math.min(120, event.deltaY));
      const factor = Math.pow(WHEEL_STEP, -clampedDelta / 100);
      const inStage =
        stageEl && event.target instanceof Node && stageEl.contains(event.target);
      if (inStage) {
        const rect = stageEl.getBoundingClientRect();
        const px = event.clientX - (rect.left + rect.width / 2);
        const py = event.clientY - (rect.top + rect.height / 2);
        zoomTo(state.scale * factor, px, py);
      } else {
        zoomTo(state.scale * factor);
      }
    },
    { passive: false }
  );

  window.addEventListener('resize', () => {
    if (!isOpen()) return;
    state.fitScale = computeFitScale(state.mode === 'svg' ? 2 : 1);
  });

  modalEl?.addEventListener('pointerdown', (event) => {
    if (event.target === modalEl) close();
  });

  stageEl?.addEventListener('pointerdown', (event) => {
    if (!isOpen() || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('.media-viewer-toolbar')) {
      return;
    }
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTx: state.tx,
      startTy: state.ty,
      moved: false,
    };
    stageEl.setPointerCapture?.(event.pointerId);
  });

  stageEl?.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) >= 5) {
      drag.moved = true;
      stageEl.classList.add('is-dragging');
    }
    if (drag.moved) {
      state.tx = drag.startTx + dx;
      state.ty = drag.startTy + dy;
      applyTransform();
    }
  });

  function endDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { pointerId } = drag;
    drag = null;
    stageEl?.classList.remove('is-dragging');
    if (stageEl?.hasPointerCapture?.(pointerId)) {
      stageEl.releasePointerCapture(pointerId);
    }
  }

  stageEl?.addEventListener('pointerup', endDrag);
  stageEl?.addEventListener('pointercancel', endDrag);

  stageEl?.addEventListener('dblclick', (event) => {
    if (!isOpen()) return;
    if (event.target instanceof Element && event.target.closest('.media-viewer-toolbar')) {
      return;
    }
    if (Math.abs(state.scale - state.fitScale) > 0.05) {
      fitToStage();
      return;
    }
    const rect = stageEl.getBoundingClientRect();
    const px = event.clientX - (rect.left + rect.width / 2);
    const py = event.clientY - (rect.top + rect.height / 2);
    const targetScale = Math.min(MAX_SCALE, Math.max(state.fitScale * 2, 2));
    zoomTo(targetScale, px, py);
  });

  window.SunsetMediaViewer = {
    openImage,
    openSvg,
    close,
    isOpen,
    getElement,
    zoomIn,
    zoomOut,
    resetView,
    fitToStage,
    actualSize,
  };
})();
