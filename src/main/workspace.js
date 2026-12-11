const path = require('node:path');
const fs = require('node:fs/promises');
const files = require('./files');
const { stamp } = require('./time');
const {
  STATUS_LABELS,
  getTypeForFolderPath,
} = require('./document-types');
const {
  getCapabilities,
  getTypeInfo: getTypeInfoByCategory,
  canTransitionStatus,
} = require('./policy');
const memory = require('./memory');
const { normalizeLines, readSourceView, searchSourceView } = require('./source-view');
const { diffLines } = require('./diff');
const { analyzeTraceability } = require('./traceability');
const { replaceExact } = require('./markdown-edit');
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
  enqueueWrite,
  pauseWriteTimeout,
  resumeWriteTimeout,
} = require('./storage/write-queue');
const { normalizeName } = require('./storage/names');
const {
  requireCapability,
  requireStateCapability,
} = require('./access-policy');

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
      || (name === 'delete_directory' && capabilities.delete)
    );
    return { availableTools, suggestedTools: availableTools.filter((name) => name.startsWith('create_')) };
  }

  const editable = !info.versioned || !info.commentCount;
  const writeSource = editable && capabilities.writeSource && state.canWriteSource;
  const writeEntries = editable && capabilities.writeEntries && state.canWriteEntries;
  const statusTargets = mcpTools.includes('set_status') && state.mcpCanSetStatus
    ? info.mcpStatusTo.filter((status) => status !== state.status && canTransitionStatus(state.status, status))
    : [];
  const modifyComment = capabilities.comment && state.canModifyComment && info.commentCount > 0;
  const allowed = {
    get_info: true, get_status: true, get_outline: true, read_source: true, search_source: true,
    get_entries: true, get_comments: true, write_source: writeSource, patch_source: writeSource,
    patch_entry: writeEntries, save_memory: writeEntries, add_comment: capabilities.comment && state.canAddComment,
    update_comment: modifyComment, delete_comment: modifyComment,
    iterate_document: capabilities.iterate && state.canIterate,
    diff_versions: Boolean(info.versioned),
    set_status: statusTargets.length > 0,
    delete_file: capabilities.delete && state.canDeleteDocument,
  };
  const availableTools = mcpTools.filter((name) => allowed[name]);
  const suggested = [
    info.editMode === 'structured' ? 'get_entries' : 'read_source',
    info.typeId === 'project-memory' ? 'save_memory' : 'patch_entry',
    'patch_source', 'add_comment', 'set_status', 'iterate_document',
  ];
  return { availableTools, suggestedTools: suggested.filter((name) => availableTools.includes(name)), statusTargets };
}

