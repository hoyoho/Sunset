(function () {
  const THEMES = ['light', 'dark', 'eye', 'warm'];
  const THEME_STORAGE_KEY = 'sunset-theme';

  function loadTheme() {
    try {
      return localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  function applyTheme(name) {
    const theme = THEMES.includes(name) ? name : 'dark';
    document.documentElement.dataset.theme = theme;

    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }

    document.dispatchEvent(
      new CustomEvent('sunset-theme-changed', { detail: { theme } })
    );

    const menubar = document.getElementById('menubar');
    if (!menubar) return;

    for (const option of menubar.querySelectorAll('.theme-option')) {
      option.classList.toggle('checked', option.dataset.theme === theme);
    }
  }

  window.SunsetTheme = { loadTheme, applyTheme };
})();
