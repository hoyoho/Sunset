const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  session,
  shell,
  webContents,
} = require('electron');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const fs = require('node:fs/promises');
const fsNative = require('node:fs');
const { createMcpService } = require('./mcp');
const { createDocumentService } = require('./document-service');
const {
  assertNotMetaPath,
  assertRealPathWithinRoot,
  isMetaPath,
  isOutsideRoot,
  pathKey: rootKey,
  samePath,
} = require('./storage/paths');
const database = require('./database');
const {
  closeDatabase,
  closeAllDatabases,
  setAllowedRootCheck,
  setEmbeddingSettings,
} = database;
const {
  resolveEmbeddingConfig,
  validateEmbeddingEndpoint,
  testEmbeddingConnection,
} = require('./memory-semantic');
const { DELETE_CONFIRM_TIMEOUT_MS } = require('./constants');
const { cleanupTempFiles, writeFileAtomic } = require('./storage/atomic');
const { cleanupTrash } = require('./storage/delete-protection');
const { enqueueWrite, waitForInflightWrites } = require('./storage/write-queue');
const { createWorkspaceCleanup } = require('./workspace-cleanup');
const { createWorkspaceWatcher } = require('./workspace-watcher');
const logger = require('./logger');

let recentRoots = [];
let viewContextPath = null;
let viewContextWrite = Promise.resolve();
let cleanupDone = false;
let cleanupInProgress = false;

const ALLOWED_OPEN_EXTENSIONS =
  /\.(md|jsonl|txt|log|csv|tsv|json|yaml|yml|png|jpe?g|webp|gif|bmp|pdf|drawio|excalidraw|puml|plantuml)$/i;
const BLOCKED_DIR_PATTERN =
  /(?:\.(?:app|pkg|mpkg|workflow|action|scptd|bundle|framework|kext|prefpane|plugin|qlgenerator|saver|wdgt|xpc)|\.\{[0-9a-f-]{36}\})$/i;

async function isDirectory(dir) {
  const stat = await fs.stat(dir).catch(() => null);
  return stat?.isDirectory() === true;
}

async function getLaunchDirectory(argv = process.argv, cwd = process.cwd()) {
  const prefix = '--directory=';
  const dir = argv.find(item => item.startsWith(prefix))?.slice(prefix.length);
  if (!dir?.trim()) return null;
  const resolved = path.resolve(cwd, dir);
  if (await isDirectory(resolved)) return resolved;
  logger.warn('startup', '已忽略不可用的启动目录', { dir: resolved });
  return null;
}

function normalizeViewContext(data) {
  if (!data || typeof data.rootDir !== 'string' || !data.rootDir) return null;

  const pick = (value) =>
    typeof value === 'string' && value.length > 0 ? value : null;

  return {
    rootDir: data.rootDir,
    folderPath: pick(data.folderPath),
    filePath: pick(data.filePath),
    fileName: pick(data.fileName),
    version: pick(data.version),
  };
}

async function loadViewContext(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const saved = JSON.parse(raw);
    const recent = Array.isArray(saved?.recentRoots) ? saved.recentRoots : [];
    recentRoots = [...new Set([saved?.rootDir, ...recent])]
      .filter((dir) => typeof dir === 'string' && path.isAbsolute(dir)).slice(0, 5);
    const context = normalizeViewContext(saved);
    if (!context || !(await isDirectory(context.rootDir))) return null;
    return context;
  } catch {
    return null;
  }
}

const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'app-icon.png');
const RENDERER_DIR = path.resolve(__dirname, '..', 'renderer');
const ASSETS_DIR = path.resolve(__dirname, '..', '..', 'assets');
const OUTLINE_SCRIPT_PATH = path.resolve(__dirname, 'outline.js');
const RENDERER_INDEX_PATH = path.join(RENDERER_DIR, 'index.html');
const RENDERER_INDEX_URL = pathToFileURL(RENDERER_INDEX_PATH).href;

