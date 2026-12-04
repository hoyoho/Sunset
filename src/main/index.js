const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell } = require('electron');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const path = require('node:path');

const { createDocumentService } = require('./document-service');
const { createWorkspaceService } = require('./workspace');
const { createWorkspaceCleanup } = require('./workspace-cleanup');
const { createMcpService } = require('./mcp');
const { appendAuditLog, closeAllDatabases } = require('./database');
const { cleanupTempFiles } = require('./storage/atomic');
const { cleanupTrash } = require('./storage/delete-protection');
const { enqueueWrite } = require('./storage/write-queue');
const { isOutsideRoot, assertRealPathWithinRoot } = require('./storage/paths');
const { getInitialFolders } = require('./policy');
const { DELETE_CONFIRM_TIMEOUT_MS } = require('./constants');

const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'app-icon.png');
const VIEW_CONTEXT_FILE = 'view-context.json';
const IGNORED_SEGMENTS = new Set(['.sunset', '.git', 'node_modules']);

const services = new Map();
const confirmedCloses = new WeakSet();
const pendingDeleteConfirms = new Map();
const workspaceCleanup = createWorkspaceCleanup({
  cleanupTempFiles,
  cleanupTrash,
  enqueueWrite
});

let mainWindow = null;
let viewContext = null;
let viewContextWrite = Promise.resolve();
let watcher = null;
let watcherRoot = '';
let watchTimer = null;
let mcpService = null;
let confirmSequence = 0;
let quitting = false;

function getLaunchDirectory() {
  const prefix = '--directory=';
  const argument = process.argv.find((arg) => arg.startsWith(prefix));
  if (!argument) return null;
  const value = argument.slice(prefix.length).trim();
  return value ? path.resolve(value) : null;
}

function viewContextPath() {
  return path.join(app.getPath('userData'), VIEW_CONTEXT_FILE);
}

function normalizeViewContext(context) {
  if (!context || typeof context !== 'object') return null;
  const rootDir = typeof context.rootDir === 'string' ? context.rootDir.trim() : '';
  if (!rootDir) return null;
  const normalized = { rootDir: path.resolve(rootDir) };
  for (const key of ['folderPath', 'filePath', 'fileName', 'version']) {
    const value = context[key];
    if (typeof value === 'string' && value.trim()) normalized[key] = value.trim();
  }
  return normalized;
}

async function loadViewContext() {
  try {
    const raw = await fsPromises.readFile(viewContextPath(), 'utf8');
    return normalizeViewContext(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeViewContext(context) {
  const normalized = normalizeViewContext(context);
  if (!normalized) return;
  viewContext = normalized;
  const payload = JSON.stringify(normalized, null, 2);
  viewContextWrite = viewContextWrite
    .catch(() => {})
    .then(async () => {
      const target = viewContextPath();
      await fsPromises.mkdir(path.dirname(target), { recursive: true });
      await fsPromises.writeFile(target, payload, 'utf8');
    })
    .catch(() => {
      /* 视图上下文写入失败不影响正常使用 */
    });
}

function sendToWindow(win, channel, payload) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) sendToWindow(win, channel, payload);
}

function resolveRoot(rootDir) {
  const value = typeof rootDir === 'string' ? rootDir.trim() : '';
  if (value) return path.resolve(value);
  if (viewContext && viewContext.rootDir) return viewContext.rootDir;
  throw new Error('工作区未打开');
}

function ensureServices(rootDir) {
  const root = path.resolve(String(rootDir));
  const existing = services.get(root);
  if (existing) return existing;
  const entry = {
    root,
    workspace: createWorkspaceService(() => root, { confirmHandler: requestDeleteConfirm }),
    documents: createDocumentService(() => root, { confirmHandler: requestDeleteConfirm })
  };
  services.set(root, entry);
  return entry;
}

function documentsFor(rootDir) {
  return ensureServices(resolveRoot(rootDir)).documents;
}

function finishDeleteConfirm(id, confirmed) {
  const pending = pendingDeleteConfirms.get(id);
  if (!pending) return;
  pendingDeleteConfirms.delete(id);
  if (pending.timer) clearTimeout(pending.timer);
  pending.resolve(confirmed === true);
}

function requestDeleteConfirm(payload) {
  return new Promise((resolve) => {
    confirmSequence += 1;
    const id = confirmSequence;
    const timer = setTimeout(() => finishDeleteConfirm(id, false), DELETE_CONFIRM_TIMEOUT_MS);
    pendingDeleteConfirms.set(id, { resolve, timer });
    const win = mainWindow;
    if (!win || win.isDestroyed()) {
      finishDeleteConfirm(id, false);
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    sendToWindow(win, 'app:confirm-delete', { id, ...payload });
  });
}

function shouldIgnoreWatch(relativePath) {
  const segments = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return true;
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment.toLowerCase()) || /^\.tmp-/i.test(segment))) {
    return true;
  }
  const base = segments[segments.length - 1] || '';
  return /\.tmp$/i.test(base)
    || /\.swp$/i.test(base)
    || /\.swx$/i.test(base)
    || /^~\$/.test(base)
    || /^\.DS_Store$/i.test(base)
    || /^Thumbs\.db$/i.test(base);
}

