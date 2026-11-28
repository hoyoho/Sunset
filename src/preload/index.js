'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args);
}

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('sunset', {
  openDirectory: () => invoke('dialog:open-directory'),
  initDirectory: () => invoke('dialog:init-directory'),
  initializeFolders: () => invoke('fs:initialize-folders'),
  listFolders: () => invoke('fs:list-folders'),
  scanFolder: (folderPath) => invoke('fs:scan-folder', folderPath),
  readMarkdown: (filePath, version) => invoke('fs:read-markdown', filePath, version),
  createMarkdown: (folderPath, name) => invoke('fs:create-markdown', folderPath, name),
  createDirectory: (folderPath, name) => invoke('fs:create-directory', folderPath, name),
  iterateFolder: (folderPath) => invoke('fs:iterate-folder', folderPath),
  saveComments: (filePath, comments) => invoke('fs:save-comments', filePath, comments),
  writeMarkdown: (filePath, content, version) => invoke('fs:write-markdown', filePath, content, version),
  deleteDirectory: (folderPath) => invoke('fs:delete-directory', folderPath),
  openPath: (targetPath) => invoke('shell:open-path', targetPath),
  retryDelete: (taskId) => invoke('fs:retry-delete', taskId),
  cleanupTrash: () => invoke('fs:cleanup-trash'),
  getDocumentState: (filePath, version) => invoke('fs:get-document-state', filePath, version),
  setDocumentState: (filePath, status) => invoke('fs:set-document-state', filePath, status),
  getMcpSettings: () => invoke('mcp:get-settings'),
  saveMcpSettings: (settings) => invoke('mcp:save-settings', settings),
  getLaunchDirectory: () => invoke('app:launch-directory'),
  memoryList: (folderPath, options) => invoke('memory:list', folderPath, options),
  memoryAdd: (folderPath, fields) => invoke('memory:add', folderPath, fields),
  memoryUpdate: (folderPath, entryId, fields) => invoke('memory:update', folderPath, entryId, fields),
  memoryDelete: (folderPath, entryId) => invoke('memory:delete', folderPath, entryId),
  recordAdd: (folderPath, fields) => invoke('record:add', folderPath, fields),
  getInitialFolders: () => invoke('app:initial-folders'),
  getAppInfo: () => invoke('app:info'),
  getCapabilities: (folderPath) => invoke('app:capabilities', folderPath),
  getLastViewContext: () => invoke('app:last-view-context'),
  reportViewContext: (context) => invoke('app:update-view-context', context),
  onWorkspaceChanged: (handler) => subscribe('app:workspace-changed', handler),
  onConfirmDelete: (handler) => subscribe('app:confirm-delete', handler),
  respondConfirmDelete: (id, confirmed) => ipcRenderer.send('app:confirm-delete-response', { id, confirmed }),
  copyText: (text) => invoke('app:copy-text', text),
  windowControls: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    setZoom: (level) => ipcRenderer.send('window:set-zoom', level),
    onMaximizedChange: (handler) => subscribe('window:maximized', handler),
    onCloseRequested: (handler) => subscribe('window:close-requested', handler)
  }
});
