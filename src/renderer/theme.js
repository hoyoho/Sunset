(function (global) {
  'use strict';

  const THEMES = ['light', 'dark', 'eye', 'warm'];

  const THEME_LABELS = {
    light: '日光白',
    dark: '极夜黑',
    eye: '青草绿',
    warm: '秋叶黄'
  };

  function normalizeTheme(value) {
    return THEMES.includes(value) ? value : 'dark';
  }

  function applyTheme(root, theme) {
    if (!root || !root.dataset) return;
    root.dataset.theme = normalizeTheme(theme);
  }

  const api = { THEMES, THEME_LABELS, normalizeTheme, applyTheme };
  global.SunsetTheme = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
