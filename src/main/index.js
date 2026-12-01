'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  shell,
  clipboard,
  nativeImage
} = require('electron');

const { WriteQueue } = require('./storage/write-queue');
const { SunsetDatabase } = require('./database');
const { Workspace } = require('./workspace');
const { DocumentService } = require('./document-service');
const { McpService, ipv4Options } = require('./mcp');
const { initializeWorkspace } = require('./storage/init-workspace');
const { cleanupWorkspace } = require('./workspace-cleanup');
const { ensureInside } = require('./storage/paths');
const {
  VIEW_CONTEXT_FILE,
  CONFIRM_DELETE_TIMEOUT_MS,
  MCP_DEFAULT_IP,
  MCP_DEFAULT_PORT,
  IGNORED_SEGMENTS,
  IGNORED_FILE_PATTERNS
} = require('./constants');

const state = {
  rootDir: null,
  db: null,
  workspace: null,
  documentService: null,
  mcp: null,
  mainWindow: null,
  watcher: null,
  watchTimer: null,
  watchPaths: new Set(),
  writeQueue: new WriteQueue(),
  quitting: false,
  startupError: '',
  allowWindowClose: false
};

let confirmSequence = 0;
let activeConfirm = null;
const confirmQueue = [];

function appIconPath() {
  return path.join(__dirname, '..', '..', 'assets', 'app-icon.png');
}

function getLaunchDirectory() {
  const prefix = '--directory=';
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length).replace(/^"|"$/g, '');
      if (value) return path.resolve(value);
    }
  }
  return null;
}

function viewContextPath() {
  return path.join(app.getPath('userData'), VIEW_CONTEXT_FILE);
}

function readViewContext() {
  try {
    const raw = fs.readFileSync(viewContextPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.rootDir === 'string') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeViewContext(context) {
  if (!context || !state.rootDir) return;
  try {
    const target = viewContextPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ ...context, rootDir: state.rootDir }, null, 2), 'utf8');
  } catch {
    /* 忽略上下文写入失败 */
  }
}

function sendToRenderer(channel, payload) {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    state.mainWindow.webContents.send(channel, payload);
  }
}

function finishConfirm(id, confirmed) {
  if (!activeConfirm || activeConfirm.id !== id) return;
  const item = activeConfirm;
  activeConfirm = null;
  if (item.timer) clearTimeout(item.timer);
  item.resolve(confirmed);
  pumpConfirm();
}

function pumpConfirm() {
  if (activeConfirm || confirmQueue.length === 0) return;
  const item = confirmQueue.shift();
  activeConfirm = item;
  item.timer = setTimeout(() => finishConfirm(item.id, false), CONFIRM_DELETE_TIMEOUT_MS);
  if (!state.mainWindow || state.mainWindow.isDestroyed()) {
    finishConfirm(item.id, false);
    return;
  }
  sendToRenderer('app:confirm-delete', { id: item.id, ...item.payload });
}

function requestConfirm(payload) {
  return new Promise((resolve) => {
    confirmSequence += 1;
    confirmQueue.push({ id: confirmSequence, payload, resolve, timer: null });
    pumpConfirm();
  });
}

function shouldIgnoreChange(relativePath) {
  const segments = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment) || segment.toLowerCase() === '.sunset')) {
    return true;
  }
  const base = segments[segments.length - 1] || '';
  if (!base) return true;
  if (/^\.tmp-.*\.tmp$/i.test(base)) return true;
  return IGNORED_FILE_PATTERNS.some((pattern) => pattern.test(base));
}

function startWatcher(root) {
  stopWatcher();
  try {
    state.watcher = fs.watch(root, { recursive: true }, (eventType, filename) => {
      if (!filename) return;
      const relative = String(filename);
      if (shouldIgnoreChange(relative)) return;
      state.watchPaths.add(relative);
      if (state.watchTimer) clearTimeout(state.watchTimer);
      state.watchTimer = setTimeout(() => {
        const paths = [...state.watchPaths];
        state.watchPaths.clear();
        state.watchTimer = null;
        sendToRenderer('app:workspace-changed', { rootDir: state.rootDir, paths });
      }, 180);
    });
    state.watcher.on('error', () => stopWatcher());
  } catch {
    state.watcher = null;
  }
}

function stopWatcher() {
  if (state.watchTimer) {
    clearTimeout(state.watchTimer);
    state.watchTimer = null;
  }
  state.watchPaths.clear();
  if (state.watcher) {
    try {
      state.watcher.close();
    } catch {
      /* ignore */
    }
    state.watcher = null;
  }
}

async function closeWorkspace() {
  stopWatcher();
  if (state.mcp) {
    await state.mcp.stop();
    state.mcp = null;
  }
  if (state.db) {
    state.db.close();
    state.db = null;
  }
  state.workspace = null;
  state.documentService = null;
  state.rootDir = null;
}

