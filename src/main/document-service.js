const path = require('node:path');
const files = require('./files');
const database = require('./database');
const {
  getCapabilities,
  getInitialFolders,
  canTransitionStatus,
} = require('./policy');
const { createWorkspaceService } = require('./workspace');
const {
  requireCapability,
  getFolderStatus,
  requireStateCapability,
} = require('./access-policy');
const { enqueueWrite, isWriteTimedOut } = require('./storage/write-queue');
const { isOutsideRoot } = require('./storage/paths');
const deleteProtection = require('./storage/delete-protection');
const { entriesView } = require('./structured-entries');
const { getEntryConfig } = require('./entry-configs');

function createDocumentService(getRootDir, options = {}) {
  const workspace = createWorkspaceService(getRootDir, options);

  function rootOf(rootDir) {
    const root =
      typeof rootDir === 'string' && rootDir ? rootDir : getRootDir();
    if (typeof root !== 'string' || !root) {
      throw new Error('工作区未打开');
    }
    return root;
  }

  function folderOfFile(root, filePath) {
    const target = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(root, filePath);
    return path.dirname(target);
  }

  // GUI 拿到的是文件路径，核心 workspace 用 category + document 定位。
  // 文件位于 <root>/<category>/<document>/<file>。
  function keyOfFile(root, filePath) {
    const folder = folderOfFile(root, filePath);
    const relative = path.relative(root, folder);

    if (!relative || isOutsideRoot(relative)) {
      throw new Error('路径不在当前目录内');
    }

    const segments = relative.split(path.sep).filter(Boolean);
    if (segments.length < 2) {
      throw new Error('文件视图层级不正确');
    }

    return {
      category: segments.slice(0, -1).join('/'),
      document: segments[segments.length - 1],
    };
  }

  function auditTarget(root, value) {
    if (typeof value !== 'string' || !value) return '';
    const target = path.isAbsolute(value)
      ? value
      : path.resolve(root, value);
    const relative = path.relative(root, target);

    if (relative && !isOutsideRoot(relative)) {
      return relative.split(path.sep).join('/');
    }
    return value.split(path.sep).join('/');
  }

  const service = {
    workspace,

    audit: async (event = {}) =>
      database.appendAuditLog(event.rootDir || rootOf(), event),

    getInitialFolders,

    getCapabilities: (rootDir, folderPath, status) =>
      getCapabilities(rootOf(rootDir), folderPath, status),

    initializeFolders: (rootDir, folders) =>
      files.initializeFolders(rootOf(rootDir), folders),

    listFolders: (rootDir) => files.listFolders(rootOf(rootDir)),

    scanFolder: (rootDir, folderPath) =>
      files.scanFolder(rootOf(rootDir), folderPath),

    readMarkdown: (rootDir, filePath) =>
      files.readMarkdown(rootOf(rootDir), filePath),

    createMarkdown: async (rootDir, folderPath, baseName) => {
      const root = rootOf(rootDir);
      const caps = getCapabilities(root, folderPath);
      if (caps.capabilities?.createFile === false) {
        throw new Error('当前目录不支持新增文件');
      }
      requireCapability(root, folderPath, 'edit');
      const status = await getFolderStatus(root, folderPath);
      requireStateCapability(root, folderPath, status, 'canCreateDocument');
      return files.createMarkdown(root, folderPath, baseName);
    },

    createDirectory: async (rootDir, folderPath, name) => {
      const root = rootOf(rootDir);
      const caps = getCapabilities(root, folderPath);
      if (!caps.capabilities || caps.capabilities.edit !== true) {
        throw new Error('当前目录不支持该操作');
      }
      if (caps.capabilities?.createDirectory !== true) {
        throw new Error('当前目录不支持新增目录');
      }
      return files.createDirectory(root, folderPath, name);
    },

    iterateFolder: async (rootDir, folderPath) => {
      const root = rootOf(rootDir);
      requireCapability(root, folderPath, 'iterate');
      const status = await getFolderStatus(root, folderPath);
      requireStateCapability(root, folderPath, status, 'canIterate');
      return files.iterateFolder(root, folderPath);
    },

    saveComments: async (rootDir, filePath, comments) => {
      const root = rootOf(rootDir);
      const folder = folderOfFile(root, filePath);
      requireCapability(root, folder, 'comment');
      const status = await getFolderStatus(root, folder);
      const caps = getCapabilities(root, folder, status);
      const existing = await files.readMarkdown(root, filePath);
      const oldCount = Array.isArray(existing.comments)
        ? existing.comments.length
        : 0;
      const newCount = Array.isArray(comments) ? comments.length : 0;
      const key = newCount > oldCount ? 'canAddComment' : 'canModifyComment';
      if (!caps.state || caps.state[key] !== true) {
        throw new Error('当前状态不可修改评论');
      }
      return files.saveComments(root, filePath, comments);
    },

    writeMarkdown: async (rootDir, filePath, content) => {
      const root = rootOf(rootDir);
      const folder = folderOfFile(root, filePath);
      // GUI 源码模式（人用）；MCP 的 write_source 仍只认 writeSource。
      const caps = requireCapability(root, folder, 'guiSourceEdit');
      // 源码保存跳过状态校验；MCP 写入仍按状态限制。
      return files.writeMarkdownContent(root, filePath, content, {
        ignoreStatus: true,
        requireNoComments: caps.editMode === 'structured',
      });
    },

    listMemoryEntriesByFile: async (rootDir, filePath) => {
      const root = rootOf(rootDir);
      const data = await files.readMarkdown(root, filePath);
      return {
        entries: entriesView(
          data.content,
          getEntryConfig('project-memory')
        ),
      };
    },

    addMemoryEntryByFile: async (rootDir, filePath, fields) => {
      const root = rootOf(rootDir);
      const { category, document } = keyOfFile(root, filePath);
      const result = await workspace.patchEntry(category, document, {
        operation: 'insert',
        fields,
      });
      return result.entry;
    },

    updateMemoryEntryByFile: async (rootDir, filePath, entryId, fields) => {
      const root = rootOf(rootDir);
      const { category, document } = keyOfFile(root, filePath);
      const result = await workspace.patchEntry(category, document, {
        operation: 'update',
        entryId,
        fields,
      });
      return result.entry;
    },

    deleteMemoryEntryByFile: async (rootDir, filePath, entryId) => {
      const root = rootOf(rootDir);
      const { category, document } = keyOfFile(root, filePath);
      // GUI 已经用 window.confirm 确认过，这里跳过主进程的二次确认弹框。
      const result = await workspace.patchEntry(
        category,
        document,
        {
          operation: 'delete',
          entryId,
        },
        { skipConfirm: true }
      );
      return result.entry;
    },

    addStructuredEntryByFile: async (rootDir, filePath, typeId, fields) => {
      const root = rootOf(rootDir);
      const folder = folderOfFile(root, filePath);
      const caps = getCapabilities(root, folder);
      if (caps.typeId !== typeId) {
        throw new Error('文档类型与条目类型不匹配');
      }
      if (!caps.capabilities || caps.capabilities.writeEntries !== true) {
        throw new Error('当前文档不支持条目编辑');
      }

      const { category, document } = keyOfFile(root, filePath);
      const result = await workspace.patchEntry(category, document, {
        operation: 'insert',
        fields,
      });
      return result.entry;
    },

    deleteDirectory: async (rootDir, folderPath) => {
      const root = rootOf(rootDir);
      const startedAt = Date.now();
      const audit = (result, errorCode) =>
        service
          .audit({
            rootDir: root,
            actor: 'ui',
            action: 'deleteDirectory',
            target: auditTarget(root, folderPath),
            result,
            errorCode,
            detail: `durationMs=${Date.now() - startedAt}`,
          })
          .catch(() => {});

      try {
        const target = path.isAbsolute(folderPath)
          ? folderPath
          : path.resolve(root, folderPath);
        const relative = path.relative(root, target);

        if (!relative || isOutsideRoot(relative)) {
          throw new Error('路径不在当前目录内');
        }

        const segments = relative.split(path.sep).filter(Boolean);
        if (segments.length < 2) {
          throw new Error('一级目录不支持删除目录');
        }

        const document = segments[segments.length - 1];
        const category = segments.slice(0, -1).join('/');
        const result = await workspace.deleteDirectory(category, document);
        await audit('success');
        return result;
      } catch (error) {
        await audit('failure', error.code || 'E_IO');
        throw error;
      }
    },

    retryDelete: (rootDir, taskId) =>
      deleteProtection.retryDelete(rootOf(rootDir), taskId),

    cleanupTrash: (rootDir) =>
      deleteProtection.cleanupTrash(rootOf(rootDir)),

    getDocumentState: (rootDir, folderPath) =>
      files.getDocumentState(rootOf(rootDir), folderPath),

    setDocumentState: async (rootDir, folderPath, status) => {
      const root = rootOf(rootDir);
      const currentStatus = await getFolderStatus(root, folderPath);
      const caps = getCapabilities(root, folderPath, currentStatus);
      if (!caps.state || caps.state.canSetStatus !== true) {
        throw new Error('当前状态不可切换');
      }
      const allowed = caps.statuses?.allowed || [];
      if (!allowed.includes(status)) {
        throw new Error('当前目录不支持该状态');
      }
      if (!canTransitionStatus(currentStatus, status)) {
        throw new Error('状态只能向更高优先级切换，如需编辑请先迭代');
      }
      return files.setDocumentState(root, folderPath, status);
    },
  };

  for (const name of [
    'initializeFolders',
    'createMarkdown',
    'createDirectory',
    'iterateFolder',
    'saveComments',
    'writeMarkdown',
    'addMemoryEntryByFile',
    'updateMemoryEntryByFile',
    'deleteMemoryEntryByFile',
    'addStructuredEntryByFile',
    'setDocumentState',
    'retryDelete',
    'cleanupTrash',
  ]) {
    const original = service[name];
    service[name] = (...args) => {
      const root = rootOf(args[0]);
      return enqueueWrite(root, async () => {
        const startedAt = Date.now();
        const target = auditTarget(root, args[1]);

        try {
          const result = await original.apply(service, args);
          if (!isWriteTimedOut()) {
            await service
              .audit({
                rootDir: root,
                actor: 'ui',
                action: name,
                target,
                result: 'success',
                detail: `durationMs=${Date.now() - startedAt}`,
              })
              .catch(() => {});
          }
          return result;
        } catch (error) {
          if (!isWriteTimedOut()) {
            await service
              .audit({
                rootDir: root,
                actor: 'ui',
                action: name,
                target,
                result: 'failure',
                errorCode: error.code || 'E_IO',
                detail: `durationMs=${Date.now() - startedAt}`,
              })
              .catch(() => {});
          }
          throw error;
        }
      });
    };
  }

  return service;
}

module.exports = { createDocumentService };
