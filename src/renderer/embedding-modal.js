(function () {
  const modalEl = document.getElementById('embedding-modal');
  const statusEl = document.getElementById('embedding-status');
  const enabledEl = document.getElementById('embedding-enabled');
  const enabledTextEl = document.getElementById('embedding-enabled-text');
  const endpointEl = document.getElementById('embedding-endpoint');
  const modelEl = document.getElementById('embedding-model');
  const apiKeyEl = document.getElementById('embedding-apikey');
  const timeoutEl = document.getElementById('embedding-timeout');
  const errorEl = document.getElementById('embedding-error');
  const testBtnEl = document.getElementById('embedding-test');
  const cancelBtnEl = document.getElementById('embedding-cancel');
  const saveBtnEl = document.getElementById('embedding-save');

  let deps = null;
  let busy = false;
  let hasWorkspace = false;
  let openSeq = 0;

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.hidden = true;
    errorEl.textContent = '';
  }

  function close() {
    openSeq += 1;
    busy = false;
    window.SunsetDialogs.close(modalEl);
    clearError();
  }

  function updateEnabledText() {
    enabledTextEl.textContent = enabledEl.checked
      ? '已启用（稠密向量 + local-hybrid 融合）'
      : '已关闭（使用内置 local-hybrid 语义检索）';
  }

  function renderStatus(settings) {
    if (!settings.hasWorkspace) {
      statusEl.textContent = '请先打开工程目录再保存 Embedding 配置';
      return;
    }
    if (settings.enabled) {
      statusEl.textContent = `已启用 · ${settings.model}${settings.source === 'env' ? '（来自环境变量）' : ''}`;
    } else {
      statusEl.textContent = '当前模式：内置 local-hybrid（零外部依赖）';
    }
  }

  function readFormValues() {
    return {
      enabled: enabledEl.checked,
      endpoint: endpointEl.value.trim(),
      model: modelEl.value.trim(),
      apiKey: apiKeyEl.value,
      timeoutMs: Number(timeoutEl.value || 4000),
    };
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    saveBtnEl.disabled = nextBusy || !hasWorkspace;
    testBtnEl.disabled = nextBusy;
  }

  async function open() {
    const seq = ++openSeq;
    busy = false;
    testBtnEl.disabled = true;
    clearError();
    hasWorkspace = false;
    statusEl.textContent = '正在读取 Embedding 设置…';
    enabledEl.checked = false;
    endpointEl.value = '';
    modelEl.value = '';
    apiKeyEl.value = '';
    apiKeyEl.placeholder = '本机 Ollama / llama-server 留空即可';
    timeoutEl.value = '4000';
    saveBtnEl.disabled = true;
    updateEnabledText();
    window.SunsetDialogs.open(modalEl);

    try {
      const settings = await window.sunset.getEmbeddingSettings();
      if (seq !== openSeq || modalEl.hidden) return;
      hasWorkspace = Boolean(settings.hasWorkspace);
      enabledEl.checked = settings.enabled === true;
      endpointEl.value = settings.endpoint || 'http://127.0.0.1:11434/v1/embeddings';
      modelEl.value = settings.model || 'bge-m3';
      apiKeyEl.value = '';
      apiKeyEl.placeholder = settings.hasApiKey
        ? '已配置密钥（留空则保持不变）'
        : '本机 Ollama / llama-server 留空即可';
      timeoutEl.value = String(settings.timeoutMs || 4000);
      updateEnabledText();
      renderStatus(settings);
      saveBtnEl.disabled = busy || !hasWorkspace;
      testBtnEl.disabled = busy;
    } catch (error) {
      if (seq !== openSeq || modalEl.hidden) return;
      statusEl.textContent = '读取设置失败';
      testBtnEl.disabled = busy;
      showError(deps.errorText(error));
    }

    if (seq === openSeq && !modalEl.hidden) {
      endpointEl.focus();
    }
  }

  async function testConnection() {
    if (busy) return;
    const seq = openSeq;
    clearError();
    const form = readFormValues();
    setBusy(true);
    statusEl.textContent = '正在测试 Embedding 接口连接…';
    try {
      const res = await window.sunset.testEmbeddingSettings(form);
      if (seq !== openSeq || modalEl.hidden) return;
      statusEl.textContent = `连接成功 · ${res.model} · 维度 ${res.dims} · ${res.latencyMs}ms`;
      deps.showToast(`Embedding 连接成功（维度 ${res.dims}，${res.latencyMs}ms）`);
    } catch (error) {
      if (seq !== openSeq || modalEl.hidden) return;
      statusEl.textContent = '连接测试失败';
      showError(deps.errorText(error));
    } finally {
      if (seq === openSeq) setBusy(false);
    }
  }

  async function save() {
    if (busy || !hasWorkspace) return;
    const seq = openSeq;
    clearError();
    const form = readFormValues();
    if (form.enabled) {
      if (!form.endpoint || !/^https?:\/\//i.test(form.endpoint)) {
        showError('接口地址需以 http:// 或 https:// 开头');
        return;
      }
      if (!form.model) {
        showError('启用时模型名称不能为空');
        return;
      }
    }
    if (!Number.isFinite(form.timeoutMs) || form.timeoutMs < 500 || form.timeoutMs > 30000) {
      showError('超时时间需为 500-30000 之间的数字');
      return;
    }

    setBusy(true);
    try {
      const saved = await window.sunset.saveEmbeddingSettings(form);
      if (seq !== openSeq || modalEl.hidden) return;
      close();
      deps.showToast(
        saved.enabled
          ? `Embedding 已启用：${saved.model}`
          : '已切换回内置 local-hybrid 语义检索'
      );
    } catch (error) {
      if (seq !== openSeq || modalEl.hidden) return;
      showError(deps.errorText(error));
    } finally {
      if (seq === openSeq) setBusy(false);
    }
  }

  function bindEvents() {
    cancelBtnEl.addEventListener('click', close);
    saveBtnEl.addEventListener('click', save);
    testBtnEl.addEventListener('click', testConnection);
    enabledEl.addEventListener('change', updateEnabledText);
    for (const input of [endpointEl, modelEl, apiKeyEl, timeoutEl]) {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          save();
        }
      });
    }
    modalEl.addEventListener('pointerdown', (event) => {
      if (event.target === modalEl) close();
    });
  }

  function init(options) {
    deps = options;
    bindEvents();
  }

  window.SunsetEmbeddingModal = {
    init,
    open,
    close,
    getElement: () => modalEl,
  };
})();
