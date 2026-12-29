'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const files = require('./files');
const database = require('./database');
const { assertRealPathWithinRoot } = require('./storage/paths');
const { stamp } = require('./time');
const {
  MEMORY_CATEGORIES,
  SHARED_ROLE_KEY,
  DEFAULT_ROLE_DOCUMENT,
  normalizeMemoryType,
  documentNameForType,
  parseStrictStatus,
  formatPinned,
  normalizeRole,
  extractRoleFromCategory,
  normalizeScope,
  enrichMemoryEntry,
  searchMemoryEntries,
  buildContextBrief,
  findSimilarMemories,
  findSupersedeCandidates,
  evaluateWriteWarnings,
  auditMemoryEntries,
} = require('./memory-engine');
const { computeSemanticSimilarities } = require('./memory-semantic');
const {
  reconcileMemoryIndex,
  searchMemoryFts,
  findPathTriggeredMemories,
  incrementMemoryDirty,
  getMemoryDirtyStats,
} = require('./fts-index');
const { executeConsolidationPlan } = require('./memory-consolidation');
const { getTypeForFolderPath } = require('./document-types');
const { enqueueWrite, assertNotTimedOut } = require('./storage/write-queue');
const { normalizeName } = require('./storage/names');
const {
  extractSessionIdFromArchiveRef,
  resolveCheckpointSessionId,
  saveSessionCheckpoint,
  getSessionCheckpoint,
  listSessionCheckpoints,
  deleteSessionCheckpoint,
} = require('./storage/session-checkpoints');
const logger = require('./logger');

