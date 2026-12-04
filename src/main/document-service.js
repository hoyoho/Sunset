const path = require('node:path');

const files = require('./files');
const database = require('./database');
const {
  getCapabilities: getPolicyCapabilities,
  getTypeInfo: getPolicyTypeInfo,
  getInitialFolders,
  canTransitionStatus
} = require('./policy');
const { createWorkspaceService } = require('./workspace');
const {
  requireCapability,
  getFolderStatus,
  requireStateCapability,
  requireSourceWrite
} = require('./access-policy');
const { enqueueWrite, isWriteTimedOut } = require('./storage/write-queue');
const {
  retryDelete: retryDeleteTask,
  cleanupTrash: cleanupTrashFiles
} = require('./storage/delete-protection');
const { entriesView } = require('./structured-entries');
const { getEntryConfig } = require('./entry-configs');

const STATUS = {
  STALE: 'stale',
  EDITABLE: 'editable',
  BASELINE: 'baseline',
  REVIEW: 'review'
};

function normalizeRootGetter(input) {
  if (typeof input === 'function') return input;
  if (typeof input === 'string') return () => input;
  if (input && typeof input === 'object' && typeof input.getRootDir === 'function') {
    return input.getRootDir;
  }
  if (input && typeof input === 'object') {
    return () => input.rootDir || input.root;
  }
  return () => null;
}

function normalizeLines(content) {
  const text = String(content ?? '').replace(/\r\n?/g, '\n');
  if (text === '') return [];
  return text.split('\n');
}

function countLines(content) {
  const lines = normalizeLines(content);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

function versionOfFileName(fileName) {
  const match = /^.+_v(\d+(?:\.\d+)*)\.md$/i.exec(String(fileName || ''));
  return match ? match[1] : '0.1';
}

function commentsOf(data) {
  if (!data || typeof data !== 'object') return [];
  return Array.isArray(data.comments) ? data.comments : [];
}

function commentIdOf(comment) {
  if (!comment || typeof comment !== 'object') return '';
  return String(comment.id || comment.commentId || '');
}

function statusOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return value.status || null;
}

function initialStatusOf(caps, versioned) {
  if (caps && caps.statuses && caps.statuses.initial) return caps.statuses.initial;
  return versioned ? STATUS.BASELINE : STATUS.EDITABLE;
}

function labelOf(caps, status) {
  const labels = caps && caps.statuses && caps.statuses.labels;
  return (labels && labels[status]) || status;
}

function sameFile(a, b) {
  if (!a || !b) return false;
  return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
}

function savedComments(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.comments)) return value.comments;
  return null;
}

/**
 * GUI 门面：把渲染进程的文件视图路径折算为 category/document，
 * 统一做能力/状态校验、写队列与审计。
 */
