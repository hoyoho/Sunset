'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { Files } = require('./files');
const { now } = require('./time');
const { WriteQueue } = require('./storage/write-queue');
const { countLines } = require('./storage/versions');
const { validateName } = require('./storage/paths');
const { compareZh } = require('./storage/names');
const { createError } = require('./errors');
const { STATUS, STATUS_LABELS } = require('./constants');
const { getType, resolveTypeId } = require('./document-types');
const { getCapabilities, defaultStatus, statusLabel, statusChoices } = require('./policy');
const {
  isRuleAllowed,
  assertRule,
  assertCapability,
  assertForwardStatus,
  assertStatusFrom,
  isMcpStatus
} = require('./access-policy');
const { getEntryConfig } = require('./entry-configs');
const { getFieldGuide, getForm, ACTION_LABELS, FORM_TITLES } = require('./entry-schemas');
const structured = require('./structured-entries');
const { readSource: readSourceView, searchSource: searchSourceView } = require('./source-view');
const { parseOutline } = require('./memory');
const { replaceExact } = require('./markdown-edit');
const { nextVersion } = require('./version-utils');
const { allowedTools } = require('./mcp-tool-policy');

const COMMENT_BLOCK_MESSAGES = {
  [STATUS.STALE]: '非最大版本不可添加评论',
  [STATUS.EDITABLE]: '编辑状态不可添加评论',
  [STATUS.BASELINE]: '基线状态不可添加评论'
};

function normalizeVersionArg(version) {
  if (version === undefined || version === null || version === '') return null;
  return String(version);
}

