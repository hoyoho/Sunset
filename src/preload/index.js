const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sunset', {
  openDirectory: () => ipcRenderer.invoke('dialog:open-directory'),
  initDirectory: (folderNames, sample = false) =>
    ipcRenderer.invoke('dialog:init-directory', folderNames, sample),
  recentDirectories: () => ipcRenderer.invoke('app:recent-directories'),
  openRecent: (dir) => ipcRenderer.invoke('app:open-recent', dir),
  initializeFolders: (rootDir, folders) =>
    ipcRenderer.invoke('fs:initialize-folders', rootDir, folders),
  listFolders: (rootDir) => ipcRenderer.invoke('fs:list-folders', rootDir),
  scanFolder: (rootDir, folderPath) =>
    ipcRenderer.invoke('fs:scan-folder', rootDir, folderPath),
  readMarkdown: (rootDir, filePath) =>
    ipcRenderer.invoke('fs:read-markdown', rootDir, filePath),
  readLogWindow: (rootDir, filePath, options) =>
    ipcRenderer.invoke('fs:read-log-window', rootDir, filePath, options),
  readLogLine: (rootDir, filePath, lineNumber, options) =>
    ipcRenderer.invoke('fs:read-log-line', rootDir, filePath, lineNumber, options),
  searchLogFile: (rootDir, filePath, options) =>
    ipcRenderer.invoke('fs:search-log-file', rootDir, filePath, options),
  diffMarkdown: (rootDir, fromFilePath, toFilePath) =>
    ipcRenderer.invoke('fs:diff-markdown', rootDir, fromFilePath, toFilePath),
  createMarkdown: (rootDir, folderPath, baseName) =>
    ipcRenderer.invoke('fs:create-markdown', rootDir, folderPath, baseName),
  createDirectory: (rootDir, folderPath, name) =>
    ipcRenderer.invoke('fs:create-directory', rootDir, folderPath, name),
  iterateFolder: (rootDir, folderPath) =>
    ipcRenderer.invoke('fs:iterate-folder', rootDir, folderPath),
  saveComments: (rootDir, filePath, comments) =>
    ipcRenderer.invoke('fs:save-comments', rootDir, filePath, comments),
  writeMarkdown: (rootDir, filePath, content, baseContent, exact = false) =>
    ipcRenderer.invoke('fs:write-markdown', rootDir, filePath, content, baseContent, exact),
  saveAssetByFile: (rootDir, filePath, args) =>
    ipcRenderer.invoke('fs:save-asset', rootDir, filePath, args),
  deleteDirectory: (rootDir, folderPath) =>
    ipcRenderer.invoke('fs:delete-directory', rootDir, folderPath),
  openPath: (rootDir, target) =>
    ipcRenderer.invoke('shell:open-path', rootDir, target),
  getDocumentState: (rootDir, folderPath) =>
    ipcRenderer.invoke('fs:get-document-state', rootDir, folderPath),
  setDocumentState: (rootDir, folderPath, status, expectedFile) =>
    ipcRenderer.invoke('fs:set-document-state', rootDir, folderPath, status, expectedFile),
  getMcpSettings: () => ipcRenderer.invoke('mcp:get-settings'),
  saveMcpSettings: (ip, port, enabled, options) =>
    ipcRenderer.invoke('mcp:save-settings', ip, port, enabled, options),
  getEmbeddingSettings: () => ipcRenderer.invoke('embedding:get-settings'),
  saveEmbeddingSettings: (settings) =>
    ipcRenderer.invoke('embedding:save-settings', settings),
  testEmbeddingSettings: (settings) =>
    ipcRenderer.invoke('embedding:test', settings),
  getLaunchDirectory: () => ipcRenderer.invoke('app:launch-directory'),
  memoryList: (rootDir, filePath) =>
    ipcRenderer.invoke('memory:list', rootDir, filePath),
  memoryAdd: (rootDir, filePath, fields) =>
    ipcRenderer.invoke('memory:add', rootDir, filePath, fields),
  memoryDelete: (rootDir, filePath, entryId) =>
    ipcRenderer.invoke('memory:delete', rootDir, filePath, entryId),
  memorySearch: (args) => ipcRenderer.invoke('memory:search', args),
  memorySave: (args) => ipcRenderer.invoke('memory:save', args),
  memoryAudit: (args) => ipcRenderer.invoke('memory:audit', args),
  recordAdd: (rootDir, filePath, typeId, fields) =>
    ipcRenderer.invoke('record:add', rootDir, filePath, typeId, fields),
  getInitialFolders: () => ipcRenderer.invoke('app:initial-folders'),
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getCapabilities: (rootDir, folderPath, status) =>
    ipcRenderer.invoke('app:capabilities', rootDir, folderPath, status),
  getLastViewContext: () => ipcRenderer.invoke('app:last-view-context'),
  reportViewContext: (context) =>
    ipcRenderer.send('app:update-view-context', context),
  cancelOpenDirectory: () =>
    ipcRenderer.send('app:cancel-open-directory'),
  onWorkspaceChanged: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('app:workspace-changed', handler);
    return () => ipcRenderer.removeListener('app:workspace-changed', handler);
  },
  onConfirmDelete: (callback) => {
    const handler = (_event, request) => callback(request);
    ipcRenderer.on('app:confirm-delete', handler);
    return () => ipcRenderer.removeListener('app:confirm-delete', handler);
  },
  respondConfirmDelete: (id, confirmed) => {
    ipcRenderer.send('app:confirm-delete-response', { id, confirmed });
  },
  windowControls: {
    newWindow: () => ipcRenderer.invoke('window:new'),
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    // 调用方必须先确认未保存的改动，主进程收到就直接关
    close: () => ipcRenderer.send('window:close'),
    // Electron zoomLevel：0 = 100%，每级 1.2 倍
    setZoom: (level) => ipcRenderer.send('window:set-zoom', level),
    onMaximizedChange: (callback) => {
      const handler = (_event, maximized) => callback(maximized);
      ipcRenderer.on('window:maximized', handler);
      return () => ipcRenderer.removeListener('window:maximized', handler);
    },
    onCloseRequested: (callback) => {
      const handler = () => callback();
      ipcRenderer.on('window:close-requested', handler);
      return () => ipcRenderer.removeListener('window:close-requested', handler);
    },
  },
  copyText: (text) => ipcRenderer.invoke('app:copy-text', text),
});
