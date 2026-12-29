const path = require('node:path');
const fs = require('node:fs/promises');
const { AsyncLocalStorage } = require('node:async_hooks');
const files = require('./files');
const {
  STATUS_LABELS,
  getTypeForFolderPath,
} = require('./document-types');
const {
  canTransitionStatus,
  getCapabilities,
  getTypeInfo: getTypeInfoByCategory,
} = require('./policy');
const memory = require('./outline');
const { normalizeLines, readSourceView, searchSourceView } = require('./source-view');
const { replaceExact, applyEditsBatch } = require('./markdown-edit');
const {
  entriesView,
  entrySummaries,
  entryLocations,
  countEntries,
  findEntry,
  findEntryView,
  updateEntry,
  appendEntry,
  insertEntry,
  deleteEntry,
  similarEntries,
} = require('./structured-entries');
const { getEntryConfig } = require('./entry-configs');
const {
  enrichMemoryEntry,
  findSimilarMemories,
  extractRoleFromCategory,
} = require('./memory-engine');
const database = require('./database');
const { incrementMemoryDirty } = require('./fts-index');
const {
  enqueueWrite,
  pauseWriteTimeout,
  resumeWriteTimeout,
  assertNotTimedOut,
} = require('./storage/write-queue');
const { normalizeName } = require('./storage/names');
const { assertRealPathWithinRoot, samePath } = require('./storage/paths');
const { stamp } = require('./time');
const {
  requireCapability,
  requireStateCapability,
} = require('./access-policy');
const { createWorkspaceMemoryOps } = require('./workspace-memory');
const { createWorkspaceReviewOps } = require('./workspace-review');
const {
  createWorkspaceSessionOps,
  invalidateSessionFileMeta,
} = require('./workspace-session');
const { createWorkspaceAssetOps } = require('./workspace-assets');

function statusLabel(status) {
  return STATUS_LABELS[status] || status;
}

async function fileTimes(filePath) {
  try {
    const stat = await fs.stat(filePath);
    const born =
      stat.birthtime && stat.birthtime.getTime() > 0
        ? stat.birthtime
        : stat.ctime;
    return {
      createdAt: stamp(born),
      updatedAt: stamp(stat.mtime),
    };
  } catch {
    return { createdAt: '', updatedAt: '' };
  }
}

function shiftCommentsAfterDeletion(comments, range) {
  if (!range || !Array.isArray(comments)) return comments;

  const { startLine, endLine } = range;
  const removed = endLine - startLine + 1;
  const next = [];

  for (const comment of comments) {
    const line = Number(comment.line);
    if (!Number.isFinite(line)) {
      next.push(comment);
      continue;
    }
    if (line >= startLine && line <= endLine) continue;
    next.push(
      line > endLine ? { ...comment, line: line - removed } : comment
    );
  }

  return next;
}

function shiftCommentsAfterUpdate(comments, oldRange, newRange) {
  if (!oldRange || !newRange || !Array.isArray(comments)) return comments;

  const oldLength = oldRange.endLine - oldRange.startLine + 1;
  const newLength = newRange.endLine - newRange.startLine + 1;
  const delta = newLength - oldLength;
  const next = [];

  for (const comment of comments) {
    const line = Number(comment.line);
    if (!Number.isFinite(line)) {
      next.push(comment);
      continue;
    }
    if (line > oldRange.endLine) {
      next.push({ ...comment, line: line + delta });
    } else if (line > oldRange.startLine && line > newRange.endLine) {
      next.push({ ...comment, line: newRange.endLine });
    } else {
      next.push(comment);
    }
  }

  return next;
}

// 列表查询：按类型/标签过滤后再分页，避免模型把整篇文档读进上下文。
function selectEntries(entries, options) {
  let list = entries;

  if (options.type) {
    list = list.filter((entry) => entry.type === String(options.type));
  }
  if (options.tag) {
    const tag = String(options.tag);
    list = list.filter((entry) => (entry.tags || []).includes(tag));
  }

  // 省略 limit 表示不限量；显式传入时必须是正整数，避免写错参数静默返回全量。
  const offset = options.offset === undefined ? 0 : Number(options.offset);
  const limit =
    options.limit === undefined || options.limit === null
      ? null
      : Number(options.limit);

  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error('offset 必须是非负整数');
  }
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error('limit 必须是正整数');
  }

  return {
    total: list.length,
    entries:
      limit === null
        ? list.slice(offset)
        : list.slice(offset, offset + limit),
  };
}

// MCP 用不到 GUI 专用能力，get_info 里剥掉，避免误导 agent。
function mcpCapabilities(capabilities) {
  const { guiSourceEdit, ...rest } = capabilities;
  return rest;
}

