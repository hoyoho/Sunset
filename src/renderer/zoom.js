(function (global) {
  'use strict';

  // Electron zoom level 模型：0.5 档，范围 -4..6（约 48%–299%）
  const MIN_LEVEL = -4;
  const MAX_LEVEL = 6;
  const LEVEL_STEP = 0.5;

  function clampLevel(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, Math.round(numeric * 2) / 2));
  }

  function increaseLevel(value) {
    return clampLevel(clampLevel(value) + LEVEL_STEP);
  }

  function decreaseLevel(value) {
    return clampLevel(clampLevel(value) - LEVEL_STEP);
  }

  function levelZoomFactor(level) {
    return Math.pow(1.2, clampLevel(level));
  }

  // 兼容旧接口的缩放比例函数（内部仍以 level 为基准）
  const MIN_ZOOM = 0.75;
  const MAX_ZOOM = 1.5;
  const ZOOM_STEP = 0.1;
  const ZOOM_BASE = 1.2;

  function clampZoom(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 1;
    const rounded = Math.round(numeric * 100) / 100;
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, rounded));
  }

  function increaseZoom(value) {
    return clampZoom(clampZoom(value) + ZOOM_STEP);
  }

  function decreaseZoom(value) {
    return clampZoom(clampZoom(value) - ZOOM_STEP);
  }

  function zoomToLevel(zoom) {
    return Math.log(clampZoom(zoom)) / Math.log(ZOOM_BASE);
  }

  function levelToZoom(level) {
    return clampZoom(Math.pow(ZOOM_BASE, Number(level) || 0));
  }

  function formatZoom(zoom) {
    return `${Math.round(clampZoom(zoom) * 100)}%`;
  }

  const api = {
    MIN_LEVEL,
    MAX_LEVEL,
    LEVEL_STEP,
    clampLevel,
    increaseLevel,
    decreaseLevel,
    levelZoomFactor,
    MIN_ZOOM,
    MAX_ZOOM,
    ZOOM_STEP,
    ZOOM_BASE,
    clampZoom,
    increaseZoom,
    decreaseZoom,
    zoomToLevel,
    levelToZoom,
    formatZoom
  };
  global.SunsetZoom = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
