const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const files = require('./files');
const { STATUS_LABELS, getTypeForFolderPath } = require('./document-types');
const {
  getCapabilities: getPolicyCapabilities,
  getTypeInfo: getPolicyTypeInfo,
  canTransitionStatus
} = require('./policy');
const {
  requireCapability,
  requireStateCapability
} = require('./access-policy');
const {
  enqueueWrite,
  pauseWriteTimeout,
  resumeWriteTimeout
} = require('./storage/write-queue');
const {
  entriesView,
  entrySummaries,
  countEntries,
  findEntry,
  findEntryView,
  updateEntry,
  appendEntry,
  insertEntry,
  deleteEntry,
  similarEntries
} = require('./structured-entries');
const { getEntryConfig } = require('./entry-configs');
const {
  readSourceView,
  searchSourceView,
  normalizeLines
} = require('./source-view');
const { parseOutline } = require('./memory');
const { replaceExact } = require('./markdown-edit');
const { nextVersion } = require('./version-utils');
const { stamp } = require('./time');
const { normalizeName } = require('./storage/names');

const STATUS = {
  STALE: 'stale',
  EDITABLE: 'editable',
  BASELINE: 'baseline',
  REVIEW: 'review'
};

const BRIEF_INFO_KEYS = [
  'category',
  'document',
  'typeId',
  'editMode',
  'versioned',
  'capabilities',
  'state',
  'status',
  'statusLabel',
  'statuses',
  'mcpStatusTo',
  'fieldGuide',
  'latestVersion',
  'updatedAt',
  'createdAt',
  'totalLines',
  'totalBytes',
  'commentCount',
  'entryCount'
];

function normalizeRootGetter(input, options = {}) {
  if (typeof input === 'function') {
    return { getRootDir: input, options };
  }
  if (typeof input === 'string') {
    return { getRootDir: () => input, options };
  }
  if (input && typeof input === 'object') {
    const value = typeof input.getRootDir === 'function'
      ? input.getRootDir
      : () => input.rootDir || input.root;
    return {
      getRootDir: value,
      options: {
        confirmHandler: input.confirmHandler || options.confirmHandler || null
      }
    };
  }
  return { getRootDir: () => null, options };
}

function typeIdOf(type) {
  return (type && (type.typeId || type.id)) || 'default';
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status;
}

function initialStatus(type) {
  if (type && type.statuses && type.statuses.initial) return type.statuses.initial;
  return type && type.versioned ? STATUS.BASELINE : STATUS.EDITABLE;
}

function statusOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return value.status || null;
}

function contentOf(data) {
  if (typeof data === 'string') return data;
  return data && typeof data.content === 'string' ? data.content : '';
}

function commentsOf(data) {
  if (!data || typeof data !== 'object') return [];
  return Array.isArray(data.comments) ? data.comments : [];
}

function fileNameOf(data, fallback) {
  if (data && typeof data === 'object' && data.fileName) return data.fileName;
  return fallback || '';
}

function commentIdOf(comment) {
  if (!comment || typeof comment !== 'object') return '';
  return String(comment.id || comment.commentId || '');
}

function countLines(content) {
  const lines = normalizeLines(content);
  return lines.length;
}

function sameFile(a, b) {
  if (!a || !b) return false;
  return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
}

function entryList(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.entries)) return value.entries;
  return [];
}

function commentsFromSaved(saved) {
  if (Array.isArray(saved)) return saved;
  if (saved && Array.isArray(saved.comments)) return saved.comments;
  return null;
}

function stripTags(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const { tags, ...rest } = entry;
  return rest;
}

function mcpCapabilities(rawCapabilities, tools) {
  const { guiSourceEdit, ...rest } = { ...(rawCapabilities || {}) };
  const list = Array.isArray(tools) ? tools : [];
  rest.writeSource = list.includes('write_source');
  rest.writeEntries = list.includes('patch_entry');
  return rest;
}

function mcpState(state, tools) {
  const list = Array.isArray(tools) ? tools : [];
  const result = { ...(state || {}) };
  if (Object.prototype.hasOwnProperty.call(result, 'canWriteSource')) {
    result.canWriteSource = result.canWriteSource && list.includes('write_source');
  }
  if (Object.prototype.hasOwnProperty.call(result, 'canWriteEntries')) {
    result.canWriteEntries = result.canWriteEntries && list.includes('patch_entry');
  }
  return result;
}

