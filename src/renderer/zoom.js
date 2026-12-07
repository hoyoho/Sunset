(function (root) {
  'use strict';

  // Electron 的 zoomLevel 以 1.2 为底：level 0 = 100%，每 0.5 级约 10%
  const STEP = 0.5;
  const MIN_LEVEL = -4; // ≈ 48%
  const MAX_LEVEL = 6; // ≈ 299%
  const STORAGE_KEY = 'sunset-zoom-level';

  function clampLevel(value) {
    const level = Number(value);
    if (!Number.isFinite(level)) return 0;
    return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, level));
  }

  function readStoredLevel() {
    if (typeof localStorage === 'undefined') return null;
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }

  function currentLevel() {
    return clampLevel(readStoredLevel());
  }

  function setLevel(value) {
    const level = clampLevel(value);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(STORAGE_KEY, String(level));
      } catch {
        // ignore storage errors
      }
    }
    return level;
  }

  // delta 为正放大、为负缩小；返回夹紧后的新 level
  function stepLevel(delta) {
    return setLevel(currentLevel() + (Number(delta) || 0) * STEP);
  }

  const api = {
    clampLevel,
    currentLevel,
    setLevel,
    stepLevel,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.SunsetZoom = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
