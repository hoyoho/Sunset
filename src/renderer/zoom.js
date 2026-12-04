(function (root) {
  'use strict';

  // Electron zoom level 模型：0 = 100%，每 0.5 级约 10%
  // 范围 -4..6（约 48%–299%）
  const MIN_LEVEL = -4;
  const MAX_LEVEL = 6;
  const STEP = 0.5;
  const STORAGE_KEY = 'sunset-zoom-level';

  function clampLevel(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, numeric));
  }

  function readStoredLevel() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === null) return null;
      const numeric = Number(raw);
      return Number.isFinite(numeric) ? numeric : null;
    } catch {
      return null;
    }
  }

  function currentLevel() {
    const stored = readStoredLevel();
    return clampLevel(stored === null ? 0 : stored);
  }

  function setLevel(value) {
    const level = clampLevel(value);
    try {
      localStorage.setItem(STORAGE_KEY, String(level));
    } catch {
      /* ignore */
    }
    return level;
  }

  function stepLevel(delta) {
    return setLevel(currentLevel() + Number(delta || 0) * STEP);
  }

  const api = { clampLevel, currentLevel, setLevel, stepLevel };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.SunsetZoom = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
