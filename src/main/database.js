const path = require('node:path');
const fs = require('node:fs/promises');
const { DatabaseSync } = require('node:sqlite');
const { assertRealPathWithinRoot, isOutsideRoot } = require('./storage/paths');
const { stamp } = require('./time');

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

function normalizeKey(rootDir, folderPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(folderPath);
  const relative = path.relative(root, target);

  if (isOutsideRoot(relative)) {
    throw new Error('路径不在当前目录内');
  }

  return relative.split(path.sep).join('/') || '.';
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

  CREATE TABLE IF NOT EXISTS embedding_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    endpoint TEXT NOT NULL DEFAULT 'http://127.0.0.1:11434/v1/embeddings',
    model TEXT NOT NULL DEFAULT 'bge-m3',
    api_key TEXT NOT NULL DEFAULT '',
    timeout_ms INTEGER NOT NULL DEFAULT 4000
  );
`;

async function openDatabase(root) {
  const metaDir = path.join(root, META_FOLDER);
  await fs.mkdir(metaDir, { recursive: true });
  await assertRealPathWithinRoot(root, metaDir);

  const databasePath = path.join(metaDir, DATABASE_FILE);
  const database = new DatabaseSync(databasePath);

  try {
    database.exec('PRAGMA journal_mode = WAL;');
    database.exec('PRAGMA busy_timeout = 5000;');
    database.exec('BEGIN');
    database.exec(SCHEMA_SQL);
    database.exec('COMMIT');

    const columns = database.prepare('PRAGMA table_info(mcp_settings)').all();
    if (!columns.some((col) => col.name === 'auth_token')) {
      database.exec(
        "ALTER TABLE mcp_settings ADD COLUMN auth_token TEXT NOT NULL DEFAULT ''"
      );
    }
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    database.close();
    throw error;
  }

  databases.set(root, database);
  return database;
}

async function ensureDatabase(rootDir) {
  const root = path.resolve(rootDir);
  if (databases.has(root)) return databases.get(root);
  if (databasePromises.has(root)) return databasePromises.get(root);

  const promise = openDatabase(root).finally(() => {
    databasePromises.delete(root);
  });
  databasePromises.set(root, promise);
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
  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, folderPath);
  const escaped = key.replace(/[\\%_]/g, (match) => `\\${match}`);

  database
    .prepare(
      `DELETE FROM document_state
       WHERE document_path = ?
          OR document_path LIKE ? ESCAPE '\\'`
    )
    .run(key, `${escaped}/%`);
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
  const placeholders = keys.map(() => '?').join(', ');
  const rows = database
    .prepare(
      `SELECT file_path, COUNT(*) AS total
       FROM document_comments
       WHERE file_path IN (${placeholders})
       GROUP BY file_path`
    )
    .all(...keys);

  const totals = new Map(
    rows.map((row) => [String(row.file_path ?? ''), Number(row.total) || 0])
  );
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

  database.exec('BEGIN');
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
    database.exec('ROLLBACK');
    throw error;
  }

  return stored;
}

async function removeComments(rootDir, folderPath) {
  const database = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, folderPath);
  const escaped = key.replace(/[\\%_]/g, (match) => `\\${match}`);

  database
    .prepare(
      `DELETE FROM document_comments
       WHERE file_path = ?
          OR file_path LIKE ? ESCAPE '\\'`
    )
    .run(key, `${escaped}/%`);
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

  database
    .prepare(
      `INSERT INTO memory_checkpoints (
         role, task_key, goal, completed, current_state,
         next_steps, blockers, open_files, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(role, task_key) DO UPDATE SET
         goal = excluded.goal,
         completed = excluded.completed,
         current_state = excluded.current_state,
         next_steps = excluded.next_steps,
         blockers = excluded.blockers,
         open_files = excluded.open_files,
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

  database.exec('BEGIN');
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
    const placeholders = ids.map(() => '?').join(', ');
    const rows = database
      .prepare(
        `SELECT entry_id, hit_count, last_used_at
         FROM memory_stats
         WHERE entry_id IN (${placeholders})`
      )
      .all(...ids);
    for (const row of rows) {
      map.set(String(row.entry_id), {
        hitCount: Number(row.hit_count) || 0,
        lastUsedAt: String(row.last_used_at ?? ''),
      });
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
    } catch {
      // ignore corrupted cached vector; will regenerate automatically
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
  database.exec('BEGIN');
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
  database.exec('BEGIN');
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
  const root = path.resolve(rootDir);
  const database = databases.get(root);
  if (!database) return;

  try {
    database.close();
  } catch {
    // ignore close errors
  }
  databases.delete(root);
}

function closeAllDatabases() {
  for (const database of databases.values()) {
    try {
      database.close();
    } catch {
      // ignore close errors
    }
  }
  databases.clear();
  databasePromises.clear();
}

module.exports = {
  META_FOLDER,
  DATABASE_FILE,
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
  pruneMemoryVectors,
  DEFAULT_EMBEDDING_SETTINGS,
  getEmbeddingSettings,
  setEmbeddingSettings,
  closeDatabase,
  closeAllDatabases,
};