function commentId() {
  return `c-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function buildState(typeId, status) {
  const rules = getType(typeId).rules;
  const has = (key) => (rules[key] || []).includes(status);
  return {
    canWriteSource: has('writeSource'),
    canWriteEntries: has('writeEntries'),
    canAddComment: has('addComment'),
    canModifyComment: has('modifyComment'),
    canIterate: has('iterate'),
    canDeleteDocument: has('deleteDocument'),
    canSetStatus: status !== STATUS.STALE && (rules.statusFrom || []).includes(status),
    canCreateDocument: (rules.createDocument || []).includes(null)
  };
}

function typeAction(typeId) {
  const form = getForm(typeId);
  if (!form) return null;
  return {
    typeId,
    label: ACTION_LABELS[typeId] || '增加条目',
    form: FORM_TITLES[typeId] || form.title
  };
}

class Workspace {
  constructor({ root, db, writeQueue = new WriteQueue(), confirmHandler = null }) {
    this.root = path.resolve(root);
    this.db = db;
    this.writeQueue = writeQueue;
    this.files = new Files({ root: this.root, db });
    this.confirmHandler = confirmHandler;
  }

  // ---------- 内部工具 ----------

  resolveCategory(category) {
    return this.files.findCategory(category);
  }

  resolveDocument(category, document) {
    const categoryInfo = this.files.findCategory(category);
    const documentInfo = this.files.findDocument(categoryInfo.absPath, document);
    const typeId = resolveTypeId(categoryInfo.name, documentInfo.name);
    const type = getType(typeId);
    const versions = this.files.versionsOf(documentInfo.absPath, {
      versioned: type.versioned,
      documentName: documentInfo.name
    });
    return {
      category: categoryInfo.name,
      categoryDir: categoryInfo.absPath,
      document: documentInfo.name,
      docDir: documentInfo.absPath,
      typeId,
      type,
      versions
    };
  }

  resolveVersion(info, version) {
    const requested = normalizeVersionArg(version);
    if (requested) return this.files.pickVersion(info.versions, requested);
    if (!info.versions.length) throw createError('E_VERSION_NOT_FOUND', '文档没有可用的 Markdown 文件');
    return info.versions[0];
  }

  statusForVersion(info, versionEntry) {
    if (!versionEntry || !versionEntry.isMax) return STATUS.STALE;
    const relative = this.files.relative(versionEntry.absPath);
    const state = this.db.getDocumentState(relative);
    return state ? state.status : defaultStatus(info.typeId, true);
  }

  currentStatus(info) {
    const max = info.versions[0];
    return max ? this.statusForVersion(info, max) : defaultStatus(info.typeId, true);
  }

  targetLabel(info) {
    return `${info.category}/${info.document}`;
  }

  async withWrite(meta, task) {
    const started = Date.now();
    const actor = meta.actor || 'agent';
    try {
      const result = await this.writeQueue.run(this.root, (ticket) => task(ticket), { timeoutMs: meta.timeoutMs });
      this.db.recordAudit({
        actor,
        action: meta.action,
        target: meta.target || this.root,
        result: 'success',
        detail: `durationMs=${Date.now() - started}`
      });
      return result;
    } catch (error) {
      if (!error.skipAudit) {
        this.db.recordAudit({
          actor,
          action: meta.action,
          target: meta.target || this.root,
          result: 'failure',
          errorCode: error.code || 'E_IO',
          detail: `durationMs=${Date.now() - started}`
        });
      }
      throw error;
    }
  }

  buildVersions(info) {
    const current = this.currentStatus(info);
    return info.versions.map((item) => {
      const status = item.isMax ? current : STATUS.STALE;
      const relative = this.files.relative(item.absPath);
      return {
        version: item.version,
        fileName: item.fileName,
        status,
        label: statusLabel(status),
        totalLines: item.totalLines,
        totalBytes: item.totalBytes,
        commentCount: this.db.countComments(relative),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt
      };
    });
  }

  // ---------- 目录与信息 ----------

  getFileView() {
    const buildDocumentNode = (dirPath, documentName, categoryName) => ({
      name: path.basename(dirPath),
      typeId: resolveTypeId(categoryName, documentName || path.basename(dirPath)),
      children: this.files.listDocumentDirs(dirPath).map((child) => (
        buildDocumentNode(child.absPath, documentName || child.name, categoryName)
      ))
    });
    const tree = this.files.listCategoryDirs().map((category) => ({
      name: category.name,
      typeId: resolveTypeId(category.name, null),
      children: this.files.listDocumentDirs(category.absPath).map((document) => (
        buildDocumentNode(document.absPath, document.name, category.name)
      ))
    }));
    return { tree };
  }

  getInfo(category, document, options = {}) {
    const verbose = options.verbose === true;
    if (!document) {
      const categoryInfo = this.files.findCategory(category);
      const typeId = resolveTypeId(categoryInfo.name, null);
      const type = getType(typeId);
      const capabilities = getCapabilities(typeId);
      if (!verbose) delete capabilities.guiSourceEdit;
      const info = {
        category: categoryInfo.name,
        document: null,
        typeId,
        label: type.label,
        editMode: type.editMode,
        versioned: type.versioned,
        capabilities,
        state: {
          canCreateDocument: (type.rules.createDocument || []).includes(null)
        },
        fieldGuide: [],
        latestVersion: null,
        updatedAt: '',
        commentCount: 0,
        createdAt: '',
        versions: []
      };
      if (verbose) {
        const action = typeAction(typeId);
        info.actions = action ? [action] : [];
        info.forms = getForm(typeId) ? [getForm(typeId)] : [];
        info.mcpTools = allowedTools(typeId);
        info.statusLabels = STATUS_LABELS;
        info.rules = type.rules;
      }
      return info;
    }

    const docInfo = this.resolveDocument(category, document);
    const max = docInfo.versions[0] || null;
    const status = max ? this.statusForVersion(docInfo, max) : defaultStatus(docInfo.typeId, true);
    const capabilities = getCapabilities(docInfo.typeId);
    if (!verbose) delete capabilities.guiSourceEdit;
    const relative = max ? this.files.relative(max.absPath) : '';
    const commentCount = max ? this.db.countComments(relative) : 0;
    const entries = docInfo.type.structured && max ? structured.parseDocument(max.content, docInfo.typeId).entries : null;
    const result = {
      category: docInfo.category,
      document: docInfo.document,
      typeId: docInfo.typeId,
      label: docInfo.type.label,
      editMode: docInfo.type.editMode,
      versioned: docInfo.type.versioned,
      capabilities,
      state: buildState(docInfo.typeId, status),
      fieldGuide: getFieldGuide(docInfo.typeId),
      latestVersion: max ? max.version : null,
      updatedAt: max ? max.updatedAt : ''
    };
    if (entries) result.entryCount = entries.length;
    if (verbose) {
      const action = typeAction(docInfo.typeId);
      result.actions = action ? [action] : [];
      result.forms = getForm(docInfo.typeId) ? [getForm(docInfo.typeId)] : [];
      result.mcpTools = allowedTools(docInfo.typeId);
      result.versions = this.buildVersions(docInfo);
      result.commentCount = commentCount;
      result.createdAt = max ? max.createdAt : '';
      result.statusLabels = STATUS_LABELS;
      result.rules = docInfo.type.rules;
      result.status = status;
      result.statusLabel = statusLabel(status);
      result.statusChoices = statusChoices(status);
      result.guiSourceEdit = capabilities.guiSourceEdit;
    }
    return result;
  }

  getTypeInfo(category, document) {
    const categoryInfo = this.files.findCategory(category);
    let documentName = null;
    if (document) {
      documentName = this.files.findDocument(categoryInfo.absPath, document).name;
    }
    const typeId = resolveTypeId(categoryInfo.name, documentName);
    const type = getType(typeId);
    return {
      category: categoryInfo.name,
      document: documentName,
      typeId,
      label: type.label,
      versioned: type.versioned,
      structured: type.structured,
      commentable: type.commentable,
      editMode: type.editMode,
      capabilities: getCapabilities(typeId),
      rules: type.rules,
      mcpTools: allowedTools(typeId)
    };
  }

  getOutline(category, document, version) {
    const info = this.resolveDocument(category, document);
    const entry = this.resolveVersion(info, version);
    return parseOutline(entry.content);
  }

  // ---------- 结构化条目 ----------

  getEntries(category, document, args = {}) {
    const info = this.resolveDocument(category, document);
    if (!info.type.structured) throw createError('E_NOT_STRUCTURED', '当前文档不是结构化文档');
    const entryFile = this.resolveVersion(info, args.version);
    const parsed = structured.parseDocument(entryFile.content, info.typeId);

    const limit = args.limit;
    if (limit !== undefined && limit !== null) {
      if (!Number.isInteger(Number(limit)) || Number(limit) <= 0) {
        throw createError('E_INVALID_ARGUMENT', 'limit 必须是正整数');
      }
    }
    const offset = args.offset === undefined || args.offset === null ? 0 : Number(args.offset);
    if (!Number.isInteger(offset) || offset < 0) {
      throw createError('E_INVALID_ARGUMENT', 'offset 必须是非负整数');
    }

    if (args.entryId) {
      const entry = parsed.entries.find((item) => item.id === String(args.entryId));
      if (!entry) throw createError('E_ENTRY_NOT_FOUND', `未找到条目：${args.entryId}`);
      const detail = {
        ...structured.toSkeleton(entry, info.typeId, { includeTags: args.includeTags !== false }),
        fields: structured.toFieldObject(entry, getEntryConfig(info.typeId))
      };
      return {
        category: info.category,
        document: info.document,
        version: entryFile.version,
        typeId: info.typeId,
        total: 1,
        returned: 1,
        entries: [detail]
      };
    }

    let filtered = parsed.entries;
    if (args.type !== undefined && args.type !== null && String(args.type).trim() !== '') {
      const wanted = String(args.type).trim();
      filtered = filtered.filter((entry) => (entry.fieldMap.type || '').trim() === wanted);
    }
    if (args.tag !== undefined && args.tag !== null && String(args.tag).trim() !== '') {
      const wanted = String(args.tag).trim();
      filtered = filtered.filter((entry) => structured.splitTags(entry.fieldMap.tags).includes(wanted));
    }

    const total = filtered.length;
    const start = offset;
    const end = limit ? start + Number(limit) : undefined;
    const page = filtered.slice(start, end);
    const entries = page.map((entry) => {
      const skeleton = structured.toSkeleton(entry, info.typeId, { includeTags: args.includeTags !== false });
      if (args.includeContent === true) {
        skeleton.fields = structured.toFieldObject(entry, getEntryConfig(info.typeId));
      }
      return skeleton;
    });
    return {
      category: info.category,
      document: info.document,
      version: entryFile.version,
      typeId: info.typeId,
      total,
      returned: entries.length,
      entries
    };
  }

  assertEntryHash(info, entryFile, entryId, expectHash) {
    if (!expectHash) return;
    const parsed = structured.parseDocument(entryFile.content, info.typeId);
    const entry = parsed.entries.find((item) => item.id === entryId);
    if (!entry) throw createError('E_ENTRY_NOT_FOUND', `未找到条目：${entryId}`);
    if (entry.hash !== String(expectHash)) {
      throw createError('E_HASH_MISMATCH', `条目已被修改（当前 hash ${entry.hash}），请重新读取后再改`);
    }
  }

  async patchEntry(category, document, args = {}, options = {}) {
    const operation = args.operation || 'update';
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'patch_entry',
      target: this.targetLabel(info),
      actor: options.actor
    }, async (ticket) => {
      if (!info.type.structured) throw createError('E_CAPABILITY', '自由文本请用 patch_source / write_source');
      assertCapability(info.typeId, 'writeEntries', '当前文档类型不支持条目编辑');
      const entryFile = this.resolveVersion(info, args.version);
      if (!entryFile.isMax) throw createError('E_STATUS', '仅允许编辑最大版本');
      const status = this.statusForVersion(info, entryFile);
      assertRule(info.typeId, 'writeEntries', status, '当前状态不可编辑，请先切换为编辑状态');
      const relative = this.files.relative(entryFile.absPath);

      if (['update', 'append', 'delete'].includes(operation) && args.expectHash) {
        this.assertEntryHash(info, entryFile, String(args.entryId || ''), args.expectHash);
      }

      let result;
      if (operation === 'insert') {
        result = structured.insertEntry(entryFile.content, info.typeId, args);
      } else if (operation === 'append') {
        result = structured.appendEntry(entryFile.content, info.typeId, args);
        this.db.remapCommentsForUpdate(relative, result.oldRange.startLine, result.oldRange.endLine, result.range.endLine);
      } else if (operation === 'delete') {
        if (info.typeId === 'project-memory' && options.skipConfirm !== true) {
          if (!this.confirmHandler) {
            throw createError('E_CONFIRM_REQUIRED', '删除记忆条目需要用户确认');
          }
          ticket.pause();
          let confirmed = false;
          try {
            confirmed = await this.confirmHandler({
              kind: 'delete-entry',
              category: info.category,
              document: info.document,
              entryId: String(args.entryId || ''),
              title: args.title || ''
            });
          } finally {
            ticket.resume();
          }
          if (!confirmed) throw createError('E_CONFIRM_CANCELLED', '已取消删除');
        }
        result = structured.deleteEntry(entryFile.content, info.typeId, args);
        const { startLine, endLine } = result.range;
        this.db.deleteCommentsInRange(relative, startLine, endLine);
        this.db.shiftCommentsAfter(relative, endLine, -(endLine - startLine + 1));
      } else if (operation === 'update') {
        result = structured.updateEntry(entryFile.content, info.typeId, args);
        this.db.remapCommentsForUpdate(relative, result.oldRange.startLine, result.oldRange.endLine, result.range.endLine);
      } else {
        throw createError('E_INVALID_ARGUMENT', `不支持的 operation：${operation}`);
      }

      this.files.writeText(entryFile.absPath, result.content);

      const payload = {
        category: info.category,
        document: info.document,
        version: entryFile.version,
        operation,
        entry: result.entry,
        changed: result.changed || [],
        range: result.range
      };
      if (result.similar) payload.similar = result.similar;
      if (result.appendedChars !== undefined) payload.appendedChars = result.appendedChars;
      return payload;
    });
  }

  async patchSource(category, document, args = {}, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'patch_source',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      if (info.type.structured) throw createError('E_CAPABILITY', '结构化文档请用 patch_entry');
      assertCapability(info.typeId, 'writeSource');
      const entryFile = this.resolveVersion(info, args.version);
      if (!entryFile.isMax) throw createError('E_STATUS', '仅允许编辑最大版本');
      const status = this.statusForVersion(info, entryFile);
      assertRule(info.typeId, 'writeSource', status, '当前状态不可编辑');
      const replaced = replaceExact(entryFile.content, args.oldString, args.newString, args.replaceAll === true);
      this.files.writeText(entryFile.absPath, replaced.content);
      return {
        category: info.category,
        document: info.document,
        version: entryFile.version,
        replaced: replaced.replaced,
        bytes: replaced.bytes
      };
    });
  }

  async iterateDocument(category, document, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'iterate_document',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      assertCapability(info.typeId, 'iterate', '当前文档不支持迭代');
      const max = info.versions[0];
      if (!max) throw createError('E_VERSION_NOT_FOUND', '文档没有可用的 Markdown 文件');
      const status = this.statusForVersion(info, max);
      assertRule(info.typeId, 'iterate', status, '当前状态不可迭代');
      const next = nextVersion(max.version);
      if (!next) throw createError('E_INVALID_VERSION', `无法计算下一版本：${max.version}`);
      const base = max.base || info.document;
      const fileName = `${base}_v${next}.md`;
      const target = path.join(info.docDir, fileName);
      if (fs.existsSync(target)) throw createError('E_EXISTS', `版本文件已存在：${fileName}`);
      this.files.writeText(target, max.content);
      this.db.setDocumentState(this.files.relative(target), STATUS.EDITABLE);
      return {
        category: info.category,
        document: info.document,
        version: next,
        sourceVersion: max.version,
        fileName
      };
    });
  }

  // ---------- 源码读取与写入 ----------

  readSource(category, document, options = {}) {
    const info = this.resolveDocument(category, document);
    const entryFile = this.resolveVersion(info, options.version);
    const relative = this.files.relative(entryFile.absPath);
    const comments = info.type.commentable ? this.db.listComments(relative) : [];
    const result = readSourceView(entryFile.content, { ...options, comments });
    return {
      category: info.category,
      document: info.document,
      version: entryFile.version,
      fileName: entryFile.fileName,
      ...result
    };
  }

  searchSource(category, document, options = {}) {
    const info = this.resolveDocument(category, document);
    const entryFile = this.resolveVersion(info, options.version);
    return searchSourceView(entryFile.content, options);
  }

  async writeSource(category, document, content, version, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'write_source',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      if (info.type.structured) throw createError('E_CAPABILITY', '结构化文档请用 patch_entry');
      assertCapability(info.typeId, 'writeSource');
      const entryFile = this.resolveVersion(info, version);
      if (!entryFile.isMax) throw createError('E_STATUS', '仅允许编辑最大版本');
      const status = this.statusForVersion(info, entryFile);
      assertRule(info.typeId, 'writeSource', status, '当前状态不可编辑');
      this.files.writeText(entryFile.absPath, String(content ?? ''));
      return {
        category: info.category,
        document: info.document,
        version: entryFile.version,
        bytes: Buffer.byteLength(String(content ?? ''), 'utf8')
      };
    });
  }

  // ---------- 评论 ----------

  getComments(category, document, version) {
    const info = this.resolveDocument(category, document);
    const entryFile = this.resolveVersion(info, version);
    if (!info.type.commentable) {
      return { category: info.category, document: info.document, version: entryFile.version, commentCount: 0, comments: [] };
    }
    const comments = this.db.listComments(this.files.relative(entryFile.absPath));
    return {
      category: info.category,
      document: info.document,
      version: entryFile.version,
      commentCount: comments.length,
      comments
    };
  }

  async addComment(category, document, args = {}, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'add_comment',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      if (!info.type.commentable) throw createError('E_CAPABILITY', '当前文档类型不支持评论');
      const entryFile = this.resolveVersion(info, args.version);
      const status = this.statusForVersion(info, entryFile);
      if (!isRuleAllowed(info.typeId, 'addComment', status)) {
        throw createError('E_STATUS', COMMENT_BLOCK_MESSAGES[status] || '当前状态不可添加评论');
      }
      const text = String(args.text ?? '');
      if (!text.trim()) throw createError('E_REQUIRED_FIELD', '评论内容不能为空');
      const total = countLines(entryFile.content);
      const line = Number(args.line);
      if (!Number.isInteger(line) || line < 1 || line > total) {
        throw createError('E_LINE_RANGE', `行号越界：${args.line}（文档共 ${total} 行）`);
      }
      const relative = this.files.relative(entryFile.absPath);
      const comment = this.db.insertComment({
        filePath: relative,
        commentId: commentId(),
        line,
        quote: args.quote === undefined ? '' : String(args.quote),
        text,
        role: args.role === undefined ? 'agent' : String(args.role)
      });
      return {
        category: info.category,
        document: info.document,
        version: entryFile.version,
        comment,
        commentCount: this.db.countComments(relative)
      };
    });
  }

  async updateComment(category, document, args = {}, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'update_comment',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      if (!info.type.commentable) throw createError('E_CAPABILITY', '当前文档类型不支持评论');
      const entryFile = this.resolveVersion(info, args.version);
      const status = this.statusForVersion(info, entryFile);
      if (!isRuleAllowed(info.typeId, 'modifyComment', status)) {
        throw createError('E_STATUS', '当前状态不可修改评论');
      }
      const relative = this.files.relative(entryFile.absPath);
      const existing = this.db.getComment(relative, String(args.commentId));
      if (!existing) throw createError('E_COMMENT_NOT_FOUND', `未找到评论：${args.commentId}`);
      let line = existing.line;
      if (args.line !== undefined) {
        line = Number(args.line);
        const total = countLines(entryFile.content);
        if (!Number.isInteger(line) || line < 1 || line > total) {
          throw createError('E_LINE_RANGE', `行号越界：${args.line}（文档共 ${total} 行）`);
        }
      }
      const comment = this.db.updateComment(relative, existing.commentId, {
        line,
        text: args.text,
        quote: args.quote,
        role: args.role
      });
      return {
        category: info.category,
        document: info.document,
        version: entryFile.version,
        comment,
        commentCount: this.db.countComments(relative)
      };
    });
  }

  async deleteComment(category, document, args = {}, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'delete_comment',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      if (!info.type.commentable) throw createError('E_CAPABILITY', '当前文档类型不支持评论');
      const entryFile = this.resolveVersion(info, args.version);
      const status = this.statusForVersion(info, entryFile);
      if (!isRuleAllowed(info.typeId, 'modifyComment', status)) {
        throw createError('E_STATUS', '当前状态不可修改评论');
      }
      const relative = this.files.relative(entryFile.absPath);
      const removed = this.db.deleteComment(relative, String(args.commentId));
      if (!removed) throw createError('E_COMMENT_NOT_FOUND', `未找到评论：${args.commentId}`);
      return { commentCount: this.db.countComments(relative) };
    });
  }

  // ---------- 状态 ----------

  getStatus(category, document, version) {
    const info = this.resolveDocument(category, document);
    const entryFile = this.resolveVersion(info, version);
    const status = this.statusForVersion(info, entryFile);
    return {
      category: info.category,
      document: info.document,
      version: entryFile.version,
      status,
      label: statusLabel(status),
      commentCount: this.db.countComments(this.files.relative(entryFile.absPath)),
      createdAt: entryFile.createdAt,
      updatedAt: entryFile.updatedAt
    };
  }

  async setStatus(category, document, status, options = {}) {
    const info = this.resolveDocument(category, document);
    return this.withWrite({
      action: 'set_status',
      target: this.targetLabel(info),
      actor: options.actor
    }, async () => {
      const target = String(status || '');
      if (![STATUS.EDITABLE, STATUS.REVIEW, STATUS.BASELINE].includes(target)) {
        throw createError('E_INVALID_STATUS', `无效状态：${target}`);
      }
      if (options.actor === 'agent' && !isMcpStatus(target)) {
        throw createError('E_STATUS', 'MCP 只允许把状态设置为 baseline 或 review');
      }
      const max = info.versions[0];
      if (!max) throw createError('E_VERSION_NOT_FOUND', '文档没有可用的 Markdown 文件');
      const current = this.statusForVersion(info, max);
      assertStatusFrom(info.typeId, current);
      assertForwardStatus(current, target);
      this.db.setDocumentState(this.files.relative(max.absPath), target, now());
      return {
        category: info.category,
        document: info.document,
        version: max.version,
        status: target,
        label: statusLabel(target)
      };
    });
  }

  // ---------- 文件与目录 ----------

  async createFile(category, name, options = {}) {
    const categoryInfo = this.files.findCategory(category);
    const documentName = validateName(name, { stripExtension: true });
    const typeId = resolveTypeId(categoryInfo.name, documentName);
    const type = getType(typeId);
    return this.withWrite({
      action: 'create_file',
      target: `${categoryInfo.name}/${documentName}`,
      actor: options.actor
    }, async () => {
      if (!(type.rules.createDocument || []).includes(null)) {
        throw createError('E_STATUS', '当前类型不允许新建文档');
      }
      const docDir = path.join(categoryInfo.absPath, documentName);
      if (fs.existsSync(docDir)) throw createError('E_EXISTS', `文档已存在：${documentName}`);
      fs.mkdirSync(docDir, { recursive: true });
      const fileName = type.versioned ? `${documentName}_v0.1.md` : `${documentName}.md`;
      const filePath = path.join(docDir, fileName);
      this.files.writeText(filePath, '');
      this.db.setDocumentState(this.files.relative(filePath), STATUS.EDITABLE);
      return {
        category: categoryInfo.name,
        document: documentName,
        version: '0.1',
        fileName
      };
    });
  }

  async createDirectory(category, name, options = {}) {
    const categoryInfo = this.files.findCategory(category);
    const typeId = resolveTypeId(categoryInfo.name, null);
    return this.withWrite({
      action: 'create_directory',
      target: `${categoryInfo.name}/${name}`,
      actor: options.actor
    }, async () => {
      assertCapability(typeId, 'createDirectory', '当前分类不支持创建子目录');
      const directoryName = validateName(name);
      const target = path.join(categoryInfo.absPath, directoryName);
      if (fs.existsSync(target)) throw createError('E_EXISTS', `目录已存在：${directoryName}`);
      fs.mkdirSync(target, { recursive: true });
      return { category: categoryInfo.name, name: directoryName };
    });
  }

  async deleteDirectory(category, document, options = {}) {
    const categoryInfo = this.files.findCategory(category);
    return this.withWrite({
      action: 'delete_directory',
      target: document ? `${categoryInfo.name}/${document}` : categoryInfo.name,
      actor: options.actor
    }, async () => {
      if (!document) {
        const children = fs.readdirSync(categoryInfo.absPath);
        if (children.length > 0) throw createError('E_CATEGORY_NOT_EMPTY', '分类目录非空，无法删除');
        await this.files.deleteProtection.deletePath(categoryInfo.absPath);
        return { deleted: true, category: categoryInfo.name };
      }
      return this.deleteDocumentDirectory(categoryInfo.name, document);
    });
  }

  async deleteFile(category, document, options = {}) {
    const categoryInfo = this.files.findCategory(category);
    if (!document) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    return this.withWrite({
      action: 'delete_file',
      target: `${categoryInfo.name}/${document}`,
      actor: options.actor
    }, async () => this.deleteDocumentDirectory(categoryInfo.name, document));
  }

  async deleteDocumentDirectory(categoryName, document) {
    const info = this.resolveDocument(categoryName, document);
    assertCapability(info.typeId, 'delete', '当前文档类型不允许删除');
    const status = this.currentStatus(info);
    assertRule(info.typeId, 'deleteDocument', status, '当前状态不可删除文档');
    await this.files.deleteProtection.deletePath(info.docDir);
    return { deleted: true, category: info.category, document: info.document };
  }

  async retryDelete(taskId, options = {}) {
    return this.withWrite({
      action: 'retry_delete',
      target: String(taskId),
      actor: options.actor || 'system'
    }, async () => this.files.deleteProtection.retryDelete(String(taskId)));
  }

  async cleanupTrash(options = {}) {
    return this.withWrite({
      action: 'cleanup_trash',
      target: '.sunset/trash',
      actor: options.actor || 'system'
    }, async () => this.files.deleteProtection.cleanupTrash());
  }

  // ---------- 项目记忆快捷操作 ----------

  memoryList(category, document, options = {}) {
    return this.getEntries(category, document, options);
  }

  async memoryAdd(category, document, fields, options = {}) {
    return this.patchEntry(category, document, {
      operation: 'insert',
      title: fields.title,
      fields
    }, options);
  }

  async memoryUpdate(category, document, entryId, fields, options = {}) {
    return this.patchEntry(category, document, { operation: 'update', entryId, fields }, options);
  }

  async memoryDelete(category, document, entryId, options = {}) {
    return this.patchEntry(category, document, { operation: 'delete', entryId }, options);
  }
}

module.exports = { Workspace, buildState, compareZh };