function isAllowedFileSubresource(filePath, allowedRoots) {
  const resolved = path.resolve(filePath);
  if (
    samePath(resolved, OUTLINE_SCRIPT_PATH) ||
    !isOutsideRoot(path.relative(RENDERER_DIR, resolved)) ||
    !isOutsideRoot(path.relative(ASSETS_DIR, resolved))
  ) {
    return true;
  }
  for (const root of allowedRoots) {
    if (!root) continue;
    const resolvedRoot = path.resolve(root);
    const rel = path.relative(resolvedRoot, resolved);
    if (isOutsideRoot(rel)) continue;
    if (isMetaPath(resolvedRoot, resolved)) continue;
    try {
      // 先逐段 lstat 检查，拒绝工作区内任何符号链接/联接与 Windows NTFS 数据流（:），避免穿透 .sunset 或触发 SMB 建连
      const segments = rel.split(path.sep).filter(Boolean);
      if (process.platform === 'win32' && segments.some((seg) => seg.includes(':'))) {
        continue;
      }
      let cursor = resolvedRoot;
      let hasSymlink = false;
      for (const seg of segments) {
        cursor = path.join(cursor, seg);
        const stat = fsNative.lstatSync(cursor);
        if (stat.isSymbolicLink()) {
          hasSymlink = true;
          break;
        }
      }
      if (hasSymlink) continue;

      const realRoot = fsNative.realpathSync(resolvedRoot);
      const realTarget = fsNative.realpathSync(resolved);
      if (isOutsideRoot(path.relative(realRoot, realTarget))) continue;
      if (isMetaPath(realRoot, realTarget)) continue;
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function installFileRequestGuard() {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (!/^file:/i.test(String(details.url || ''))) {
      callback({});
      return;
    }
    try {
      const parsed = new URL(details.url);
      // 拦截所有带主机的 UNC/SMB file://host/... 请求（防止 Windows NTLMv2 哈希外泄）
      if (parsed.hostname) {
        callback({ cancel: true });
        return;
      }
      const targetPath = fileURLToPath(parsed);
      const wc =
        typeof details.webContentsId === 'number' && details.webContentsId >= 0
          ? webContents.fromId(details.webContentsId)
          : null;
      const win = wc ? BrowserWindow.fromWebContents(wc) : null;
      const st = win ? workspaces.get(win) : null;
      const allowedRoots = [st?.context?.rootDir, st?.openingRootDir].filter(Boolean);
      callback({ cancel: !isAllowedFileSubresource(targetPath, allowedRoots) });
    } catch {
      callback({ cancel: true });
    }
  });
}

const confirmedCloses = new WeakSet();

// 窗口只共享最近工程、启动恢复记录和工程占用信息。
const workspaces = new Map();
const closingWorkspaces = new Map();
let lastContext = null;

function focusWindow(win) {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function ownerOf(dir) {
  const key = rootKey(dir);
  for (const [win, state] of workspaces) {
    if (state.context?.rootDir && rootKey(state.context.rootDir) === key) return win;
    if (state.openingRoot === key) return win;
  }
  return null;
}

setAllowedRootCheck((dir) => Boolean(ownerOf(dir)));

function saveViewContext(context) {
  // 关闭工程或窗口时，优先恢复仍在工作的窗口。空白新窗口不会抹掉打开记录。
  lastContext = context || [...workspaces.values()].find(item => item.context)?.context || null;
  const root = lastContext?.rootDir;
  if (root && recentRoots[0] !== root) {
    recentRoots = [root, ...recentRoots.filter(dir => rootKey(dir) !== rootKey(root))].slice(0, 5);
  }
  const data = JSON.stringify({ ...lastContext, recentRoots }, null, 2);
  viewContextWrite = viewContextWrite
    .then(() => writeFileAtomic(viewContextPath, data))
    .catch(error => logger.warn('view-context', '写入视图上下文失败', { error }));
}

async function stopService(service, root) {
  try {
    await service.stop();
  } catch (error) {
    logger.warn('mcp', '停止 MCP 服务失败', { root, error });
  }
}

function releaseWorkspace(root, service) {
  const key = root ? rootKey(root) : service;
  const previous = closingWorkspaces.get(key);
  const stopPromise = service ? stopService(service, root) : Promise.resolve();
  const entry = { port: service ? (service.port ?? previous?.port) : null };
  // stop() 立即排入该窗口的服务队列。相同工程连续开关时，保留之前的释放依赖。
  entry.done = Promise.all([previous?.done, stopPromise])
    .then(async () => {
      entry.port = null;
      if (!root) return;
      await waitForInflightWrites(root);
      return enqueueWrite(root, () => {
        if (!ownerOf(root)) closeDatabase(root);
      });
    })
    .catch(error => logger.warn('workspace', '关闭工程数据库失败', { root, error }))
    .finally(() => {
      if (closingWorkspaces.get(key) === entry) closingWorkspaces.delete(key);
    });
  closingWorkspaces.set(key, entry);
}

function createWindow(initialContext = null, launchDirectory = null) {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 520,
    backgroundColor: '#181818',
    frame: false,
    icon: APP_ICON,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  win.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false);
    }
  );

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(String(url || ''))) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    const base = String(url || '').split('#')[0];
    if (base === RENDERER_INDEX_URL) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(String(url || ''))) {
      shell.openExternal(url).catch(() => {});
    }
  });

  win.on('maximize', () => {
    win.webContents.send('window:maximized', true);
  });
  win.on('unmaximize', () => {
    win.webContents.send('window:maximized', false);
  });

  // 关窗的最终决定权在渲染进程：只有它知道源码编辑区有没有未保存的改动。
  // 这里拦住 OS 发起的关闭（Alt+F4、任务栏），交给渲染进程走确认流程；
  // 渲染进程确认后会再发一次 window:close，此时该窗口已在 confirmedCloses 里。
  win.on('close', (event) => {
    if (confirmedCloses.has(win) || win.webContents.isDestroyed()) return;
    const st = workspaces.get(win);
    if (!st || !st.rendererReady) return;
    event.preventDefault();
    win.webContents.send('window:close-requested');
  });

  attachWorkspace(win, initialContext, launchDirectory);
  win.loadFile(RENDERER_INDEX_PATH);
  return win;
}

