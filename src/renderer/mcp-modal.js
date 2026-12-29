(function () {
  const mcpModalEl = document.getElementById('mcp-modal');
  const mcpStatusEl = document.getElementById('mcp-status');
  const mcpIpEl = document.getElementById('mcp-ip');
  const mcpPortEl = document.getElementById('mcp-port');
  const mcpEnabledEl = document.getElementById('mcp-enabled');
  const mcpEnabledTextEl = document.getElementById('mcp-enabled-text');
  const mcpTokenFieldEl = document.getElementById('mcp-token-field');
  const mcpTokenEl = document.getElementById('mcp-token');
  const mcpTokenCopyEl = document.getElementById('mcp-token-copy');
  const mcpTokenRegenerateEl = document.getElementById('mcp-token-regenerate');
  const mcpErrorEl = document.getElementById('mcp-error');
  const mcpSaveEl = document.getElementById('mcp-save');
  const mcpCancelEl = document.getElementById('mcp-cancel');

  let deps = null;
  let savingMcp = false;
  let persistedToken = '';
  let persistedSettings = null;
  let currentToken = '';
  let copiedInSession = false;
  let openSeq = 0;

  function generatePreviewToken() {
    const bytes = new Uint8Array(24);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function showMcpError(message) {
    mcpErrorEl.textContent = message;
    mcpErrorEl.hidden = false;
  }

  function close() {
    openSeq += 1;
    window.SunsetDialogs.close(mcpModalEl);
    mcpErrorEl.hidden = true;
    mcpErrorEl.textContent = '';
  }

  function updateMcpEnabledText() {
    mcpEnabledTextEl.textContent = mcpEnabledEl.checked ? '已启动' : '已停止';
  }

  function isLoopbackSelection(ip) {
    return ip === '127.0.0.1' || ip === 'localhost' || ip === '::1';
  }

  function syncTokenField() {
    const ip = mcpIpEl.value.trim();
    const show = Boolean(ip) && !isLoopbackSelection(ip);
    mcpTokenFieldEl.hidden = !show;
    if (!show) return;

    if (!currentToken) {
      currentToken = persistedToken || generatePreviewToken();
    }

    mcpTokenEl.value = currentToken;
    mcpTokenEl.placeholder = '';
    mcpTokenCopyEl.disabled = !currentToken;
    mcpTokenRegenerateEl.disabled = savingMcp;
  }

  function renderStatus(status) {
    if (status.running) {
      mcpStatusEl.textContent = `运行中 · ${status.endpoint}`;
    } else if (status.enabled === false) {
      mcpStatusEl.textContent = '已停止';
    } else {
      mcpStatusEl.textContent = `未运行${status.error ? ` · ${status.error}` : ''}`;
    }
  }

  let loadingMcp = false;
  let saveSeq = 0;

  async function open() {
    const seq = ++openSeq;
    loadingMcp = true;
    mcpErrorEl.hidden = true;
    mcpErrorEl.textContent = '';
    mcpStatusEl.textContent = '正在读取服务状态…';
    mcpIpEl.replaceChildren();
    mcpPortEl.value = '';
    mcpEnabledEl.checked = false;
    mcpSaveEl.disabled = true;
    persistedToken = '';
    persistedSettings = null;
    currentToken = '';
    copiedInSession = false;
    updateMcpEnabledText();
    syncTokenField();
    window.SunsetDialogs.open(mcpModalEl);

    try {
      const status = await window.sunset.getMcpSettings();
      if (seq !== openSeq || mcpModalEl.hidden) return;
      const labels = new Map([
        ['0.0.0.0', '0.0.0.0（全部网卡）'],
        ['127.0.0.1', '127.0.0.1（本机）'],
      ]);
      const ips = [...(status.ipOptions || [])];
      if (status.ip && !ips.includes(status.ip)) {
        ips.push(status.ip);
      }

      mcpIpEl.replaceChildren();
      for (const ip of ips) {
        const option = document.createElement('option');
        option.value = ip;
        option.textContent =
          labels.get(ip) ??
          (status.ipOptions?.includes(ip) ? ip : `${ip}（当前不可用）`);
        mcpIpEl.append(option);
      }

      mcpIpEl.value = ips.includes(status.ip) ? status.ip : '127.0.0.1';
      mcpPortEl.value = String(status.port ?? '');
      // 开关表示「服务是否真的在运行」：自动启动失败（如端口冲突）时
      // 主进程会保留启用意图，但 UI 必须显示为关闭，避免假开启。
      mcpEnabledEl.checked = status.running === true;
      persistedToken = status.authToken || '';
      persistedSettings = {
        ip: mcpIpEl.value.trim(),
        port: Number(status.port ?? mcpPortEl.value),
        enabled: status.enabled !== false,
      };
      currentToken = persistedToken;
      loadingMcp = false;
      mcpSaveEl.disabled = savingMcp;
      updateMcpEnabledText();
      syncTokenField();
      renderStatus(status);
    } catch (error) {
      if (seq !== openSeq || mcpModalEl.hidden) return;
      loadingMcp = false;
      mcpSaveEl.disabled = savingMcp;
      mcpStatusEl.textContent = '读取服务状态失败';
      showMcpError(deps.errorText(error));
    }

    if (seq === openSeq && !mcpModalEl.hidden) {
      mcpIpEl.focus();
    }
  }

  async function save(options = {}) {
    if (savingMcp || loadingMcp) return;
    const seq = openSeq;
    const mySaveSeq = ++saveSeq;

    const usePersisted = options.usePersistedTarget && persistedSettings;
    const ip = usePersisted ? persistedSettings.ip : mcpIpEl.value.trim();
    const port = usePersisted ? persistedSettings.port : Number(mcpPortEl.value);
    const enabled = usePersisted
      ? persistedSettings.enabled
      : mcpEnabledEl.checked;

    if (!ip) {
      showMcpError('请选择监听 IP');
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      showMcpError('端口需为 1-65535 的整数');
      return;
    }

    const hadPersistedToken = Boolean(persistedToken);
    const isNonLoopback = !isLoopbackSelection(ip);
    const { usePersistedTarget: _omit, ...saveOptions } = options;
    if (!saveOptions.regenerateToken && isNonLoopback && !hadPersistedToken) {
      if (!currentToken) {
        currentToken = generatePreviewToken();
      }
      saveOptions.authToken = currentToken;
    }

    savingMcp = true;
    mcpSaveEl.disabled = true;
    mcpTokenRegenerateEl.disabled = true;

    try {
      const status = await window.sunset.saveMcpSettings(
        ip,
        port,
        enabled,
        saveOptions
      );
      if (seq !== openSeq || mcpModalEl.hidden) return;
      persistedToken = status.authToken || '';
      persistedSettings = {
        ip: status.ip || ip,
        port: Number(status.port ?? port),
        enabled: status.enabled !== false,
      };
      currentToken = persistedToken;
      syncTokenField();

      if (status.error) {
        // 启动失败时同步开关到真实状态，避免错误提示下方仍显示「已启动」。
        mcpEnabledEl.checked = status.running === true;
        updateMcpEnabledText();
        mcpStatusEl.textContent = `未运行 · ${status.error}`;
        showMcpError(status.error);
        return;
      }

      if (saveOptions.regenerateToken) {
        copiedInSession = false;
        mcpErrorEl.hidden = true;
        renderStatus(status);
        deps.showToast('已重置 MCP 访问令牌');
        return;
      }

      if (isNonLoopback && !hadPersistedToken && persistedToken && !copiedInSession) {
        mcpErrorEl.hidden = true;
        renderStatus(status);
        mcpTokenEl.focus();
        mcpTokenEl.select();
        deps.showToast(
          status.running
            ? 'MCP 服务已启动，可直接复制访问令牌'
            : 'MCP 配置已保存，可直接复制访问令牌'
        );
        return;
      }

      close();
      deps.showToast(
        status.running
          ? `MCP 服务已启动：${status.endpoint}`
          : 'MCP 服务已停止'
      );
    } catch (error) {
      if (seq !== openSeq || mcpModalEl.hidden) return;
      showMcpError(deps.errorText(error));
    } finally {
      if (mySaveSeq === saveSeq) {
        savingMcp = false;
      }
      if (!mcpModalEl.hidden && !loadingMcp) {
        mcpSaveEl.disabled = savingMcp;
        syncTokenField();
      }
    }
  }

  async function copyToken() {
    if (!currentToken) return;
    try {
      await window.sunset.copyText(currentToken);
      copiedInSession = true;
      deps.showToast('已复制 MCP 访问令牌');
    } catch (error) {
      showMcpError(deps.errorText(error));
    }
  }

  function handleRegenerateClick() {
    if (savingMcp) return;
    if (!persistedToken) {
      copiedInSession = false;
      currentToken = generatePreviewToken();
      syncTokenField();
      deps.showToast('已刷新待保存的 MCP 访问令牌');
      return;
    }
    save({ regenerateToken: true, usePersistedTarget: true });
  }

  function bindEvents() {
    mcpCancelEl.addEventListener('click', close);
    mcpSaveEl.addEventListener('click', () => save());
    mcpEnabledEl.addEventListener('change', updateMcpEnabledText);
    mcpIpEl.addEventListener('change', syncTokenField);
    mcpTokenCopyEl.addEventListener('click', copyToken);
    mcpTokenRegenerateEl.addEventListener('click', handleRegenerateClick);
    mcpPortEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save();
      }
    });
    mcpModalEl.addEventListener('pointerdown', (event) => {
      if (event.target === mcpModalEl) close();
    });
  }

  function init(options) {
    deps = options;
    bindEvents();
  }

  window.SunsetMcpModal = {
    init,
    open,
    close,
    getElement: () => mcpModalEl,
  };
})();