function toolChoices(info) {
  const { capabilities, state, mcpTools } = info;
  if (!info.document) {
    const create = capabilities.edit && capabilities.createFile !== false && state.canCreateDocument;
    const availableTools = mcpTools.filter((name) =>
      name === 'get_info' || (create && name === 'create_file')
      || (create && capabilities.createDirectory && name === 'create_directory')
      || (name === 'delete_directory' && capabilities.delete && String(info.category || '').includes('/'))
    );
    return { availableTools, suggestedTools: availableTools.filter((name) => name.startsWith('create_')) };
  }

  const editable = !info.versioned || !info.commentCount;
  const writeSource = editable && capabilities.writeSource && state.canWriteSource;
  const writeEntries = editable && capabilities.writeEntries && state.canWriteEntries;
  const statusTargets = mcpTools.includes('set_status') && state.mcpCanSetStatus
    ? info.mcpStatusTo.filter((status) => status !== state.status && canTransitionStatus(state.status, status))
    : [];
  const hasManageComments = mcpTools.includes('manage_comments');
  const canAddComment = Boolean(capabilities.comment && state.canAddComment && hasManageComments);
  const canModifyComment = Boolean(capabilities.comment && state.canModifyComment && info.commentCount > 0 && hasManageComments);
  const writeAsset = capabilities.edit && editable && state.status === 'editable';
  const allowed = {
    get_info: true, get_outline: true, read_source: true, search_source: true,
    read_asset: true, list_assets: true,
    save_asset: writeAsset, delete_asset: writeAsset,
    get_entries: true, manage_comments: hasManageComments,
    write_source: writeSource, patch_source: writeSource,
    patch_entry: writeEntries, save_memory: writeEntries,
    iterate_document: capabilities.iterate && state.canIterate,
    diff_versions: Boolean(info.versioned),
    set_status: statusTargets.length > 0,
    delete_file: capabilities.delete && state.canDeleteDocument,
  };
  const availableTools = mcpTools.filter((name) => allowed[name]);
  const suggested = [
    info.editMode === 'structured' ? 'get_entries' : 'read_source',
    info.typeId === 'project-memory' ? 'save_memory' : 'patch_entry',
    'patch_source',
    ...(canAddComment ? ['manage_comments'] : []),
    'set_status', 'iterate_document',
  ];
  return {
    availableTools,
    suggestedTools: suggested.filter((name) => availableTools.includes(name)),
    statusTargets,
    canAddComment,
    canModifyComment,
  };
}

const HIDDEN_MCP_TOOLS = new Set([
  'archive_session',
  'get_status',
  'get_comments',
  'add_comment',
  'update_comment',
  'delete_comment',
]);

// MCP 默认只要「能写什么、怎么填」，UI 用的 actions/forms/mcpTools 放 verbose。
// 这里用 allowlist，新增字段不会默认泄漏到精简结果里。
function describeInfo(info, verbose) {
  const {
    availableTools,
    suggestedTools,
    statusTargets,
    canAddComment,
    canModifyComment,
  } = toolChoices(info);
  const capabilities = mcpCapabilities(info.capabilities);
  capabilities.writeSource = capabilities.writeSource === true && info.mcpTools.includes('write_source');
  capabilities.writeEntries = capabilities.writeEntries === true && info.mcpTools.includes('patch_entry');
  capabilities.createFile = capabilities.edit && capabilities.createFile !== false && info.mcpTools.includes('create_file');
  const state = { ...info.state, canCreateDocument: !info.document && availableTools.includes('create_file') };
  if (info.document) {
    state.canWriteSource = availableTools.includes('write_source');
    state.canWriteEntries = availableTools.includes('patch_entry');
    state.canIterate = availableTools.includes('iterate_document');
    state.canAddComment = canAddComment;
    state.canModifyComment = canModifyComment;
    state.canDeleteDocument = availableTools.includes('delete_file');
    state.canSetStatus = availableTools.includes('set_status');
    state.mcpCanSetStatus = state.canSetStatus;
  }
  if (verbose) {
    return {
      ...info,
      mcpTools: (info.mcpTools || []).filter((name) => !HIDDEN_MCP_TOOLS.has(name)),
      capabilities,
      state,
      availableTools,
      suggestedTools,
      statusTargets,
    };
  }
  return {
    suggestedTools,
    ...(statusTargets?.length ? { statusTargets } : {}),
    category: info.category,
    document: info.document,
    typeId: info.typeId,
    editMode: info.editMode,
    versioned: info.versioned,
    capabilities,
    state,
    fieldGuide: info.fieldGuide.map((field) => ({
      form: field.form,
      key: field.key,
      label: field.label,
      required: field.required,
      ...(field.owner ? { owner: field.owner } : {}),
      ...(field.description ? { description: field.description } : {}),
    })),
    latestVersion: info.latestVersion,
    ...(info.document ? { commentCount: info.commentCount, createdAt: info.createdAt } : {}),
    updatedAt: info.updatedAt,
    ...(info.entryCount === undefined ? {} : { entryCount: info.entryCount }),
  };
}