// MCP 默认只要「能写什么、怎么填」，UI 用的 actions/forms/mcpTools 放 verbose。
// 这里用 allowlist，新增字段不会默认泄漏到精简结果里。
function describeInfo(info, verbose) {
  const { availableTools, suggestedTools, statusTargets } = toolChoices(info);
  const capabilities = mcpCapabilities(info.capabilities);
  capabilities.writeSource = capabilities.writeSource === true && info.mcpTools.includes('write_source');
  capabilities.writeEntries = capabilities.writeEntries === true && info.mcpTools.includes('patch_entry');
  capabilities.createFile = capabilities.edit && capabilities.createFile !== false && info.mcpTools.includes('create_file');
  const state = { ...info.state, canCreateDocument: !info.document && availableTools.includes('create_file') };
  if (info.document) {
    state.canWriteSource = availableTools.includes('write_source');
    state.canWriteEntries = availableTools.includes('patch_entry');
    state.canIterate = availableTools.includes('iterate_document');
    state.canAddComment = availableTools.includes('add_comment');
    state.canModifyComment = availableTools.includes('update_comment');
    state.canDeleteDocument = availableTools.includes('delete_file');
    state.canSetStatus = availableTools.includes('set_status');
    state.mcpCanSetStatus = state.canSetStatus;
  }
  if (verbose) return { ...info, capabilities, state, availableTools, suggestedTools, statusTargets };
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

  function getRoot() {
    const root = getRootDir();
    if (typeof root !== 'string' || !root) {
      throw new Error('工作区未打开');
    }
    return root;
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
    let folder = path.join(root, ...categoryPath(category));

    if (document) {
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

  async function memoryDocuments() {
    const documents = [];
    for await (const { category, document } of projectDocuments(getRoot(), 'project-memory')) {
      documents.push({ category, document });
    }
    return documents;
  }

  const service = {
    async searchProject({ query, typeId, offset = 0, limit = 20 }) {
      if (typeof query !== 'string' || !query.trim()) throw new Error('query 不能为空');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
        throw new Error('limit 必须是 1 到 100 的整数，offset 必须是非负整数');
      }
      const root = getRoot();
      const matches = [];
      let skipped = 0;
      for await (const { category, document, typeId: type, latest } of projectDocuments(root, typeId)) {
        const content = await files.readMarkdownText(root, latest.filePath);
        const result = searchSourceView(content, query, { context: 0, maxLineChars: 240 });
        if (!result.matches.length) continue;
        const config = getEntryConfig(type);
        const entries = config ? entryLocations(content, config) : [];
        let index = 0;
        for (const { line, text } of result.matches) {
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
    async searchMemory({ query = '', limit = 20 } = {}) {
      if (typeof query !== 'string' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('query 必须是字符串，limit 必须是 1 到 100 的整数');
      }
      const documents = await memoryDocuments();
      const entries = [];
      const keyword = query.trim().toLowerCase();
      for (const target of documents) {
        const result = await service.getEntries(target.category, target.document, {
          includeContent: true,
        });
        for (const entry of result.entries) {
          const { content, tags } = entry.fields;
          if (!keyword || [entry.title, content, tags].some((value) =>
            String(value ?? '').toLowerCase().includes(keyword)
          )) {
            const { fields, ...summary } = entry;
            entries.push({ ...target, ...summary, preview: String(content ?? '').slice(0, 200) });
          }
        }
      }
      return { documents, total: entries.length, entries: entries.slice(0, limit) };
    },

    async saveMemory(args = {}) {
      const { category, document, entryId, expectHash, allowSimilar } = args;
      if (Boolean(category) !== Boolean(document)) {
        throw Object.assign(new Error('请同时提供 category 和 document，或同时省略这两个字段；省略时会自动选中唯一的记忆文档。'), {
          code: 'INCOMPLETE_TARGET',
          recovery: {
            provideTogether: ['category', 'document'],
            omitTogether: ['category', 'document'],
            lookup: { tool: 'search_memory', arguments: { limit: 1 } },
          },
        });
      }
      if (entryId !== undefined && (typeof entryId !== 'string' || !entryId.trim())) {
        throw new Error('entryId 必须是非空字符串');
      }
      let target = { category, document };
      if (!category) {
        const documents = await memoryDocuments();
        if (documents.length !== 1) {
          return { status: documents.length ? 'select_document' : 'no_document', documents };
        }
        [target] = documents;
      }
      if (getTypeForFolderPath(getRoot(), folderOf(target.category, target.document)).id !== 'project-memory') {
        throw new Error('目标必须是项目记忆文档');
      }

      const fields = {};
      for (const key of ['title', 'content', 'type', 'tags']) {
        if (args[key] === undefined) continue;
        if (typeof args[key] !== 'string') throw new Error(`${key} 必须是字符串`);
        fields[key] = args[key];
      }
      const result = await service.patchEntry(target.category, target.document, {
        operation: entryId ? 'update' : 'insert',
        entryId,
        expectHash,
        fields,
      }, { checkSimilar: allowSimilar !== true });
      return {
        ...target,
        ...result,
        status: result.status || (entryId ? 'updated' : 'inserted'),
      };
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
          const text = (await fs.readFile(item.filePath, 'utf8')).replace(
            /^\uFEFF/,
            ''
          );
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

    async diffVersions(category, document, options = {}) {
      const { root, versions, target: toTarget } = await versionState(
        category,
        document,
        options.toVersion
      );

      let fromTarget = null;
      if (options.fromVersion) {
        fromTarget = versions.find(
          (item) => item.version === String(options.fromVersion)
        );
        if (!fromTarget) {
          throw Object.assign(
            new Error(`版本不存在：${options.fromVersion}`),
            {
              code: 'VERSION_NOT_FOUND',
              recovery: { tool: 'get_info', verbose: true },
            }
          );
        }
      } else {
        const index = versions.findIndex(
          (item) => item.version === toTarget.version
        );
        fromTarget = index >= 0 ? versions[index + 1] || null : null;
        if (!fromTarget) {
          throw Object.assign(new Error('没有可用于对比的上一版本'), {
            code: 'NO_PREVIOUS_VERSION',
            recovery: { tool: 'get_info', verbose: true },
          });
        }
      }

      const [fromContent, toContent] = await Promise.all([
        files.readMarkdownText(root, fromTarget.filePath),
        files.readMarkdownText(root, toTarget.filePath),
      ]);

      const diff = diffLines(fromContent, toContent, {
        context: options.context,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        fromVersion: fromTarget.version,
        toVersion: toTarget.version,
        ...diff,
      };
    },

    async checkTraceability(options = {}) {
      const root = getRoot();
      const records = [];

      for await (const {
        category,
        document,
        typeId,
        latest,
      } of projectDocuments(root)) {
        if (typeId === 'project-memory') continue;
        const config = getEntryConfig(typeId);
        if (!config) continue;

        const content = await files.readMarkdownText(root, latest.filePath);
        const entries = entriesView(content, config);
        for (const entry of entries) {
          records.push({
            id: entry.id,
            typeId,
            category,
            document,
            version: latest.version,
            title: entry.title,
            line: entry.line,
            fields: entry.fields,
          });
        }
      }

      return analyzeTraceability(records, { entryId: options.entryId });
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

      notify({
        kind: 'create',
        category: categoryName,
        document: fileName,
      });

      return {
        category: categoryName,
        document: fileName,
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
        similar = similarEntries(data.raw, fields.title, config);
        result = insertEntry(data.raw, fields, config);
        if (options.checkSimilar && similar.length > 0) {
          return {
            status: 'similar_entries',
            similar: similar.map((match) => {
              const entry = findEntryView(data.raw, match.id, config);
              return {
                ...match,
                hash: entry.hash,
                preview: String(entry.fields.content ?? '').slice(0, 200),
              };
            }),
          };
        }
      } else if (operation === 'delete') {
        if (!args.entryId) throw new Error('缺少 entryId');
        assertEntryHash(data.raw, args.entryId, args.expectHash, config);
        result = deleteEntry(data.raw, args.entryId, config);
        // skipConfirm 仅供 GUI 调用（GUI 已经弹过确认框）。
        if (caps.typeId === 'project-memory' && options.skipConfirm !== true) {
          pauseWriteTimeout();
          let accepted = false;
          try {
            accepted = await confirmDelete({
              category: categoryKey(category),
              document: safeName(document, '文档'),
              kind: 'memory-entry',
              entryId: String(args.entryId),
              title: result.entry.title,
            });
          } finally {
            resumeWriteTimeout();
          }
          if (!accepted) throw new Error('用户取消删除');
        }
      } else {
        throw new Error(`不支持的 operation：${operation}`);
      }

      await files.writeMarkdownContent(
        root,
        target.filePath,
        result.content
      );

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

      const located =
        operation === 'delete'
          ? null
          : findEntry(result.content, result.entry.id, config);
      const changed =
        operation === 'delete'
          ? []
          : operation === 'append'
            ? ['content']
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
      const result = replaceExact(
        data.raw,
        args.oldString,
        args.newString,
        args.replaceAll === true
      );

      await files.writeMarkdownContent(
        root,
        target.filePath,
        result.content
      );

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
        replaced: result.replaced,
        bytes: Buffer.byteLength(String(args.newString), 'utf8'),
      };
    },

    async iterateDocument(category, document) {
      const root = getRoot();
      const folder = folderOf(category, document);
      requireCapability(root, folder, 'iterate');

      const state = await files.getDocumentState(root, folder);
      const status = state.status || 'baseline';
      requireStateCapability(
        root,
        folder,
        status,
        'canIterate',
        '当前状态不可迭代'
      );

      const result = await files.iterateFolder(root, folder);

      notify({
        kind: 'iterate',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: result.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: result.version,
        sourceVersion: result.sourceVersion,
        fileName: result.fileName,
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

    async getComments(category, document, version) {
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
        fileName: target.fileName,
        comments: data.comments,
      };
    },

    async addComment(category, document, args = {}) {
      const { root, folder, target, max, status } = await versionState(
        category,
        document,
        args.version
      );
      const caps = requireCapability(root, folder, 'comment', status);
      if (!caps.state.canAddComment) {
        const allowedStatuses = getTypeForFolderPath(root, folder).rules.addComment;
        const recovery = { tool: 'get_info', currentStatus: status, allowedStatuses };
        if (target.version === max.version && caps.state.mcpCanSetStatus &&
            caps.mcpTools.includes('set_status') && caps.mcpStatusTo.includes('review') &&
            allowedStatuses.includes('review') && canTransitionStatus(status, 'review')) {
          recovery.optionalTransition = {
            when: '仅当本次任务已授权将该文档送审时使用。',
            tool: 'set_status', arguments: { category, document, status: 'review' },
          };
        }
        throw Object.assign(new Error(`当前状态 ${status} 不可添加评论；允许评论的状态为 ${allowedStatuses.join('、')}。`), {
          code: 'STATE_NOT_ALLOWED', recovery,
        });
      }

      const lineNumber = Math.trunc(Number(args.line));
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!Number.isFinite(lineNumber) || lineNumber < 1) {
        throw new Error('line 需为从 1 开始的行号');
      }
      if (!text) throw new Error('评论内容不能为空');

      const data = await files.readMarkdown(root, target.filePath);
      const lines = (data.content || '').split('\n');
      const lineCount = Math.max(lines.length, 1);
      if (lineNumber > lineCount) {
        throw new Error(`行号超出范围（1-${lineCount}）`);
      }
      const line = lineNumber;
      const sourceLine = lines[line - 1] ?? '';
      const quote =
        typeof args.quote === 'string' && args.quote.trim()
          ? args.quote.trim()
          : sourceLine.trim().replace(/\s+/g, ' ').slice(0, 60);

      const comments = Array.isArray(data.comments)
        ? data.comments.slice()
        : [];
      const role =
        typeof args.role === 'string' && args.role.trim()
          ? args.role.trim()
          : 'agent';
      const comment = {
        id: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        line,
        quote,
        text,
        role,
      };
      comments.push(comment);

      const saved = await files.saveComments(
        root,
        target.filePath,
        comments
      );
      const stored =
        (saved.comments || []).find((item) => item.id === comment.id) ??
        comment;

      notify({
        kind: 'comments',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        comment: stored,
        commentCount: comments.length,
      };
    },

    async updateComment(category, document, args = {}) {
      const { root, folder, target, status } = await versionState(
        category,
        document,
        args.version
      );
      requireCapability(root, folder, 'comment');
      requireStateCapability(
        root,
        folder,
        status,
        'canModifyComment',
        '当前状态不可修改评论'
      );

      const data = await files.readMarkdown(root, target.filePath);
      const comments = Array.isArray(data.comments)
        ? data.comments.slice()
        : [];
      const index = comments.findIndex(
        (item) => item.id === String(args.commentId)
      );
      if (index === -1) throw new Error('评论不存在');

      const comment = { ...comments[index] };

      if (args.line !== undefined) {
        const lineNumber = Math.trunc(Number(args.line));
        if (!Number.isFinite(lineNumber) || lineNumber < 1) {
          throw new Error('line 需为从 1 开始的行号');
        }
        const lineCount = Math.max(
          (data.content || '').split('\n').length,
          1
        );
        if (lineNumber > lineCount) {
          throw new Error(`行号超出范围（1-${lineCount}）`);
        }
        comment.line = lineNumber;
      }

      if (args.text !== undefined) {
        const text = String(args.text).trim();
        if (!text) throw new Error('评论内容不能为空');
        comment.text = text;
      }

      if (args.quote !== undefined) {
        comment.quote = String(args.quote).trim();
      }

      if (args.role !== undefined) {
        comment.role = String(args.role).trim();
      }

      comments[index] = comment;
      const saved = await files.saveComments(
        root,
        target.filePath,
        comments
      );
      const stored =
        (saved.comments || []).find((item) => item.id === comment.id) ??
        comment;

      notify({
        kind: 'comments',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        comment: stored,
        commentCount: comments.length,
      };
    },

    async deleteComment(category, document, args = {}) {
      const { root, folder, target, status } = await versionState(
        category,
        document,
        args.version
      );
      requireCapability(root, folder, 'comment');
      requireStateCapability(
        root,
        folder,
        status,
        'canModifyComment',
        '当前状态不可删除评论'
      );

      const data = await files.readMarkdown(root, target.filePath);
      const comments = Array.isArray(data.comments) ? data.comments : [];
      const next = comments.filter(
        (item) => item.id !== String(args.commentId)
      );
      if (next.length === comments.length) {
        throw new Error('评论不存在');
      }

      await files.saveComments(root, target.filePath, next);

      notify({
        kind: 'comments',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        commentCount: next.length,
      };
    },

    async getStatus(category, document, version) {
      const { root, target, status } = await versionState(
        category,
        document,
        version
      );

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        status,
        label: statusLabel(status),
        commentCount: await files.countComments(root, target.filePath),
        ...(await fileTimes(target.filePath)),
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

      await files.writeMarkdownContent(root, target.filePath, content);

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
        const folder = folderOf(category);
        requireCapability(root, folder, 'delete');
        let entries;

        try {
          entries = await fs.readdir(folder);
        } catch {
          throw new Error('目录不存在');
        }

        if (entries.length > 0) {
          throw new Error('分类目录非空，请先删除其内容');
        }

        if (
          !(await confirmWithPause({
            category: categoryName,
            document: null,
          }))
        ) {
          throw new Error('用户取消删除');
        }

        await files.deleteDirectory(root, folder);
        notify({
          kind: 'delete',
          category: categoryName,
          document: null,
        });

        return { category: categoryName, deleted: true };
      }

      const documentName = safeName(document, '文档');
      const folder = folderOf(category, documentName);
      requireCapability(root, folder, 'delete');
      const scan = await files.scanFolder(root, folder);

      if (!scan.exists) throw new Error('文件视图不存在');

      const versions = scan.versions || [];
      if (versions.length > 0) {
        const state = await files.getDocumentState(root, folder);
        const status = state.status || 'baseline';
        requireStateCapability(
          root,
          folder,
          status,
          'canDeleteDocument',
          '当前状态不可删除'
        );
      }

      if (
        !(await confirmWithPause({
          category: categoryName,
          document: documentName,
        }))
      ) {
        throw new Error('用户取消删除');
      }

      await files.deleteDirectory(root, folder);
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
    },

    async deleteFile(category, document) {
      if (!document) throw new Error('缺少文档');
      return service.deleteDirectory(category, document);
    },

    async setStatus(category, document, status) {
      const { root, folder, max, status: currentStatus } = await versionState(
        category,
        document
      );
      const caps = requireStateCapability(
        root,
        folder,
        currentStatus,
        'mcpCanSetStatus',
        '当前状态不可设置状态'
      );
      if (!(caps.mcpStatusTo || []).includes(status)) {
        throw new Error('状态只能设置为基线或评审');
      }
      if (!canTransitionStatus(currentStatus, status)) {
        throw new Error('状态只能向更高优先级切换，如需编辑请先迭代');
      }
      const result = await files.setDocumentState(root, folder, status);

      notify({
        kind: 'status',
        category: categoryKey(category),
        document: safeName(document, '文档'),
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: max.version,
        status: result.status,
        label: statusLabel(result.status),
      };
    },
  };

  for (const name of [
    'createFile',
    'createDirectory',
    'patchEntry',
    'saveMemory',
    'patchSource',
    'iterateDocument',
    'addComment',
    'updateComment',
    'deleteComment',
    'writeSource',
    'deleteDirectory',
    'setStatus',
  ]) {
    const original = service[name];
    service[name] = (...args) =>
      enqueueWrite(getRoot(), () => original.apply(service, args));
  }

  return service;
}

module.exports = { createWorkspaceService };
