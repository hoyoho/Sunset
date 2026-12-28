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
const { getTypeForFolderPath } = require('./document-types');
const { enqueueWrite, assertNotTimedOut } = require('./storage/write-queue');
const { normalizeName } = require('./storage/names');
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
    const documents = await memoryDocuments();
    const statsMap = await database.getMemoryStatsMap(getRoot());
    const entries = [];
    for (const target of documents) {
      const result = await getEntries(target.category, target.document, {
        includeContent: true,
      });
      for (const entry of result.entries) {
        entries.push(enrichMemoryEntry(entry, target, statsMap));
      }
    }
    return { documents, entries };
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
    const checkpoints = await database.listMemoryCheckpoints(root, { limit: 50 });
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
      const root = getRoot();
      const { documents, entries } = await loadAllMemoryEntries();
      getRoot();
      let semantic = { provider: 'lexical-only', scores: null };
      if (hybrid !== false && query.trim()) {
        semantic = await computeSemanticSimilarities({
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
        });
      }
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
            await patchEntry(oldTarget.category, oldTarget.document, {
              operation: 'update',
              entryId: oldId,
              fields: {
                status: 'superseded',
                supersededBy: result.entry.id,
                updatedAt: stamp(),
              },
            });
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
        task = '',
        scope = '',
        includeOtherRoles = true,
        includePeerCheckpoints = false,
        includeSuperseded = false,
        budgetChars = 4000,
      } = args;

      if (typeof task !== 'string') throw new Error('task 必须是字符串');
      if (typeof scope !== 'string') throw new Error('scope 必须是字符串');
      if (roles !== undefined && !Array.isArray(roles)) {
        throw new Error('roles 必须是字符串数组');
      }

      const root = getRoot();
      const { entries } = await loadAllMemoryEntries();
      getRoot();
      const targetRoleKey =
        role !== undefined && String(role).trim()
          ? normalizeRole(role).key
          : SHARED_ROLE_KEY;
      const [ownCheckpoints, recentCheckpoints] = await Promise.all([
        database.listMemoryCheckpoints(root, { role: targetRoleKey, limit: 20 }),
        database.listMemoryCheckpoints(root, { limit: 100 }),
      ]);
      getRoot();
      const cpByKey = new Map();
      for (const cp of [...ownCheckpoints, ...recentCheckpoints]) {
        cpByKey.set(`${cp.role}\0${cp.taskKey}`, cp);
      }
      const checkpoints = Array.from(cpByKey.values());
      let semantic = { provider: 'lexical-only', scores: null };
      if (task.trim() || scope.trim()) {
        semantic = await computeSemanticSimilarities({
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
        });
      }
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
        retrievalMode: semantic.provider,
        rolesAvailable,
        categories: MEMORY_CATEGORIES.map(({ id, label }) => ({ id, label })),
      };
    },

    async saveCheckpoint(args = {}) {
      const ALLOWED_KEYS = new Set([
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
          `save_checkpoint 包含未知参数：${unknownKeys.join('、')}；合法字段为：role, taskKey, goal, completed, currentState, nextSteps, blockers, openFiles, archiveRef, clear`
        );
      }

      const {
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
      const normalizedTaskKey = taskKey.trim();

      if (clear === true) {
        if (pinnedRoot !== getRoot()) throw new Error('工作区已切换，操作已取消');
        const res = await database.deleteMemoryCheckpoint(pinnedRoot, {
          role: roleInfo.key,
          taskKey: normalizedTaskKey,
        });
        notify({ kind: 'checkpoint', role: roleInfo.key, taskKey: normalizedTaskKey });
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
      if (providedValues.every((val) => !val.trim())) {
        if (pinnedRoot !== getRoot()) throw new Error('工作区已切换，操作已取消');
        const existing = await database.getMemoryCheckpoint(pinnedRoot, {
          role: roleInfo.key,
          taskKey: normalizedTaskKey,
        });
        if (!existing) {
          throw new Error(
            '新建 checkpoint 时内容字段不能全部为空；如需清除请传 clear=true'
          );
        }
      }

      if (pinnedRoot !== getRoot()) throw new Error('工作区已切换，操作已取消');
      const checkpoint = await database.saveMemoryCheckpoint(pinnedRoot, {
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

      notify({ kind: 'checkpoint', role: roleInfo.key, taskKey: normalizedTaskKey });
      return { status: 'saved', checkpoint };
    },

    async getCheckpoint(args = {}) {
      const {
        role,
        taskKey,
        all = false,
        includePeers = false,
        limit = 20,
      } = args;

      if (all === true) {
        const roleFilter =
          role !== undefined && String(role).trim()
            ? normalizeRole(role).key
            : undefined;
        const checkpoints = await database.listMemoryCheckpoints(getRoot(), {
          role: roleFilter,
          limit,
        });
        return { total: checkpoints.length, checkpoints };
      }

      const roleInfo = normalizeRole(role);
      const checkpoint = await database.getMemoryCheckpoint(getRoot(), {
        role: roleInfo.key,
        taskKey,
      });

      if (!includePeers) {
        return { role: roleInfo.key, checkpoint };
      }

      const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
      const allCheckpoints = await database.listMemoryCheckpoints(getRoot(), {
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
      const { entries } = await loadAllMemoryEntries();
      const validIds = entries.map((entry) => entry.id);
      if (root === getRoot()) {
        await enqueueWrite(root, () => {
          if (root !== getRoot()) return;
          return database.pruneMemoryStats(root, validIds);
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
      const rolesAvailable = await listAvailableMemoryRoles();
      return {
        rolesAvailable,
        ...report,
      };
    },
  };
}

module.exports = { createWorkspaceMemoryOps };
