'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { ensureInside, toRelativePosix, validateName } = require('./storage/paths');
const { VERSIONED_FILE_PATTERN, STATUS } = require('./constants');
const { createError } = require('./errors');
const { now } = require('./time');
const { initializeWorkspace } = require('./storage/init-workspace');
const { getCapabilities } = require('./policy');
const { isRuleAllowed } = require('./access-policy');
const { countLines } = require('./storage/versions');

function newCommentId() {
  return `c-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/** GUI 门面：绝对路径 -> category/document，写队列与审计 */
class DocumentService {
  constructor({ rootDir, workspace, db, confirmHandler = null }) {
    this.root = path.resolve(rootDir);
    this.workspace = workspace;
    this.db = db;
    this.confirmHandler = confirmHandler;
  }

  parseLocation(targetPath) {
    const abs = path.resolve(String(targetPath || ''));
    ensureInside(this.root, abs);
    const relative = toRelativePosix(this.root, abs);
    if (!relative) throw createError('E_FORBIDDEN_PATH', '不能对工程根目录执行该操作');
    const segments = relative.split('/').filter(Boolean);
    const categoryInfo = this.workspace.files.findCategory(segments[0]);
    let document = null;
    if (segments.length >= 2) {
      document = this.workspace.files.findDocument(categoryInfo.absPath, segments[1]).name;
    }
    return {
      abs,
      relative,
      segments,
      category: categoryInfo.name,
      document,
      fileName: segments[segments.length - 1]
    };
  }

  parseFile(filePath) {
    const location = this.parseLocation(filePath);
    const match = VERSIONED_FILE_PATTERN.exec(location.fileName);
    return { ...location, version: match ? match[2] : '0.1' };
  }

  // ---------- 目录与文档 ----------

  listFolders() {
    return this.workspace.getFileView();
  }

  initializeFolders() {
    return initializeWorkspace(this.root);
  }

  getInitialFolders() {
    return this.workspace.files.listCategoryDirs().map((item) => item.name);
  }

  scanFolder(folderPath) {
    const location = this.parseLocation(folderPath);
    if (!location.document) {
      const info = this.workspace.getInfo(location.category, null, { verbose: true });
      return {
        kind: 'category',
        folderPath: location.abs,
        info,
        versions: [],
        actions: info.actions,
        forms: info.forms
      };
    }
    const info = this.workspace.getInfo(location.category, location.document, { verbose: true });
    const docInfo = this.workspace.resolveDocument(location.category, location.document);
    const versions = this.workspace.buildVersions(docInfo).map((item, index) => ({
      ...item,
      filePath: docInfo.versions[index] ? docInfo.versions[index].absPath : null
    }));
    return {
      kind: 'document',
      folderPath: location.abs,
      info,
      versions,
      actions: info.actions,
      forms: info.forms
    };
  }

  readMarkdown(filePath, version) {
    const location = this.parseFile(filePath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', '文件必须位于分类/文档目录下');
    const wanted = version || location.version;
    const source = this.workspace.readSource(location.category, location.document, { version: wanted });
    const comments = this.workspace.getComments(location.category, location.document, source.version);
    const status = this.workspace.getStatus(location.category, location.document, source.version);
    const typeInfo = this.workspace.getTypeInfo(location.category, location.document);
    return {
      category: location.category,
      document: location.document,
      version: source.version,
      fileName: source.fileName,
      filePath: path.join(this.root, ...location.segments.slice(0, -1), source.fileName),
      content: source.content,
      totalLines: source.totalLines,
      comments: comments.comments,
      status: status.status,
      statusLabel: status.label,
      statusInfo: status,
      typeId: typeInfo.typeId,
      versioned: typeInfo.versioned,
      structured: typeInfo.structured,
      commentable: typeInfo.commentable,
      capabilities: typeInfo.capabilities,
      editMode: typeInfo.editMode
    };
  }

  async createMarkdown(folderPath, name) {
    const location = this.parseLocation(folderPath);
    return this.workspace.createFile(location.category, name, { actor: 'ui' });
  }

  async createDirectory(folderPath, name) {
    const location = this.parseLocation(folderPath);
    if (location.segments.length === 1) {
      return this.workspace.createDirectory(location.category, name, { actor: 'ui' });
    }
    const typeInfo = this.workspace.getTypeInfo(location.category, location.document);
    return this.workspace.withWrite({
      action: 'create_directory',
      target: `${location.relative}/${name}`,
      actor: 'ui'
    }, async () => {
      if (!typeInfo.capabilities.createDirectory) {
        throw createError('E_CAPABILITY', '当前文档类型不支持创建子目录');
      }
      const directoryName = validateName(name);
      const target = path.join(location.abs, directoryName);
      ensureInside(this.root, target);
      if (fs.existsSync(target)) throw createError('E_EXISTS', `目录已存在：${directoryName}`);
      fs.mkdirSync(target, { recursive: true });
      return { category: location.category, name: directoryName };
    });
  }

  async iterateFolder(folderPath) {
    const location = this.parseLocation(folderPath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', '只能在文档上执行迭代');
    return this.workspace.iterateDocument(location.category, location.document, { actor: 'ui' });
  }

  async deleteDirectory(folderPath) {
    const location = this.parseLocation(folderPath);
    if (location.segments.length === 1) {
      return this.workspace.deleteDirectory(location.category, null, { actor: 'ui' });
    }
    if (!location.document) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    return this.workspace.deleteDirectory(location.category, location.document, { actor: 'ui' });
  }

  // ---------- 源码编辑 ----------

  async writeMarkdown(filePath, content, version) {
    const location = this.parseFile(filePath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', '文件必须位于分类/文档目录下');
    const typeInfo = this.workspace.getTypeInfo(location.category, location.document);
    return this.workspace.withWrite({
      action: 'write_markdown',
      target: location.relative,
      actor: 'ui'
    }, async () => {
      if (!typeInfo.capabilities.guiSourceEdit) {
        throw createError('E_CAPABILITY', '当前文档不支持源码编辑');
      }
      const docInfo = this.workspace.resolveDocument(location.category, location.document);
      const entryFile = this.workspace.resolveVersion(docInfo, version || location.version);
      if (!entryFile.isMax) throw createError('E_STATUS', '仅允许编辑最大版本');
      if (docInfo.type.structured) {
        const commentCount = this.db.countComments(this.workspace.files.relative(entryFile.absPath));
        if (commentCount > 0) {
          throw createError('E_COMMENT_EXISTS', '文档存在评论，无法使用源码编辑');
        }
      }
      this.workspace.files.writeText(entryFile.absPath, String(content ?? ''));
      return {
        category: location.category,
        document: location.document,
        version: entryFile.version,
        bytes: Buffer.byteLength(String(content ?? ''), 'utf8')
      };
    });
  }

  // ---------- 评论 ----------

  async saveComments(filePath, comments) {
    const location = this.parseFile(filePath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', '文件必须位于分类/文档目录下');
    const incoming = Array.isArray(comments) ? comments : [];
    const docInfo = this.workspace.resolveDocument(location.category, location.document);
    const entryFile = this.workspace.resolveVersion(docInfo, location.version);
    return this.workspace.withWrite({
      action: 'save_comments',
      target: this.workspace.files.relative(entryFile.absPath),
      actor: 'ui'
    }, async () => {
      if (!docInfo.type.commentable) throw createError('E_CAPABILITY', '当前文档类型不支持评论');
      const relative = this.workspace.files.relative(entryFile.absPath);
      const existing = this.db.listComments(relative);
      const existingById = new Map(existing.map((item) => [item.id, item]));
      const incomingIds = new Set(incoming.filter((item) => item && item.id).map((item) => item.id));
      const additions = incoming.filter((item) => !item.id || !existingById.has(item.id));
      const updates = incoming.filter((item) => {
        if (!item.id || !existingById.has(item.id)) return false;
        const old = existingById.get(item.id);
        return Number(item.line) !== old.line
          || String(item.quote ?? '') !== old.quote
          || String(item.text ?? '') !== old.text
          || String(item.role ?? '') !== old.role;
      });
      const removals = existing.filter((item) => !incomingIds.has(item.id));
      const status = this.workspace.statusForVersion(docInfo, entryFile);
      if (additions.length && !isRuleAllowed(docInfo.typeId, 'addComment', status)) {
        throw createError('E_STATUS', '当前状态不可添加评论');
      }
      if ((updates.length || removals.length) && !isRuleAllowed(docInfo.typeId, 'modifyComment', status)) {
        throw createError('E_STATUS', '当前状态不可修改评论');
      }
      const total = countLines(entryFile.content);
      for (const item of additions) {
        const line = Number(item.line);
        if (!Number.isInteger(line) || line < 1 || line > total) {
          throw createError('E_LINE_RANGE', `行号越界：${item.line}`);
        }
        this.db.insertComment({
          filePath: relative,
          commentId: item.id || newCommentId(),
          line,
          quote: item.quote === undefined ? '' : String(item.quote),
          text: String(item.text ?? ''),
          role: item.role === undefined ? '用户' : String(item.role),
          createdAt: item.createdAt || now()
        });
      }
      for (const item of updates) {
        const line = Number(item.line);
        if (!Number.isInteger(line) || line < 1 || line > total) {
          throw createError('E_LINE_RANGE', `行号越界：${item.line}`);
        }
        this.db.updateComment(relative, item.id, {
          line,
          quote: item.quote,
          text: item.text,
          role: item.role
        });
      }
      for (const item of removals) {
        this.db.deleteComment(relative, item.id);
      }
      const saved = this.db.listComments(relative);
      return { comments: saved, commentCount: saved.length };
    });
  }

  // ---------- 状态 ----------

  getDocumentState(filePath, version) {
    const location = this.parseFile(filePath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', '文件必须位于分类/文档目录下');
    return this.workspace.getStatus(location.category, location.document, version || location.version);
  }

  async setDocumentState(filePath, status) {
    const location = this.parseFile(filePath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', '文件必须位于分类/文档目录下');
    return this.workspace.setStatus(location.category, location.document, status, { actor: 'ui' });
  }

  // ---------- 结构化条目与记忆 ----------

  listEntries(folderPath, options = {}) {
    const location = this.parseLocation(folderPath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    return this.workspace.getEntries(location.category, location.document, options);
  }

  async recordAdd(folderPath, fields) {
    const location = this.parseLocation(folderPath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    return this.workspace.patchEntry(location.category, location.document, {
      operation: 'insert',
      title: fields && fields.title,
      fields: fields || {}
    }, { actor: 'ui' });
  }

  memoryList(folderPath, options = {}) {
    return this.listEntries(folderPath, options);
  }

  memoryAdd(folderPath, fields) {
    return this.recordAdd(folderPath, fields);
  }

  async memoryUpdate(folderPath, entryId, fields) {
    const location = this.parseLocation(folderPath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    return this.workspace.patchEntry(location.category, location.document, {
      operation: 'update',
      entryId: String(entryId),
      title: fields && fields.title,
      fields: fields || {}
    }, { actor: 'ui' });
  }

  async memoryDelete(folderPath, entryId) {
    const location = this.parseLocation(folderPath);
    if (!location.document) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    return this.workspace.patchEntry(location.category, location.document, {
      operation: 'delete',
      entryId: String(entryId)
    }, { actor: 'ui', skipConfirm: true });
  }

  // ---------- 能力与清理 ----------

  getCapabilities(folderPath) {
    const location = this.parseLocation(folderPath);
    const info = this.workspace.getTypeInfo(location.category, location.document);
    return {
      ...info,
      capabilities: getCapabilities(info.typeId)
    };
  }

  retryDelete(taskId) {
    return this.workspace.retryDelete(taskId, { actor: 'ui' });
  }

  cleanupTrash() {
    return this.workspace.cleanupTrash({ actor: 'ui' });
  }
}

module.exports = { DocumentService, STATUS };
