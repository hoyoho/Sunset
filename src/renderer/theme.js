(function () {
  'use strict';

  const THEME_STORAGE_KEY = 'sunset-theme';
  const THEMES = ['light', 'dark', 'eye', 'warm'];
  const DEFAULT_THEME = 'dark';

  function loadTheme() {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      return THEMES.includes(saved) ? saved : null;
    } catch {
      return null;
    }
  }

  function syncMenuChecks(theme) {
    document.querySelectorAll('#menubar .theme-option').forEach((option) => {
      option.classList.toggle('checked', option.dataset.theme === theme);
    });
  }

  function applyTheme(name) {
    const theme = THEMES.includes(name) ? name : DEFAULT_THEME;
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      /* ignore */
    }
    document.dispatchEvent(new CustomEvent('sunset-theme-changed', { detail: { theme } }));
    syncMenuChecks(theme);
    return theme;
  }

  window.SunsetTheme = { loadTheme, applyTheme };
})();
