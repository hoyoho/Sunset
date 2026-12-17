const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  ipcMain,
  shell,
} = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs/promises');
const fsNative = require('node:fs');
const { createMcpService } = require('./mcp');
const { createDocumentService } = require('./document-service');
const {
  assertRealPathWithinRoot,
  isOutsideRoot,
  pathKey: rootKey,
} = require('./storage/paths');
const {
  closeDatabase,
  closeAllDatabases,
  setEmbeddingSettings,
} = require('./database');
const {
  resolveEmbeddingConfig,
  testEmbeddingConnection,
} = require('./memory-semantic');
const database = require('./database');
const { DELETE_CONFIRM_TIMEOUT_MS } = require('./constants');
const { cleanupTempFiles, writeFileAtomic } = require('./storage/atomic');
const { cleanupTrash } = require('./storage/delete-protection');
const { enqueueWrite } = require('./storage/write-queue');
const { createWorkspaceCleanup } = require('./workspace-cleanup');
const logger = require('./logger');

let viewContext = null;
let recentRoots = [];
let viewContextPath = null;
let viewContextWrite = Promise.resolve();
let workspaceWatcher = null;
let workspaceWatchRoot = null;
let workspaceWatchTimer = null;
let mcpService = null;
let cleanupDone = false;
let cleanupInProgress = false;
const trustedRoots = new Set();

function trustRoot(rootDir) {
  if (typeof rootDir === 'string' && rootDir.trim()) {
    trustedRoots.add(rootKey(rootDir));
  }
}

function assertTrustedRoot(rootDir) {
  const candidate =
    typeof rootDir === 'string' && rootDir.trim()
      ? rootDir
      : viewContext?.rootDir;
  if (typeof candidate !== 'string' || !candidate.trim()) {
    throw new Error('工作区未打开');
  }
  const resolved = path.resolve(candidate);
  if (!trustedRoots.has(rootKey(resolved))) {
    throw new Error('未授权的工作区路径');
  }
  return resolved;
}

const BLOCKED_OPEN_EXTENSIONS =
  /\.(exe|bat|cmd|com|msi|msp|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|lnk|scr|pif|hta|reg|sh|bash|zsh|command|app|dll|cpl)$/i;

const workspaceCleanup = createWorkspaceCleanup({
  cleanupTempFiles,
  cleanupTrash,
  enqueueWrite,
});

function stopWorkspaceWatcher() {
  if (workspaceWatchTimer) {
    clearTimeout(workspaceWatchTimer);
    workspaceWatchTimer = null;
  }
  if (workspaceWatcher) {
    try {
      workspaceWatcher.close();
    } catch {
      // ignore watcher close errors
    }
    workspaceWatcher = null;
  }
  workspaceWatchRoot = null;
}

function notifyWorkspaceFsChange(rootDir) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('app:workspace-changed', {
        kind: 'fs',
        rootDir,
      });
    }
  }
}

function scheduleWorkspaceFsChange(rootDir) {
  if (workspaceWatchTimer) clearTimeout(workspaceWatchTimer);
  workspaceWatchTimer = setTimeout(() => {
    workspaceWatchTimer = null;
    notifyWorkspaceFsChange(rootDir);
  }, 180);
}

function startWorkspaceWatcher(rootDir) {
  const next =
    typeof rootDir === 'string' && rootDir ? path.resolve(rootDir) : null;

  if (workspaceWatcher && workspaceWatchRoot === next) return;
  stopWorkspaceWatcher();
  if (!next) return;

  try {
    workspaceWatcher = fsNative.watch(
      next,
      { recursive: true },
      (_event, filename) => {
        const name = Buffer.isBuffer(filename)
          ? filename.toString('utf8')
          : String(filename || '');
        if (!name) return;

        const segments = name.split(/[\\/]+/);
        if (
          segments.some(
            (segment) =>
              segment === '.sunset' ||
              segment === '.git' ||
              segment === 'node_modules' ||
              segment.startsWith('.tmp-')
          )
        ) {
          return;
        }
        if (
          /\.(tmp|swp|swx)$/i.test(name) ||
          /(^|[\\/])~\$/.test(name) ||
          /(^|[\\/])\.DS_Store$/.test(name) ||
          /(^|[\\/])Thumbs\.db$/i.test(name)
        ) {
          return;
        }

        scheduleWorkspaceFsChange(next);
      }
    );
    workspaceWatcher.on('error', (error) => {
      logger.warn('watcher', '工作区文件监听出错，已停止监听', { error });
      stopWorkspaceWatcher();
    });
    workspaceWatchRoot = next;
  } catch (error) {
    logger.warn('watcher', '启动工作区文件监听失败', { error, rootDir: next });
    workspaceWatcher = null;
    workspaceWatchRoot = null;
  }
}