function scheduleWorkspaceFsChange(root) {
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    watchTimer = null;
    broadcast('app:workspace-changed', { kind: 'fs', rootDir: root });
  }, 180);
}

function startWorkspaceWatcher(root) {
  const target = path.resolve(String(root));
  if (watcher && watcherRoot === target) return;
  stopWorkspaceWatcher();
  try {
    watcher = fs.watch(target, { recursive: true }, (_eventType, filename) => {
      if (!filename || shouldIgnoreWatch(filename)) return;
      scheduleWorkspaceFsChange(target);
    });
    watcher.on('error', () => stopWorkspaceWatcher());
    watcherRoot = target;
  } catch {
    watcher = null;
    watcherRoot = '';
  }
}

function stopWorkspaceWatcher() {
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
  if (watcher) {
    try {
      watcher.close();
    } catch {
      /* ignore */
    }
  }
  watcher = null;
  watcherRoot = '';
}

async function applyViewContext(context) {
  const normalized = normalizeViewContext(context);
  if (!normalized) return;
  const previousRoot = viewContext ? viewContext.rootDir : '';
  viewContext = normalized;
  const entry = ensureServices(normalized.rootDir);
  if (previousRoot !== normalized.rootDir || watcherRoot !== normalized.rootDir) {
    startWorkspaceWatcher(normalized.rootDir);
    Promise.resolve(workspaceCleanup.schedule(normalized.rootDir)).catch(() => {});
  }
  if (mcpService) {
    await mcpService.switchWorkspace(normalized.rootDir, entry.workspace);
  }
}

function showOpenDirectoryDialog(title) {
  const options = {
    title,
    properties: ['openDirectory', 'createDirectory']
  };
  return mainWindow
    ? dialog.showOpenDialog(mainWindow, options)
    : dialog.showOpenDialog(options);
}

