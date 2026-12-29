const path = require('node:path');
const fs = require('node:fs/promises');
const { DatabaseSync } = require('node:sqlite');
const {
  assertRealPathWithinRoot,
  isOutsideRoot,
  pathKey: rootKey,
} = require('./storage/paths');
const { stamp } = require('./time');
const logger = require('./logger');

const META_FOLDER = '.sunset';
const DATABASE_FILE = 'sunset.db';
const DELETE_TASK_PHASES = new Set([
  'created',
  'moving',
  'moved',
  'deleting',
  'cleaning_meta',
  'done',
  'failed',
]);

const databases = new Map();
const databasePromises = new Map();
const dbGenerations = new Map();
const closeListeners = new Set();
let allowedRootCheck = null;

function setAllowedRootCheck(fn) {
  allowedRootCheck = typeof fn === 'function' ? fn : null;
}

function assertRootAllowed(root) {
  if (allowedRootCheck && !allowedRootCheck(root)) {
    throw new Error('工作区已关闭');
  }
}

function onDatabaseClose(listener) {
  if (typeof listener === 'function') {
    closeListeners.add(listener);
  }
  return () => closeListeners.delete(listener);
}

function normalizeKey(rootDir, folderPath) {
  const root = path.resolve(rootDir);
  const target = path.isAbsolute(folderPath)
    ? path.resolve(folderPath)
    : path.resolve(root, folderPath);
  const relative = path.relative(root, target);

  if (isOutsideRoot(relative)) {
    throw new Error('路径不在当前目录内');
  }

  const normalized = relative.split(path.sep).join('/') || '.';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS document_state (
    document_path TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS document_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL,
    comment_id TEXT NOT NULL,
    line INTEGER NOT NULL,
    quote TEXT NOT NULL,
    text TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_document_comments_file
    ON document_comments (file_path);

  CREATE TABLE IF NOT EXISTS delete_tasks (
    task_id TEXT PRIMARY KEY,
    target_path TEXT NOT NULL,
    trash_path TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (
      phase IN (
        'created', 'moving', 'moved', 'deleting',
        'cleaning_meta', 'done', 'failed'
      )
    ),
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_delete_tasks_phase
    ON delete_tasks (phase, updated_at);

  CREATE TABLE IF NOT EXISTS mcp_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    enabled INTEGER NOT NULL,
    auth_token TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS memory_checkpoints (
    role TEXT NOT NULL,
    task_key TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    completed TEXT NOT NULL DEFAULT '',
    current_state TEXT NOT NULL DEFAULT '',
    next_steps TEXT NOT NULL DEFAULT '',
    blockers TEXT NOT NULL DEFAULT '',
    open_files TEXT NOT NULL DEFAULT '',
    archive_ref TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (role, task_key)
  );

  CREATE INDEX IF NOT EXISTS idx_memory_checkpoints_updated
    ON memory_checkpoints (updated_at DESC);

  CREATE TABLE IF NOT EXISTS memory_stats (
    entry_id TEXT PRIMARY KEY,
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS memory_vectors (
    entry_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    dims INTEGER NOT NULL DEFAULT 0,
    vector_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (entry_id, provider)
  );

  CREATE INDEX IF NOT EXISTS idx_memory_vectors_provider
    ON memory_vectors (provider);

  CREATE TABLE IF NOT EXISTS embedding_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    endpoint TEXT NOT NULL DEFAULT 'http://127.0.0.1:11434/v1/embeddings',
    model TEXT NOT NULL DEFAULT 'bge-m3',
    api_key TEXT NOT NULL DEFAULT '',
    timeout_ms INTEGER NOT NULL DEFAULT 4000
  );
`;

async function openDatabase(root, key, generation) {
  assertRootAllowed(root);
  await assertRealPathWithinRoot(root, root, { allowMeta: true });
  const metaDir = path.join(root, META_FOLDER);
  await assertRealPathWithinRoot(root, metaDir, { allowMeta: true });
  await fs.mkdir(metaDir, { recursive: true });
  await assertRealPathWithinRoot(root, metaDir, { allowMeta: true });

  const databasePath = path.join(metaDir, DATABASE_FILE);
  await assertRealPathWithinRoot(root, databasePath, { allowMeta: true });
  assertRootAllowed(root);
  if ((dbGenerations.get(key) || 0) !== generation) {
    throw new Error('数据库已关闭');
  }
  const database = new DatabaseSync(databasePath);

  try {
    database.exec('PRAGMA busy_timeout = 5000;');
    database.exec('PRAGMA journal_mode = WAL;');
    database.exec('BEGIN IMMEDIATE');
    database.exec(SCHEMA_SQL);

    const columns = database.prepare('PRAGMA table_info(mcp_settings)').all();
    if (!columns.some((col) => col.name === 'auth_token')) {
      database.exec(
        "ALTER TABLE mcp_settings ADD COLUMN auth_token TEXT NOT NULL DEFAULT ''"
      );
    }

    const cpColumns = database.prepare('PRAGMA table_info(memory_checkpoints)').all();
    if (!cpColumns.some((col) => col.name === 'archive_ref')) {
      database.exec(
        "ALTER TABLE memory_checkpoints ADD COLUMN archive_ref TEXT NOT NULL DEFAULT ''"
      );
    }

    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    database.close();
    throw error;
  }

  if ((dbGenerations.get(key) || 0) !== generation || (allowedRootCheck && !allowedRootCheck(root))) {
    try {
      database.close();
    } catch {
      // ignore close errors
    }
    throw new Error('工作区已关闭');
  }

  databases.set(key, database);
  return database;
}

async function ensureDatabase(rootDir) {
  const root = path.resolve(rootDir);
  const key = rootKey(root);
  if (databases.has(key)) return databases.get(key);
  if (databasePromises.has(key)) return databasePromises.get(key);

  const generation = dbGenerations.get(key) || 0;
  const promise = openDatabase(root, key, generation).finally(() => {
    if (databasePromises.get(key) === promise) {
      databasePromises.delete(key);
    }
  });
  databasePromises.set(key, promise);
  return promise;
}

async function databaseFileExists(rootDir) {
  try {
    await fs.access(
      path.join(path.resolve(rootDir), META_FOLDER, DATABASE_FILE)
    );
    return true;
  } catch {
    return false;
  }
}

function normalizeStatus(status) {
  if (status === 'editable' || status === 'baseline' || status === 'review') {
    return status;
  }
  return 'baseline';
}

async function getDocumentStatus(rootDir, folderPath) {
  if (!(await databaseFileExists(rootDir))) return null;

  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, folderPath);

  const row = database
    .prepare('SELECT status FROM document_state WHERE document_path = ?')
    .get(key);

  if (!row) return null;
  return normalizeStatus(row.status);
}

async function setDocumentStatus(rootDir, folderPath, status) {
  if (
    status !== 'baseline' &&
    status !== 'editable' &&
    status !== 'review'
  ) {
    throw new Error('状态只能是 baseline、editable 或 review');
  }

  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, folderPath);
  const updatedAt = stamp();

  database
    .prepare(
      `INSERT INTO document_state (document_path, status, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(document_path) DO UPDATE SET
         status = excluded.status,
         updated_at = excluded.updated_at`
    )
    .run(key, status, updatedAt);

  return { status, updatedAt };
}

async function removeDocumentState(rootDir, folderPath) {
  if (!(await databaseFileExists(rootDir))) return;

  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, folderPath);
  const prefix = `${key}/`;
  const prefixEnd = `${key}0`;

  database
    .prepare(
      `DELETE FROM document_state
       WHERE document_path = ?
          OR (document_path >= ? AND document_path < ?)`
    )
    .run(key, prefix, prefixEnd);
}

async function getMcpSettings(rootDir) {
  if (!(await databaseFileExists(rootDir))) return null;

  const database = await ensureDatabase(rootDir);
  const row = database
    .prepare('SELECT ip, port, enabled, auth_token FROM mcp_settings WHERE id = 1')
    .get();

  if (!row) return null;

  return {
    ip: String(row.ip ?? ''),
    port: Number(row.port) || 0,
    enabled: Number(row.enabled) !== 0,
    authToken: String(row.auth_token ?? ''),
  };
}

async function setMcpSettings(rootDir, settings = {}) {
  const database = await ensureDatabase(rootDir);
  const ip = String(settings.ip ?? '').trim();
  const port = Number(settings.port) || 0;
  const enabled = settings.enabled === false ? 0 : 1;
  let authToken;

  if (settings.authToken === undefined) {
    const existing = database
      .prepare('SELECT auth_token FROM mcp_settings WHERE id = 1')
      .get();
    authToken = String(existing?.auth_token ?? '');
  } else {
    authToken = String(settings.authToken ?? '');
  }

  database
    .prepare(
      `INSERT INTO mcp_settings (id, ip, port, enabled, auth_token)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         ip = excluded.ip,
         port = excluded.port,
         enabled = excluded.enabled,
         auth_token = excluded.auth_token`
    )
    .run(ip, port, enabled, authToken);

  return { ip, port, enabled: enabled === 1, authToken };
}

function mapCommentRow(row) {
  return {
    id: String(row.comment_id ?? ''),
    line: Number(row.line) || 1,
    quote: String(row.quote ?? ''),
    text: String(row.text ?? ''),
    role: String(row.role ?? ''),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

async function getComments(rootDir, filePath) {
  if (!(await databaseFileExists(rootDir))) return [];

  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, filePath);

  const rows = database
    .prepare(
      `SELECT comment_id, line, quote, text, role, created_at, updated_at
       FROM document_comments
       WHERE file_path = ?
       ORDER BY line ASC, id ASC`
    )
    .all(key);

  return rows.map(mapCommentRow);
}

async function countComments(rootDir, filePath) {
  if (!(await databaseFileExists(rootDir))) return 0;

  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, filePath);
  const row = database
    .prepare(
      'SELECT COUNT(*) AS total FROM document_comments WHERE file_path = ?'
    )
    .get(key);
  return Number(row?.total) || 0;
}

async function countCommentsForFiles(rootDir, filePaths) {
  const result = new Map();
  const list = Array.isArray(filePaths) ? filePaths : [];
  if (list.length === 0) return result;
  if (!(await databaseFileExists(rootDir))) {
    for (const item of list) result.set(item, 0);
    return result;
  }

  const database = await ensureDatabase(rootDir);
  const keys = list.map((item) => normalizeKey(rootDir, item));
  const uniqueKeys = Array.from(new Set(keys));
  const totals = new Map();
  const CHUNK_SIZE = 400;

  for (let i = 0; i < uniqueKeys.length; i += CHUNK_SIZE) {
    const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = database
      .prepare(
        `SELECT file_path, COUNT(*) AS total
         FROM document_comments
         WHERE file_path IN (${placeholders})
         GROUP BY file_path`
      )
      .all(...chunk);
    for (const row of rows) {
      totals.set(String(row.file_path ?? ''), Number(row.total) || 0);
    }
  }

  list.forEach((item, index) => {
    result.set(item, totals.get(keys[index]) || 0);
  });

  return result;
}

async function replaceComments(rootDir, filePath, comments) {
  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, filePath);
  const now = stamp();
  const list = Array.isArray(comments) ? comments : [];

  const insert = database.prepare(
    `INSERT INTO document_comments
       (file_path, comment_id, line, quote, text, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  let stored = [];

  database.exec('BEGIN IMMEDIATE');
  try {
    // 按 comment_id 保留原创建时间；内容未变则保留原更新时间
    const previous = new Map();
    for (const row of database
      .prepare(
        `SELECT comment_id, line, quote, text, role, created_at, updated_at
         FROM document_comments
         WHERE file_path = ?`
      )
      .all(key)) {
      previous.set(String(row.comment_id ?? ''), row);
    }

    stored = list.map((item) => {
      const id = String(item?.id ?? '');
      const line = Number(item?.line);
      const value = {
        id,
        line: Number.isFinite(line) && line > 0 ? Math.trunc(line) : 1,
        quote: String(item?.quote ?? ''),
        text: String(item?.text ?? ''),
        role: String(item?.role ?? ''),
      };
      const before = previous.get(id);
      // 行号会随正文增删整体平移，不视为评论内容变更
      const unchanged =
        before &&
        before.quote === value.quote &&
        before.text === value.text &&
        before.role === value.role;

      return {
        ...value,
        createdAt: before ? String(before.created_at) : now,
        updatedAt: unchanged ? String(before.updated_at) : now,
      };
    });

    database
      .prepare('DELETE FROM document_comments WHERE file_path = ?')
      .run(key);

    for (const item of stored) {
      insert.run(
        key,
        item.id,
        item.line,
        item.quote,
        item.text,
        item.role,
        item.createdAt,
        item.updatedAt
      );
    }

    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw error;
  }

  return stored;
}

async function removeComments(rootDir, folderPath) {
  if (!(await databaseFileExists(rootDir))) return;

  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, folderPath);
  const prefix = `${key}/`;
  const prefixEnd = `${key}0`;

  database
    .prepare(
      `DELETE FROM document_comments
       WHERE file_path = ?
          OR (file_path >= ? AND file_path < ?)`
    )
    .run(key, prefix, prefixEnd);
}

function mapDeleteTaskRow(row) {
  return {
    taskId: String(row.task_id ?? ''),
    targetPath: String(row.target_path ?? ''),
    trashPath: String(row.trash_path ?? ''),
    phase: String(row.phase ?? ''),
    errorCode: row.error_code ? String(row.error_code) : null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function normalizeDeletePhase(phase, fallback = 'created') {
  const value = phase ? String(phase) : fallback;
  if (!DELETE_TASK_PHASES.has(value)) {
    throw new Error(`非法删除任务阶段：${value}`);
  }
  return value;
}

async function createDeleteTask(rootDir, task) {
  const database = await ensureDatabase(rootDir);
  const now = stamp();
  const phase = normalizeDeletePhase(task.phase, 'created');

  database
    .prepare(
      `INSERT INTO delete_tasks
         (task_id, target_path, trash_path, phase, error_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      String(task.taskId),
      String(task.targetPath),
      String(task.trashPath),
      phase,
      task.errorCode ? String(task.errorCode) : null,
      now,
      now
    );

  return { taskId: String(task.taskId), phase };
}

async function updateDeleteTask(rootDir, taskId, phase, errorCode = null) {
  const database = await ensureDatabase(rootDir);
  const updatedAt = stamp();
  const nextPhase = normalizeDeletePhase(phase);

  database
    .prepare(
      `UPDATE delete_tasks
       SET phase = ?, error_code = ?, updated_at = ?
       WHERE task_id = ?`
    )
    .run(
      nextPhase,
      errorCode ? String(errorCode) : null,
      updatedAt,
      String(taskId)
    );

  return { taskId: String(taskId), phase: nextPhase, updatedAt };
}

async function getDeleteTask(rootDir, taskId) {
  const database = await ensureDatabase(rootDir);
  const row = database
    .prepare('SELECT * FROM delete_tasks WHERE task_id = ?')
    .get(String(taskId));

  return row ? mapDeleteTaskRow(row) : null;
}

async function listDeleteTasks(rootDir) {
  if (!(await databaseFileExists(rootDir))) return [];

  const database = await ensureDatabase(rootDir);
  const rows = database
    .prepare('SELECT * FROM delete_tasks ORDER BY rowid ASC')
    .all();

  return rows.map(mapDeleteTaskRow);
}

async function removeDeleteTask(rootDir, taskId) {
  const database = await ensureDatabase(rootDir);
  database
    .prepare('DELETE FROM delete_tasks WHERE task_id = ?')
    .run(String(taskId));
}

function mapCheckpointRow(row) {
  return {
    role: String(row.role ?? ''),
    taskKey: String(row.task_key ?? ''),
    goal: String(row.goal ?? ''),
    completed: String(row.completed ?? ''),
    currentState: String(row.current_state ?? ''),
    nextSteps: String(row.next_steps ?? ''),
    blockers: String(row.blockers ?? ''),
    openFiles: String(row.open_files ?? ''),
    archiveRef: String(row.archive_ref ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

async function saveMemoryCheckpoint(rootDir, checkpoint = {}) {
  const database = await ensureDatabase(rootDir);
  const role = String(checkpoint.role ?? 'shared').trim() || 'shared';
  const taskKey = String(checkpoint.taskKey ?? 'default').trim() || 'default';
  const updatedAt = stamp();

  const existing = database
    .prepare(
      'SELECT * FROM memory_checkpoints WHERE role = ? AND task_key = ?'
    )
    .get(role, taskKey);

  const pick = (nextVal, prevVal) =>
    nextVal === undefined ? String(prevVal ?? '') : String(nextVal ?? '');

  const goal = pick(checkpoint.goal, existing?.goal);
  const completed = pick(checkpoint.completed, existing?.completed);
  const currentState = pick(checkpoint.currentState, existing?.current_state);
  const nextSteps = pick(checkpoint.nextSteps, existing?.next_steps);
  const blockers = pick(checkpoint.blockers, existing?.blockers);
  const openFiles = pick(checkpoint.openFiles, existing?.open_files);
  const archiveRef = pick(checkpoint.archiveRef, existing?.archive_ref);

  database
    .prepare(
      `INSERT INTO memory_checkpoints (
         role, task_key, goal, completed, current_state,
         next_steps, blockers, open_files, archive_ref, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(role, task_key) DO UPDATE SET
         goal = excluded.goal,
         completed = excluded.completed,
         current_state = excluded.current_state,
         next_steps = excluded.next_steps,
         blockers = excluded.blockers,
         open_files = excluded.open_files,
         archive_ref = excluded.archive_ref,
         updated_at = excluded.updated_at`
    )
    .run(
      role,
      taskKey,
      goal,
      completed,
      currentState,
      nextSteps,
      blockers,
      openFiles,
      archiveRef,
      updatedAt
    );

  return {
    role,
    taskKey,
    goal,
    completed,
    currentState,
    nextSteps,
    blockers,
    openFiles,
    archiveRef,
    updatedAt,
  };
}

async function getMemoryCheckpoint(rootDir, { role = 'shared', taskKey } = {}) {
  if (!(await databaseFileExists(rootDir))) return null;
  const database = await ensureDatabase(rootDir);
  const roleKey = String(role ?? 'shared').trim() || 'shared';

  let row;
  if (taskKey !== undefined && String(taskKey).trim()) {
    row = database
      .prepare(
        'SELECT * FROM memory_checkpoints WHERE role = ? AND task_key = ?'
      )
      .get(roleKey, String(taskKey).trim());
  } else {
    row = database
      .prepare(
        'SELECT * FROM memory_checkpoints WHERE role = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1'
      )
      .get(roleKey);
  }

  return row ? mapCheckpointRow(row) : null;
}

async function listMemoryCheckpoints(rootDir, { role, limit = 20 } = {}) {
  if (!(await databaseFileExists(rootDir))) return [];
  const database = await ensureDatabase(rootDir);
  const maxRows = Math.max(1, Math.min(Number(limit) || 20, 100));

  let rows;
  if (role !== undefined && String(role).trim()) {
    rows = database
      .prepare(
        'SELECT * FROM memory_checkpoints WHERE role = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?'
      )
      .all(String(role).trim(), maxRows);
  } else {
    rows = database
      .prepare(
        'SELECT * FROM memory_checkpoints ORDER BY updated_at DESC, rowid DESC LIMIT ?'
      )
      .all(maxRows);
  }

  return rows.map(mapCheckpointRow);
}

async function deleteMemoryCheckpoint(rootDir, { role = 'shared', taskKey = 'default' } = {}) {
  if (!(await databaseFileExists(rootDir))) return { deleted: false };
  const database = await ensureDatabase(rootDir);
  const roleKey = String(role ?? 'shared').trim() || 'shared';
  const task = String(taskKey ?? 'default').trim() || 'default';
  const info = database
    .prepare('DELETE FROM memory_checkpoints WHERE role = ? AND task_key = ?')
    .run(roleKey, task);
  return { deleted: Number(info?.changes ?? 0) > 0, role: roleKey, taskKey: task };
}

async function recordMemoryHits(rootDir, entryIds = []) {
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(entryIds) ? entryIds : [])
        .map((id) => String(id ?? '').trim())
        .filter(Boolean)
    )
  );
  if (uniqueIds.length === 0) return;

  const database = await ensureDatabase(rootDir);
  const now = stamp();
  const stmt = database.prepare(
    `INSERT INTO memory_stats (entry_id, hit_count, last_used_at)
     VALUES (?, 1, ?)
     ON CONFLICT(entry_id) DO UPDATE SET
       hit_count = memory_stats.hit_count + 1,
       last_used_at = excluded.last_used_at`
  );

  database.exec('BEGIN IMMEDIATE');
  try {
    for (const id of uniqueIds) {
      stmt.run(id, now);
    }
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw error;
  }
}

async function getMemoryStatsMap(rootDir, entryIds) {
  const map = new Map();
  if (!(await databaseFileExists(rootDir))) return map;
  const database = await ensureDatabase(rootDir);

  if (Array.isArray(entryIds)) {
    const ids = Array.from(
      new Set(entryIds.map((id) => String(id ?? '').trim()).filter(Boolean))
    );
    if (ids.length === 0) return map;
    const CHUNK_SIZE = 400;
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = database
        .prepare(
          `SELECT entry_id, hit_count, last_used_at
           FROM memory_stats
           WHERE entry_id IN (${placeholders})`
        )
        .all(...chunk);
      for (const row of rows) {
        map.set(String(row.entry_id), {
          hitCount: Number(row.hit_count) || 0,
          lastUsedAt: String(row.last_used_at ?? ''),
        });
      }
    }
    return map;
  }

  const rows = database
    .prepare('SELECT entry_id, hit_count, last_used_at FROM memory_stats')
    .all();
  for (const row of rows) {
    map.set(String(row.entry_id), {
      hitCount: Number(row.hit_count) || 0,
      lastUsedAt: String(row.last_used_at ?? ''),
    });
  }
  return map;
}

async function getMemoryVectors(rootDir, provider) {
  const map = new Map();
  if (!(await databaseFileExists(rootDir))) return map;
  const database = await ensureDatabase(rootDir);
  const rows = database
    .prepare(
      'SELECT entry_id, content_hash, dims, vector_json, updated_at FROM memory_vectors WHERE provider = ?'
    )
    .all(String(provider ?? 'local-hybrid'));
  for (const row of rows) {
    try {
      map.set(String(row.entry_id), {
        contentHash: String(row.content_hash ?? ''),
        dims: Number(row.dims) || 0,
        vector: JSON.parse(String(row.vector_json ?? '{}')),
        updatedAt: String(row.updated_at ?? ''),
      });
    } catch (error) {
      logger.warn('database', '解析缓存向量 JSON 失败，将自动重建', {
        entryId: row.entry_id,
        provider,
        error,
      });
    }
  }
  return map;
}

async function upsertMemoryVectors(rootDir, provider, items = []) {
  if (!Array.isArray(items) || items.length === 0) return;
  const database = await ensureDatabase(rootDir);
  const providerKey = String(provider ?? 'local-hybrid');
  const now = stamp();
  const stmt = database.prepare(
    `INSERT INTO memory_vectors (entry_id, provider, content_hash, dims, vector_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(entry_id, provider) DO UPDATE SET
       content_hash = excluded.content_hash,
       dims = excluded.dims,
       vector_json = excluded.vector_json,
       updated_at = excluded.updated_at`
  );
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const item of items) {
      stmt.run(
        String(item.entryId),
        providerKey,
        String(item.contentHash ?? ''),
        Number(item.dims) || 0,
        JSON.stringify(item.vector),
        now
      );
    }
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw error;
  }
}

async function pruneMemoryStats(rootDir, validEntryIds = []) {
  if (!(await databaseFileExists(rootDir))) return 0;
  const database = await ensureDatabase(rootDir);
  const validSet = new Set(validEntryIds.map((id) => String(id)));
  const rows = database
    .prepare('SELECT entry_id FROM memory_stats')
    .all();
  const staleIds = rows
    .map((r) => String(r.entry_id))
    .filter((id) => !validSet.has(id));
  if (staleIds.length === 0) return 0;
  const stmt = database.prepare('DELETE FROM memory_stats WHERE entry_id = ?');
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const id of staleIds) {
      stmt.run(id);
    }
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
  return staleIds.length;
}

async function deleteMemoryVectors(rootDir, provider, entryIds = []) {
  if (!Array.isArray(entryIds) || entryIds.length === 0) return;
  if (!(await databaseFileExists(rootDir))) return;
  const database = await ensureDatabase(rootDir);
  const providerKey = String(provider ?? 'local-hybrid');
  const stmt = database.prepare(
    'DELETE FROM memory_vectors WHERE entry_id = ? AND provider = ?'
  );
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const id of entryIds) {
      stmt.run(String(id), providerKey);
    }
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
}

async function pruneMemoryVectors(rootDir, provider, validEntryIds = []) {
  if (!(await databaseFileExists(rootDir))) return;
  const database = await ensureDatabase(rootDir);
  const providerKey = String(provider ?? 'local-hybrid');
  const validSet = new Set(validEntryIds.map((id) => String(id)));
  const rows = database
    .prepare('SELECT entry_id FROM memory_vectors WHERE provider = ?')
    .all(providerKey);
  const staleIds = rows
    .map((r) => String(r.entry_id))
    .filter((id) => !validSet.has(id));
  if (staleIds.length === 0) return;
  const stmt = database.prepare(
    'DELETE FROM memory_vectors WHERE entry_id = ? AND provider = ?'
  );
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const id of staleIds) {
      stmt.run(id, providerKey);
    }
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
}

const DEFAULT_EMBEDDING_SETTINGS = {
  enabled: false,
  endpoint: 'http://127.0.0.1:11434/v1/embeddings',
  model: 'bge-m3',
  apiKey: '',
  timeoutMs: 4000,
};

async function getEmbeddingSettings(rootDir) {
  if (!rootDir || !(await databaseFileExists(rootDir))) return null;
  const database = await ensureDatabase(rootDir);
  const row = database
    .prepare(
      'SELECT enabled, endpoint, model, api_key, timeout_ms FROM embedding_settings WHERE id = 1'
    )
    .get();
  if (!row) return null;
  return {
    enabled: Number(row.enabled) !== 0,
    endpoint: String(row.endpoint ?? DEFAULT_EMBEDDING_SETTINGS.endpoint).trim(),
    model: String(row.model ?? DEFAULT_EMBEDDING_SETTINGS.model).trim(),
    apiKey: String(row.api_key ?? ''),
    timeoutMs: Math.max(500, Math.min(Number(row.timeout_ms) || 4000, 30000)),
  };
}

async function setEmbeddingSettings(rootDir, settings = {}) {
  const database = await ensureDatabase(rootDir);
  const enabled = settings.enabled === true ? 1 : 0;
  const endpoint = String(
    settings.endpoint ?? DEFAULT_EMBEDDING_SETTINGS.endpoint
  ).trim();
  const model = String(
    settings.model ?? DEFAULT_EMBEDDING_SETTINGS.model
  ).trim();
  const apiKey = String(settings.apiKey ?? '');
  const timeoutMs = Math.max(
    500,
    Math.min(Math.floor(Number(settings.timeoutMs) || 4000), 30000)
  );

  database
    .prepare(
      `INSERT INTO embedding_settings (id, enabled, endpoint, model, api_key, timeout_ms)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         endpoint = excluded.endpoint,
         model = excluded.model,
         api_key = excluded.api_key,
         timeout_ms = excluded.timeout_ms`
    )
    .run(enabled, endpoint, model, apiKey, timeoutMs);

  return {
    enabled: enabled === 1,
    endpoint,
    model,
    apiKey,
    timeoutMs,
  };
}

function closeDatabase(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir) return;
  const key = rootKey(rootDir);
  dbGenerations.set(key, (dbGenerations.get(key) || 0) + 1);
  databasePromises.delete(key);

  const database = databases.get(key);
  if (database) {
    try {
      database.close();
    } catch (error) {
      logger.warn('database', '关闭工作区数据库句柄失败', { error });
    }
    databases.delete(key);
  }

  for (const listener of closeListeners) {
    try {
      listener(key);
    } catch {
      // ignore listener errors
    }
  }
}

function closeAllDatabases() {
  for (const key of new Set([...databases.keys(), ...databasePromises.keys()])) {
    dbGenerations.set(key, (dbGenerations.get(key) || 0) + 1);
  }
  for (const database of databases.values()) {
    try {
      database.close();
    } catch {
      // ignore close errors
    }
  }
  databases.clear();
  databasePromises.clear();
  for (const listener of closeListeners) {
    try {
      listener(null);
    } catch {
      // ignore listener errors
    }
  }
}

module.exports = {
  META_FOLDER,
  DATABASE_FILE,
  rootKey,
  setAllowedRootCheck,
  onDatabaseClose,
  ensureDatabase,
  getDocumentStatus,
  setDocumentStatus,
  removeDocumentState,
  getMcpSettings,
  setMcpSettings,
  getComments,
  countComments,
  countCommentsForFiles,
  replaceComments,
  removeComments,
  createDeleteTask,
  updateDeleteTask,
  getDeleteTask,
  listDeleteTasks,
  removeDeleteTask,
  saveMemoryCheckpoint,
  getMemoryCheckpoint,
  listMemoryCheckpoints,
  deleteMemoryCheckpoint,
  recordMemoryHits,
  getMemoryStatsMap,
  getMemoryVectors,
  upsertMemoryVectors,
  deleteMemoryVectors,
  pruneMemoryStats,
  pruneMemoryVectors,
  DEFAULT_EMBEDDING_SETTINGS,
  getEmbeddingSettings,
  setEmbeddingSettings,
  closeDatabase,
  closeAllDatabases,
};