function briefInfo(info) {
  const result = {};
  for (const key of BRIEF_INFO_KEYS) {
    if (info[key] !== undefined) result[key] = info[key];
  }
  return result;
}

function mcpStatusToOf(bundle) {
  const candidates = [
    bundle.caps && bundle.caps.mcpStatusTo,
    bundle.caps && bundle.caps.statuses && bundle.caps.statuses.mcpStatusTo,
    bundle.caps && bundle.caps.rules && bundle.caps.rules.mcpStatusTo,
    bundle.type && bundle.type.rules && bundle.type.rules.mcpStatusTo
  ];
  for (const value of candidates) {
    if (Array.isArray(value)) return value;
  }
  return null;
}

async function fileTimes(filePath) {
  try {
    const stat = await fs.stat(filePath);
    const birthtime = stat.birthtime instanceof Date && stat.birthtime.getTime() > 0
      ? stat.birthtime
      : stat.ctime;
    return {
      createdAt: stamp(birthtime),
      updatedAt: stamp(stat.mtime)
    };
  } catch {
    return { createdAt: '', updatedAt: '' };
  }
}

function shiftCommentsAfterDeletion(comments, startLine, endLine) {
  const start = Number(startLine);
  const end = Number(endLine);
  return (comments || [])
    .filter((comment) => {
      const line = Number(comment && comment.line);
      return !(Number.isInteger(line) && line >= start && line <= end);
    })
    .map((comment) => {
      const line = Number(comment.line);
      if (Number.isInteger(line) && line > end) {
        return { ...comment, line: line - (end - start + 1) };
      }
      return comment;
    });
}

function shiftCommentsAfterUpdate(comments, oldRange, newRange) {
  if (!oldRange || !newRange) return comments || [];
  const oldEnd = Number(oldRange.endLine);
  const newEnd = Number(newRange.endLine);
  const delta = newEnd - oldEnd;
  return (comments || []).map((comment) => {
    let line = Number(comment.line);
    if (!Number.isInteger(line)) return comment;
    if (line > oldEnd) line += delta;
    if (line > Number(newRange.startLine) && line > newEnd) line = newEnd;
    if (line < 1) line = 1;
    return line === Number(comment.line) ? comment : { ...comment, line };
  });
}

function selectEntries(entries, options = {}) {
  let filtered = Array.isArray(entries) ? entries.slice() : [];
  if (options.type !== undefined && options.type !== null && String(options.type).trim() !== '') {
    const wanted = String(options.type).trim();
    filtered = filtered.filter((entry) => String(entry && entry.type !== undefined ? entry.type : '').trim() === wanted);
  }
  if (options.tag !== undefined && options.tag !== null && String(options.tag).trim() !== '') {
    const wanted = String(options.tag).trim();
    filtered = filtered.filter((entry) => {
      const tags = entry && entry.tags;
      if (Array.isArray(tags)) return tags.includes(wanted);
      return String(tags || '')
        .split(/[,，]/)
        .map((item) => item.trim())
        .includes(wanted);
    });
  }
  const offset = options.offset === undefined || options.offset === null ? 0 : Number(options.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error('offset 必须是非负整数');
  }
  let limit;
  if (options.limit !== undefined && options.limit !== null) {
    limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error('limit 必须是正整数');
    }
  }
  const total = filtered.length;
  const page = limit ? filtered.slice(offset, offset + limit) : filtered.slice(offset);
  return { total, entries: page };
}

function commentsChanged(before, after) {
  if (before === after) return false;
  if (before.length !== after.length) return true;
  return after.some((comment, index) => {
    const previous = before[index] || {};
    return commentIdOf(previous) !== commentIdOf(comment)
      || Number(previous.line) !== Number(comment.line)
      || String(previous.quote ?? '') !== String(comment.quote ?? '')
      || String(previous.text ?? '') !== String(comment.text ?? '')
      || String(previous.role ?? '') !== String(comment.role ?? '');
  });
}

/**
 * 工作区服务：MCP 与 GUI 共用的目录/文档/条目/评论操作门面。
 * 所有方法均为异步，并按根目录串行化写操作。
 */