function getLaunchDirectory() {
  const prefix = '--directory=';
  const arg = process.argv.find((item) => item.startsWith(prefix));
  return arg ? path.resolve(arg.slice(prefix.length)) : null;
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
    if (!context || !(await fs.stat(context.rootDir).catch(() => null))?.isDirectory()) return null;
    return context;
  } catch {
    return null;
  }
}

const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'app-icon.png');
const RENDERER_INDEX_PATH = path.join(__dirname, '..', 'renderer', 'index.html');
const RENDERER_INDEX_URL = pathToFileURL(RENDERER_INDEX_PATH).href;

const confirmedCloses = new WeakSet();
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

function createWindow() {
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
  win.loadFile(RENDERER_INDEX_PATH);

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
    event.preventDefault();
    win.webContents.send('window:close-requested');
  });

  win.on('closed', () => {
    cancelAllPendingDeleteConfirms();
  });

  // 渲染进程崩了就别再等它确认，否则窗口永远关不掉
  win.webContents.on('render-process-gone', () => {
    confirmedCloses.add(win);
    cancelAllPendingDeleteConfirms();
  });

  win.webContents.on('did-start-navigation', (_event, _url, isInPlace) => {
    if (!isInPlace) cancelAllPendingDeleteConfirms();
  });

  return win;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);

  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(APP_ICON);
  }

  const userDataDir = app.getPath('userData');
  logger.init(path.join(userDataDir, 'logs'));
  viewContextPath = path.join(userDataDir, 'view-context.json');
  viewContext = await loadViewContext(viewContextPath);
  trustRoot(viewContext?.rootDir);
  trustRoot(getLaunchDirectory());
  try {
    await cleanupTempFiles(viewContext?.rootDir);
    await cleanupTrash(viewContext?.rootDir);
  } catch (error) {
    logger.warn('startup', '启动清理临时文件或回收站失败', { error });
  }
  workspaceCleanup.mark(viewContext?.rootDir);
  startWorkspaceWatcher(viewContext?.rootDir);

  function requestDeleteConfirmation(request = {}) {
    return new Promise((resolve) => {
      const win =
        BrowserWindow.getFocusedWindow() ||
        BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed()) {
        resolve(false);
        return;
      }

      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();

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

  ipcMain.on('app:confirm-delete-response', (_event, message) => {
    if (!message || typeof message.id !== 'number') return;
    const pending = pendingDeleteConfirms.get(message.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    pendingDeleteConfirms.delete(message.id);
    pending.resolve(Boolean(message.confirmed));
  });

  const documents = createDocumentService(
    () => viewContext?.rootDir,
    {
      onChange: (payload) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('app:workspace-changed', payload);
          }
        }
      },
      confirmDelete: requestDeleteConfirmation,
    }
  );

  mcpService = createMcpService({
    workspace: documents.workspace,
    rootDir: viewContext?.rootDir,
  });
  await mcpService.startFromSettings().catch((error) => {
    logger.warn('mcp', '启动 MCP 服务失败', { error });
  });

  ipcMain.handle('app:last-view-context', () => viewContext);
  ipcMain.handle('app:recent-directories', () => recentRoots);
  ipcMain.handle('app:open-recent', async (_event, dir) => {
    if (!recentRoots.includes(dir)) throw new Error('请通过「打开工程」重新选择目录');
    const stat = await fs.stat(dir).catch(() => null);
    if (!stat?.isDirectory()) throw new Error('工程目录不可用，请检查路径或重新选择');
    trustRoot(dir);
    return dir;
  });

  ipcMain.on('app:update-view-context', (_event, context) => {
    const prevRoot = viewContext?.rootDir;
    const normalized = normalizeViewContext(context);
    if (
      normalized?.rootDir &&
      !trustedRoots.has(rootKey(normalized.rootDir))
    ) {
      normalized.rootDir = prevRoot || null;
      if (!normalized.rootDir) return;
    }
    viewContext = normalized;
    const nextRoot = viewContext?.rootDir;
    const switched = mcpService.switchWorkspace(nextRoot).catch((error) => {
      logger.warn('mcp', '切换工作区时更新 MCP 服务失败', { error, rootDir: nextRoot });
    });

    if (
      prevRoot &&
      (!nextRoot || rootKey(prevRoot) !== rootKey(nextRoot))
    ) {
      const prevResolved = path.resolve(prevRoot);
      switched
        .then(() =>
          enqueueWrite(prevResolved, () => {
            const currentResolved = viewContext?.rootDir
              ? path.resolve(viewContext.rootDir)
              : null;
            if (!currentResolved || rootKey(currentResolved) !== rootKey(prevResolved)) {
              closeDatabase(prevResolved);
            }
          })
        )
        .catch(() => {});
    }

    startWorkspaceWatcher(nextRoot);
    workspaceCleanup.schedule(nextRoot);
    if (nextRoot && recentRoots[0] !== nextRoot) {
      recentRoots = [nextRoot, ...recentRoots.filter((dir) => rootKey(dir) !== rootKey(nextRoot))].slice(0, 5);
    }
    const data = JSON.stringify({ ...viewContext, recentRoots }, null, 2);
    viewContextWrite = viewContextWrite
      .catch(() => {})
      .then(() => writeFileAtomic(viewContextPath, data))
      .catch((error) => {
        logger.warn('view-context', '写入视图上下文失败', { error });
      });
  });

  ipcMain.handle('mcp:get-settings', () => mcpService.getStatus());
  ipcMain.handle('mcp:save-settings', (_event, ip, port, enabled, options) =>
    mcpService.updateSettings(ip, port, enabled, options)
  );

  ipcMain.handle('embedding:get-settings', async () => {
    const rootDir = viewContext?.rootDir || null;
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

  ipcMain.handle('embedding:save-settings', async (_event, settings = {}) => {
    const rootDir = viewContext?.rootDir;
    if (!rootDir) {
      throw new Error('请先打开工程目录，Embedding 设置会保存在当前工程的 .sunset/sunset.db 中');
    }
    assertTrustedRoot(rootDir);
    const endpoint = String(settings.endpoint ?? '').trim();
    const model = String(settings.model ?? '').trim();
    const enabled = settings.enabled === true;
    const timeoutMs = Number(settings.timeoutMs ?? 4000);
    if (enabled) {
      if (!endpoint || !/^https?:\/\//i.test(endpoint)) {
        throw new Error('接口地址需以 http:// 或 https:// 开头');
      }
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
        if (existing?.apiKey) apiKey = existing.apiKey;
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

  ipcMain.handle('embedding:test', async (_event, settings = {}) => {
    const testSettings = { ...(settings || {}) };
    if (!testSettings.apiKey && viewContext?.rootDir) {
      const config = await resolveEmbeddingConfig(viewContext.rootDir, database);
      if (config?.apiKey && config.endpoint === String(testSettings.endpoint ?? '').trim()) {
        testSettings.apiKey = config.apiKey;
      }
    }
    return testEmbeddingConnection(testSettings);
  });

  ipcMain.handle('dialog:open-directory', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '打开目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    trustRoot(result.filePaths[0]);
    return result.filePaths[0];
  });

  ipcMain.handle('dialog:init-directory', async (event, folderNames, sample) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: sample ? '选择示例工程的存放位置（将在此创建新目录）' : '选择要初始化的工程目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    let dir = result.filePaths[0];
    try {
      if (sample) dir = await fs.mkdtemp(path.join(dir, 'Sunset-示例-'));
      trustRoot(dir);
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
      return {
        dir,
        created: [],
        existed: [],
        error: error.message,
      };
    }
  });

  ipcMain.handle('fs:initialize-folders', (_event, rootDir, folders) =>
    documents.initializeFolders(assertTrustedRoot(rootDir), folders)
  );

  ipcMain.handle('fs:list-folders', (_event, rootDir) =>
    documents.listFolders(assertTrustedRoot(rootDir))
  );

  ipcMain.handle('fs:scan-folder', (_event, rootDir, folderPath) =>
    documents.scanFolder(assertTrustedRoot(rootDir), folderPath)
  );

  ipcMain.handle('fs:read-markdown', (_event, rootDir, filePath) =>
    documents.readMarkdown(assertTrustedRoot(rootDir), filePath)
  );

  ipcMain.handle('fs:diff-markdown', (_event, rootDir, fromFilePath, toFilePath) =>
    documents.diffMarkdown(assertTrustedRoot(rootDir), fromFilePath, toFilePath)
  );

  ipcMain.handle('fs:create-markdown', (_event, rootDir, folderPath, baseName) =>
    documents.createMarkdown(assertTrustedRoot(rootDir), folderPath, baseName)
  );

  ipcMain.handle('fs:create-directory', (_event, rootDir, folderPath, name) =>
    documents.createDirectory(assertTrustedRoot(rootDir), folderPath, name)
  );

  ipcMain.handle('shell:open-path', async (_event, rootDir, target) => {
    const root = assertTrustedRoot(rootDir);
    if (typeof target !== 'string' || !target.trim()) {
      throw new Error('路径无效');
    }

    const resolved = path.resolve(target);
    if (isOutsideRoot(path.relative(root, resolved))) {
      throw new Error('只能打开工程目录内的路径');
    }
    if (!fsNative.existsSync(resolved)) {
      throw new Error('路径不存在');
    }

    const real = await assertRealPathWithinRoot(root, resolved);
    const stat = fsNative.statSync(real);
    if (stat.isFile() && BLOCKED_OPEN_EXTENSIONS.test(real)) {
      throw new Error('安全策略禁止直接打开可执行文件或脚本');
    }
    return shell.openPath(real);
  });

  ipcMain.handle('fs:iterate-folder', (_event, rootDir, folderPath) =>
    documents.iterateFolder(assertTrustedRoot(rootDir), folderPath)
  );

  ipcMain.handle('fs:save-comments', (_event, rootDir, filePath, comments) =>
    documents.saveComments(assertTrustedRoot(rootDir), filePath, comments)
  );

  ipcMain.handle('fs:write-markdown', (_event, rootDir, filePath, content, baseContent, exact) => {
    if (typeof baseContent !== 'string') throw new Error('缺少编辑前的文档内容，请重新打开文档');
    return documents.writeMarkdown(assertTrustedRoot(rootDir), filePath, content, baseContent, exact === true);
  });

  ipcMain.handle('fs:save-asset', (_event, rootDir, filePath, args) =>
    documents.saveAssetByFile(assertTrustedRoot(rootDir), filePath, args)
  );

  ipcMain.handle('fs:delete-directory', (_event, rootDir, folderPath) =>
    documents.deleteDirectory(assertTrustedRoot(rootDir), folderPath)
  );

  ipcMain.handle('fs:get-document-state', (_event, rootDir, folderPath) =>
    documents.getDocumentState(assertTrustedRoot(rootDir), folderPath)
  );

  ipcMain.handle('fs:set-document-state', (_event, rootDir, folderPath, status, expectedFile) =>
    documents.setDocumentState(assertTrustedRoot(rootDir), folderPath, status, expectedFile)
  );

  ipcMain.handle('memory:list', (_event, rootDir, filePath) =>
    documents.listMemoryEntriesByFile(assertTrustedRoot(rootDir), filePath)
  );

  ipcMain.handle('memory:add', (_event, rootDir, filePath, fields) =>
    documents.addMemoryEntryByFile(assertTrustedRoot(rootDir), filePath, fields)
  );

  ipcMain.handle('memory:delete', (_event, rootDir, filePath, entryId) =>
    documents.deleteMemoryEntryByFile(
      assertTrustedRoot(rootDir),
      filePath,
      entryId
    )
  );

  ipcMain.handle('memory:search', (_event, args) =>
    documents.workspace.searchMemory({
      ...(args && typeof args === 'object' ? args : {}),
      recordHits: false,
    })
  );

  ipcMain.handle('memory:save', (_event, args) =>
    documents.workspace.saveMemory(args)
  );

  ipcMain.handle('memory:checkpoints', (_event, args) =>
    documents.workspace.getCheckpoint(args)
  );

  ipcMain.handle('memory:save-checkpoint', (_event, args) =>
    documents.workspace.saveCheckpoint(args)
  );

  ipcMain.handle('memory:audit', (_event, args) =>
    documents.workspace.auditMemory(args)
  );

  ipcMain.handle(
    'record:add',
    (_event, rootDir, filePath, typeId, fields) =>
      documents.addStructuredEntryByFile(
        assertTrustedRoot(rootDir),
        filePath,
        typeId,
        fields
      )
  );

  ipcMain.handle('app:launch-directory', () => getLaunchDirectory());

  ipcMain.handle('app:copy-text', async (_event, text) => {
    await clipboard.writeText(String(text ?? ''));
  });

  ipcMain.handle('app:initial-folders', () => documents.getInitialFolders());

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }));

  ipcMain.handle('app:capabilities', (_event, rootDir, folderPath, status) =>
    documents.getCapabilities(assertTrustedRoot(rootDir), folderPath, status)
  );

  ipcMain.on('window:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle('window:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });

  ipcMain.on('window:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    confirmedCloses.add(win);
    win.close();
  });

  ipcMain.on('window:set-zoom', (event, level) => {
    if (!Number.isFinite(level)) return;
    BrowserWindow.fromWebContents(event.sender)?.webContents.setZoomLevel(level);
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  });
}

app.on('will-quit', (event) => {
  if (cleanupDone) return;
  event.preventDefault();
  if (cleanupInProgress) return;
  cleanupInProgress = true;

  stopWorkspaceWatcher();
  cancelAllPendingDeleteConfirms();
  Promise.allSettled([
    mcpService ? mcpService.stop() : Promise.resolve(),
    viewContextWrite,
    logger.flush(),
  ]).finally(() => {
    closeAllDatabases();
    cleanupDone = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