function createDocumentService(getRootDir, options = {}) {
  const rootGetter = normalizeRootGetter(getRootDir);
  const workspace = createWorkspaceService(rootGetter, options);

  function rootOf(rootDir) {
    const value = rootDir || rootGetter();
    if (!value) throw new Error('工作区未打开');
    return path.resolve(String(value));
  }

  function relativeSegments(root, targetPath) {
    const abs = path.resolve(String(targetPath || ''));
    const relative = path.relative(root, abs);
    if (!relative) return [];
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('路径不在当前目录内');
    }
    return relative.split(path.sep).filter(Boolean);
  }

  function folderOfFile(filePath) {
    return path.dirname(path.resolve(String(filePath || '')));
  }

  function keyOfFolder(folderPath, rootDir) {
    const root = rootOf(rootDir);
    const segments = relativeSegments(root, folderPath);
    if (segments.length < 1 || segments.length > 2) {
      throw new Error('文件视图层级不正确');
    }
    return {
      root,
      category: segments[0],
      document: segments[1] || null,
      absPath: path.resolve(String(folderPath)),
      relative: segments.join('/')
    };
  }

  function keyOfFile(filePath, rootDir) {
    const root = rootOf(rootDir);
    const segments = relativeSegments(root, filePath);
    if (segments.length !== 3) {
      throw new Error('文件视图层级不正确');
    }
    const absPath = path.resolve(String(filePath));
    return {
      root,
      category: segments[0],
      document: segments[1],
      fileName: segments[2],
      filePath: absPath,
      folderPath: path.dirname(absPath),
      relative: segments.join('/')
    };
  }

  async function audit(root, action, target, started) {
    try {
      await database.appendAuditLog(root, {
        actor: 'ui',
        action,
        target,
        result: 'success',
        detail: `durationMs=${Date.now() - started}`
      });
    } catch {
      /* 审计失败不得影响主流程 */
    }
  }

  async function auditFailure(root, action, target, started, error) {
    if (isWriteTimedOut()) return;
    try {
      await database.appendAuditLog(root, {
        actor: 'ui',
        action,
        target,
        result: 'failure',
        errorCode: (error && error.code) || 'E_TOOL',
        detail: `durationMs=${Date.now() - started}`
      });
    } catch {
      /* 审计失败不得影响主流程 */
    }
  }

  function withWrite(rootDir, action, target, operation) {
    const root = rootOf(rootDir);
    const started = Date.now();
    return enqueueWrite(root, operation)
      .then(async (result) => {
        await audit(root, action, target, started);
        return result;
      }, async (error) => {
        await auditFailure(root, action, target, started, error);
        throw error;
      });
  }

  // ---------- 目录与文档 ----------

  async function listFolders(rootDir) {
    return files.listFolders(rootOf(rootDir));
  }

  async function initializeFolders(rootDir, folderNames) {
    return files.initializeFolders(rootOf(rootDir), folderNames);
  }

  function initialFolders() {
    return getInitialFolders();
  }

  function getInitialFoldersForRoot(rootDir) {
    void rootDir;
    return initialFolders();
  }

  async function scanFolder(rootDir, folderPath) {
    const key = keyOfFolder(folderPath, rootDir);
    if (!key.document) {
      const info = await workspace.getInfo(key.category, null, { verbose: true });
      return {
        kind: 'category',
        exists: true,
        folderPath: key.absPath,
        info,
        versions: [],
        actions: info.actions || [],
        forms: info.forms || []
      };
    }
    const info = await workspace.getInfo(key.category, key.document, { verbose: true });
    return {
      kind: 'document',
      exists: true,
      folderPath: key.absPath,
      info,
      versions: info.versions || [],
      actions: info.actions || [],
      forms: info.forms || []
    };
  }

  async function readMarkdown(rootDir, filePath) {
    const key = keyOfFile(filePath, rootDir);
    const data = await files.readMarkdown(key.root, key.filePath);
    const content = data && typeof data.content === 'string' ? data.content : '';
    const comments = commentsOf(data);
    const fileName = (data && data.fileName) || key.fileName;

    const baseCaps = await getPolicyCapabilities(key.root, key.folderPath);
    const scan = await files.scanFolder(key.root, key.folderPath, {
      versioned: Boolean(baseCaps && baseCaps.versioned),
      documentName: key.document
    });
    const versions = scan && Array.isArray(scan.versions) ? scan.versions : [];
    const max = versions[0] || null;
    const isMax = max ? sameFile(max.filePath, key.filePath) : true;
    let status = STATUS.STALE;
    if (isMax) {
      const stored = await getFolderStatus(key.root, key.folderPath);
      status = statusOf(stored);
    }

    const caps = await getPolicyCapabilities(key.root, key.folderPath, status || undefined);
    const effectiveStatus = status || initialStatusOf(caps, caps && caps.versioned);
    return {
      category: key.category,
      document: key.document,
      version: versionOfFileName(fileName),
      fileName,
      filePath: key.filePath,
      sourceHash: data.sourceHash,
      commentRevision: database.commentRevision(comments),
      content,
      totalLines: countLines(content),
      comments,
      status: effectiveStatus,
      statusLabel: labelOf(caps, effectiveStatus),
      statusInfo: {
        status: effectiveStatus,
        label: labelOf(caps, effectiveStatus),
        commentCount: comments.length
      },
      typeId: caps && caps.typeId,
      versioned: Boolean(caps && caps.versioned),
      structured: Boolean(caps && caps.editMode === 'structured'),
      commentable: Boolean(caps && caps.capabilities && caps.capabilities.comment),
      capabilities: (caps && caps.capabilities) || {},
      editMode: caps && caps.editMode
    };
  }

  async function createMarkdown(rootDir, folderPath, name) {
    const key = keyOfFolder(folderPath, rootDir);
    return withWrite(key.root, 'createMarkdown', `${key.relative}/${name}`, async () => {
      await requireCapability(key.root, key.absPath, 'createFile');
      await requireStateCapability(key.root, key.absPath, 'canCreateDocument');
      const result = await files.createMarkdown(key.root, key.absPath, name);
      return {
        ...result,
        category: key.category,
        document: result.document || result.name || String(name || '').replace(/\.md$/i, ''),
        version: result.version || versionOfFileName(result.fileName)
      };
    });
  }

  async function createDirectory(rootDir, folderPath, name) {
    const key = keyOfFolder(folderPath, rootDir);
    return withWrite(key.root, 'createDirectory', `${key.relative}/${name}`, async () => {
      await requireCapability(key.root, key.absPath, 'edit');
      await requireCapability(key.root, key.absPath, 'createDirectory');
      const result = await files.createDirectory(key.root, key.absPath, name);
      return { category: key.category, ...result };
    });
  }

  async function iterateFolder(rootDir, folderPath) {
    const key = keyOfFolder(folderPath, rootDir);
    if (!key.document) throw new Error('只能在文档上执行迭代');
    return withWrite(key.root, 'iterateFolder', key.relative, async () => {
      return workspace.iterateDocument(key.category, key.document, { actor: 'ui' });
    });
  }

  async function deleteDirectory(rootDir, folderPath) {
    const key = keyOfFolder(folderPath, rootDir);
    if (!key.document) throw new Error('不能删除一级目录');
    return withWrite(key.root, 'deleteDirectory', key.relative, async () => {
      return workspace.deleteDirectory(key.category, key.document, {
        actor: 'ui',
        confirm: false
      });
    });
  }

  // ---------- 源码编辑 ----------

  async function writeMarkdown(rootDir, filePath, content, expectHash) {
    const key = keyOfFile(filePath, rootDir);
    return withWrite(key.root, 'writeMarkdown', key.relative, async () => {
      const constraints = await requireSourceWrite(key.root, key.folderPath, { fromGui: true });
      const text = String(content ?? '');
      const result = await files.writeMarkdownContent(key.root, key.filePath, text, {
        ignoreStatus: true,
        ...constraints,
        expectHash
      });
      return {
        category: key.category,
        document: key.document,
        version: versionOfFileName((result && result.fileName) || key.fileName),
        fileName: (result && result.fileName) || key.fileName,
        bytes: Buffer.byteLength(text, 'utf8'),
        sourceHash: result.sourceHash
      };
    });
  }

  // ---------- 评论 ----------

  async function saveComments(rootDir, filePath, comments, expectedRevision) {
    const key = keyOfFile(filePath, rootDir);
    const incoming = Array.isArray(comments) ? comments : [];
    return withWrite(key.root, 'saveComments', key.relative, async () => {
      const caps = await getPolicyCapabilities(key.root, key.folderPath);
      if (!caps || !caps.capabilities || !caps.capabilities.comment) {
        throw new Error('当前文档类型不支持评论');
      }
      const data = await files.readMarkdown(key.root, key.filePath);
      const existing = commentsOf(data);
      const total = countLines(data && data.content);
      const existingById = new Map(
        existing.filter((item) => commentIdOf(item)).map((item) => [commentIdOf(item), item])
      );
      const incomingIds = new Set(incoming.filter((item) => commentIdOf(item)).map(commentIdOf));
      const normalized = incoming.map((item) => {
        const id = commentIdOf(item);
        const line = Number(item && item.line);
        return {
          id,
          line: Number.isInteger(line) && line > 0 ? line : 1,
          quote: item && item.quote !== undefined ? String(item.quote) : '',
          text: item && item.text !== undefined ? String(item.text) : '',
          role: item && item.role !== undefined ? String(item.role) : '用户',
          createdAt: item && item.createdAt,
          updatedAt: item && item.updatedAt
        };
      });
      const additions = normalized.filter((item) => !item.id || !existingById.has(item.id));
      const updates = normalized.filter((item) => {
        if (!item.id || !existingById.has(item.id)) return false;
        const old = existingById.get(item.id);
        return item.line !== Number(old.line)
          || String(item.quote ?? '') !== String(old.quote ?? '')
          || String(item.text ?? '') !== String(old.text ?? '')
          || String(item.role ?? '') !== String(old.role ?? '');
      });
      const removals = existing.filter((item) => !incomingIds.has(commentIdOf(item)));

      for (const item of additions) {
        if (item.line < 1 || item.line > total) {
          throw new Error(`行号越界：${item.line}`);
        }
      }
      for (const item of updates) {
        if (item.line < 1 || item.line > total) {
          throw new Error(`行号越界：${item.line}`);
        }
      }

      if (additions.length) {
        await requireStateCapability(key.root, key.folderPath, 'canAddComment');
      }
      if (updates.length || removals.length) {
        await requireStateCapability(key.root, key.folderPath, 'canModifyComment');
      }

      const saved = await files.saveComments(key.root, key.filePath, normalized, expectedRevision);
      const stored = savedComments(saved) || normalized;
      return { comments: stored, commentCount: stored.length, commentRevision: database.commentRevision(stored) };
    });
  }

  // ---------- 状态 ----------

  async function getDocumentState(rootDir, filePath) {
    const target = String(filePath || '');
    const isFile = path.extname(target).toLowerCase() === '.md';
    let key;
    if (isFile) {
      key = keyOfFile(target, rootDir);
    } else {
      const folder = keyOfFolder(target, rootDir);
      if (!folder.document) throw new Error('文件视图层级不正确');
      key = { ...folder, fileName: null, filePath: null, folderPath: folder.absPath };
    }
    const caps = await getPolicyCapabilities(key.root, key.folderPath);
    const scan = await files.scanFolder(key.root, key.folderPath, {
      versioned: Boolean(caps && caps.versioned),
      documentName: key.document
    });
    const versions = scan && Array.isArray(scan.versions) ? scan.versions : [];
    const max = versions[0] || null;
    const isMax = isFile && max ? sameFile(max.filePath, key.filePath) : true;
    let stored = null;
    if (isMax) stored = await files.getDocumentState(key.root, key.folderPath);
    const status = isMax
      ? (statusOf(stored) || initialStatusOf(caps, caps && caps.versioned))
      : STATUS.STALE;
    return {
      ...(stored && typeof stored === 'object' ? stored : {}),
      status,
      label: labelOf(caps, status)
    };
  }

  async function setDocumentState(rootDir, filePath, status) {
    const key = keyOfFile(filePath, rootDir);
    const target = String(status || '');
    return withWrite(key.root, 'setDocumentState', key.relative, async () => {
      const currentStored = await getFolderStatus(key.root, key.folderPath);
      const baseCaps = await getPolicyCapabilities(key.root, key.folderPath);
      const current = statusOf(currentStored) || initialStatusOf(baseCaps, baseCaps && baseCaps.versioned);
      const caps = await getPolicyCapabilities(key.root, key.folderPath, current);
      await requireStateCapability(key.root, key.folderPath, 'canSetStatus');
      const allowed = (caps && caps.statuses && Array.isArray(caps.statuses.allowed))
        ? caps.statuses.allowed
        : [STATUS.BASELINE, STATUS.EDITABLE, STATUS.REVIEW];
      if (!allowed.includes(target)) {
        throw new Error(`无效状态：${target}`);
      }
      if (!canTransitionStatus(current, target)) {
        const suffix = target === STATUS.EDITABLE ? '，如需编辑请先迭代' : '';
        throw new Error(`状态不能从 ${current} 流转到 ${target}${suffix}`);
      }
      const result = await files.setDocumentState(key.root, key.folderPath, target);
      return {
        ...(result && typeof result === 'object' ? result : {}),
        status: target,
        label: labelOf(caps, target)
      };
    });
  }

  // ---------- 结构化条目与记忆 ----------

  async function listEntries(rootDir, folderPath, entriesOptions = {}) {
    const key = keyOfFolder(folderPath, rootDir);
    if (!key.document) throw new Error('document 不能为空');
    return workspace.getEntries(key.category, key.document, entriesOptions);
  }

  async function listMemoryEntriesByFile(rootDir, filePath) {
    const key = keyOfFile(filePath, rootDir);
    const config = getEntryConfig('project-memory');
    if (!config) return [];
    const data = await files.readMarkdown(key.root, key.filePath);
    const content = data && typeof data.content === 'string' ? data.content : '';
    return entriesView(content, config);
  }

  async function recordAdd(rootDir, filePath, typeId, fields) {
    if (typeId && typeof typeId === 'object') {
      fields = typeId;
      typeId = null;
    }
    const key = keyOfFile(filePath, rootDir);
    return withWrite(key.root, 'recordAdd', key.relative, async () => {
      const result = await workspace.patchEntry(key.category, key.document, {
        operation: 'insert',
        typeId,
        title: fields && fields.title,
        fields: fields || {}
      }, { actor: 'ui' });
      return result;
    });
  }

  async function memoryList(rootDir, filePath, memoryOptions = {}) {
    void memoryOptions;
    return listMemoryEntriesByFile(rootDir, filePath);
  }

  async function memoryAdd(rootDir, filePath, fields) {
    const key = keyOfFile(filePath, rootDir);
    return withWrite(key.root, 'memoryAdd', key.relative, async () => {
      const result = await workspace.patchEntry(key.category, key.document, {
        operation: 'insert',
        title: fields && fields.title,
        fields: fields || {}
      }, { actor: 'ui' });
      return result.entry;
    });
  }

  async function memoryUpdate(rootDir, filePath, entryId, fields) {
    const key = keyOfFile(filePath, rootDir);
    return withWrite(key.root, 'memoryUpdate', key.relative, async () => {
      const result = await workspace.patchEntry(key.category, key.document, {
        operation: 'update',
        entryId: String(entryId),
        title: fields && fields.title,
        fields: fields || {}
      }, { actor: 'ui' });
      return result.entry;
    });
  }

  async function memoryDelete(rootDir, filePath, entryId) {
    const key = keyOfFile(filePath, rootDir);
    return withWrite(key.root, 'memoryDelete', key.relative, async () => {
      const result = await workspace.patchEntry(key.category, key.document, {
        operation: 'delete',
        entryId: String(entryId)
      }, { actor: 'ui', skipConfirm: true });
      return result.entry;
    });
  }

  // ---------- 能力与清理 ----------

  async function getCapabilities(rootDir, folderPath, status) {
    const key = keyOfFolder(folderPath, rootDir);
    let effective = status === undefined || status === null || status === '' ? null : String(status);
    if (key.document && !effective) {
      effective = statusOf(await getFolderStatus(key.root, key.absPath));
    }
    if (key.document && !effective) {
      const info = await getPolicyTypeInfo(key.root, key.absPath);
      effective = info && info.statuses && info.statuses.initial
        ? info.statuses.initial
        : STATUS.BASELINE;
    }
    return getPolicyCapabilities(key.root, key.absPath, effective || undefined);
  }

  async function retryDelete(rootDir, taskId) {
    const root = rootOf(rootDir);
    return withWrite(root, 'retryDelete', String(taskId), async () => retryDeleteTask(root, String(taskId)));
  }

  async function cleanupTrash(rootDir) {
    const root = rootOf(rootDir);
    return withWrite(root, 'cleanupTrash', '.sunset/trash', async () => cleanupTrashFiles(root));
  }

  return {
    listFolders,
    initializeFolders,
    getInitialFolders: getInitialFoldersForRoot,
    scanFolder,
    readMarkdown,
    createMarkdown,
    createDirectory,
    iterateFolder,
    deleteDirectory,
    writeMarkdown,
    saveComments,
    getDocumentState,
    setDocumentState,
    listEntries,
    listMemoryEntriesByFile,
    recordAdd,
    memoryList,
    memoryAdd,
    memoryUpdate,
    memoryDelete,
    getCapabilities,
    retryDelete,
    cleanupTrash
  };
}

module.exports = { createDocumentService };