function attachWorkspace(win, initialContext, launchDirectory) {
  // 每个窗口有独立的 IPC 处理器，目录权限和服务只属于该窗口。
  const ipc = win.webContents.ipc;
  const state = {
    context: initialContext,
    openingRoot: launchDirectory ? rootKey(launchDirectory) : null,
    openingRootDir: launchDirectory ? path.resolve(launchDirectory) : null,
    launchDirectoryConsumed: false,
    rendererReady: false,
  };
  workspaces.set(win, state);

  function assertTrustedRoot(rootDir) {
    const candidate =
      typeof rootDir === 'string' && rootDir.trim()
        ? rootDir
        : state.context?.rootDir;
    if (typeof candidate !== 'string' || !candidate.trim()) {
      throw new Error('工作区未打开');
    }
    const resolved = path.resolve(candidate);
    if (ownerOf(resolved) !== win) {
      throw new Error('未授权的工作区路径');
    }
    return resolved;
  }

  const pendingDeleteConfirms = new Map();
  let deleteConfirmSeq = 0;

  function cancelAllPendingDeleteConfirms() {
    for (const [id, pending] of pendingDeleteConfirms.entries()) {
      clearTimeout(pending.timer);
      pendingDeleteConfirms.delete(id);
      try {
        pending.resolve(false);
      } catch {
        // ignore
      }
    }
  }
  state.cancelAllPendingDeleteConfirms = cancelAllPendingDeleteConfirms;

  function releaseOpeningRoot() {
    const prevDir = state.openingRootDir;
    state.openingRoot = null;
    state.openingRootDir = null;
    if (prevDir && !ownerOf(prevDir)) {
      enqueueWrite(prevDir, () => {
        if (!ownerOf(prevDir)) closeDatabase(prevDir);
      }).catch(() => {});
    }
  }

  const workspaceCleanup = createWorkspaceCleanup({
    cleanupTempFiles,
    cleanupTrash,
    enqueueWrite,
    isActiveRoot: (dir) =>
      Boolean(
        state.context?.rootDir &&
          rootKey(state.context.rootDir) === rootKey(dir)
      ),
  });

  function prepareDirectory(dir) {
    if (win.isDestroyed()) return null;
    const owner = ownerOf(dir);
    if (owner && owner !== win) {
      focusWindow(owner);
      return null;
    }
    const nextKey = rootKey(dir);
    if (state.openingRoot && state.openingRoot !== nextKey) {
      releaseOpeningRoot();
    }
    state.openingRoot = nextKey;
    state.openingRootDir = path.resolve(dir);
    return dir;
  }

  function onChange(payload) {
    if (!win.isDestroyed()) win.webContents.send('app:workspace-changed', payload);
  }

  const watcher = createWorkspaceWatcher(onChange);
  workspaceCleanup.mark(initialContext?.rootDir);
  watcher.start(initialContext?.rootDir);

  // 渲染进程崩了或加载失败就别再等它确认，否则窗口永远关不掉
  win.webContents.on('render-process-gone', () => {
    confirmedCloses.add(win);
    cancelAllPendingDeleteConfirms();
  });

  win.webContents.on('did-fail-load', () => {
    confirmedCloses.add(win);
    cancelAllPendingDeleteConfirms();
  });

  win.webContents.on('did-start-navigation', (_event, _url, isInPlace) => {
    if (!isInPlace) {
      if (state.rendererReady) {
        releaseOpeningRoot();
      }
      state.rendererReady = false;
      cancelAllPendingDeleteConfirms();
    }
  });

  function requestDeleteConfirmation(request = {}) {
    return new Promise((resolve) => {
      if (
        win.isDestroyed() ||
        win.webContents.isDestroyed() ||
        !state.rendererReady
      ) {
        resolve(false);
        return;
      }

      focusWindow(win);

      const id = ++deleteConfirmSeq;
      const timer = setTimeout(() => {
        pendingDeleteConfirms.delete(id);
        resolve(false);
      }, DELETE_CONFIRM_TIMEOUT_MS);

      pendingDeleteConfirms.set(id, { resolve, timer });
      win.webContents.send('app:confirm-delete', {
        ...request,
        id,
      });
    });
  }

  ipc.on('app:confirm-delete-response', (_event, message) => {
    if (!message || typeof message.id !== 'number') return;
    const pending = pendingDeleteConfirms.get(message.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    pendingDeleteConfirms.delete(message.id);
    pending.resolve(Boolean(message.confirmed));
  });

  const documents = createDocumentService(() => state.context?.rootDir, {
    onChange,
    confirmDelete: requestDeleteConfirmation,
  });
  const mcpService = createMcpService({
    workspace: documents.workspace,
    isWorkspaceActive: root => !win.isDestroyed() && state.context?.rootDir &&
      root && rootKey(root) === rootKey(state.context.rootDir),
    isSiblingPort: port =>
      [...workspaces.values()].some(other => other !== state && other.mcpService?.port === port) ||
      [...closingWorkspaces.values()].some(entry => entry.port === port),
  });
  state.mcpService = mcpService;
  let mcpReady = Promise.resolve();
  let pendingNotice = null;

  function switchService(root) {
    const key = root && rootKey(root);
    const previous = closingWorkspaces.get(key);
    pendingNotice = null;
    const switching = mcpService.switchWorkspace(root, previous?.done)
      .catch(error => {
        logger.warn('mcp', '切换工作区时更新 MCP 服务失败', { error, rootDir: root });
        return { error: error.message };
      })
      .then(status => {
        if (switching !== mcpReady || !key || !status || win.isDestroyed()) return;
        if (!status.portAssigned && !status.error) return;
        pendingNotice = { kind: 'mcp', endpoint: status.endpoint, error: status.error };
        sendServiceNotice();
      });
    mcpReady = switching;
  }

  function sendServiceNotice() {
    // 启动恢复时服务可能先于页面加载完成，等页面上报工程后再通知。
    if (!state.rendererReady || !pendingNotice || !state.context) return;
    onChange({ ...pendingNotice, rootDir: state.context.rootDir });
    pendingNotice = null;
  }

  if (initialContext) switchService(initialContext.rootDir);

  win.on('closed', () => {
    const danglingOpening = state.openingRootDir;
    workspaces.delete(win);
    watcher.stop();
    cancelAllPendingDeleteConfirms();
    releaseWorkspace(state.context?.rootDir, mcpService);
    if (danglingOpening && !ownerOf(danglingOpening)) {
      enqueueWrite(danglingOpening, () => {
        if (!ownerOf(danglingOpening)) closeDatabase(danglingOpening);
      }).catch(() => {});
    }
    if (state.context && lastContext === state.context && [...workspaces.values()].some(item => item.context)) {
      saveViewContext(null);
    }
  });

  ipc.handle('app:last-view-context', () => state.context);
  ipc.handle('app:recent-directories', () => recentRoots);
  ipc.handle('app:open-recent', async (_event, dir) => {
    if (!recentRoots.includes(dir)) throw new Error('请通过「打开工程」重新选择目录');
    if (!(await isDirectory(dir))) throw new Error('工程目录不可用，请检查路径或重新选择');
    return prepareDirectory(dir);
  });

  ipc.on('app:cancel-open-directory', () => {
    releaseOpeningRoot();
  });

  ipc.on('app:update-view-context', (_event, context) => {
    const prevRoot = state.context?.rootDir;
    const normalized = normalizeViewContext(context);
    const nextRoot = normalized?.rootDir;
    if (nextRoot && ownerOf(nextRoot) !== win) return;

    const changed = (prevRoot && rootKey(prevRoot)) !== (nextRoot && rootKey(nextRoot));
    const reopening = nextRoot && state.openingRoot === rootKey(nextRoot);
    if (!nextRoot) {
      releaseOpeningRoot();
    } else if (state.openingRoot && rootKey(nextRoot) === state.openingRoot) {
      state.openingRoot = null;
      state.openingRootDir = null;
    }
    state.context = normalized;
    state.rendererReady = true;
    if (changed || reopening) {
      if (changed && prevRoot) {
        cancelAllPendingDeleteConfirms();
        releaseWorkspace(prevRoot, mcpService);
      }
      switchService(nextRoot);
    }
    sendServiceNotice();
    watcher.start(nextRoot);
    workspaceCleanup.schedule(nextRoot);
    saveViewContext(normalized);
  });

  ipc.handle('mcp:get-settings', async () => {
    await mcpReady;
    return mcpService.getStatus();
  });
  ipc.handle('mcp:save-settings', (_event, ip, port, enabled, options) =>
    mcpService.updateSettings(ip, port, enabled, options)
  );

  ipc.handle('embedding:get-settings', async () => {
    const rootDir = state.context?.rootDir || null;
    const config = await resolveEmbeddingConfig(rootDir, database);
    return {
      hasWorkspace: Boolean(rootDir),
      enabled: config.enabled === true,
      endpoint: config.endpoint || 'http://127.0.0.1:11434/v1/embeddings',
      model: config.model || 'bge-m3',
      apiKey: '',
      hasApiKey: Boolean(config.apiKey),
      timeoutMs: config.timeoutMs || 4000,
      provider: config.provider,
      source: config.source,
    };
  });

  ipc.handle('embedding:save-settings', async (_event, rawSettings) => {
    const settings = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
    const rootDir = state.context?.rootDir;
    if (!rootDir) {
      throw new Error('请先打开工程目录，Embedding 设置会保存在当前工程的 .sunset/sunset.db 中');
    }
    assertTrustedRoot(rootDir);
    const endpoint = String(settings.endpoint ?? '').trim();
    const model = String(settings.model ?? '').trim();
    const enabled = settings.enabled === true;
    const timeoutMs = Number(settings.timeoutMs ?? 4000);
    if (enabled) {
      if (!endpoint) {
        throw new Error('接口地址需以 http:// 或 https:// 开头');
      }
      validateEmbeddingEndpoint(endpoint);
      if (!model) {
        throw new Error('启用时模型名称不能为空');
      }
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 30000) {
      throw new Error('超时时间需在 500 到 30000 毫秒之间');
    }
    const saved = await enqueueWrite(rootDir, async () => {
      let apiKey = String(settings.apiKey ?? '');
      if (!apiKey && !settings.clearApiKey) {
        const existing = await database.getEmbeddingSettings(rootDir);
        if (existing?.apiKey && existing.endpoint === endpoint) {
          apiKey = existing.apiKey;
        }
      }
      return setEmbeddingSettings(rootDir, {
        enabled,
        endpoint,
        model,
        apiKey,
        timeoutMs,
      });
    });
    return {
      hasWorkspace: true,
      enabled: saved.enabled,
      endpoint: saved.endpoint,
      model: saved.model,
      apiKey: '',
      hasApiKey: Boolean(saved.apiKey),
      timeoutMs: saved.timeoutMs,
      provider: saved.enabled ? `embedding:${saved.model}` : 'local-hybrid',
      source: 'database',
    };
  });

  ipc.handle('embedding:test', async (_event, settings = {}) => {
    const testSettings = { ...(settings || {}) };
    if (!testSettings.apiKey && state.context?.rootDir) {
      const config = await resolveEmbeddingConfig(state.context.rootDir, database);
      if (config?.apiKey && config.endpoint === String(testSettings.endpoint ?? '').trim()) {
        testSettings.apiKey = config.apiKey;
      }
    }
    return testEmbeddingConnection(testSettings);
  });

  ipc.handle('dialog:open-directory', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: '打开目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return prepareDirectory(result.filePaths[0]);
  });

  ipc.handle('dialog:init-directory', async (_event, folderNames, sample) => {
    const result = await dialog.showOpenDialog(win, {
      title: sample ? '选择示例工程的存放位置（将在此创建新目录）' : '选择要初始化的工程目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    let dir = result.filePaths[0];
    try {
      if (sample) dir = await fs.mkdtemp(path.join(dir, 'Sunset-示例-'));
      if (!prepareDirectory(dir)) return null;
      const initialized = await documents.initializeFolders(dir, sample ? documents.getInitialFolders() : folderNames);
      if (!sample) return initialized;
      const example = await documents.createMarkdown(dir, path.join(dir, '04_架构设计'), '支付网关设计');
      await documents.writeMarkdown(dir, example.filePath, [
        '# 支付网关设计', '', '## 接口约束', '',
        '请求超时为 3000ms。失败时记录请求编号，便于追踪问题。', '',
        '## 体验一次评审', '',
        '1. 修改上方的超时值，按 Ctrl+S 保存。',
        '2. 点击「提交评审」，在正文上右键添加评论。',
        '3. 点击「迭代新版本」，修改正文并保存，再点「对比」查看差异。', '',
      ].join('\n'), '');
      return { ...initialized, examplePath: example.folderPath };
    } catch (error) {
      state.openingRoot = null;
      state.openingRootDir = null;
      if (dir && !ownerOf(dir)) {
        closeDatabase(dir);
      }
      return {
        dir,
        created: [],
        existed: [],
        error: error.message,
      };
    }
  });

  ipc.handle('fs:initialize-folders', (_event, rootDir, folders) =>
    documents.initializeFolders(assertTrustedRoot(rootDir), folders)
  );

  ipc.handle('fs:list-folders', (_event, rootDir) =>
    documents.listFolders(assertTrustedRoot(rootDir))
  );

  ipc.handle('fs:scan-folder', (_event, rootDir, folderPath) =>
    documents.scanFolder(assertTrustedRoot(rootDir), folderPath)
  );

  ipc.handle('fs:read-markdown', (_event, rootDir, filePath) =>
    documents.readMarkdown(assertTrustedRoot(rootDir), filePath)
  );

  ipc.handle('fs:read-log-window', (_event, rootDir, filePath, options) =>
    documents.readLogWindow(assertTrustedRoot(rootDir), filePath, options)
  );

  ipc.handle('fs:read-log-line', (_event, rootDir, filePath, lineNumber, options) =>
    documents.readLogLine(assertTrustedRoot(rootDir), filePath, lineNumber, options)
  );

  ipc.handle('fs:search-log-file', (event, rootDir, filePath, options) => {
    const opts = options && typeof options === 'object' ? { ...options } : {};
    if (event?.sender?.id !== undefined) {
      opts.scopeId = String(event.sender.id);
    }
    return documents.searchLogFile(assertTrustedRoot(rootDir), filePath, opts);
  });

  ipc.handle('fs:diff-markdown', (_event, rootDir, fromFilePath, toFilePath) =>
    documents.diffMarkdown(assertTrustedRoot(rootDir), fromFilePath, toFilePath)
  );

  ipc.handle('fs:create-markdown', (_event, rootDir, folderPath, baseName) =>
    documents.createMarkdown(assertTrustedRoot(rootDir), folderPath, baseName)
  );

  ipc.handle('fs:create-directory', (_event, rootDir, folderPath, name) =>
    documents.createDirectory(assertTrustedRoot(rootDir), folderPath, name)
  );

  ipc.handle('shell:open-path', async (_event, rootDir, target) => {
    const root = assertTrustedRoot(rootDir);
    if (typeof target !== 'string' || !target.trim()) {
      throw new Error('路径无效');
    }

    const resolved = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(root, target);
    if (isOutsideRoot(path.relative(root, resolved))) {
      throw new Error('只能打开工程目录内的路径');
    }
    assertNotMetaPath(root, resolved);
    try {
      await fs.lstat(resolved);
    } catch {
      throw new Error('路径不存在');
    }

    const real = await fs.realpath(resolved);
    await assertRealPathWithinRoot(root, real);
    const stat = await fs.lstat(real);
    const isSafeDir = stat.isDirectory() && !BLOCKED_DIR_PATTERN.test(real);
    const isSafeFile = stat.isFile() && ALLOWED_OPEN_EXTENSIONS.test(real);
    if (!isSafeDir && !isSafeFile) {
      shell.showItemInFolder(real);
      return '';
    }
    return shell.openPath(real);
  });

  ipc.handle('fs:iterate-folder', (_event, rootDir, folderPath) =>
    documents.iterateFolder(assertTrustedRoot(rootDir), folderPath)
  );

  ipc.handle('fs:save-comments', (_event, rootDir, filePath, comments) =>
    documents.saveComments(assertTrustedRoot(rootDir), filePath, comments)
  );

  ipc.handle('fs:write-markdown', (_event, rootDir, filePath, content, baseContent, exact) => {
    if (typeof baseContent !== 'string') throw new Error('缺少编辑前的文档内容，请重新打开文档');
    return documents.writeMarkdown(assertTrustedRoot(rootDir), filePath, content, baseContent, exact === true);
  });

  ipc.handle('fs:save-asset', (_event, rootDir, filePath, args) =>
    documents.saveAssetByFile(assertTrustedRoot(rootDir), filePath, args)
  );

  ipc.handle('fs:delete-directory', (_event, rootDir, folderPath) =>
    documents.deleteDirectory(assertTrustedRoot(rootDir), folderPath)
  );

  ipc.handle('fs:get-document-state', (_event, rootDir, folderPath) =>
    documents.getDocumentState(assertTrustedRoot(rootDir), folderPath)
  );

  ipc.handle('fs:set-document-state', (_event, rootDir, folderPath, status, expectedFile) =>
    documents.setDocumentState(assertTrustedRoot(rootDir), folderPath, status, expectedFile)
  );

  ipc.handle('memory:list', (_event, rootDir, filePath) =>
    documents.listMemoryEntriesByFile(assertTrustedRoot(rootDir), filePath)
  );

  ipc.handle('memory:add', (_event, rootDir, filePath, fields) =>
    documents.addMemoryEntryByFile(assertTrustedRoot(rootDir), filePath, fields)
  );

  ipc.handle('memory:delete', (_event, rootDir, filePath, entryId) =>
    documents.deleteMemoryEntryByFile(
      assertTrustedRoot(rootDir),
      filePath,
      entryId
    )
  );

  ipc.handle('memory:search', (_event, args) =>
    documents.workspace.searchMemory({
      ...(args && typeof args === 'object' ? args : {}),
      recordHits: false,
    })
  );

  ipc.handle('memory:save', (_event, args) =>
    documents.workspace.saveMemory(args)
  );

  ipc.handle('memory:audit', (_event, args) =>
    documents.workspace.auditMemory(args)
  );

  ipc.handle(
    'record:add',
    (_event, rootDir, filePath, typeId, fields) =>
      documents.addStructuredEntryByFile(
        assertTrustedRoot(rootDir),
        filePath,
        typeId,
        fields
      )
  );

  ipc.handle('app:launch-directory', () => {
    if (state.launchDirectoryConsumed || !launchDirectory) return null;
    state.launchDirectoryConsumed = true;
    return prepareDirectory(launchDirectory);
  });

  ipc.handle('app:copy-text', async (_event, text) => {
    await clipboard.writeText(String(text ?? ''));
  });

  ipc.handle('app:initial-folders', () => documents.getInitialFolders());

  ipc.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }));

  ipc.handle('app:capabilities', (_event, rootDir, folderPath, status) =>
    documents.getCapabilities(assertTrustedRoot(rootDir), folderPath, status)
  );

  ipc.handle('window:new', () => { createWindow(); });
  ipc.on('window:minimize', () => win.minimize());

  ipc.handle('window:toggle-maximize', () => {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });

  ipc.on('window:close', () => {
    confirmedCloses.add(win);
    win.close();
  });

  ipc.on('window:set-zoom', (_event, level) => {
    if (!Number.isFinite(level)) return;
    win.webContents.setZoomLevel(level);
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  const startup = app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    installFileRequestGuard();

    if (process.platform === 'darwin' && app.dock) {
      app.dock.setIcon(APP_ICON);
    }

    const userDataDir = app.getPath('userData');
    logger.init(path.join(userDataDir, 'logs'));
    viewContextPath = path.join(userDataDir, 'view-context.json');
    const [launchDirectory, saved] = await Promise.all([
      getLaunchDirectory(),
      loadViewContext(viewContextPath),
    ]);
    lastContext = launchDirectory ? null : saved;
    try {
      await cleanupTempFiles(lastContext?.rootDir);
    } catch (error) {
      logger.warn('startup', '启动清理临时文件失败', { error });
    }
    try {
      await cleanupTrash(lastContext?.rootDir);
    } catch (error) {
      logger.warn('startup', '启动清理回收站失败', { error });
    }
    createWindow(lastContext, launchDirectory);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(lastContext);
    });
  });

  app.on('second-instance', async (_event, argv, cwd) => {
    await startup;
    const dir = await getLaunchDirectory(argv, cwd);
    const win = dir ? ownerOf(dir) : BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (win) focusWindow(win);
    else createWindow(null, dir);
  });
}