function assertEntryHash(content, entryId, expectHash, config) {
  if (!expectHash) return;

  const current = findEntry(content, entryId, config);
  if (!current) throw new Error(`条目不存在：${entryId}`);
  if (current.hash !== String(expectHash)) {
    throw Object.assign(new Error(`条目已被修改（当前 hash ${current.hash}），请重新读取后再改`), {
      code: 'ENTRY_CONFLICT', recovery: { tool: 'get_entries', entryId },
    });
  }
}

function createWorkspaceService(getRootDir, options = {}) {
  const notify = (payload) => {
    try {
      if (options.onChange) options.onChange(payload);
    } catch {
      // ignore notification errors
    }
  };

  const confirmDelete =
    options.confirmDelete || (async () => true);

  async function confirmWithPause(request) {
    pauseWriteTimeout();
    try {
      return await confirmDelete(request);
    } finally {
      resumeWriteTimeout();
    }
  }

  const pinnedWriteRoot = new AsyncLocalStorage();

  function getRoot() {
    const root = getRootDir();
    if (typeof root !== 'string' || !root) {
      throw new Error('工作区未打开');
    }
    const pinned = pinnedWriteRoot.getStore();
    if (pinned && !samePath(pinned, root)) {
      throw new Error('工作区已切换，操作已取消');
    }
    return root;
  }

  function runPinnedWrite(root, fn) {
    return enqueueWrite(root, () =>
      pinnedWriteRoot.run(root, () => {
        getRoot();
        return fn();
      })
    );
  }

  function runPinned(fn) {
    const pinnedRoot = getRoot();
    return pinnedWriteRoot.run(pinnedRoot, () => fn(pinnedRoot));
  }

  function safeName(value, field) {
    return normalizeName(value, { field });
  }

  function categoryPath(category) {
    const raw = String(category ?? '').trim();
    if (!raw) throw new Error('缺少分类');

    const segments = raw
      .split(/[\\/]+/)
      .map((segment) => segment.trim())
      .filter(Boolean);

    if (segments.length === 0) throw new Error('缺少分类');

    return segments.map((segment) =>
      normalizeName(segment, {
        field: '分类',
        metaMessage: '分类包含非法字符',
      })
    );
  }

  function categoryKey(category) {
    return categoryPath(category).join('/');
  }

  function folderOf(category, document) {
    const root = getRoot();
    const prefixSegments = categoryPath(category);
    let folder = path.join(root, ...prefixSegments);

    if (document) {
      if (typeof document === 'string' && /[\\/]/.test(document)) {
        const parts = document
          .split(/[\\/]+/)
          .map((part) => part.trim())
          .filter(Boolean);
        const recovery =
          parts.length >= 2
            ? {
                category: [...prefixSegments, ...parts.slice(0, -1)].join('/'),
                document: parts[parts.length - 1],
              }
            : undefined;
        throw Object.assign(
          new Error(
            '文档名不能包含路径分隔符（/ 或 \\）；多级目录请将前缀目录放入 category，document 仅传最后一段文档名'
          ),
          {
            code: 'INVALID_DOCUMENT_PATH',
            ...(recovery ? { recovery } : {}),
          }
        );
      }
      folder = path.join(folder, safeName(document, '文档'));
    }

    return folder;
  }

  async function categoryFolder(category) {
    const root = getRoot();
    const folder = folderOf(category);
    const scan = await files.scanFolder(root, folder);
    if (!scan.exists) {
      throw Object.assign(new Error('分类目录不存在'), {
        code: 'CATEGORY_NOT_FOUND', recovery: { tool: 'get_file_view' },
      });
    }
    const segments = categoryPath(category);
    if (segments.length > 1 && scan.versions.length) {
      const document = segments.pop();
      throw Object.assign(new Error('该路径指向文档，请分别提供 category 和 document'), {
        code: 'DOCUMENT_AS_CATEGORY', recovery: { tool: 'get_info', category: segments.join('/'), document },
      });
    }
    return folder;
  }

  async function versionState(category, document, version) {
    const root = getRoot();
    const folder = folderOf(category, document);
    const scan = await files.scanFolder(root, folder);

    if (!scan.exists) throw Object.assign(new Error('文件视图不存在'), {
      code: 'DOCUMENT_NOT_FOUND', recovery: { tool: 'get_file_view' },
    });
    const versions = scan.versions || [];
    if (versions.length === 0) throw Object.assign(new Error('文件视图没有版本'), {
      code: 'NO_DOCUMENT_VERSION', recovery: { tool: 'get_file_view' },
    });

    const max = versions[0];
    let target = null;

    if (version) {
      target = versions.find(
        (item) => item.version === String(version)
      );
      if (!target) throw Object.assign(new Error(`版本不存在：${version}`), {
        code: 'VERSION_NOT_FOUND', recovery: { tool: 'get_info', verbose: true },
      });
    } else {
      target = max;
    }

    let status = 'stale';
    if (target.version === max.version) {
      const state = await files.getDocumentState(root, folder);
      status = state.status || 'baseline';
    }

    return { root, folder, versions, max, target, status };
  }

  function outline(nodes, root) {
    return nodes.map((node) => ({
      name: node.name,
      typeId: getTypeForFolderPath(root, node.path).id,
      children: outline(node.children, root),
    }));
  }

  async function* projectDocuments(root, typeId) {
    async function* visit(nodes) {
      for (const node of nodes) {
        const type = getTypeForFolderPath(root, node.path);
        const relative = path.relative(root, node.path);
        const parent = path.dirname(relative);
        if (parent !== '.' && (!typeId || type.id === typeId) && type.mcpTools.includes('read_source')) {
          const { versions } = await files.scanFolder(root, node.path);
          if (versions.length) {
            yield { category: categoryKey(parent), document: node.name, typeId: type.id, latest: versions[0] };
          }
        }
        yield* visit(node.children);
      }
    }
    yield* visit(await files.listFolders(root));
  }

  const service = {
    async searchProject({ query, typeId, offset = 0, limit = 20 }) {
      if (typeof query !== 'string' || !query.trim()) throw new Error('query 不能为空');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
        throw new Error('limit 必须是 1 到 100 的整数，offset 必须是非负整数');
      }
      const root = getRoot();
      const matches = [];
      const seenTranscriptLines = new Set();
      let skipped = 0;
      for await (const { category, document, typeId: type, latest } of projectDocuments(root, typeId)) {
        if (!typeId && type === 'session-archive') continue;
        const content = await files.readMarkdownText(root, latest.filePath);
        const result = searchSourceView(content, query, { context: 0, maxLineChars: 240 });
        if (!result.matches.length) continue;
        const config = getEntryConfig(type);
        const entries = config ? entryLocations(content, config) : [];
        let index = 0;
        for (const { line, text } of result.matches) {
          if (type === 'session-archive') {
            const dedupKey = `${category}#${line}`;
            if (document === 'transcript') {
              seenTranscriptLines.add(dedupKey);
            } else if (document === 'transcript_full' && seenTranscriptLines.has(dedupKey)) {
              continue;
            }
          }
          if (skipped++ < offset) continue;
          if (matches.length === limit) return { matches, nextOffset: offset + limit };
          while (index < entries.length && entries[index].endLine < line) index++;
          const entry = entries[index];
          matches.push({
            category, document, typeId: type, version: latest.version, line, text,
            ...(entry && entry.line <= line ? { entryId: entry.id } : {}),
          });
        }
      }
      return { matches, nextOffset: null };
    },

    async getFileView() {
      const root = getRoot();
      const tree = await files.listFolders(root);
      return { tree: outline(tree, root) };
    },

    async getInfo(category, document, options = {}) {
      const root = getRoot();

      if (!document) {
        const folder = await categoryFolder(category);
        const { state, ...caps } = getCapabilities(root, folder);
        const info = {
          category: categoryKey(category),
          document: null,
          ...caps,
          capabilities: mcpCapabilities(caps.capabilities),
          // 分类节点没有文档状态，只保留「能否新建文档」，
          // 避免 canWriteEntries=false 被误读成「不能写条目」。
          state: { canCreateDocument: state.canCreateDocument },
          latestVersion: null,
          commentCount: 0,
          createdAt: '',
          updatedAt: '',
          versions: [],
        };
        return describeInfo(info, options.verbose === true);
      }

      const {
        root: rootDir,
        folder,
        versions,
        max,
        status,
      } = await versionState(category, document);
      const caps = getCapabilities(rootDir, folder, status);
      if (options.verbose !== true) {
        const config = getEntryConfig(caps.typeId);
        const info = {
          ...caps, category: categoryKey(category), document: safeName(document, '文档'),
          latestVersion: max.version, ...(await fileTimes(max.filePath)),
          commentCount: await files.countComments(rootDir, max.filePath),
        };
        if (config) {
          const content = await files.readMarkdownText(rootDir, max.filePath);
          info.entryCount = countEntries(content, config);
        }
        return describeInfo(info, false);
      }
      const commentCounts = await files.countCommentsForFiles(
        rootDir,
        versions.map((item) => item.filePath)
      );
      // 顺带留下最大版本的正文，避免后面为了 entryCount 再读一次文件。
      let latestContent = '';
      const versionInfos = await Promise.all(
        versions.map(async (item) => {
          const text = await files.readMarkdownText(root, item.filePath);
          const itemStatus =
            item.version === max.version ? status : 'stale';
          if (item.version === max.version) latestContent = text;

          return {
            version: item.version,
            fileName: item.fileName,
            status: itemStatus,
            label: statusLabel(itemStatus),
            totalLines: normalizeLines(text).length,
            totalBytes: Buffer.byteLength(text, 'utf8'),
            commentCount: commentCounts.get(item.filePath) ?? 0,
            ...(await fileTimes(item.filePath)),
          };
        })
      );

      const info = {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        ...caps,
        capabilities: mcpCapabilities(caps.capabilities),
        latestVersion: max.version,
        commentCount: versionInfos[0]?.commentCount ?? 0,
        createdAt: versionInfos[0]?.createdAt ?? '',
        updatedAt: versionInfos[0]?.updatedAt ?? '',
        versions: versionInfos,
      };

      if (caps.editMode === 'structured') {
        const config = getEntryConfig(caps.typeId);
        if (config) info.entryCount = countEntries(latestContent, config);
      }

      return describeInfo(info, true);
    },

    getTypeInfo(category, document) {
      const [topLevel, child] = categoryPath(category);
      return getTypeInfoByCategory(topLevel, child ?? document);
    },

    async getOutline(category, document, version) {
      const { root, target } = await versionState(
        category,
        document,
        version
      );
      const data = await files.readMarkdown(root, target.filePath);

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        items: memory.parseOutline(data.content),
      };
    },

    async getEntries(category, document, options = {}) {
      const { root, folder, target } = await versionState(
        category,
        document
      );
      const caps = getCapabilities(root, folder);
      const config = getEntryConfig(caps.typeId);
      if (!config) throw new Error('当前文件类型不支持条目读取');

      const data = await files.readMarkdown(root, target.filePath);

      const result = {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        typeId: caps.typeId,
      };

      if (
        options.entryId !== undefined &&
        options.entryId !== null &&
        String(options.entryId).trim()
      ) {
        const entry = findEntryView(data.content, options.entryId, config);
        if (!entry) throw new Error('条目不存在');
        return { ...result, entry };
      }

      const entries =
        options.includeContent === true
          ? entriesView(data.content, config)
          : entrySummaries(data.content, config);
      const selected = selectEntries(entries, options);
      if (options.includeTags === false) {
        for (const entry of selected.entries) delete entry.tags;
      }

      return {
        ...result,
        total: selected.total,
        returned: selected.entries.length,
        entries: selected.entries,
      };
    },

    async createFile(category, name) {
      const root = getRoot();
      const categoryName = categoryKey(category);
      const fileName = safeName(name, '文件名称');
      const folder = await categoryFolder(category);
      const caps = getCapabilities(root, folder);
      if (caps.capabilities?.createFile === false) {
        throw new Error('当前目录不支持新增文件');
      }
      requireCapability(root, folder, 'edit');
      const result = await files.createMarkdown(
        root,
        folder,
        fileName
      );
      const docName = path.basename(result.folderPath);

      notify({
        kind: 'create',
        category: categoryName,
        document: docName,
      });

      return {
        category: categoryName,
        document: docName,
        version: '0.1',
        fileName: result.fileName,
      };
    },

    async createDirectory(category, name) {
      const root = getRoot();
      const categoryName = categoryKey(category);
      const folder = await categoryFolder(category);
      const caps = getCapabilities(root, folder);
      if (caps.capabilities?.createFile === false) {
        throw new Error('当前目录不支持新增目录');
      }
      requireCapability(root, folder, 'edit');
      requireCapability(root, folder, 'createDirectory');
      const result = await files.createDirectory(
        root,
        folder,
        safeName(name, '目录名称')
      );

      notify({
        kind: 'create',
        category: categoryName,
        document: result.name,
      });

      return {
        category: categoryName,
        name: result.name,
      };
    },

    // options.skipConfirm 仅供 GUI 调用（GUI 已经弹过确认框）。
    async patchEntry(category, document, args = {}, options = {}) {
      const { root, folder, target, status } = await versionState(
        category,
        document,
        args.version
      );
      requireCapability(root, folder, 'writeEntries');
      const caps = getCapabilities(root, folder, status);
      if (caps.editMode !== 'structured') {
        throw new Error('当前文件类型不支持结构化编辑');
      }

      const config = getEntryConfig(caps.typeId);
      if (!config) throw new Error('当前文件类型缺少条目配置');

      if (
        args.fields !== undefined &&
        (typeof args.fields !== 'object' ||
          args.fields === null ||
          Array.isArray(args.fields))
      ) {
        throw new Error('fields 必须是对象');
      }
      const data = await files.assertWritableLatest(root, target.filePath);
      const operation = String(args.operation || 'update');
      const fields = { ...(args.fields || {}) };
      if (typeof args.title === 'string') fields.title = args.title;
      let result;
      let similar = [];

      if (operation === 'update' || operation === 'append') {
        if (!args.entryId) throw new Error('缺少 entryId');
        assertEntryHash(data.raw, args.entryId, args.expectHash, config);

        if (operation === 'update') {
          if (Object.keys(fields).length === 0) {
            throw new Error('缺少 fields');
          }
          result = updateEntry(
            data.raw,
            args.entryId,
            fields,
            config
          );
        } else {
          if (Object.keys(fields).length > 0) {
            throw new Error('append 只接受 text，不能同时传 fields/title');
          }
          result = appendEntry(
            data.raw,
            args.entryId,
            args.text,
            config
          );
        }
      } else if (operation === 'insert') {
        if (Object.keys(fields).length === 0) {
          throw new Error('缺少 fields');
        }
        result = insertEntry(data.raw, fields, config);
        if (caps.typeId === 'project-memory') {
          const memoryTarget = {
            category: categoryKey(category),
            document: safeName(document, '文档'),
          };
          const entries = entriesView(data.raw, config).map((entry) =>
            enrichMemoryEntry(entry, memoryTarget)
          );
          const matches = findSimilarMemories(entries, fields, {
            excludeIds: options.excludeIds,
          });
          if (options.checkSimilar && matches.length > 0) {
            return {
              saved: false,
              status: 'similar_entries',
              similar: matches,
              hint: '当前文档已存在相似生效记忆（见 similar 字段），尚未写入。如为同一主题请传 entryId 原地更新或传 supersedes 取代；确认独立主题再传 allowSimilar=true 强制写入。',
            };
          }
          similar = matches.map(({ id, title, score }) => ({ id, title, score }));
        } else {
          similar = similarEntries(data.raw, fields.title, config, 3, {
            excludeIds: options.excludeIds,
          });
        }
      } else if (operation === 'delete') {
        if (!args.entryId) throw new Error('缺少 entryId');
        assertEntryHash(data.raw, args.entryId, args.expectHash, config);
        result = deleteEntry(data.raw, args.entryId, config);
      } else {
        throw new Error(`不支持的 operation：${operation}`);
      }

      assertNotTimedOut();
      const hasComments = Array.isArray(data.comments) && data.comments.length > 0;
      const writeRes = await files.writeMarkdownContent(
        root,
        target.filePath,
        result.content,
        { baseContent: data.raw, requireExactBase: hasComments }
      );
      if (writeRes?.conflict) {
        throw Object.assign(
          new Error('文档在编辑期间被外部修改并产生冲突，请重新读取后再操作'),
          { code: 'CONFLICT' }
        );
      }
      invalidateSessionFileMeta(target.filePath);
      const writtenContent = writeRes?.merged ? writeRes.content : result.content;

      if (Array.isArray(data.comments) && data.comments.length > 0) {
        if (operation === 'delete') {
          await files.saveComments(
            root,
            target.filePath,
            shiftCommentsAfterDeletion(data.comments, result.range)
          );
        } else if (operation === 'update' || operation === 'append') {
          await files.saveComments(
            root,
            target.filePath,
            shiftCommentsAfterUpdate(
              data.comments,
              result.oldRange,
              result.newRange
            )
          );
        }
      }

      notify({
        kind: 'entry',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        operation,
      });

      if (
        caps.typeId === 'project-memory' &&
        options?.fromSaveMemory !== true &&
        options?.skipDirtyBump !== true
      ) {
        try {
          await incrementMemoryDirty(
            root,
            database,
            extractRoleFromCategory(categoryKey(category)),
            1
          );
        } catch {
          // non-fatal dirty counter bump
        }
      }

      const located =
        operation === 'delete'
          ? null
          : findEntry(writtenContent, result.entry.id, config);
      const changed =
        operation === 'delete'
          ? []
          : operation === 'append'
            ? ['content']
            : operation === 'update'
              ? result.changed
              : Object.keys(fields);

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        operation,
        entry: located
          ? {
              id: located.id,
              title: located.title,
              line: located.line,
              endLine: located.endLine,
              hash: located.hash,
            }
          : { id: result.entry.id, title: result.entry.title },
        changed,
        range: located
          ? { startLine: located.line, endLine: located.endLine }
          : result.range,
        ...(similar.length > 0 ? { similar } : {}),
        ...(operation === 'append'
          ? { appendedChars: String(args.text ?? '').length }
          : {}),
      };
    },

    async patchSource(category, document, args = {}) {
      const { root, folder, target, status } = await versionState(
        category,
        document,
        args.version
      );
      const caps = getCapabilities(root, folder, status);
      if (caps.editMode !== 'free-text') {
        throw new Error('当前文件类型不支持自由文本区域编辑');
      }
      requireCapability(root, folder, 'writeSource');

      const data = await files.assertWritableLatest(root, target.filePath);
      const hasBatch = args.edits !== undefined;
      const hasSingle = args.oldString !== undefined || args.newString !== undefined;
      if (hasBatch && hasSingle) {
        throw Object.assign(new Error('不能同时传入 edits 与 oldString/newString'), {
          code: 'INVALID_ARGUMENT',
        });
      }
      if (!hasBatch && !hasSingle) {
        throw Object.assign(
          new Error('缺少编辑参数：请传入 oldString/newString 或 edits'),
          {
            code: 'MISSING_ARGUMENT',
            recovery: { required: ['oldString', 'newString'] },
          }
        );
      }

      const result = hasBatch
        ? applyEditsBatch(data.raw, args.edits)
        : replaceExact(
            data.raw,
            args.oldString,
            args.newString,
            args.replaceAll === true
          );

      assertNotTimedOut();
      const hasComments = Array.isArray(data.comments) && data.comments.length > 0;
      const writeRes = await files.writeMarkdownContent(
        root,
        target.filePath,
        result.content,
        { baseContent: data.raw, requireExactBase: hasComments }
      );
      if (writeRes?.conflict) {
        throw Object.assign(
          new Error('文档在编辑期间被外部修改并产生冲突，请重新读取后再操作'),
          { code: 'CONFLICT' }
        );
      }
      invalidateSessionFileMeta(target.filePath);

      notify({
        kind: 'source',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      const bytes = hasBatch
        ? args.edits.reduce(
            (sum, item) =>
              sum + Buffer.byteLength(String(item?.newString ?? ''), 'utf8'),
            0
          )
        : Buffer.byteLength(String(args.newString), 'utf8');

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        replaced: result.replaced,
        ...(hasBatch ? { editCount: result.editCount } : {}),
        bytes,
      };
    },

    async readSource(category, document, options = {}) {
      const opts = typeof options === 'string' ? { version: options } : options;
      const { root, target } = await versionState(
        category,
        document,
        opts.version
      );
      const data = await files.readMarkdown(root, target.filePath);
      const view = readSourceView(data.content, opts);

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        fileName: target.fileName,
        ...view,
        comments: data.comments,
      };
    },

    async searchSource(category, document, options = {}) {
      const opts = typeof options === 'string' ? { version: options } : options;
      const { root, target } = await versionState(
        category,
        document,
        opts.version
      );
      const data = await files.readMarkdown(root, target.filePath);
      const result = searchSourceView(data.content, opts.query, {
        context: opts.context,
        maxLineChars: opts.maxLineChars,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        fileName: target.fileName,
        ...result,
      };
    },

    async writeSource(category, document, content, version) {
      if (typeof content !== 'string') {
        throw new Error('content 需为字符串');
      }

      const root = getRoot();
      const { folder, target, status } = await versionState(
        category,
        document,
        version
      );
      const caps = getCapabilities(root, folder, status);
      if (caps.editMode !== 'free-text') {
        throw new Error('当前文件类型不支持正文写工具');
      }
      requireCapability(root, folder, 'writeSource');

      assertNotTimedOut();
      await files.writeMarkdownContent(root, target.filePath, content);
      invalidateSessionFileMeta(target.filePath);

      notify({
        kind: 'source',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        bytes: Buffer.byteLength(content, 'utf8'),
      };
    },

    async deleteDirectory(category, document) {
      const root = getRoot();
      const categoryName = categoryKey(category);

      if (!document) {
        if (categoryPath(category).length < 2) {
          throw new Error('一级目录不支持删除目录');
        }
        const folder = folderOf(category);
        const validateEmptyCategory = async () => {
          requireCapability(root, folder, 'delete');
          await assertRealPathWithinRoot(root, folder);
          let entries;
          try {
            entries = await fs.readdir(folder);
          } catch {
            throw new Error('目录不存在');
          }
          if (entries.length > 0) {
            throw new Error('分类目录非空，请先删除其内容');
          }
        };

        await validateEmptyCategory();

        if (
          !(await confirmWithPause({
            category: categoryName,
            document: null,
          }))
        ) {
          throw new Error('用户取消删除');
        }

        return enqueueWrite(root, async () => {
          if (root !== getRoot()) throw new Error('工作区已切换，删除已取消');
          await validateEmptyCategory();
          assertNotTimedOut();
          await files.deleteDirectory(root, folder);
          invalidateSessionFileMeta(folder);
          notify({
            kind: 'delete',
            category: categoryName,
            document: null,
          });
          return { category: categoryName, deleted: true };
        });
      }

      const documentName = safeName(document, '文档');
      const folder = folderOf(category, documentName);
      const validateDocumentFolder = async () => {
        requireCapability(root, folder, 'delete');
        const scan = await files.scanFolder(root, folder);
        if (!scan.exists) throw new Error('文件视图不存在');

        const versions = scan.versions || [];
        if (versions.length > 0) {
          const type = getTypeForFolderPath(root, folder);
          if (type.versioned === false) {
            const checkNestedDocuments = async (dirPath, depth = 0) => {
              if (depth > 12) {
                throw new Error('分类目录包含深层子目录，请先清理后再删除');
              }
              await assertRealPathWithinRoot(root, dirPath);
              const dirEntries = await fs.readdir(dirPath, { withFileTypes: true });
              for (const entry of dirEntries) {
                if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) {
                  continue;
                }
                const childDir = path.join(dirPath, entry.name);
                const subScan = await files.scanFolder(root, childDir);
                if (subScan.versions.length > 0) {
                  throw new Error('分类目录包含子文档，请先删除子文档');
                }
                await checkNestedDocuments(childDir, depth + 1);
              }
            };
            await checkNestedDocuments(folder);
          }
          const state = await files.getDocumentState(root, folder);
          const status = state.status || 'baseline';
          requireStateCapability(
            root,
            folder,
            status,
            'canDeleteDocument',
            '当前状态不可删除'
          );
        } else {
          await assertRealPathWithinRoot(root, folder);
          const entries = await fs.readdir(folder);
          if (entries.length > 0) {
            throw new Error('目录非空，请先删除其内容');
          }
        }
      };

      await validateDocumentFolder();

      if (
        !(await confirmWithPause({
          category: categoryName,
          document: documentName,
        }))
      ) {
        throw new Error('用户取消删除');
      }

      return runPinnedWrite(root, async () => {
        await validateDocumentFolder();
        assertNotTimedOut();
        await files.deleteDirectory(root, folder);
        invalidateSessionFileMeta(folder);
        notify({
          kind: 'delete',
          category: categoryName,
          document: documentName,
        });

        return {
          category: categoryName,
          document: documentName,
          deleted: true,
        };
      });
    },

    async deleteFile(category, document) {
      if (!document) throw new Error('缺少文档');
      return service.deleteDirectory(category, document);
    },
  };

  const memoryOps = createWorkspaceMemoryOps({
    getRoot,
    folderOf,
    notify,
    projectDocuments,
    getEntries: (...args) => service.getEntries(...args),
    patchEntry: (...args) => service.patchEntry(...args),
  });

  const reviewOps = createWorkspaceReviewOps({
    getRoot,
    folderOf,
    categoryKey,
    safeName,
    versionState,
    projectDocuments,
    statusLabel,
    fileTimes,
    notify,
  });

  const sessionOps = createWorkspaceSessionOps({
    getRoot,
    assertNotTimedOut,
    notify,
  });

  const assetOps = createWorkspaceAssetOps({
    categoryKey,
    safeName,
    versionState,
    assertNotTimedOut,
    notify,
  });

  Object.assign(service, memoryOps, reviewOps, sessionOps, assetOps);

  const rawPatchEntry = service.patchEntry;
  service.patchEntry = async (category, document, args = {}, options = {}) => {
    const pinnedRoot = getRoot();
    const operation = args?.operation || 'insert';
    if (operation === 'delete' && options?.skipConfirm !== true) {
      const { folder, target, status } = await pinnedWriteRoot.run(
        pinnedRoot,
        () => versionState(category, document, args.version)
      );
      const caps = requireCapability(pinnedRoot, folder, 'writeEntries', status);
      if (caps.typeId === 'project-memory') {
        if (!args.entryId) throw new Error('缺少 entryId');
        const config = getEntryConfig(caps.typeId);
        if (!config) throw new Error('当前文件类型缺少条目配置');
        const data = await files.assertWritableLatest(pinnedRoot, target.filePath);
        assertEntryHash(data.raw, args.entryId, args.expectHash, config);
        const confirmedHash = findEntry(data.raw, args.entryId, config)?.hash;
        const preview = deleteEntry(data.raw, args.entryId, config);
        const accepted = await confirmDelete({
          category: categoryKey(category),
          document: safeName(document, '文档'),
          kind: 'memory-entry',
          entryId: String(args.entryId),
          title: preview.entry.title,
        });
        if (!accepted) throw new Error('用户取消删除');
        const effectiveExpectHash =
          typeof args.expectHash === 'string' && args.expectHash.trim()
            ? args.expectHash
            : confirmedHash;
        return runPinnedWrite(pinnedRoot, () =>
          rawPatchEntry.call(
            service,
            category,
            document,
            {
              ...args,
              expectHash: effectiveExpectHash,
            },
            {
              ...options,
              skipConfirm: true,
            }
          )
        );
      }
    }
    return runPinnedWrite(pinnedRoot, () =>
      rawPatchEntry.call(service, category, document, args, options)
    );
  };

  for (const name of [
    'searchMemory',
    'getContextBrief',
    'auditMemory',
    'getCheckpoint',
    'searchSessions',
  ]) {
    const original = service[name];
    service[name] = (...args) =>
      runPinned(() => original.apply(service, args));
  }

  for (const name of [
    'createFile',
    'createDirectory',
    'saveMemory',
    'consolidateMemory',
    'saveCheckpoint',
    'archiveSession',
    'saveAsset',
    'deleteAsset',
    'patchSource',
    'iterateDocument',
    'addComment',
    'updateComment',
    'deleteComment',
    'writeSource',
    'setStatus',
  ]) {
    const original = service[name];
    service[name] = (...args) => {
      const pinnedRoot = getRoot();
      return runPinnedWrite(pinnedRoot, () => original.apply(service, args));
    };
  }

  return service;
}

module.exports = { createWorkspaceService };