function registerIpc() {
  ipcMain.handle('dialog:open-directory', async () => {
    const result = await showOpenDirectoryDialog('打开工程目录');
    if (result.canceled || !result.filePaths[0]) return null;
    return path.resolve(result.filePaths[0]);
  });

  ipcMain.handle('dialog:init-directory', async (_event, folderNames) => {
    const result = await showOpenDirectoryDialog('初始化工程目录');
    if (result.canceled || !result.filePaths[0]) return null;
    const dir = path.resolve(result.filePaths[0]);
    try {
      const initialized = await documentsFor(dir).initializeFolders(dir, folderNames);
      return {
        dir,
        created: initialized && initialized.created ? initialized.created : [],
        existed: initialized && initialized.existed ? initialized.existed : [],
        error: ''
      };
    } catch (error) {
      return { dir, created: [], existed: [], error: error.message || '初始化目录失败' };
    }
  });

  ipcMain.handle('fs:initialize-folders', async (_event, rootDir, folderNames) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).initializeFolders(root, folderNames);
  });

  ipcMain.handle('fs:list-folders', async (_event, rootDir) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).listFolders(root);
  });

  ipcMain.handle('fs:scan-folder', async (_event, rootDir, folderPath) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).scanFolder(root, folderPath);
  });

  ipcMain.handle('fs:read-markdown', async (_event, rootDir, filePath) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).readMarkdown(root, filePath);
  });

  ipcMain.handle('fs:create-markdown', async (_event, rootDir, parent, name) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).createMarkdown(root, parent, name);
  });

  ipcMain.handle('fs:create-directory', async (_event, rootDir, parent, name) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).createDirectory(root, parent, name);
  });

  ipcMain.handle('fs:iterate-folder', async (_event, rootDir, folderPath) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).iterateFolder(root, folderPath);
  });

  ipcMain.handle('fs:save-comments', async (_event, rootDir, filePath, comments, expectedRevision) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).saveComments(root, filePath, comments, expectedRevision);
  });

  ipcMain.handle('fs:write-markdown', async (_event, rootDir, filePath, content, expectHash) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).writeMarkdown(root, filePath, content, expectHash);
  });

  ipcMain.handle('fs:delete-directory', async (_event, rootDir, folderPath) => {
    const root = resolveRoot(rootDir);
    const target = path.resolve(root, String(folderPath || ''));
    const relative = path.relative(root, target);
    const segments = relative.split(/[\\/]+/).filter(Boolean);
    const confirmed = await requestDeleteConfirm({
      kind: 'delete-directory',
      rootDir: root,
      folderPath: target,
      category: segments[0] || '',
      document: segments[1] || '',
      depth: segments.length
    });
    if (!confirmed) return { cancelled: true };
    return documentsFor(root).deleteDirectory(root, target);
  });

  ipcMain.handle('fs:retry-delete', async (_event, rootDir, taskId) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).retryDelete(root, taskId);
  });

  ipcMain.handle('fs:cleanup-trash', async (_event, rootDir) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).cleanupTrash(root);
  });

  ipcMain.handle('fs:get-document-state', async (_event, rootDir, filePath) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).getDocumentState(root, filePath);
  });

  ipcMain.handle('fs:set-document-state', async (_event, rootDir, filePath, status) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).setDocumentState(root, filePath, status);
  });

  ipcMain.handle('record:add', async (_event, rootDir, filePath, typeId, fields) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).recordAdd(root, filePath, typeId, fields || {});
  });

  ipcMain.handle('memory:list', async (_event, rootDir, filePath, options) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).memoryList(root, filePath, options || {});
  });

  ipcMain.handle('memory:add', async (_event, rootDir, filePath, fields) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).memoryAdd(root, filePath, fields || {});
  });

  ipcMain.handle('memory:update', async (_event, rootDir, filePath, entryId, fields) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).memoryUpdate(root, filePath, entryId, fields || {});
  });

  ipcMain.handle('memory:delete', async (_event, rootDir, filePath, entryId) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).memoryDelete(root, filePath, entryId);
  });

  ipcMain.handle('shell:open-path', async (_event, rootDir, targetPath) => {
    const root = resolveRoot(rootDir);
    const target = path.resolve(root, String(targetPath || ''));
    if (isOutsideRoot(root, target)) return '路径不在当前目录内';
    if (!fs.existsSync(target)) return '路径不存在';
    try {
      await assertRealPathWithinRoot(root, target);
    } catch (error) {
      return error.message || '路径校验失败';
    }
    return shell.openPath(target);
  });

  ipcMain.handle('mcp:get-settings', async () => {
    if (mcpService) return mcpService.getStatus();
    return {
      ip: '127.0.0.1',
      port: 3927,
      enabled: false,
      running: false,
      endpoint: null,
      error: '未打开工程目录',
      rootDir: '',
      ipOptions: ['127.0.0.1', '0.0.0.0']
    };
  });

  ipcMain.handle('mcp:save-settings', async (_event, ip, port, enabled) => {
    if (!mcpService) throw new Error('未打开工程目录');
    return mcpService.updateSettings(ip, port, enabled);
  });

  ipcMain.handle('app:launch-directory', async () => getLaunchDirectory());

  ipcMain.handle('app:initial-folders', async () => getInitialFolders());

  ipcMain.handle('app:info', async () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch
  }));

  ipcMain.handle('app:capabilities', async (_event, rootDir, folderPath, status) => {
    const root = resolveRoot(rootDir);
    return documentsFor(root).getCapabilities(root, folderPath, status);
  });

  ipcMain.handle('app:last-view-context', async () => loadViewContext());

  ipcMain.on('app:update-view-context', (_event, context) => {
    const normalized = normalizeViewContext(context);
    if (!normalized) return;
    writeViewContext(normalized);
    applyViewContext(normalized).catch(() => {
      /* 服务装配失败由后续显式操作报错 */
    });
  });

  ipcMain.handle('app:copy-text', async (_event, text) => {
    await clipboard.writeText(String(text ?? ''));
  });

  ipcMain.on('app:confirm-delete-response', (_event, payload) => {
    if (!payload) return;
    finishDeleteConfirm(Number(payload.id), payload.confirmed === true);
  });

  ipcMain.on('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });

  ipcMain.on('window:close', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    confirmedCloses.add(mainWindow);
    mainWindow.close();
  });

  ipcMain.on('window:set-zoom', (_event, level) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const value = Number(level);
    if (!Number.isFinite(value)) return;
    mainWindow.webContents.setZoomLevel(Math.max(-4, Math.min(6, value)));
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 520,
    backgroundColor: '#181818',
    frame: false,
    show: false,
    title: 'Sunset',
    icon: APP_ICON,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, '..', 'preload', 'index.js')
    }
  });

  mainWindow = win;
  Menu.setApplicationMenu(null);
  win.setMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => win.show());
  win.on('maximize', () => sendToWindow(win, 'window:maximized', true));
  win.on('unmaximize', () => sendToWindow(win, 'window:maximized', false));

  win.on('close', (event) => {
    if (quitting || confirmedCloses.has(win)) return;
    event.preventDefault();
    sendToWindow(win, 'window:close-requested', undefined);
  });

  win.on('closed', () => {
    for (const id of [...pendingDeleteConfirms.keys()]) finishDeleteConfirm(id, false);
    if (mainWindow === win) mainWindow = null;
  });

  win.webContents.on('render-process-gone', () => {
    confirmedCloses.add(win);
    if (!win.isDestroyed()) win.close();
  });

  return win;
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('com.sunset.app');
  if (process.platform === 'darwin') app.dock.setIcon(APP_ICON);

  mcpService = createMcpService({
    rootDir: null,
    workspace: null,
    audit: (event) => appendAuditLog(event.rootDir, event)
  });

  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async (event) => {
  if (!mcpService || quitting) return;
  event.preventDefault();
  quitting = true;
  try {
    await mcpService.stop();
  } catch {
    /* 退出阶段忽略停止失败 */
  } finally {
    app.quit();
  }
});

app.on('will-quit', () => {
  stopWorkspaceWatcher();
  Promise.resolve(closeAllDatabases()).catch(() => {});
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
