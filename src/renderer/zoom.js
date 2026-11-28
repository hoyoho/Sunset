(function (global) {
  'use strict';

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
