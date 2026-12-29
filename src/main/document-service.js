const path = require('node:path');
const crypto = require('node:crypto');
const files = require('./files');
const { invalidateSessionFileMeta } = require('./workspace-session');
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
const { enqueueWrite } = require('./storage/write-queue');
const {
  assertRealPathWithinRoot,
  isOutsideRoot,
  samePath,
} = require('./storage/paths');
const { entriesView } = require('./structured-entries');
const { getEntryConfig } = require('./entry-configs');
const { diffLines } = require('./diff');
const { saveAssetFile, diffAssetDirs } = require('./storage/assets');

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

  function assertMatchesActiveRoot(root) {
    const active = getRootDir();
    if (typeof active !== 'string' || !active) {
      throw new Error('工作区未打开');
    }
    if (!samePath(root, active)) {
      throw new Error('目标路径不属于当前活动工作区');
    }
  }

  function folderOfFile(root, filePath) {
    const target = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(root, filePath);
    return files.documentFolderOfFile(target, root);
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

  const service = {
    workspace,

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

    readLogWindow: (rootDir, filePath, options) =>
      files.readLogWindow(rootOf(rootDir), filePath, options),

    readLogLine: (rootDir, filePath, lineNumber, options) =>
      files.readLogLine(rootOf(rootDir), filePath, lineNumber, options),

    searchLogFile: (rootDir, filePath, options) =>
      files.searchLogFile(rootOf(rootDir), filePath, options),

    diffMarkdown: async (rootDir, fromFilePath, toFilePath) => {
      const root = rootOf(rootDir);
      const [oldText, newText, assetChanges] = await Promise.all([
        files.readMarkdownText(root, fromFilePath),
        files.readMarkdownText(root, toFilePath),
        diffAssetDirs(
          root,
          path.dirname(files.resolveMarkdownPath(root, fromFilePath)),
          path.dirname(files.resolveMarkdownPath(root, toFilePath))
        ),
      ]);
      return {
        ...diffLines(oldText, newText, { context: 3 }),
        assetChanges,
      };
    },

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
      const targetFolder = files.isVersionDirName(path.basename(folderPath))
        ? path.dirname(folderPath)
        : folderPath;
      requireCapability(root, targetFolder, 'iterate');
      const status = await getFolderStatus(root, targetFolder);
      requireStateCapability(root, targetFolder, status, 'canIterate');
      return files.iterateFolder(root, targetFolder);
    },

    saveComments: async (rootDir, filePath, comments) => {
      if (!Array.isArray(comments)) {
        throw new Error('评论参数无效');
      }
      const root = rootOf(rootDir);
      const folder = folderOfFile(root, filePath);
      const caps = requireCapability(root, folder, 'comment');
      if (caps.versioned !== false) {
        const scan = await files.scanFolder(root, folder);
        const latest = scan.versions?.[0];
        if (!latest) throw new Error('未找到文档版本');
        const resolvedInput = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(root, filePath);
        if (!samePath(resolvedInput, latest.filePath)) {
          throw new Error('仅最新版本支持修改评论');
        }
      }
      const status = await getFolderStatus(root, folder);
      const stateCaps = getCapabilities(root, folder, status);
      const existing = await files.readMarkdown(root, filePath);
      const oldList = Array.isArray(existing.comments) ? existing.comments : [];
      const oldById = new Map();
      oldList.forEach((item, idx) => {
        const key = item && item.id ? `id:${item.id}` : `idx:${idx}`;
        oldById.set(key, item);
      });
      const lineCount = Math.max(String(existing.content || '').split('\n').length, 1);
      const newList = [];
      const seenInputIds = new Set();
      comments.forEach((rawItem, idx) => {
        if (!rawItem || typeof rawItem !== 'object') {
          throw new Error('评论项格式无效');
        }
        const text = typeof rawItem.text === 'string' ? rawItem.text.trim() : '';
        if (!text) {
          throw new Error('评论内容不能为空');
        }
        const lineNum = Math.trunc(Number(rawItem.line));
        const rawId = rawItem.id !== undefined && rawItem.id !== null ? String(rawItem.id).trim() : '';
        const prev = oldById.get(rawId ? `id:${rawId}` : `idx:${idx}`);
        const unchangedOutOfRange =
          prev && Number(prev.line) === lineNum && lineNum >= 1;
        if (
          !Number.isFinite(lineNum) ||
          lineNum < 1 ||
          (lineNum > lineCount && !unchangedOutOfRange)
        ) {
          throw new Error(`评论行号超出范围（1-${lineCount}）`);
        }
        if (rawId) {
          if (seenInputIds.has(rawId)) {
            throw new Error(`存在重复的评论 ID：${rawId}`);
          }
          seenInputIds.add(rawId);
        }
        const normalizedItem = {
          ...rawItem,
          line: lineNum,
          text,
        };
        if (rawId) {
          normalizedItem.id = rawId;
        } else {
          delete normalizedItem.id;
        }
        newList.push(normalizedItem);
      });
      let hasAdded = false;
      let hasModifiedOrDeleted = false;
      const seenKeys = new Set();
      newList.forEach((item, idx) => {
        const key = item && item.id ? `id:${item.id}` : `idx:${idx}`;
        const prev = oldById.get(key);
        if (!prev || seenKeys.has(key)) {
          hasAdded = true;
          return;
        }
        seenKeys.add(key);
        if (
          Number(prev.line) !== Number(item.line) ||
          String(prev.quote ?? '') !== String(item.quote ?? '') ||
          String(prev.text ?? '') !== String(item.text ?? '') ||
          String(prev.role ?? '') !== String(item.role ?? '')
        ) {
          hasModifiedOrDeleted = true;
        }
      });
      for (const key of oldById.keys()) {
        if (!seenKeys.has(key)) {
          hasModifiedOrDeleted = true;
          break;
        }
      }
      if (hasModifiedOrDeleted && (!stateCaps.state || stateCaps.state.canModifyComment !== true)) {
        throw new Error('当前状态不可修改评论');
      }
      if (hasAdded && (!stateCaps.state || stateCaps.state.canAddComment !== true)) {
        throw new Error('当前状态不可新增评论');
      }
      if (
        !hasAdded &&
        !hasModifiedOrDeleted &&
        (!stateCaps.state ||
          (stateCaps.state.canAddComment !== true && stateCaps.state.canModifyComment !== true))
      ) {
        throw new Error('当前状态不可修改评论');
      }
      const persistedList = newList.map((item) => {
        if (item.id) return item;
        let nextId;
        do {
          nextId = `gui-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        } while (seenInputIds.has(nextId));
        seenInputIds.add(nextId);
        return { ...item, id: nextId };
      });
      return files.saveComments(root, filePath, persistedList);
    },

    writeMarkdown: async (rootDir, filePath, content, baseContent, requireExactBase = false) => {
      const root = rootOf(rootDir);
      const folder = folderOfFile(root, filePath);
      // GUI 源码模式（人用）；MCP 的 write_source 仍只认 writeSource。
      const caps = requireCapability(root, folder, 'guiSourceEdit');
      if (baseContent !== undefined && typeof baseContent !== 'string') {
        throw new Error('缺少编辑前的文档内容，请重新打开文档');
      }
      const res = await files.writeMarkdownContent(root, filePath, content, {
        baseContent,
        requireExactBase,
        requireNoComments: caps.editMode === 'structured',
      });
      if (!res?.conflict) {
        invalidateSessionFileMeta(filePath);
      }
      return res;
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
      assertMatchesActiveRoot(root);
      const folder = folderOfFile(root, filePath);
      if (getCapabilities(root, folder).typeId !== 'project-memory') {
        throw new Error('当前文档不是项目记忆文档');
      }
      const { category, document } = keyOfFile(root, filePath);
      const result = await workspace.patchEntry(category, document, {
        operation: 'insert',
        fields,
      });
      return result.entry;
    },

    updateMemoryEntryByFile: async (rootDir, filePath, entryId, fields) => {
      const root = rootOf(rootDir);
      assertMatchesActiveRoot(root);
      const folder = folderOfFile(root, filePath);
      if (getCapabilities(root, folder).typeId !== 'project-memory') {
        throw new Error('当前文档不是项目记忆文档');
      }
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
      assertMatchesActiveRoot(root);
      const folder = folderOfFile(root, filePath);
      if (getCapabilities(root, folder).typeId !== 'project-memory') {
        throw new Error('当前文档不是项目记忆文档');
      }
      const { category, document } = keyOfFile(root, filePath);
      // GUI 已经用 SunsetConfirmModal 确认过，这里跳过主进程的二次确认弹框。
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
      assertMatchesActiveRoot(root);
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
      assertMatchesActiveRoot(root);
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
      return workspace.deleteDirectory(category, document);
    },

    getDocumentState: (rootDir, folderPath) =>
      files.getDocumentState(rootOf(rootDir), folderPath),

    setDocumentState: async (rootDir, folderPath, status, expectedFile) => {
      const root = rootOf(rootDir);
      if (expectedFile) {
        const { versions } = await files.scanFolder(root, folderPath);
        if (!versions[0] || !samePath(versions[0].filePath, expectedFile)) {
          throw new Error('已有更新版本，请切换到最新快照后再操作');
        }
      }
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
        throw new Error('请按编辑、评审、基线的顺序切换状态，如需修改请迭代新版本');
      }
      return files.setDocumentState(root, folderPath, status);
    },

    saveAssetByFile: async (rootDir, filePath, args = {}) => {
      const root = rootOf(rootDir);
      assertMatchesActiveRoot(root);
      const target = files.resolveMarkdownPath(root, filePath);
      await assertRealPathWithinRoot(root, target);
      const folder = folderOfFile(root, target);
      const caps = getCapabilities(root, folder);
      if (!caps.capabilities || (caps.capabilities.edit !== true && caps.capabilities.guiSourceEdit !== true)) {
        throw new Error('当前文档不支持上传附件');
      }
      await files.assertWritableLatest(root, target);
      const versionDir = path.dirname(target);
      return saveAssetFile(root, versionDir, args.name, {
        dataBase64: args.dataBase64,
        textContent: args.textContent,
        overwrite: args.overwrite !== false,
        allowSourcePath: false,
      });
    },
  };

  for (const name of [
    'initializeFolders',
    'createMarkdown',
    'createDirectory',
    'iterateFolder',
    'saveComments',
    'writeMarkdown',
    'saveAssetByFile',
    'addMemoryEntryByFile',
    'updateMemoryEntryByFile',
    'deleteMemoryEntryByFile',
    'addStructuredEntryByFile',
    'setDocumentState',
  ]) {
    const original = service[name];
    service[name] = (...args) =>
      enqueueWrite(rootOf(args[0]), () => original.apply(service, args));
  }

  return service;
}

module.exports = { createDocumentService };