async function openWorkspace(rootDir) {
  const root = path.resolve(rootDir);
  if (!fs.existsSync(root)) throw new Error(`目录不存在：${root}`);
  if (!fs.statSync(root).isDirectory()) throw new Error(`不是目录：${root}`);
  await closeWorkspace();

  state.rootDir = root;
  const sunsetDir = path.join(root, '.sunset');
  fs.mkdirSync(sunsetDir, { recursive: true });
  state.db = new SunsetDatabase(path.join(sunsetDir, 'sunset.db'));
  await cleanupWorkspace(root, state.db);
  state.workspace = new Workspace({
    root,
    db: state.db,
    writeQueue: state.writeQueue,
    confirmHandler: (payload) => requestConfirm(payload)
  });
  state.documentService = new DocumentService({
    rootDir: root,
    workspace: state.workspace,
    db: state.db
  });
  state.mcp = new McpService({ db: state.db });
  state.mcp.setWorkspace(state.workspace, root);
  await state.mcp.start();
  startWatcher(root);
  state.startupError = '';
  return root;
}

function requireService() {
  if (!state.documentService || !state.rootDir) {
    throw new Error('未打开工程目录');
  }
  return state.documentService;
}

function registerIpc() {
  ipcMain.handle('dialog:open-directory', async () => {
    const options = {
      title: '打开工程目录',
      properties: ['openDirectory', 'createDirectory']
    };
    const result = state.mainWindow
      ? await dialog.showOpenDialog(state.mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    const root = await openWorkspace(result.filePaths[0]);
    return { rootDir: root };
  });

  ipcMain.handle('dialog:init-directory', async () => {
    const options = {
      title: '初始化工程目录',
      properties: ['openDirectory', 'createDirectory']
    };
    const result = state.mainWindow
      ? await dialog.showOpenDialog(state.mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    const counts = initializeWorkspace(result.filePaths[0]);
    const root = await openWorkspace(result.filePaths[0]);
    return { rootDir: root, ...counts };
  });

  ipcMain.handle('fs:initialize-folders', async () => {
    return requireService().initializeFolders();
  });

  ipcMain.handle('fs:list-folders', async () => {
    return requireService().listFolders();
  });

  ipcMain.handle('fs:scan-folder', async (_event, folderPath) => {
    return requireService().scanFolder(folderPath);
  });

  ipcMain.handle('fs:read-markdown', async (_event, filePath, version) => {
    return requireService().readMarkdown(filePath, version);
  });

  ipcMain.handle('fs:create-markdown', async (_event, folderPath, name) => {
    return requireService().createMarkdown(folderPath, name);
  });

  ipcMain.handle('fs:create-directory', async (_event, folderPath, name) => {
    return requireService().createDirectory(folderPath, name);
  });

  ipcMain.handle('fs:iterate-folder', async (_event, folderPath) => {
    return requireService().iterateFolder(folderPath);
  });

  ipcMain.handle('fs:save-comments', async (_event, filePath, comments) => {
    return requireService().saveComments(filePath, comments);
  });

  ipcMain.handle('fs:write-markdown', async (_event, filePath, content, version) => {
    return requireService().writeMarkdown(filePath, content, version);
  });

  ipcMain.handle('fs:delete-directory', async (_event, folderPath) => {
    const service = requireService();
    const location = service.parseLocation(folderPath);
    const confirmed = await requestConfirm({
      kind: 'delete-directory',
      folderPath: location.abs,
      category: location.category,
      document: location.document,
      depth: location.segments.length
    });
    if (!confirmed) return { cancelled: true };
    return service.deleteDirectory(location.abs);
  });

  ipcMain.handle('fs:retry-delete', async (_event, taskId) => {
    return requireService().retryDelete(taskId);
  });

  ipcMain.handle('fs:cleanup-trash', async () => {
    return requireService().cleanupTrash();
  });

  ipcMain.handle('fs:get-document-state', async (_event, filePath, version) => {
    return requireService().getDocumentState(filePath, version);
  });

  ipcMain.handle('fs:set-document-state', async (_event, filePath, status) => {
    return requireService().setDocumentState(filePath, status);
  });

  ipcMain.handle('memory:list', async (_event, folderPath, options) => {
    return requireService().memoryList(folderPath, options || {});
  });

  ipcMain.handle('memory:add', async (_event, folderPath, fields) => {
    return requireService().memoryAdd(folderPath, fields || {});
  });

  ipcMain.handle('memory:update', async (_event, folderPath, entryId, fields) => {
    return requireService().memoryUpdate(folderPath, entryId, fields || {});
  });

  ipcMain.handle('memory:delete', async (_event, folderPath, entryId) => {
    return requireService().memoryDelete(folderPath, entryId);
  });

  ipcMain.handle('record:add', async (_event, folderPath, fields) => {
    return requireService().recordAdd(folderPath, fields || {});
  });

  ipcMain.handle('shell:open-path', async (_event, targetPath) => {
    if (!state.rootDir) throw new Error('未打开工程目录');
    const target = ensureInside(state.rootDir, path.resolve(String(targetPath)));
    if (!fs.existsSync(target)) throw new Error('路径不存在');
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return { ok: true };
  });

  ipcMain.handle('mcp:get-settings', async () => {
    if (state.mcp) return state.mcp.getStatus();
    return {
      ip: MCP_DEFAULT_IP,
      port: MCP_DEFAULT_PORT,
      enabled: true,
      running: false,
      endpoint: '',
      error: '未打开工程目录',
      rootDir: '',
      ipOptions: ipv4Options()
    };
  });

  ipcMain.handle('mcp:save-settings', async (_event, settings) => {
    if (!state.mcp) throw new Error('未打开工程目录');
    return state.mcp.saveSettings(settings || {});
  });

  ipcMain.handle('app:launch-directory', async () => getLaunchDirectory());

  ipcMain.handle('app:initial-folders', async () => {
    if (!state.documentService) return [];
    return state.documentService.getInitialFolders();
  });

  ipcMain.handle('app:info', async () => ({
    name: 'Sunset',
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    author: 'Sunset',
    rootDir: state.rootDir || '',
    startupError: state.startupError
  }));

  ipcMain.handle('app:capabilities', async (_event, folderPath) => {
    if (!folderPath) return null;
    return requireService().getCapabilities(folderPath);
  });

  ipcMain.handle('app:last-view-context', async () => {
    const context = readViewContext();
    if (context) return context;
    return { rootDir: state.rootDir || '', launchDirectory: getLaunchDirectory() };
  });

  ipcMain.handle('app:update-view-context', async (_event, context) => {
    if (!context || typeof context !== 'object') return { ok: false };
    writeViewContext(context);
    return { ok: true };
  });

  ipcMain.handle('app:copy-text', async (_event, text) => {
    clipboard.writeText(String(text ?? ''));
    return { ok: true };
  });

  ipcMain.on('app:confirm-delete-response', (_event, payload) => {
    if (!payload) return;
    finishConfirm(Number(payload.id), payload.confirmed === true);
  });

  ipcMain.on('window:minimize', () => {
    if (state.mainWindow) state.mainWindow.minimize();
  });

  ipcMain.on('window:toggle-maximize', () => {
    if (!state.mainWindow) return;
    if (state.mainWindow.isMaximized()) state.mainWindow.unmaximize();
    else state.mainWindow.maximize();
  });

  ipcMain.on('window:close', () => {
    if (!state.mainWindow) return;
    state.allowWindowClose = true;
    state.mainWindow.close();
  });

  ipcMain.on('window:set-zoom', (_event, level) => {
    if (!state.mainWindow) return;
    const value = Math.max(-4, Math.min(6, Number(level) || 0));
    state.mainWindow.webContents.setZoomLevel(value);
  });
}

function createWindow() {
  const iconPath = appIconPath();
  const options = {
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 520,
    backgroundColor: '#181818',
    frame: false,
    show: false,
    title: 'Sunset',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, '..', 'preload', 'index.js')
    }
  };
  if (fs.existsSync(iconPath)) options.icon = nativeImage.createFromPath(iconPath);

  const win = new BrowserWindow(options);
  state.mainWindow = win;
  Menu.setApplicationMenu(null);
  win.setMenu(null);

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => win.show());
  win.on('maximize', () => sendToRenderer('window:maximized', true));
  win.on('unmaximize', () => sendToRenderer('window:maximized', false));

  win.on('close', (event) => {
    if (state.quitting || state.allowWindowClose) return;
    event.preventDefault();
    sendToRenderer('window:close-requested', {});
  });

  win.on('closed', () => {
    if (activeConfirm) finishConfirm(activeConfirm.id, false);
    while (confirmQueue.length) {
      const item = confirmQueue.shift();
      item.resolve(false);
    }
    state.mainWindow = null;
  });

  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return win;
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('com.sunset.app');
  if (process.platform === 'darwin' && fs.existsSync(appIconPath())) {
    app.dock.setIcon(nativeImage.createFromPath(appIconPath()));
  }
  const context = readViewContext();
  const launch = getLaunchDirectory();
  const initialRoot = context && context.rootDir && fs.existsSync(context.rootDir)
    ? context.rootDir
    : (launch && fs.existsSync(launch) ? launch : null);
  if (initialRoot) {
    try {
      await openWorkspace(initialRoot);
    } catch (error) {
      state.startupError = error.message;
    }
  }
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

let quitReady = false;
app.on('before-quit', async (event) => {
  if (quitReady) return;
  event.preventDefault();
  state.quitting = true;
  try {
    if (state.mcp) await state.mcp.stop();
  } catch {
    /* ignore */
  }
  quitReady = true;
  app.quit();
});

app.on('will-quit', () => {
  stopWatcher();
  state.writeQueue.shutdown();
  if (state.db) {
    state.db.close();
    state.db = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
