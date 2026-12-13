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
const fs = require('node:fs/promises');
const fsNative = require('node:fs');
const { createMcpService } = require('./mcp');
const { createDocumentService } = require('./document-service');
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
const { assertRealPathWithinRoot, isOutsideRoot } = require('./storage/paths');
const { DELETE_CONFIRM_TIMEOUT_MS } = require('./constants');
const { cleanupTempFiles } = require('./storage/atomic');
const { cleanupTrash } = require('./storage/delete-protection');
const { enqueueWrite } = require('./storage/write-queue');
const { createWorkspaceCleanup } = require('./workspace-cleanup');

let viewContext = null;
let viewContextPath = null;
let viewContextWrite = Promise.resolve();
let workspaceWatcher = null;
let workspaceWatchRoot = null;
let workspaceWatchTimer = null;
let mcpService = null;
let quitting = false;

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
    workspaceWatcher.on('error', () => stopWorkspaceWatcher());
    workspaceWatchRoot = next;
  } catch {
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
    return normalizeViewContext(JSON.parse(raw));
  } catch {
    return null;
  }
}

const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'app-icon.png');

const confirmedCloses = new WeakSet();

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
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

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

  // 渲染进程崩了就别再等它确认，否则窗口永远关不掉
  win.webContents.on('render-process-gone', () => {
    confirmedCloses.add(win);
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
  viewContextPath = path.join(userDataDir, 'view-context.json');
  viewContext = await loadViewContext(viewContextPath);
  try {
    await cleanupTempFiles(viewContext?.rootDir);
    await cleanupTrash(viewContext?.rootDir);
  } catch {
    // cleanup failures must not block startup
  }
  workspaceCleanup.mark(viewContext?.rootDir);
  startWorkspaceWatcher(viewContext?.rootDir);

  const pendingDeleteConfirms = new Map();
  let deleteConfirmSeq = 0;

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
          win.webContents.send('app:workspace-changed', payload);
        }
      },
      confirmDelete: requestDeleteConfirmation,
    }
  );

  mcpService = createMcpService({
    workspace: documents.workspace,
    rootDir: viewContext?.rootDir,
  });
  await mcpService.startFromSettings().catch(() => {});

  ipcMain.handle('app:last-view-context', () => viewContext);

  ipcMain.on('app:update-view-context', (_event, context) => {
    const prevRoot = viewContext?.rootDir;
    viewContext = normalizeViewContext(context);
    const nextRoot = viewContext?.rootDir;
    const switched = mcpService.switchWorkspace(nextRoot).catch(() => {});

    if (
      prevRoot &&
      (!nextRoot || path.resolve(prevRoot) !== path.resolve(nextRoot))
    ) {
      const prevResolved = path.resolve(prevRoot);
      switched
        .then(() =>
          enqueueWrite(prevResolved, () => {
            const currentResolved = viewContext?.rootDir
              ? path.resolve(viewContext.rootDir)
              : null;
            if (currentResolved !== prevResolved) {
              closeDatabase(prevResolved);
            }
          })
        )
        .catch(() => {});
    }

    startWorkspaceWatcher(nextRoot);
    workspaceCleanup.schedule(nextRoot);
    const data = JSON.stringify(viewContext, null, 2);
    viewContextWrite = viewContextWrite
      .catch(() => {})
      .then(() => fs.writeFile(viewContextPath, data, 'utf8'))
      .catch(() => {});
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
      apiKey: config.apiKey || '',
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
    const saved = await setEmbeddingSettings(rootDir, {
      enabled,
      endpoint,
      model,
      apiKey: String(settings.apiKey ?? ''),
      timeoutMs,
    });
    return {
      hasWorkspace: true,
      ...saved,
      provider: saved.enabled ? `embedding:${saved.model}` : 'local-hybrid',
      source: 'database',
    };
  });

  ipcMain.handle('embedding:test', async (_event, settings = {}) =>
    testEmbeddingConnection(settings)
  );

  ipcMain.handle('dialog:open-directory', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '打开目录',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle('dialog:init-directory', async (event, folderNames) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '初始化目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    try {
      return await documents.initializeFolders(
        result.filePaths[0],
        folderNames
      );
    } catch (error) {
      return {
        dir: result.filePaths[0],
        created: [],
        existed: [],
        error: error.message,
      };
    }
  });

  ipcMain.handle('fs:initialize-folders', (_event, rootDir, folders) =>
    documents.initializeFolders(rootDir, folders)
  );

  ipcMain.handle('fs:list-folders', (_event, rootDir) =>
    documents.listFolders(rootDir)
  );

  ipcMain.handle('fs:scan-folder', (_event, rootDir, folderPath) =>
    documents.scanFolder(rootDir, folderPath)
  );

  ipcMain.handle('fs:read-markdown', (_event, rootDir, filePath) =>
    documents.readMarkdown(rootDir, filePath)
  );

  ipcMain.handle('fs:diff-markdown', (_event, rootDir, fromFilePath, toFilePath) =>
    documents.diffMarkdown(rootDir, fromFilePath, toFilePath)
  );

  ipcMain.handle('fs:create-markdown', (_event, rootDir, folderPath, baseName) =>
    documents.createMarkdown(rootDir, folderPath, baseName)
  );

  ipcMain.handle('fs:create-directory', (_event, rootDir, folderPath, name) =>
    documents.createDirectory(rootDir, folderPath, name)
  );

  ipcMain.handle('shell:open-path', async (_event, rootDir, target) => {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
      throw new Error('工程目录无效');
    }
    if (typeof target !== 'string' || !target.trim()) {
      throw new Error('路径无效');
    }

    const root = path.resolve(rootDir);
    const resolved = path.resolve(target);
    if (isOutsideRoot(path.relative(root, resolved))) {
      throw new Error('只能打开工程目录内的路径');
    }
    if (!fsNative.existsSync(resolved)) {
      throw new Error('路径不存在');
    }

    const real = await assertRealPathWithinRoot(root, resolved);
    return shell.openPath(real);
  });

  ipcMain.handle('fs:iterate-folder', (_event, rootDir, folderPath) =>
    documents.iterateFolder(rootDir, folderPath)
  );

  ipcMain.handle('fs:save-comments', (_event, rootDir, filePath, comments) =>
    documents.saveComments(rootDir, filePath, comments)
  );

  ipcMain.handle('fs:write-markdown', (_event, rootDir, filePath, content) =>
    documents.writeMarkdown(rootDir, filePath, content)
  );

  ipcMain.handle('fs:delete-directory', (_event, rootDir, folderPath) =>
    documents.deleteDirectory(rootDir, folderPath)
  );

  ipcMain.handle('fs:retry-delete', (_event, rootDir, taskId) =>
    documents.retryDelete(rootDir, taskId)
  );

  ipcMain.handle('fs:cleanup-trash', (_event, rootDir) =>
    documents.cleanupTrash(rootDir)
  );

  ipcMain.handle('fs:get-document-state', (_event, rootDir, folderPath) =>
    documents.getDocumentState(rootDir, folderPath)
  );

  ipcMain.handle('fs:set-document-state', (_event, rootDir, folderPath, status) =>
    documents.setDocumentState(rootDir, folderPath, status)
  );

  ipcMain.handle('memory:list', (_event, rootDir, filePath) =>
    documents.listMemoryEntriesByFile(rootDir, filePath)
  );

  ipcMain.handle('memory:add', (_event, rootDir, filePath, fields) =>
    documents.addMemoryEntryByFile(rootDir, filePath, fields)
  );

  ipcMain.handle(
    'memory:update',
    (_event, rootDir, filePath, entryId, fields) =>
      documents.updateMemoryEntryByFile(rootDir, filePath, entryId, fields)
  );

  ipcMain.handle('memory:delete', (_event, rootDir, filePath, entryId) =>
    documents.deleteMemoryEntryByFile(rootDir, filePath, entryId)
  );

  ipcMain.handle('memory:search', (_event, args) =>
    documents.workspace.searchMemory(args)
  );

  ipcMain.handle('memory:save', (_event, args) =>
    documents.workspace.saveMemory(args)
  );

  ipcMain.handle('memory:brief', (_event, args) =>
    documents.workspace.getContextBrief(args)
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
      documents.addStructuredEntryByFile(rootDir, filePath, typeId, fields)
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
    documents.getCapabilities(rootDir, folderPath, status)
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

app.on('before-quit', (event) => {
  if (quitting || !mcpService) return;
  event.preventDefault();
  quitting = true;
  mcpService
    .stop()
    .catch(() => {})
    .finally(() => app.quit());
});

app.on('will-quit', () => {
  stopWorkspaceWatcher();
  closeAllDatabases();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
