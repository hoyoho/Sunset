const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sunset', {
  // ---------- 工作区与目录 ----------
  openDirectory: () => ipcRenderer.invoke('dialog:open-directory'),
  initDirectory: (folderNames) => ipcRenderer.invoke('dialog:init-directory', folderNames),
  initializeFolders: (rootDir, folderNames) =>
    ipcRenderer.invoke('fs:initialize-folders', rootDir, folderNames),
  getInitialFolders: () => ipcRenderer.invoke('app:initial-folders'),
  getLaunchDirectory: () => ipcRenderer.invoke('app:launch-directory'),

  // ---------- 文件视图：rootDir 作为首参，文件相关接口用 filePath ----------
  listFolders: (rootDir) => ipcRenderer.invoke('fs:list-folders', rootDir),
  scanFolder: (rootDir, folderPath) => ipcRenderer.invoke('fs:scan-folder', rootDir, folderPath),
  readMarkdown: (rootDir, filePath) => ipcRenderer.invoke('fs:read-markdown', rootDir, filePath),
  writeMarkdown: (rootDir, filePath, content, expectHash) =>
    ipcRenderer.invoke('fs:write-markdown', rootDir, filePath, content, expectHash),
  createMarkdown: (rootDir, parent, name) =>
    ipcRenderer.invoke('fs:create-markdown', rootDir, parent, name),
  createDirectory: (rootDir, parent, name) =>
    ipcRenderer.invoke('fs:create-directory', rootDir, parent, name),
  iterateFolder: (rootDir, folderPath) => ipcRenderer.invoke('fs:iterate-folder', rootDir, folderPath),
  saveComments: (rootDir, filePath, comments, expectedRevision) =>
    ipcRenderer.invoke('fs:save-comments', rootDir, filePath, comments, expectedRevision),
  deleteDirectory: (rootDir, folderPath) =>
    ipcRenderer.invoke('fs:delete-directory', rootDir, folderPath),
  retryDelete: (rootDir, taskId) => ipcRenderer.invoke('fs:retry-delete', rootDir, taskId),
  cleanupTrash: (rootDir) => ipcRenderer.invoke('fs:cleanup-trash', rootDir),

  // ---------- 文档状态与能力 ----------
  getDocumentState: (rootDir, filePath) =>
    ipcRenderer.invoke('fs:get-document-state', rootDir, filePath),
  setDocumentState: (rootDir, filePath, status) =>
    ipcRenderer.invoke('fs:set-document-state', rootDir, filePath, status),
  getCapabilities: (rootDir, folderPath, status) =>
    ipcRenderer.invoke('app:capabilities', rootDir, folderPath, status),

  // ---------- 结构化条目与记忆：用 filePath 定位 category/document ----------
  recordAdd: (rootDir, filePath, typeId, fields) =>
    ipcRenderer.invoke('record:add', rootDir, filePath, typeId, fields),
  memoryList: (rootDir, filePath, options) =>
    ipcRenderer.invoke('memory:list', rootDir, filePath, options),
  memoryAdd: (rootDir, filePath, fields) =>
    ipcRenderer.invoke('memory:add', rootDir, filePath, fields),
  memoryUpdate: (rootDir, filePath, entryId, fields) =>
    ipcRenderer.invoke('memory:update', rootDir, filePath, entryId, fields),
  memoryDelete: (rootDir, filePath, entryId) =>
    ipcRenderer.invoke('memory:delete', rootDir, filePath, entryId),

  // ---------- 系统 ----------
  openPath: (rootDir, target) => ipcRenderer.invoke('shell:open-path', rootDir, target),
  copyText: (text) => ipcRenderer.invoke('app:copy-text', text),
  getAppInfo: () => ipcRenderer.invoke('app:info'),

  // ---------- MCP ----------
  getMcpSettings: () => ipcRenderer.invoke('mcp:get-settings'),
  saveMcpSettings: (ip, port, enabled) =>
    ipcRenderer.invoke('mcp:save-settings', ip, port, enabled),

  // ---------- 视图上下文 ----------
  getLastViewContext: () => ipcRenderer.invoke('app:last-view-context'),
  reportViewContext: (context) => ipcRenderer.send('app:update-view-context', context),
  onWorkspaceChanged: (handler) =>
    ipcRenderer.on('app:workspace-changed', (_event, payload) => handler(payload)),
  onConfirmDelete: (handler) =>
    ipcRenderer.on('app:confirm-delete', (_event, payload) => handler(payload)),
  respondConfirmDelete: (id, confirmed) =>
    ipcRenderer.send('app:confirm-delete-response', { id, confirmed }),

  // ---------- 窗口 ----------
  // window:close 不会替渲染进程确认未保存的修改，
  // 调用前必须先在渲染进程完成 askUnsavedChanges 等确认流程。
  windowControls: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    // level 为 Electron zoomLevel：0 = 100%，每级约 1.2 倍。
    setZoom: (level) => ipcRenderer.send('window:set-zoom', level),
    onMaximizedChange: (handler) =>
      ipcRenderer.on('window:maximized', (_event, payload) => handler(payload)),
    onCloseRequested: (handler) => ipcRenderer.on('window:close-requested', () => handler())
  }
});