function createWorkspaceService(input, options = {}) {
  const { getRootDir, options: mergedOptions } = normalizeRootGetter(input, options);
  const confirmHandler = mergedOptions.confirmHandler || null;

  function rootOf(rootDir) {
    const value = rootDir || (typeof getRootDir === 'function' ? getRootDir() : getRootDir);
    if (!value) throw new Error('工作区未打开');
    return path.resolve(String(value));
  }

  function getRoot() {
    return rootOf(null);
  }

  function categoryPath(category) {
    const text = String(category ?? '').trim();
    if (!text) throw new Error('category 不能为空');
    const segments = text.split(/[\\/]+/).filter(Boolean);
    if (!segments.length) throw new Error('category 不能为空');
    return path.join(getRoot(), ...segments.map((segment) => normalizeName(segment, { field: '分类名称' })));
  }

  function folderOf(category, document) {
    const base = categoryPath(category);
    if (document === undefined || document === null || String(document).trim() === '') return base;
    return path.join(base, normalizeName(String(document), { field: '文档名称' }));
  }

  function targetLabel(category, document) {
    return document ? `${category}/${document}` : String(category);
  }

  function assertLatest(state) {
    if (!state.target) throw new Error('文档没有可用的 Markdown 文件');
    if (!state.max || !sameFile(state.target.filePath, state.max.filePath)) {
      throw new Error('仅允许编辑最大版本');
    }
  }

  async function capabilityBundle(folderPath, status) {
    const type = getTypeForFolderPath(getRoot(), folderPath);
    const caps = await getPolicyCapabilities(getRoot(), folderPath, status);
    const typeId = (caps && caps.typeId) || typeIdOf(type);
    const tools = (caps && caps.mcpTools) || type.mcpTools || [];
    return {
      type,
      typeId,
      tools,
      caps: caps || {},
      capabilities: (caps && caps.capabilities) || type.capabilities || {},
      state: (caps && caps.state) || {},
      statuses: (caps && caps.statuses) || type.statuses || {},
      fieldGuide: (caps && caps.fieldGuide) || [],
      actions: (caps && caps.actions) || type.actions,
      forms: (caps && caps.forms) || type.forms,
      rules: (caps && caps.rules) || type.rules,
      mcpStatusTo: mcpStatusToOf({ caps, type })
    };
  }

  async function versionState(category, document, version) {
    if (document === undefined || document === null || String(document).trim() === '') {
      throw new Error('document 不能为空');
    }
    const root = getRoot();
    const folderPath = folderOf(category, document);
    const type = getTypeForFolderPath(root, folderPath);
    const scan = await files.scanFolder(root, folderPath, { versioned: Boolean(type.versioned) });
    const versions = scan && Array.isArray(scan.versions) ? scan.versions : [];
    const max = versions[0] || null;
    const requested = version === undefined || version === null || version === '' ? null : String(version);
    let target = max;
    if (requested) {
      target = versions.find((item) => String(item.version) === requested) || null;
      if (!target) throw new Error(`版本不存在：${requested}`);
    }
    let status = initialStatus(type);
    if (target && max) {
      if (!sameFile(target.filePath, max.filePath)) {
        status = STATUS.STALE;
      } else {
        const stored = await files.getDocumentState(root, folderPath);
        status = statusOf(stored) || initialStatus(type);
      }
    }
    return {
      root,
      category,
      document,
      folderPath,
      type,
      typeId: typeIdOf(type),
      versions,
      max,
      target,
      status
    };
  }

  async function readData(state) {
    if (!state.target) throw new Error('文档没有可用的 Markdown 文件');
    return files.readMarkdown(state.root, state.target.filePath);
  }

  async function buildVersions(state) {
    const commentable = state.type && state.type.capabilities
      ? state.type.capabilities.comment === true
      : false;
    return Promise.all(state.versions.map(async (item, index) => {
      const data = await files.readMarkdown(state.root, item.filePath);
      const content = contentOf(data);
      const times = await fileTimes(item.filePath);
      const status = index === 0 ? state.status : STATUS.STALE;
      const commentCount = commentable
        ? await files.countComments(state.root, item.filePath)
        : 0;
      return {
        version: item.version,
        fileName: item.fileName,
        filePath: item.filePath,
        status,
        label: statusLabel(status),
        totalLines: countLines(content),
        totalBytes: Buffer.byteLength(content, 'utf8'),
        commentCount,
        createdAt: times.createdAt,
        updatedAt: times.updatedAt
      };
    }));
  }

  async function buildFileViewNode(node, root) {
    const nodePath = node.path || '';
    const type = nodePath ? getTypeForFolderPath(root, nodePath) : null;
    const record = {
      name: node.name,
      typeId: type ? typeIdOf(type) : 'default',
      path: nodePath,
      children: []
    };
    let outline = null;
    if (nodePath && type) {
      try {
        const scan = await files.scanFolder(root, nodePath, {
          versioned: type.versioned === true,
          documentName: node.name
        });
        if (scan && scan.exists && Array.isArray(scan.versions) && scan.versions.length) {
          const data = await files.readMarkdown(root, scan.versions[0].filePath);
          outline = parseOutline(contentOf(data));
        }
      } catch {
        /* 无法读取的目录不阻断文件视图 */
      }
    }
    if (outline) record.outline = outline;
    if (Array.isArray(node.children) && node.children.length) {
      record.children = await Promise.all(node.children.map((child) => buildFileViewNode(child, root)));
    }
    return record;
  }

  async function getFileView() {
    const root = getRoot();
    const listed = await files.listFolders(root);
    const nodes = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.tree) ? listed.tree : []);
    return { tree: await Promise.all(nodes.map((node) => buildFileViewNode(node, root))) };
  }

  async function getInfo(category, document, infoOptions = {}) {
    const verbose = infoOptions.verbose === true;
    if (document === undefined || document === null || String(document).trim() === '') {
      const root = getRoot();
      const folderPath = categoryPath(category);
      const bundle = await capabilityBundle(folderPath, null);
      const info = {
        category,
        document: null,
        typeId: bundle.typeId,
        editMode: bundle.type.editMode,
        versioned: bundle.type.versioned === true,
        capabilities: mcpCapabilities(bundle.capabilities, bundle.tools),
        state: { canCreateDocument: bundle.state.canCreateDocument === true },
        statuses: bundle.statuses,
        fieldGuide: [],
        latestVersion: null,
        updatedAt: '',
        createdAt: '',
        commentCount: 0
      };
      if (bundle.mcpStatusTo) info.mcpStatusTo = bundle.mcpStatusTo;
      if (verbose) {
        info.actions = bundle.actions || [];
        info.forms = bundle.forms || [];
        info.mcpTools = bundle.tools;
        info.rules = bundle.rules;
        info.versions = [];
      }
      return verbose ? info : briefInfo(info);
    }

    const state = await versionState(category, document);
    const bundle = await capabilityBundle(state.folderPath, state.status);
    const versions = await buildVersions(state);
    const latest = versions[0] || null;
    const data = state.target ? await readData(state) : null;
    const content = contentOf(data);
    const config = state.type.editMode === 'structured' ? getEntryConfig(bundle.typeId) : null;
    const info = {
      category: state.category,
      document: state.document,
      typeId: bundle.typeId,
      editMode: state.type.editMode,
      versioned: state.type.versioned === true,
      capabilities: mcpCapabilities(bundle.capabilities, bundle.tools),
      state: mcpState(bundle.state, bundle.tools),
      status: state.status,
      statusLabel: statusLabel(state.status),
      statuses: bundle.statuses,
      fieldGuide: bundle.fieldGuide,
      latestVersion: state.max ? state.max.version : null,
      updatedAt: latest ? latest.updatedAt : '',
      createdAt: latest ? latest.createdAt : '',
      totalLines: latest ? latest.totalLines : 0,
      totalBytes: latest ? latest.totalBytes : 0,
      commentCount: latest ? latest.commentCount : 0
    };
    if (bundle.mcpStatusTo) info.mcpStatusTo = bundle.mcpStatusTo;
    if (config) info.entryCount = countEntries(content, config);
    if (verbose) {
      info.actions = bundle.actions || [];
      info.forms = bundle.forms || [];
      info.mcpTools = bundle.tools;
      info.rules = bundle.rules;
      info.versions = versions;
    }
    return verbose ? info : briefInfo(info);
  }

  async function getTypeInfo(category, document) {
    const folderPath = document ? folderOf(category, document) : categoryPath(category);
    return getPolicyTypeInfo(getRoot(), folderPath);
  }

  async function getOutline(category, document, version) {
    const state = await versionState(category, document, version);
    const data = await readData(state);
    return parseOutline(contentOf(data));
  }

  async function getEntries(category, document, args = {}) {
    const state = await versionState(category, document, args.version);
    if (state.type.editMode !== 'structured') throw new Error('当前文档不是结构化文档');
    const config = getEntryConfig(state.typeId);
    if (!config) throw new Error('当前文档不是结构化文档');
    const data = await readData(state);
    const content = contentOf(data);
    const includeTags = args.includeTags !== false;

    if (args.entryId) {
      const view = findEntryView(content, config, String(args.entryId));
      if (!view) throw new Error(`未找到条目：${args.entryId}`);
      return {
        category: state.category,
        document: state.document,
        version: state.target.version,
        typeId: state.typeId,
        total: 1,
        returned: 1,
        entries: [includeTags ? view : stripTags(view)]
      };
    }

    const entries = args.includeContent === true
      ? entryList(entriesView(content, config))
      : entryList(entrySummaries(content, config));
    const normalized = includeTags ? entries : entries.map(stripTags);
    const page = selectEntries(normalized, args);
    return {
      category: state.category,
      document: state.document,
      version: state.target.version,
      typeId: state.typeId,
      total: page.total,
      returned: page.entries.length,
      entries: page.entries
    };
  }

  function entryRange(view) {
    if (!view) return null;
    return { startLine: Number(view.line), endLine: Number(view.endLine) };
  }

  async function patchEntry(category, document, args = {}, operationOptions = {}) {
    return enqueueWrite(getRoot(), async () => {
      const operation = args.operation || 'update';
      const state = await versionState(category, document, args.version);
      if (!state.type.editMode === 'structured') {
        throw new Error('自由文本请用 patch_source / write_source');
      }
      await requireCapability(state.root, state.folderPath, 'writeEntries');
      await requireStateCapability(state.root, state.folderPath, 'canWriteEntries');
      assertLatest(state);
      const config = getEntryConfig(state.typeId);
      if (!config) throw new Error('当前文档不是结构化文档');
      const data = await readData(state);
      const content = contentOf(data);
      const entryId = args.entryId === undefined || args.entryId === null ? '' : String(args.entryId);
      let before = null;
      if (entryId) {
        before = findEntryView(content, config, entryId);
        if (!before) throw new Error(`未找到条目：${entryId}`);
      }

      if (['update', 'append', 'delete'].includes(operation) && args.expectHash) {
        if (!before) throw new Error(`未找到条目：${entryId}`);
        if (String(before.hash) !== String(args.expectHash)) {
          throw new Error(`条目已被修改（当前 hash ${before.hash}），请重新读取后再改`);
        }
      }

      let result;
      let changed = [];
      let similar = [];

      if (operation === 'insert') {
        const fields = { ...(args.fields && typeof args.fields === 'object' ? args.fields : {}) };
        if (args.title !== undefined) fields.title = args.title;
        if (fields.title === undefined) throw new Error('标题不能为空');
        const summaries = entryList(entrySummaries(content, config));
        similar = similarEntries(String(fields.title || ''), summaries);
        result = insertEntry(content, fields, config);
      } else if (operation === 'append') {
        const fieldKey = args.fieldKey || args.field || 'content';
        result = appendEntry(content, entryId, String(args.text ?? ''), config, fieldKey);
        changed = [fieldKey];
      } else if (operation === 'delete') {
        if (state.typeId === 'project-memory' && operationOptions.skipConfirm !== true) {
          if (!confirmHandler) throw new Error('删除记忆条目需要用户确认');
          pauseWriteTimeout();
          let confirmed = false;
          try {
            confirmed = await confirmHandler({
              kind: 'delete-entry',
              category: state.category,
              document: state.document,
              entryId,
              title: args.title || (before && before.title) || ''
            });
          } finally {
            resumeWriteTimeout();
          }
          if (!confirmed) throw new Error('已取消删除');
        }
        result = deleteEntry(content, entryId, config);
      } else if (operation === 'update') {
        result = updateEntry(content, entryId, {
          title: args.title,
          fields: args.fields
        }, config);
        if (before && args.title !== undefined && String(args.title) !== String(before.title)) {
          changed.push('title');
        }
        const fields = args.fields && typeof args.fields === 'object' ? args.fields : {};
        const oldFields = (before && before.fields) || {};
        for (const key of Object.keys(fields)) {
          if (key === config.idKey) continue;
          const next = fields[key] === undefined || fields[key] === null ? '' : String(fields[key]);
          const current = oldFields[key] === undefined || oldFields[key] === null ? '' : String(oldFields[key]);
          if (next !== current) changed.push(key);
        }
      } else {
        throw new Error(`不支持的 operation：${operation}`);
      }

      const writePath = state.target.filePath;
      const oldRange = result.oldRange || (before ? entryRange(before) : null);
      let newRange = result.newRange || result.range || (result.entry ? entryRange(result.entry) : null);
      let entry = result.entry;
      if (!entry && entryId) {
        const after = findEntryView(result.content, config, entryId);
        if (after) {
          entry = after;
          if (!newRange) newRange = entryRange(after);
        }
      }
      if (!entry && operation === 'delete') entry = before;
      let comments = commentsOf(data);
      let nextComments = comments;
      if (operation === 'delete') {
        const range = result.range || oldRange;
        if (range) nextComments = shiftCommentsAfterDeletion(comments, range.startLine, range.endLine);
      } else if (operation === 'update' || operation === 'append') {
        if (oldRange && newRange) nextComments = shiftCommentsAfterUpdate(comments, oldRange, newRange);
      }

      await files.writeMarkdownContent(state.root, writePath, result.content);
      if (commentsChanged(comments, nextComments)) {
        await files.saveComments(state.root, writePath, nextComments);
      }

      const payload = {
        category: state.category,
        document: state.document,
        version: state.target.version,
        operation,
        entry,
        changed
      };
      if (similar && similar.length) payload.similar = similar;
      if (result.appendedChars !== undefined) payload.appendedChars = result.appendedChars;
      if (newRange) payload.range = newRange;
      return payload;
    });
  }

  async function patchSource(category, document, args = {}, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document, args.version);
      if (state.type.editMode === 'structured') throw new Error('结构化文档请用 patch_entry');
      await requireCapability(state.root, state.folderPath, 'writeSource');
      await requireStateCapability(state.root, state.folderPath, 'canWriteSource');
      assertLatest(state);
      const data = await readData(state);
      const replaced = replaceExact(
        contentOf(data),
        args.oldString,
        args.newString,
        args.replaceAll === true
      );
      await files.writeMarkdownContent(state.root, state.target.filePath, replaced.content);
      return {
        category: state.category,
        document: state.document,
        version: state.target.version,
        replaced: replaced.replaced,
        bytes: Buffer.byteLength(String(replaced.content ?? ''), 'utf8')
      };
    });
  }

  async function readSource(category, document, sourceOptions = {}) {
    const state = await versionState(category, document, sourceOptions.version);
    const data = await readData(state);
    const options = { ...sourceOptions };
    if (options.withNumbers === undefined && options.numbered !== undefined) {
      options.withNumbers = options.numbered === true;
    }
    const result = readSourceView(contentOf(data), options);
    return {
      category: state.category,
      document: state.document,
      version: state.target.version,
      fileName: fileNameOf(data, state.target.fileName),
      ...result
    };
  }

  async function searchSource(category, document, sourceOptions = {}) {
    const state = await versionState(category, document, sourceOptions.version);
    const data = await readData(state);
    return searchSourceView(contentOf(data), sourceOptions.query, sourceOptions);
  }

  async function writeSource(category, document, content, version, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document, version);
      if (state.type.editMode === 'structured') throw new Error('结构化文档请用 patch_entry');
      await requireCapability(state.root, state.folderPath, 'writeSource');
      await requireStateCapability(state.root, state.folderPath, 'canWriteSource');
      assertLatest(state);
      const text = String(content ?? '');
      await files.writeMarkdownContent(state.root, state.target.filePath, text);
      return {
        category: state.category,
        document: state.document,
        version: state.target.version,
        bytes: Buffer.byteLength(text, 'utf8')
      };
    });
  }

  async function getComments(category, document, version) {
    const state = await versionState(category, document, version);
    const data = await readData(state);
    const comments = commentsOf(data);
    return {
      category: state.category,
      document: state.document,
      version: state.target.version,
      commentCount: comments.length,
      comments
    };
  }

  async function addComment(category, document, args = {}, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document, args.version);
      await requireCapability(state.root, state.folderPath, 'comment');
      await requireStateCapability(state.root, state.folderPath, 'canAddComment');
      const data = await readData(state);
      const content = contentOf(data);
      const text = String(args.text ?? '');
      if (!text.trim()) throw new Error('评论内容不能为空');
      const total = countLines(content);
      const line = Number(args.line);
      if (!Number.isInteger(line) || line < 1 || line > total) {
        throw new Error(`行号越界：${args.line}（文档共 ${total} 行）`);
      }
      const lines = normalizeLines(content);
      const sourceLine = lines[line - 1] || '';
      const quote = args.quote === undefined
        ? sourceLine.replace(/\s+/g, ' ').trim().slice(0, 60)
        : String(args.quote);
      const comment = {
        id: `mcp-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
        line,
        quote,
        text,
        role: args.role === undefined ? 'agent' : String(args.role),
        createdAt: stamp(),
        updatedAt: stamp()
      };
      const comments = [...commentsOf(data), comment];
      const saved = await files.saveComments(state.root, state.target.filePath, comments);
      const stored = commentsFromSaved(saved) || comments;
      return {
        category: state.category,
        document: state.document,
        version: state.target.version,
        comment: stored.find((item) => commentIdOf(item) === comment.id) || comment,
        commentCount: stored.length
      };
    });
  }

  async function updateComment(category, document, args = {}, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document, args.version);
      await requireCapability(state.root, state.folderPath, 'comment');
      await requireStateCapability(state.root, state.folderPath, 'canModifyComment');
      const data = await readData(state);
      const comments = commentsOf(data);
      const commentId = String(args.commentId ?? '');
      const index = comments.findIndex((item) => commentIdOf(item) === commentId);
      if (index < 0) throw new Error(`未找到评论：${args.commentId}`);
      const current = comments[index];
      let line = Number(current.line);
      if (args.line !== undefined) {
        const total = countLines(contentOf(data));
        line = Number(args.line);
        if (!Number.isInteger(line) || line < 1 || line > total) {
          throw new Error(`行号越界：${args.line}（文档共 ${total} 行）`);
        }
      }
      const next = {
        ...current,
        line,
        quote: args.quote === undefined ? current.quote : String(args.quote),
        text: args.text === undefined ? current.text : String(args.text),
        role: args.role === undefined ? current.role : String(args.role),
        updatedAt: stamp()
      };
      comments[index] = next;
      const saved = await files.saveComments(state.root, state.target.filePath, comments);
      const stored = commentsFromSaved(saved) || comments;
      return {
        category: state.category,
        document: state.document,
        version: state.target.version,
        comment: stored.find((item) => commentIdOf(item) === commentId) || next,
        commentCount: stored.length
      };
    });
  }

  async function deleteComment(category, document, args = {}, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document, args.version);
      await requireCapability(state.root, state.folderPath, 'comment');
      await requireStateCapability(state.root, state.folderPath, 'canModifyComment');
      const data = await readData(state);
      const comments = commentsOf(data);
      const commentId = String(args.commentId ?? '');
      const next = comments.filter((item) => commentIdOf(item) !== commentId);
      if (next.length === comments.length) throw new Error(`未找到评论：${args.commentId}`);
      const saved = await files.saveComments(state.root, state.target.filePath, next);
      const stored = commentsFromSaved(saved) || next;
      return {
        category: state.category,
        document: state.document,
        version: state.target.version,
        commentCount: stored.length
      };
    });
  }

  async function getStatus(category, document, version) {
    const state = await versionState(category, document, version);
    const data = await readData(state);
    const comments = commentsOf(data);
    const times = await fileTimes(state.target.filePath);
    return {
      category: state.category,
      document: state.document,
      version: state.target.version,
      status: state.status,
      label: statusLabel(state.status),
      commentCount: comments.length,
      createdAt: times.createdAt,
      updatedAt: times.updatedAt
    };
  }

  async function setStatus(category, document, status, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document);
      const target = String(status || '');
      await requireStateCapability(state.root, state.folderPath, 'mcpCanSetStatus');
      const bundle = await capabilityBundle(state.folderPath, state.status);
      const allowed = bundle.mcpStatusTo || [];
      if (![STATUS.EDITABLE, STATUS.REVIEW, STATUS.BASELINE].includes(target)) {
        throw new Error(`无效状态：${target}`);
      }
      if (allowed.length && !allowed.includes(target)) {
        throw new Error('MCP 只允许把状态设置为 baseline 或 review');
      }
      if (!canTransitionStatus(state.status, target)) {
        throw new Error(`状态不能从 ${state.status} 流转到 ${target}`);
      }
      assertLatest(state);
      await files.setDocumentState(state.root, state.folderPath, target);
      return {
        category: state.category,
        document: state.document,
        version: state.max.version,
        status: target,
        label: statusLabel(target)
      };
    });
  }

  async function createFile(category, name, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const folderPath = categoryPath(category);
      await requireCapability(getRoot(), folderPath, 'createFile');
      await requireStateCapability(getRoot(), folderPath, 'canCreateDocument');
      const result = await files.createMarkdown(getRoot(), folderPath, name);
      return { category, ...result };
    });
  }

  async function createDirectory(category, name, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const folderPath = categoryPath(category);
      await requireCapability(getRoot(), folderPath, 'edit');
      await requireCapability(getRoot(), folderPath, 'createDirectory');
      const result = await files.createDirectory(getRoot(), folderPath, name);
      return { category, ...result };
    });
  }

  async function iterateDocument(category, document, operationOptions = {}) {
    void operationOptions;
    return enqueueWrite(getRoot(), async () => {
      const state = await versionState(category, document);
      if (!state.type.versioned) throw new Error('当前文档不支持迭代');
      await requireCapability(state.root, state.folderPath, 'iterate');
      await requireStateCapability(state.root, state.folderPath, 'canIterate');
      assertLatest(state);
      const result = await files.iterateFolder(state.root, state.folderPath);
      return {
        category: state.category,
        document: state.document,
        ...result
      };
    });
  }

  async function deleteTarget(category, document, operationOptions = {}) {
    return enqueueWrite(getRoot(), async () => {
      const folderPath = document ? folderOf(category, document) : categoryPath(category);
      await requireCapability(getRoot(), folderPath, 'delete');
      if (document) {
        await requireStateCapability(getRoot(), folderPath, 'canDeleteDocument');
      } else {
        let children = [];
        try {
          children = await fs.readdir(folderPath);
        } catch {
          throw new Error('目录不存在');
        }
        if (children.length > 0) throw new Error('分类目录非空，无法删除');
      }
      const skipConfirm = operationOptions.skipConfirm === true || operationOptions.confirm === false;
      if (!skipConfirm && confirmHandler) {
        pauseWriteTimeout();
        let confirmed = false;
        try {
          confirmed = await confirmHandler({
            kind: 'delete-directory',
            category,
            document: document || '',
            folderPath,
            depth: document ? 2 : 1
          });
        } finally {
          resumeWriteTimeout();
        }
        if (!confirmed) throw new Error('用户取消删除');
      }
      const result = await files.deleteDirectory(getRoot(), folderPath);
      return {
        deleted: true,
        category,
        document: document || null,
        ...result
      };
    });
  }

  function deleteDirectory(category, document, operationOptions = {}) {
    return deleteTarget(category, document, operationOptions);
  }

  function deleteFile(category, document, operationOptions = {}) {
    return deleteTarget(category, document, operationOptions);
  }

  async function memoryList(category, document, listOptions = {}) {
    return getEntries(category, document, listOptions);
  }

  async function memoryAdd(category, document, fields, operationOptions = {}) {
    return patchEntry(category, document, {
      operation: 'insert',
      title: fields && fields.title,
      fields
    }, operationOptions);
  }

  async function memoryUpdate(category, document, entryId, fields, operationOptions = {}) {
    return patchEntry(category, document, {
      operation: 'update',
      entryId,
      title: fields && fields.title,
      fields
    }, operationOptions);
  }

  async function memoryDelete(category, document, entryId, operationOptions = {}) {
    return patchEntry(category, document, {
      operation: 'delete',
      entryId
    }, operationOptions);
  }

  return {
    getRoot,
    getFileView,
    getInfo,
    getTypeInfo,
    getOutline,
    getEntries,
    patchEntry,
    patchSource,
    readSource,
    searchSource,
    writeSource,
    getComments,
    addComment,
    updateComment,
    deleteComment,
    getStatus,
    setStatus,
    createFile,
    createDirectory,
    iterateDocument,
    deleteDirectory,
    deleteFile,
    memoryList,
    memoryAdd,
    memoryUpdate,
    memoryDelete
  };
}

module.exports = { createWorkspaceService };