app.on('will-quit', (event) => {
  if (cleanupDone) return;
  event.preventDefault();
  if (cleanupInProgress) return;
  cleanupInProgress = true;

  for (const state of workspaces.values()) {
    state.cancelAllPendingDeleteConfirms?.();
  }

  const shutdown = Promise.allSettled([
    ...Array.from(closingWorkspaces.values(), entry => entry.done),
    ...Array.from(workspaces.values(), state => stopService(state.mcpService, state.context?.rootDir)),
  ])
    .then(() => {
      const rootsToDrain = new Set();
      for (const state of workspaces.values()) {
        if (state.context?.rootDir) rootsToDrain.add(state.context.rootDir);
        if (state.openingRootDir) rootsToDrain.add(state.openingRootDir);
      }
      return Promise.allSettled([
        ...Array.from(rootsToDrain, (dir) =>
          waitForInflightWrites(dir, 3000).then(() => enqueueWrite(dir, () => {}))
        ),
        viewContextWrite,
      ]);
    })
    .then(() => logger.flush());

  let quitTimer = null;
  Promise.race([
    shutdown,
    new Promise((resolve) => {
      quitTimer = setTimeout(resolve, 5000);
      quitTimer.unref?.();
    }),
  ]).finally(() => {
    if (quitTimer) clearTimeout(quitTimer);
    closeAllDatabases();
    cleanupDone = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
