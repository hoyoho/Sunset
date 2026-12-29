'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { stamp } = require('./time');
const { extractSourceFilePaths, scopeMatches } = require('./memory-engine');
const {
  hasDatabaseFile,
  normalizeRelativeKey,
  runInImmediateTransaction,
  optimizeFtsTable,
  ensureFtsSchema,
  isFtsSchemaInitialized,
  isFtsAvailable,
  expandCodeIdentifiers,
  buildFtsQueries,
  normalizeBm25Scores,
} = require('./fts-core');
const logger = require('./logger');

const CONSOLIDATION_DIRTY_THRESHOLD = 8;
const GENERIC_BASENAMES = new Set([
  'index.js',
  'index.ts',
  'index.mjs',
  'index.cjs',
  'main.js',
  'main.ts',
  'app.js',
  'app.ts',
  'readme.md',
  'package.json',
  'tsconfig.json',
]);

/**
 * 增量同步 10_项目记忆 文件到 SQLite FTS5 索引。
 * - 空目录且尚未建库时直接短路，不产生只读建库副作用；
 * - 仅在 (mtimeMs, size) 变化或文件增删时写盘，写盘经 enqueueWrite 串行化并校验活跃工作区。
 */
async function reconcileMemoryIndex(rootDir, database, fileSnapshots = [], options = {}) {
  const { enqueueWrite, isActive } = options;
  if (typeof isActive === 'function' && !isActive()) {
    return { indexedFiles: 0, deletedFiles: 0, ftsAvailable: false };
  }

  const dbExists = await hasDatabaseFile(rootDir, database);
  if (!dbExists && fileSnapshots.length === 0) {
    return { indexedFiles: 0, deletedFiles: 0, ftsAvailable: false };
  }

  // 稳态无锁快路径：数据库已存在且 Schema 已初始化时，先只读比对 mtime/size，零变更直接返回不阻塞写队列
  if (dbExists && typeof enqueueWrite === 'function') {
    const db = await database.ensureDatabase(rootDir);
    if (typeof isActive === 'function' && !isActive()) {
      return { indexedFiles: 0, deletedFiles: 0, ftsAvailable: false };
    }
    if (isFtsSchemaInitialized(db)) {
      const existingFiles = new Map();
      for (const row of db.prepare('SELECT file_path, mtime_ms, size FROM memory_files').all()) {
        existingFiles.set(row.file_path, {
          mtimeMs: Number(row.mtime_ms),
          size: Number(row.size),
        });
      }
      let dirty = existingFiles.size !== fileSnapshots.length;
      if (!dirty) {
        for (const snap of fileSnapshots) {
          const fileKey = normalizeRelativeKey(rootDir, snap.filePath);
          const prev = existingFiles.get(fileKey);
          if (
            !prev ||
            prev.mtimeMs !== Number(snap.mtimeMs || 0) ||
            prev.size !== Number(snap.size || 0)
          ) {
            dirty = true;
            break;
          }
        }
      }
      if (!dirty) {
        return {
          indexedFiles: 0,
          deletedFiles: 0,
          ftsAvailable: isFtsAvailable(db),
        };
      }
    }
  }

  const performReconcile = async () => {
    if (typeof isActive === 'function' && !isActive()) {
      return { indexedFiles: 0, deletedFiles: 0, ftsAvailable: false };
    }
    const db = await database.ensureDatabase(rootDir);
    const hasFts = ensureFtsSchema(db);

    const existingFiles = new Map();
    for (const row of db.prepare('SELECT file_path, mtime_ms, size FROM memory_files').all()) {
      existingFiles.set(row.file_path, {
        mtimeMs: Number(row.mtime_ms),
        size: Number(row.size),
      });
    }

    const currentKeys = new Set();
    const toReindex = [];
    for (const snap of fileSnapshots) {
      const fileKey = normalizeRelativeKey(rootDir, snap.filePath);
      currentKeys.add(fileKey);
      const prev = existingFiles.get(fileKey);
      const mtimeMs = Number(snap.mtimeMs || 0);
      const size = Number(snap.size || 0);
      // 防止慢查询携带的陈旧快照覆盖并发更新后的新索引
      if (prev && prev.mtimeMs > mtimeMs) continue;
      if (!prev || prev.mtimeMs !== mtimeMs || prev.size !== size) {
        try {
          const liveStat = await fs.stat(snap.filePath);
          if (Math.floor(liveStat.mtimeMs) > mtimeMs || liveStat.size !== size) {
            continue;
          }
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
        }
        toReindex.push({ ...snap, fileKey, mtimeMs, size });
      }
    }

    const toDelete = [];
    for (const fileKey of existingFiles.keys()) {
      if (!currentKeys.has(fileKey)) {
        // 写锁内复核文件确实已从磁盘消失，避免误删并发新建的记忆文档索引
        const absPath = path.resolve(rootDir, fileKey);
        try {
          await fs.stat(absPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            toDelete.push(fileKey);
          }
        }
      }
    }

    if (toReindex.length === 0 && toDelete.length === 0) {
      return { indexedFiles: 0, deletedFiles: 0, ftsAvailable: hasFts };
    }

    const now = stamp();
    runInImmediateTransaction(db, () => {
      const selectIdsByFile = db.prepare(
        'SELECT entry_id FROM memory_index WHERE file_path = ?'
      );
      const deleteIndexByFile = db.prepare(
        'DELETE FROM memory_index WHERE file_path = ?'
      );
      const deleteFileStmt = db.prepare(
        'DELETE FROM memory_files WHERE file_path = ?'
      );
      const deleteFtsById = hasFts
        ? db.prepare('DELETE FROM memory_fts WHERE entry_id = ?')
        : null;

      const removeFileRows = (fileKey) => {
        if (deleteFtsById) {
          const oldIds = selectIdsByFile.all(fileKey);
          for (const row of oldIds) {
            deleteFtsById.run(row.entry_id);
          }
        }
        deleteIndexByFile.run(fileKey);
      };

      for (const fileKey of toDelete) {
        removeFileRows(fileKey);
        deleteFileStmt.run(fileKey);
      }

      const upsertFile = db.prepare(`
        INSERT INTO memory_files (file_path, category, document, mtime_ms, size, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
          category = excluded.category,
          document = excluded.document,
          mtime_ms = excluded.mtime_ms,
          size = excluded.size,
          updated_at = excluded.updated_at
      `);
      const upsertIndex = db.prepare(`
        INSERT INTO memory_index (
          entry_id, file_path, role, type, status, scope, source,
          title, tags, content, identifiers, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entry_id) DO UPDATE SET
          file_path = excluded.file_path,
          role = excluded.role,
          type = excluded.type,
          status = excluded.status,
          scope = excluded.scope,
          source = excluded.source,
          title = excluded.title,
          tags = excluded.tags,
          content = excluded.content,
          identifiers = excluded.identifiers,
          updated_at = excluded.updated_at
      `);
      const insertFts = hasFts
        ? db.prepare(`
            INSERT INTO memory_fts (
              entry_id, title, tags, scope, source, content, identifiers
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
        : null;

      for (const snap of toReindex) {
        removeFileRows(snap.fileKey);
        upsertFile.run(
          snap.fileKey,
          String(snap.category || ''),
          String(snap.document || ''),
          snap.mtimeMs,
          snap.size,
          now
        );

        for (const entry of snap.entries || []) {
          const entryId = String(entry.id || '').trim();
          if (!entryId) continue;
          const tagsText = Array.isArray(entry.tags)
            ? entry.tags.join(' ')
            : String(entry.tags || '');
          const titleText = String(entry.title || '');
          const scopeText = String(entry.scope || '');
          const sourceText = String(entry.source || '');
          const contentText = String(entry.content || '');
          const identifiers = expandCodeIdentifiers(
            `${titleText} ${tagsText} ${scopeText} ${sourceText} ${contentText.slice(0, 2000)}`
          );

          if (deleteFtsById) deleteFtsById.run(entryId);
          upsertIndex.run(
            entryId,
            snap.fileKey,
            String(entry.role || ''),
            String(entry.type || ''),
            String(entry.status || 'active'),
            scopeText,
            sourceText,
            titleText,
            tagsText,
            contentText,
            identifiers,
            String(entry.updatedAt || now)
          );
          if (insertFts) {
            insertFts.run(
              entryId,
              titleText,
              tagsText,
              scopeText,
              sourceText,
              contentText,
              identifiers
            );
          }
        }
      }
    });

    if (hasFts && (toReindex.length >= 2 || toDelete.length >= 1)) {
      optimizeFtsTable(db, 'memory_fts');
    }

    return {
      indexedFiles: toReindex.length,
      deletedFiles: toDelete.length,
      ftsAvailable: hasFts,
    };
  };

  if (typeof enqueueWrite === 'function') {
    return enqueueWrite(rootDir, performReconcile);
  }
  return performReconcile();
}

async function searchMemoryFts(rootDir, database, query, options = {}) {
  const rawQuery = String(query ?? '').trim();
  if (!rawQuery) return new Map();
  if (!(await hasDatabaseFile(rootDir, database))) return new Map();

  const limit = Math.max(1, Math.min(Number(options.limit) || 60, 200));
  const db = await database.ensureDatabase(rootDir);
  const hasFts = ensureFtsSchema(db);

  if (hasFts) {
    const { strictQuery, relaxedQuery, clauseCount } = buildFtsQueries(rawQuery);
    if (!strictQuery && !relaxedQuery) return new Map();
    const stmt = db.prepare(`
      SELECT entry_id, bm25(memory_fts, 0.0, 4.0, 3.0, 2.5, 2.0, 1.0, 2.2) AS rank
      FROM memory_fts
      WHERE memory_fts MATCH ?
      ORDER BY rank ASC
      LIMIT ?
    `);
    try {
      let rows = strictQuery ? stmt.all(strictQuery, limit) : [];
      if (rows.length === 0 && clauseCount >= 3 && relaxedQuery && relaxedQuery !== strictQuery) {
        rows = stmt.all(relaxedQuery, limit);
      }
      return normalizeBm25Scores(rows);
    } catch (error) {
      logger.warn('fts', 'memory_fts 查询失败，降级为空 FTS 分数', { error });
      return new Map();
    }
  }

  const likePattern = `%${rawQuery.toLowerCase()}%`;
  const rows = db
    .prepare(
      `
      SELECT entry_id
      FROM memory_index
      WHERE lower(title) LIKE ? OR lower(identifiers) LIKE ? OR lower(content) LIKE ?
      LIMIT ?
    `
    )
    .all(likePattern, likePattern, likePattern, limit);
  const fallback = new Map();
  for (const row of rows) fallback.set(row.entry_id, 0.5);
  return fallback;
}

function normalizePathForMatch(rawPath, rootDir = '') {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  let candidate = trimmed
    .replace(/#L?\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/\\/g, '/');

  if (rootDir) {
    const normRoot = path.resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
    const lowerCand = candidate.toLowerCase();
    const lowerRoot = normRoot.toLowerCase();
    if (lowerCand.startsWith(`${lowerRoot}/`)) {
      candidate = candidate.slice(normRoot.length + 1);
    }
  }

  return candidate.replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

function findPathTriggeredMemories(entries, filePaths = [], options = {}) {
  const result = new Map();
  if (!Array.isArray(filePaths) || filePaths.length === 0) return result;
  const rootDir = options.rootDir || '';

  const normalizedTargets = [];
  const seenTargets = new Set();
  for (const raw of filePaths) {
    if (typeof raw !== 'string') continue;
    const norm = normalizePathForMatch(raw, rootDir);
    if (!norm || seenTargets.has(norm)) continue;
    seenTargets.add(norm);
    const basename = path.posix.basename(norm);
    const dirname = path.posix.dirname(norm);
    normalizedTargets.push({
      raw,
      norm,
      basename,
      dirname: dirname === '.' ? '' : dirname,
    });
  }

  if (normalizedTargets.length === 0) return result;

  for (const entry of entries || []) {
    if (entry.status !== 'active') continue;
    const sourceRefs = extractSourceFilePaths(entry.source || '').map((ref) =>
      normalizePathForMatch(ref.cleaned, rootDir)
    );
    const scopeRaw = String(entry.scope || '').trim();
    const scopeLower = scopeRaw.toLowerCase().replace(/\\/g, '/');
    const isGlobalScope =
      !scopeLower ||
      scopeLower === 'global' ||
      scopeLower === '全局' ||
      scopeLower === 'all';

    let bestBoost = 0;
    let bestReason = '';
    const matchedPaths = [];

    for (const target of normalizedTargets) {
      let hitBoost = 0;
      let hitReason = '';

      for (const src of sourceRefs) {
        if (!src) continue;
        if (
          src === target.norm ||
          target.norm.endsWith(`/${src}`) ||
          src.endsWith(`/${target.norm}`)
        ) {
          hitBoost = Math.max(hitBoost, 34);
          hitReason = 'source';
          break;
        }
        const srcBase = path.posix.basename(src);
        if (
          srcBase &&
          srcBase === target.basename &&
          srcBase.length >= 5 &&
          !GENERIC_BASENAMES.has(srcBase)
        ) {
          hitBoost = Math.max(hitBoost, 20);
          if (!hitReason) hitReason = 'source';
        }
      }

      if (hitBoost < 20 && !isGlobalScope) {
        const sm = scopeMatches(scopeRaw, target.norm);
        const dirSm = target.dirname ? scopeMatches(scopeRaw, target.dirname) : { matched: false };
        if (
          sm.exact ||
          sm.matched ||
          dirSm.exact ||
          dirSm.matched ||
          target.norm.includes(scopeLower)
        ) {
          hitBoost = Math.max(hitBoost, 18);
          if (!hitReason) hitReason = 'scope';
        }
      }

      if (hitBoost > 0) {
        matchedPaths.push(target.norm);
        if (hitBoost > bestBoost) {
          bestBoost = hitBoost;
          bestReason = hitReason;
        }
      }
    }

    if (bestBoost > 0) {
      result.set(entry.id, {
        boost: bestBoost,
        reason: bestReason,
        matchedPaths,
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Dirty-write counters for passive memory consolidation nudges
// ---------------------------------------------------------------------------

async function incrementMemoryDirty(rootDir, database, role = 'shared', delta = 1) {
  const safeDelta = Number.isInteger(delta) && delta > 0 ? delta : 1;
  const roleKey = String(role || 'shared').trim() || 'shared';
  const db = await database.ensureDatabase(rootDir);
  ensureFtsSchema(db);
  const now = stamp();

  runInImmediateTransaction(db, () => {
    const readMeta = db.prepare('SELECT meta_value FROM memory_meta WHERE meta_key = ?');
    const writeMeta = db.prepare(`
      INSERT INTO memory_meta (meta_key, meta_value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(meta_key) DO UPDATE SET
        meta_value = excluded.meta_value,
        updated_at = excluded.updated_at
    `);

    const bump = (key) => {
      const row = readMeta.get(key);
      const cur = Number.parseInt(row?.meta_value || '0', 10) || 0;
      writeMeta.run(key, String(cur + safeDelta), now);
    };

    bump('dirty_writes:__total__');
    bump(`dirty_writes:${roleKey}`);
  });
}

async function getMemoryDirtyStats(rootDir, database, options = {}) {
  const threshold = Math.max(1, Number(options.threshold) || CONSOLIDATION_DIRTY_THRESHOLD);
  if (!(await hasDatabaseFile(rootDir, database))) {
    return {
      totalDirty: 0,
      byRole: {},
      lastConsolidatedAt: '',
      threshold,
      consolidationRecommended: false,
    };
  }
  const db = await database.ensureDatabase(rootDir);
  if (!isFtsSchemaInitialized(db)) {
    // 仅只读检查 memory_meta 表是否存在，避免在只读路径触发 schema 迁移写盘
    const metaTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'")
      .get();
    if (!metaTable) {
      return {
        totalDirty: 0,
        byRole: {},
        lastConsolidatedAt: '',
        threshold,
        consolidationRecommended: false,
      };
    }
  }

  const rows = db
    .prepare(
      "SELECT meta_key, meta_value FROM memory_meta WHERE meta_key LIKE 'dirty_writes:%' OR meta_key = 'last_consolidated_at'"
    )
    .all();

  let totalDirty = 0;
  let lastConsolidatedAt = '';
  const byRole = {};

  for (const row of rows) {
    if (row.meta_key === 'last_consolidated_at') {
      lastConsolidatedAt = String(row.meta_value || '');
    } else if (row.meta_key === 'dirty_writes:__total__') {
      totalDirty = Number.parseInt(row.meta_value || '0', 10) || 0;
    } else if (row.meta_key.startsWith('dirty_writes:')) {
      const roleKey = row.meta_key.slice('dirty_writes:'.length);
      const val = Number.parseInt(row.meta_value || '0', 10) || 0;
      if (val > 0) byRole[roleKey] = val;
    }
  }

  return {
    totalDirty,
    byRole,
    lastConsolidatedAt,
    threshold,
    consolidationRecommended: totalDirty >= threshold,
  };
}

async function resetMemoryDirty(rootDir, database, role = '') {
  if (!(await hasDatabaseFile(rootDir, database))) return;
  const db = await database.ensureDatabase(rootDir);
  ensureFtsSchema(db);
  const now = stamp();
  const roleKey = String(role || '').trim();

  runInImmediateTransaction(db, () => {
    const writeMeta = db.prepare(`
      INSERT INTO memory_meta (meta_key, meta_value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(meta_key) DO UPDATE SET
        meta_value = excluded.meta_value,
        updated_at = excluded.updated_at
    `);
    if (!roleKey) {
      db.prepare("DELETE FROM memory_meta WHERE meta_key LIKE 'dirty_writes:%'").run();
      writeMeta.run('dirty_writes:__total__', '0', now);
    } else {
      const curRoleRow = db
        .prepare('SELECT meta_value FROM memory_meta WHERE meta_key = ?')
        .get(`dirty_writes:${roleKey}`);
      const curRoleVal = Number.parseInt(curRoleRow?.meta_value || '0', 10) || 0;
      const curTotalRow = db
        .prepare('SELECT meta_value FROM memory_meta WHERE meta_key = ?')
        .get('dirty_writes:__total__');
      const curTotalVal = Number.parseInt(curTotalRow?.meta_value || '0', 10) || 0;
      db.prepare('DELETE FROM memory_meta WHERE meta_key = ?').run(
        `dirty_writes:${roleKey}`
      );
      writeMeta.run(
        'dirty_writes:__total__',
        String(Math.max(0, curTotalVal - curRoleVal)),
        now
      );
    }
    writeMeta.run('last_consolidated_at', now, now);
  });
}

module.exports = {
  CONSOLIDATION_DIRTY_THRESHOLD,
  reconcileMemoryIndex,
  searchMemoryFts,
  findPathTriggeredMemories,
  incrementMemoryDirty,
  getMemoryDirtyStats,
  resetMemoryDirty,
};