function createWorkspaceMemoryOps(ctx) {
  const {
    getRoot,
    folderOf,
    notify,
    projectDocuments,
    getEntries,
    patchEntry,
  } = ctx;

  async function memoryDocuments() {
    const documents = [];
    for await (const { category, document } of projectDocuments(getRoot(), 'project-memory')) {
      documents.push({ category, document });
    }
    return documents;
  }

  async function memoryRootCategory() {
    const root = getRoot();
    const tree = await files.listFolders(root);
    const node = tree.find(
      (item) => getTypeForFolderPath(root, item.path).id === 'project-memory'
    );
    if (!node) {
      throw Object.assign(new Error('项目记忆目录不存在'), {
        code: 'CATEGORY_NOT_FOUND',
        recovery: { tool: 'get_file_view' },
      });
    }
    return node.name;
  }

  async function ensureMemoryDocument(roleInfo, docName) {
    const root = getRoot();
    const memoryRoot = await memoryRootCategory();
    const roleFolder = path.join(root, memoryRoot, roleInfo.dirName);
    await assertRealPathWithinRoot(root, roleFolder);
    await fs.mkdir(roleFolder, { recursive: true });
    await assertRealPathWithinRoot(root, roleFolder);

    const safeDoc = normalizeName(docName, {
      field: '文件名称',
      stripMarkdown: true,
    });
    const docFolder = path.join(roleFolder, safeDoc);
    const scan = await files.scanFolder(root, docFolder);
    if (!scan.exists || scan.versions.length === 0) {
      try {
        await files.createMarkdown(root, roleFolder, safeDoc);
      } catch (error) {
        if (!String(error?.message || '').includes('同名文件已存在')) {
          throw error;
        }
      }
    }

    return {
      category: `${memoryRoot}/${roleInfo.dirName}`,
      document: safeDoc,
    };
  }

  async function loadAllMemoryEntries() {
    const root = getRoot();
    const documents = await memoryDocuments();
    const statsMap = await database.getMemoryStatsMap(root);
    const entries = [];
    const fileSnapshots = [];
    for (const target of documents) {
      const result = await getEntries(target.category, target.document, {
        includeContent: true,
      });
      const enrichedForDoc = [];
      for (const entry of result.entries) {
        const enriched = enrichMemoryEntry(entry, target, statsMap);
        entries.push(enriched);
        enrichedForDoc.push(enriched);
      }
      try {
        const docFolder = folderOf(target.category, target.document);
        const scan = await files.scanFolder(root, docFolder);
        const latest = scan.versions?.[scan.versions.length - 1];
        if (latest?.filePath) {
          const st = await fs.stat(latest.filePath);
          fileSnapshots.push({
            filePath: latest.filePath,
            category: target.category,
            document: target.document,
            mtimeMs: Math.floor(st.mtimeMs),
            size: st.size,
            entries: enrichedForDoc,
          });
        }
      } catch {
        // ignore stat race
      }
    }
    return { documents, entries, fileSnapshots };
  }

  async function listAvailableSpecifications(limit = 25) {
    const root = getRoot();
    const specs = [];
    try {
      for await (const { category, document } of projectDocuments(root, 'specification')) {
        specs.push({ category, document });
        if (specs.length >= limit) break;
      }
    } catch {
      // ignore if specification folder missing
    }
    return specs;
  }

  async function syncAndSearchFts(root, fileSnapshots, query) {
    if (!query || !query.trim()) return null;
    const isActive = () => {
      try {
        return getRoot() === root;
      } catch {
        return false;
      }
    };
    try {
      await reconcileMemoryIndex(root, database, fileSnapshots, {
        enqueueWrite,
        isActive,
      });
      if (!isActive()) return null;
      return await searchMemoryFts(root, database, query);
    } catch (error) {
      logger.warn('memory', 'FTS5 索引或检索失败，已降级为词法检索', { error });
      return null;
    }
  }

  async function findMemoryEntryTarget(entryId, preferredRoleKey = '') {
    const documents = await memoryDocuments();
    const ordered = preferredRoleKey
      ? [...documents].sort((a, b) => {
          const aMatch = extractRoleFromCategory(a.category) === preferredRoleKey ? 1 : 0;
          const bMatch = extractRoleFromCategory(b.category) === preferredRoleKey ? 1 : 0;
          return bMatch - aMatch;
        })
      : documents;

    for (const target of ordered) {
      const { entries } = await getEntries(target.category, target.document, {
        includeContent: false,
      });
      if (entries.some((item) => item.id === entryId)) {
        return target;
      }
    }
    return null;
  }

  async function listAvailableMemoryRoles() {
    const root = getRoot();
    const roles = new Set();
    try {
      const memoryRoot = await memoryRootCategory();
      const entries = await fs.readdir(path.join(root, memoryRoot), {
        withFileTypes: true,
      });
      for (const item of entries) {
        if (!item.isDirectory() || item.name.startsWith('.')) continue;
        const folderPath = path.join(root, memoryRoot, item.name);
        const scan = await files.scanFolder(root, folderPath);
        if (scan.versions.length > 0) {
          roles.add(SHARED_ROLE_KEY);
        } else {
          roles.add(normalizeRole(item.name).key);
        }
      }
    } catch {
      // ignore if memory folder missing
    }
    const checkpoints = await listSessionCheckpoints(root, { limit: 50 });
    for (const cp of checkpoints) roles.add(cp.role);
    return Array.from(roles).sort((a, b) => {
      if (a === SHARED_ROLE_KEY) return -1;
      if (b === SHARED_ROLE_KEY) return 1;
      return a.localeCompare(b);
    });
  }

  return {
    async searchMemory(args = {}, ctx = {}) {
      const {
        query = '',
        limit = 20,
        role,
        roles,
        includeOtherRoles = true,
        type,
        scope = '',
        filePaths,
        status = 'active',
        pinnedOnly = false,
        hybrid = true,
        recordHits = true,
      } = args;
      if (typeof query !== 'string' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('query 必须是字符串，limit 必须是 1 到 100 的整数');
      }
      if (roles !== undefined && !Array.isArray(roles)) {
        throw new Error('roles 必须是字符串数组');
      }
      if (filePaths !== undefined && !Array.isArray(filePaths)) {
        throw new Error('filePaths 必须是字符串数组');
      }
      const normalizedFilePaths = Array.isArray(filePaths)
        ? filePaths
            .filter((item) => typeof item === 'string' && item.trim())
            .slice(0, 20)
        : [];
      const root = getRoot();
      const { documents, entries, fileSnapshots } = await loadAllMemoryEntries();
      getRoot();
      const [semantic, ftsScores] = await Promise.all([
        hybrid !== false && query.trim()
          ? computeSemanticSimilarities({
              rootDir: root,
              database,
              entries,
              query,
              scope: typeof scope === 'string' ? scope : '',
              signal: ctx?.signal,
              isActive: () => {
                try {
                  getRoot();
                  return true;
                } catch {
                  return false;
                }
              },
            })
          : Promise.resolve({ provider: 'lexical-only', scores: null }),
        query.trim()
          ? syncAndSearchFts(root, fileSnapshots, query)
          : Promise.resolve(null),
      ]);
      const pathMatches =
        normalizedFilePaths.length > 0
          ? findPathTriggeredMemories(entries, normalizedFilePaths, { rootDir: root })
          : null;
      getRoot();
      const result = searchMemoryEntries(entries, {
        query,
        role,
        roles,
        includeOtherRoles: includeOtherRoles !== false,
        type,
        scope: typeof scope === 'string' ? scope : '',
        status,
        pinnedOnly: pinnedOnly === true,
        limit,
        semanticScores: semantic.scores,
        ftsScores,
        pathMatches,
      });
      if (recordHits !== false && query.trim() && result.hitIds.length > 0) {
        getRoot();
        await enqueueWrite(root, () => {
          getRoot();
          return database.recordMemoryHits(root, result.hitIds);
        }).catch((error) => {
          logger.warn('memory', '记录记忆检索命中次数失败', { error });
        });
      }
      const rolesAvailable = await listAvailableMemoryRoles();
      return {
        documents,
        rolesAvailable,
        retrievalMode: semantic.provider,
        total: result.total,
        entries: result.entries,
      };
    },

    async saveMemory(args = {}) {
      const pinnedRoot = getRoot();
      const {
        category,
        document,
        entryId,
        expectHash,
        allowSimilar,
        role,
        scope,
        source,
        status,
        pinned,
        supersedes,
        autoCreate,
        checkGlobalSimilar,
      } = args;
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

      const normalizedType =
        args.type !== undefined
          ? (() => {
              if (typeof args.type !== 'string') throw new Error('type 必须是字符串');
              return normalizeMemoryType(args.type);
            })()
          : undefined;

      const parsedStatus = parseStrictStatus(status);
      const hasRoleArg = role !== undefined && String(role).trim() !== '';
      const hasTypeArg = normalizedType !== undefined && normalizedType !== '';
      const isExplicitTarget = Boolean(category && document);

      const fields = {};
      for (const key of ['title', 'content']) {
        if (args[key] === undefined) continue;
        if (typeof args[key] !== 'string') throw new Error(`${key} 必须是字符串`);
        fields[key] = args[key];
      }
      if (args.tags !== undefined) {
        if (typeof args.tags === 'string') {
          fields.tags = args.tags;
        } else if (Array.isArray(args.tags)) {
          const tagItems = [];
          for (const item of args.tags) {
            if (typeof item !== 'string') {
              throw new Error('tags 数组元素必须是字符串');
            }
            const trimmed = item.trim();
            if (trimmed) tagItems.push(trimmed);
          }
          fields.tags = tagItems.join(', ');
        } else {
          throw new Error('tags 必须是字符串或字符串数组');
        }
      }
      if (!entryId && !String(fields.title ?? '').trim()) {
        throw new Error('缺少标题 title');
      }
      if (!entryId && !String(fields.content ?? '').trim()) {
        throw new Error('字段不能为空：内容');
      }
      if (normalizedType !== undefined) {
        fields.type = normalizedType;
      }
      if (scope !== undefined) {
        if (typeof scope !== 'string') throw new Error('scope 必须是字符串');
        fields.scope = normalizeScope(scope);
      }
      if (source !== undefined) {
        if (typeof source !== 'string') throw new Error('source 必须是字符串');
        fields.source = source.trim();
      }
      if (parsedStatus !== undefined) {
        fields.status = parsedStatus;
      } else if (!entryId) {
        fields.status = 'active';
      }
      if (pinned !== undefined) {
        fields.pinned = formatPinned(pinned);
      }
      fields.updatedAt = stamp();

      if (
        supersedes !== undefined &&
        typeof supersedes !== 'string' &&
        !Array.isArray(supersedes)
      ) {
        throw new Error('supersedes 必须是字符串或字符串数组');
      }
      const supersedeList = (
        Array.isArray(supersedes)
          ? supersedes
          : typeof supersedes === 'string' && supersedes.trim()
            ? [supersedes.trim()]
            : []
      )
        .map((id) => {
          if (typeof id !== 'string') throw new Error('supersedes 元素必须是字符串');
          return id.trim();
        })
        .filter(Boolean);

      let cachedEntries = null;

      // 全局跨角色/跨文档查重（新建条目且未传 allowSimilar 时拦截，避免多角色重复写入）
      if (
        !entryId &&
        allowSimilar !== true &&
        typeof args.title === 'string' &&
        args.title.trim() &&
        (!isExplicitTarget || checkGlobalSimilar === true) &&
        (hasRoleArg || hasTypeArg || autoCreate === true || checkGlobalSimilar === true)
      ) {
        const { entries: existingEntries } = await loadAllMemoryEntries();
        cachedEntries = existingEntries;
        const globalSimilar = findSimilarMemories(existingEntries, fields, {
          excludeIds: supersedeList,
        });
        if (globalSimilar.length > 0) {
          return {
            saved: false,
            status: 'similar_entries',
            similar: globalSimilar,
            hint: '全库（跨角色/跨文档）已存在相似生效记忆（见 similar 字段），尚未写入。如为同一主题请传 entryId 原地更新或传 supersedes 取代；确认独立主题再传 allowSimilar=true。',
          };
        }
      }

      let target = { category, document };
      if (!category) {
        if (entryId) {
          const preferredRole = hasRoleArg ? normalizeRole(role).key : '';
          const found = await findMemoryEntryTarget(entryId.trim(), preferredRole);
          if (!found) {
            throw Object.assign(new Error(`条目不存在：${entryId}`), {
              code: 'ENTRY_NOT_FOUND',
              recovery: { tool: 'search_memory', arguments: { query: entryId } },
            });
          }
          target = found;
        } else if (hasRoleArg || hasTypeArg || autoCreate === true) {
          const roleInfo = normalizeRole(role);
          const memoryRoot = await memoryRootCategory();
          const rolePrefix = `${memoryRoot}/${roleInfo.dirName}`;

          if (hasTypeArg) {
            const docName = documentNameForType(normalizedType);
            target = await ensureMemoryDocument(roleInfo, docName);
          } else {
            const allDocs = await memoryDocuments();
            const roleDocs = allDocs.filter(
              (doc) => doc.category === rolePrefix || doc.category.startsWith(`${rolePrefix}/`)
            );
            if (roleDocs.length === 1) {
              [target] = roleDocs;
            } else if (roleDocs.length > 1) {
              return {
                saved: false,
                status: 'select_document',
                role: roleInfo.key,
                documents: roleDocs,
                hint: '该角色目录下存在多个记忆文档，尚未写入；请传 type（自动路由到大类文档）或显式传 category + document。',
              };
            } else {
              target = await ensureMemoryDocument(roleInfo, DEFAULT_ROLE_DOCUMENT);
            }
          }
        } else {
          const documents = await memoryDocuments();
          if (documents.length !== 1) {
            return {
              saved: false,
              status: documents.length ? 'select_document' : 'no_document',
              documents,
              hint: documents.length
                ? '项目记忆存在多个文档，尚未写入；请传 role + type 自动路由，或显式传 category + document。'
                : '项目记忆下暂无文档，尚未写入；请传 role + type（或先 create_file）自动创建对应记忆文档。',
            };
          }
          [target] = documents;
        }
      }

      if (getTypeForFolderPath(getRoot(), folderOf(target.category, target.document)).id !== 'project-memory') {
        throw new Error('目标必须是项目记忆文档');
      }

      if (supersedeList.length > 0) {
        let effectiveStatus = fields.status;
        const trimmedEntryId = entryId ? String(entryId).trim() : '';
        if (!effectiveStatus && trimmedEntryId) {
          const allLoaded = cachedEntries || (await loadAllMemoryEntries()).entries;
          const existingSelf = allLoaded.find((e) => e.id === trimmedEntryId);
          effectiveStatus = existingSelf?.status || 'active';
        }
        if ((effectiveStatus || 'active') !== 'active') {
          throw new Error('仅生效状态（active）的记忆允许使用 supersedes 淘汰旧条目');
        }
      }

      if (pinnedRoot !== getRoot()) {
        throw new Error('工作区已切换，写入已取消');
      }
      const result = await patchEntry(
        target.category,
        target.document,
        {
          operation: entryId ? 'update' : 'insert',
          entryId,
          expectHash,
          fields,
        },
        {
          checkSimilar: allowSimilar !== true,
          excludeIds: supersedeList,
          fromSaveMemory: true,
        }
      );

      const finalStatus = result.status || (entryId ? 'updated' : 'inserted');
      let supersededResults;

      if (
        supersedeList.length > 0 &&
        (finalStatus === 'inserted' || finalStatus === 'updated') &&
        result.entry?.id
      ) {
        supersededResults = [];
        for (const rawOldId of supersedeList) {
          assertNotTimedOut();
          if (pinnedRoot !== getRoot()) {
            throw new Error('工作区已切换，后续淘汰已终止');
          }
          const oldId = String(rawOldId ?? '').trim();
          if (!oldId || oldId === result.entry.id) continue;
          const oldTarget = await findMemoryEntryTarget(oldId);
          if (!oldTarget) {
            supersededResults.push({ entryId: oldId, status: 'not_found' });
            continue;
          }
          try {
            await patchEntry(
              oldTarget.category,
              oldTarget.document,
              {
                operation: 'update',
                entryId: oldId,
                fields: {
                  status: 'superseded',
                  supersededBy: result.entry.id,
                  updatedAt: stamp(),
                },
              },
              { fromSaveMemory: true }
            );
            supersededResults.push({
              entryId: oldId,
              category: oldTarget.category,
              document: oldTarget.document,
              status: 'superseded',
            });
          } catch (error) {
            if (error?.code === 'WRITE_TIMEOUT') throw error;
            supersededResults.push({
              entryId: oldId,
              category: oldTarget.category,
              document: oldTarget.document,
              status: 'failed',
              error: error?.message || String(error),
            });
          }
        }
      }

      let possibleSupersedes = [];
      if (
        finalStatus === 'inserted' &&
        (fields.status || 'active') === 'active'
      ) {
        const existingEntries = cachedEntries || (await loadAllMemoryEntries()).entries;
        possibleSupersedes = findSupersedeCandidates(
          existingEntries,
          {
            title: fields.title,
            content: fields.content,
            scope: fields.scope,
            tags: fields.tags,
          },
          {
            excludeIds: [result.entry?.id, ...supersedeList],
            limit: 3,
          }
        );
      }

      const warnings =
        finalStatus === 'inserted'
          ? evaluateWriteWarnings({
              title: fields.title,
              content: fields.content,
              tags: fields.tags,
            })
          : [];

      const saved = finalStatus === 'inserted' || finalStatus === 'updated';

      if (saved && args.skipDirtyBump !== true) {
        try {
          await incrementMemoryDirty(
            pinnedRoot,
            database,
            extractRoleFromCategory(target.category),
            1
          );
        } catch (error) {
          logger.warn('memory', '更新记忆脏写计数失败', { error });
        }
      }

      return {
        ...target,
        role: extractRoleFromCategory(target.category),
        ...result,
        ...(supersededResults ? { superseded: supersededResults } : {}),
        ...(possibleSupersedes.length > 0
          ? {
              possibleSupersedes,
              hint: `检测到可能相关的旧生效记忆（见 possibleSupersedes）；若本条用于更正或替代旧条目，可用 save_memory 传 entryId="${result.entry.id}" + supersedes=[旧ID] 批量标为 superseded，或传 entryId=旧ID + status="archived" 单独归档。`,
            }
          : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        saved,
        status: finalStatus,
      };
    },

    async getContextBrief(args = {}, ctx = {}) {
      const {
        role,
        roles,
        sessionId,
        includeCheckpoint = true,
        task = '',
        scope = '',
        filePaths,
        includeOtherRoles = true,
        includePeerCheckpoints = false,
        includeSuperseded = false,
        budgetChars = 4000,
      } = args;

      if (typeof task !== 'string') throw new Error('task 必须是字符串');
      if (typeof scope !== 'string') throw new Error('scope 必须是字符串');
      if (sessionId !== undefined && typeof sessionId !== 'string') {
        throw new Error('sessionId 必须是字符串');
      }
      if (roles !== undefined && !Array.isArray(roles)) {
        throw new Error('roles 必须是字符串数组');
      }
      if (filePaths !== undefined && !Array.isArray(filePaths)) {
        throw new Error('filePaths 必须是字符串数组');
      }
      const normalizedFilePaths = Array.isArray(filePaths)
        ? filePaths
            .filter((item) => typeof item === 'string' && item.trim())
            .slice(0, 20)
        : [];

      const root = getRoot();
      const { entries, fileSnapshots } = await loadAllMemoryEntries();
      getRoot();
      const targetRoleKey =
        role !== undefined && String(role).trim()
          ? normalizeRole(role).key
          : SHARED_ROLE_KEY;
      const hasSessionScope =
        sessionId !== undefined && sessionId !== null && String(sessionId).trim().length > 0;
      const [ownCheckpoints, recentCheckpoints, availableSpecs, dirtyStats] = await Promise.all([
        includeCheckpoint === false
          ? Promise.resolve([])
          : listSessionCheckpoints(root, {
              ...(hasSessionScope ? { sessionId } : {}),
              role: targetRoleKey,
              limit: 20,
            }),
        includeCheckpoint === false
          ? Promise.resolve([])
          : listSessionCheckpoints(root, {
              ...(hasSessionScope ? { sessionId } : {}),
              limit: 100,
            }),
        listAvailableSpecifications(25),
        getMemoryDirtyStats(root, database).catch(() => ({
          totalDirty: 0,
          byRole: {},
          lastConsolidatedAt: '',
          threshold: 8,
          consolidationRecommended: false,
        })),
      ]);
      getRoot();
      const cpByKey = new Map();
      for (const cp of [...ownCheckpoints, ...recentCheckpoints]) {
        const key = `${cp.sessionId}\0${cp.role}\0${cp.taskKey}`;
        if (!cpByKey.has(key)) cpByKey.set(key, cp);
      }
      const checkpoints = Array.from(cpByKey.values());
      const [semantic, ftsScores] = await Promise.all([
        task.trim() || scope.trim()
          ? computeSemanticSimilarities({
              rootDir: root,
              database,
              entries,
              query: task,
              scope,
              signal: ctx?.signal,
              isActive: () => {
                try {
                  getRoot();
                  return true;
                } catch {
                  return false;
                }
              },
            })
          : Promise.resolve({ provider: 'lexical-only', scores: null }),
        task.trim()
          ? syncAndSearchFts(root, fileSnapshots, task)
          : Promise.resolve(null),
      ]);
      const pathMatches =
        normalizedFilePaths.length > 0
          ? findPathTriggeredMemories(entries, normalizedFilePaths, { rootDir: root })
          : null;
      getRoot();
      const brief = buildContextBrief(entries, checkpoints, {
        role,
        roles,
        task,
        scope,
        includeOtherRoles: includeOtherRoles !== false,
        includePeerCheckpoints: includePeerCheckpoints === true,
        includeSuperseded: includeSuperseded === true,
        budgetChars,
        semanticScores: semantic.scores,
        ftsScores,
        pathMatches,
      });

      if (brief.hitIds.length > 0) {
        getRoot();
        await enqueueWrite(root, () => {
          getRoot();
          return database.recordMemoryHits(root, brief.hitIds);
        }).catch((error) => {
          logger.warn('memory', '记录上下文简报命中次数失败', { error });
        });
      }

      const rolesAvailable = await listAvailableMemoryRoles();
      const { hitIds, ...payload } = brief;
      return {
        ...payload,
        ...(availableSpecs.length > 0 ? { availableSpecs } : {}),
        consolidation: {
          dirtyWrites: dirtyStats.totalDirty,
          threshold: dirtyStats.threshold,
          recommended: dirtyStats.consolidationRecommended,
          ...(dirtyStats.lastConsolidatedAt
            ? { lastConsolidatedAt: dirtyStats.lastConsolidatedAt }
            : {}),
        },
        retrievalMode: semantic.provider,
        rolesAvailable,
        categories: MEMORY_CATEGORIES.map(({ id, label }) => ({ id, label })),
      };
    },

    async saveCheckpoint(args = {}) {
      const ALLOWED_KEYS = new Set([
        'sessionId',
        'role',
        'taskKey',
        'goal',
        'completed',
        'currentState',
        'nextSteps',
        'blockers',
        'openFiles',
        'archiveRef',
        'clear',
      ]);
      const unknownKeys = Object.keys(args || {}).filter(
        (key) => args[key] !== undefined && !ALLOWED_KEYS.has(key)
      );
      if (unknownKeys.length > 0) {
        throw new Error(
          `save_checkpoint 包含未知参数：${unknownKeys.join('、')}；合法字段为：sessionId, role, taskKey, goal, completed, currentState, nextSteps, blockers, openFiles, archiveRef, clear`
        );
      }

      const {
        sessionId,
        role,
        taskKey = 'default',
        goal,
        completed,
        currentState,
        nextSteps,
        blockers,
        openFiles,
        archiveRef,
        clear = false,
      } = args;

      const pinnedRoot = getRoot();
      const roleInfo = normalizeRole(role);
      if (typeof taskKey !== 'string' || !taskKey.trim()) {
        throw new Error('taskKey 必须是非空字符串');
      }
      if (sessionId !== undefined && typeof sessionId !== 'string') {
        throw new Error('sessionId 必须是字符串');
      }
      if (archiveRef !== undefined && typeof archiveRef !== 'string') {
        throw new Error('archiveRef 必须是字符串');
      }
      const normalizedTaskKey = taskKey.replace(/\r\n?|\n/g, ' ').trim();

      if (clear === true) {
        const clearSessionId =
          sessionId && sessionId.trim()
            ? sessionId.trim()
            : extractSessionIdFromArchiveRef(archiveRef);
        const res = await enqueueWrite(pinnedRoot, async () => {
          assertNotTimedOut();
          if (pinnedRoot !== getRoot()) throw new Error('工作区已切换，操作已取消');
          return deleteSessionCheckpoint(pinnedRoot, {
            ...(clearSessionId ? { sessionId: clearSessionId } : {}),
            role: roleInfo.key,
            taskKey: normalizedTaskKey,
          });
        });
        notify({ kind: 'fs' });
        return { status: res.deleted ? 'cleared' : 'not_found', ...res };
      }

      const contentFields = {
        goal,
        completed,
        currentState,
        nextSteps,
        blockers,
        openFiles,
        archiveRef,
      };
      for (const [key, val] of Object.entries(contentFields)) {
        if (val !== undefined && typeof val !== 'string') {
          throw new Error(`${key} 必须是字符串`);
        }
      }

      const providedValues = Object.values(contentFields).filter(
        (val) => val !== undefined
      );
      if (providedValues.length === 0) {
        throw new Error(
          'save_checkpoint 至少需要提供一个内容字段（goal / completed / currentState / nextSteps / blockers / openFiles / archiveRef）；如需清除请传 clear=true'
        );
      }

      const resolvedSessionId = resolveCheckpointSessionId(sessionId, archiveRef);
      const saved = await enqueueWrite(pinnedRoot, async () => {
        assertNotTimedOut();
        if (pinnedRoot !== getRoot()) throw new Error('工作区已切换，操作已取消');
        if (providedValues.every((val) => !val.trim())) {
          const existing = await getSessionCheckpoint(pinnedRoot, {
            sessionId: resolvedSessionId,
            role: roleInfo.key,
            taskKey: normalizedTaskKey,
          });
          if (!existing) {
            throw new Error(
              '新建 checkpoint 时内容字段不能全部为空；如需清除请传 clear=true'
            );
          }
        }
        return saveSessionCheckpoint(pinnedRoot, {
          sessionId: resolvedSessionId,
          role: roleInfo.key,
          taskKey: normalizedTaskKey,
          goal,
          completed,
          currentState,
          nextSteps,
          blockers,
          openFiles,
          archiveRef,
        });
      });

      notify({ kind: 'fs' });
      return {
        status: 'saved',
        sessionId: saved.sessionId,
        category: saved.category,
        document: saved.document,
        checkpoint: saved.checkpoint,
      };
    },

    async getCheckpoint(args = {}) {
      const {
        sessionId,
        role,
        taskKey,
        all = false,
        includePeers = false,
        limit = 20,
      } = args;

      if (sessionId !== undefined && typeof sessionId !== 'string') {
        throw new Error('sessionId 必须是字符串');
      }
      const hasSession = Boolean(sessionId && sessionId.trim());

      if (all === true) {
        const roleFilter =
          role !== undefined && String(role).trim()
            ? normalizeRole(role).key
            : undefined;
        const checkpoints = await listSessionCheckpoints(getRoot(), {
          ...(hasSession ? { sessionId } : {}),
          role: roleFilter,
          limit,
        });
        return { total: checkpoints.length, checkpoints };
      }

      const roleInfo = normalizeRole(role);
      const checkpoint = await getSessionCheckpoint(getRoot(), {
        ...(hasSession ? { sessionId } : {}),
        role: roleInfo.key,
        taskKey,
      });

      if (!includePeers) {
        return { role: roleInfo.key, checkpoint };
      }

      const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
      const allCheckpoints = await listSessionCheckpoints(getRoot(), {
        ...(hasSession ? { sessionId } : {}),
        limit: Math.min(100, safeLimit + 10),
      });
      const peerCheckpoints = allCheckpoints
        .filter((item) => item.role !== roleInfo.key)
        .slice(0, safeLimit);
      return { role: roleInfo.key, checkpoint, peerCheckpoints };
    },

    async auditMemory(args = {}) {
      const { role, staleDays = 30, duplicateThreshold = 0.65, codeRoot = '' } = args;
      const root = getRoot();
      let { entries, fileSnapshots } = await loadAllMemoryEntries();
      if (root === getRoot()) {
        await enqueueWrite(root, async () => {
          if (root !== getRoot()) return;
          // 写队列内重新读取当前有效条目，避免误删并发新建条目的命中统计
          const fresh = await loadAllMemoryEntries();
          if (root !== getRoot()) return;
          entries = fresh.entries;
          fileSnapshots = fresh.fileSnapshots;
          return database.pruneMemoryStats(
            root,
            fresh.entries.map((entry) => entry.id)
          );
        }).catch((error) => {
          logger.warn('memory', '清理孤儿记忆统计失败', { error });
        });
      }
      const report = auditMemoryEntries(entries, {
        role,
        staleDays,
        duplicateThreshold,
        rootDir: root,
        codeRoot: typeof codeRoot === 'string' ? codeRoot : '',
      });
      const MAX_DOC_BYTES = 16 * 1024;
      const MAX_DOC_LINES = 300;
      const oversizedDocuments = [];
      for (const snap of fileSnapshots) {
        if (snap.size <= 4096) continue;
        try {
          const raw = await fs.readFile(snap.filePath, 'utf8');
          const lineCount = raw ? raw.split(/\r\n?|\n/).length : 0;
          if (snap.size > MAX_DOC_BYTES || lineCount > MAX_DOC_LINES) {
            oversizedDocuments.push({
              category: snap.category,
              document: snap.document,
              bytes: snap.size,
              lines: lineCount,
              entryCount: snap.entries.length,
              hint: '建议调用 consolidate_memory 合并重复条目或归档过期记录，控制单文档在 300 行 / 16KB 以内',
            });
          }
        } catch {
          // ignore race
        }
      }
      const [rolesAvailable, dirtyStats] = await Promise.all([
        listAvailableMemoryRoles(),
        getMemoryDirtyStats(root, database).catch(() => ({
          totalDirty: 0,
          byRole: {},
          lastConsolidatedAt: '',
          threshold: 8,
          consolidationRecommended: false,
        })),
      ]);
      return {
        rolesAvailable,
        consolidation: {
          dirtyWrites: dirtyStats.totalDirty,
          byRole: dirtyStats.byRole,
          threshold: dirtyStats.threshold,
          recommended: dirtyStats.consolidationRecommended,
          ...(dirtyStats.lastConsolidatedAt
            ? { lastConsolidatedAt: dirtyStats.lastConsolidatedAt }
            : {}),
        },
        ...(oversizedDocuments.length > 0 ? { oversizedDocuments } : {}),
        ...report,
      };
    },

    async consolidateMemory(args = {}) {
      const root = getRoot();
      const {
        operations,
        role = '',
        dryRun = false,
        force = false,
        allowPinned = false,
      } = args;
      const { entries } = await loadAllMemoryEntries();
      const result = await executeConsolidationPlan({
        rootDir: root,
        database,
        entries,
        operations,
        role,
        dryRun: dryRun === true,
        force: force === true,
        allowPinned: allowPinned === true,
        assertNotTimedOut,
        patchEntry,
        saveMemory: (saveArgs) => this.saveMemory(saveArgs),
        findMemoryEntryTarget,
      });
      if (result.consolidated) {
        notify({ kind: 'memory-consolidation', role: String(role || '') });
      }
      return result;
    },
  };
}

module.exports = { createWorkspaceMemoryOps };
