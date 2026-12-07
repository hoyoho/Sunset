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

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('ui', 'agent', 'system')),
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('success', 'failure')),
    error_code TEXT,
    detail TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_audit_log_ts
    ON audit_log (ts);

  CREATE TABLE IF NOT EXISTS mcp_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    enabled INTEGER NOT NULL
  );
`;

async function openDatabase(root) {
  const metaDir = path.join(root, META_FOLDER);
  await fs.mkdir(metaDir, { recursive: true });
  await assertRealPathWithinRoot(root, metaDir);

  const databasePath = path.join(metaDir, DATABASE_FILE);
  const database = new DatabaseSync(databasePath);

  try {
    database.exec('BEGIN');
    database.exec(SCHEMA_SQL);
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
    .prepare('SELECT ip, port, enabled FROM mcp_settings WHERE id = 1')
    .get();

  if (!row) return null;

  return {
    ip: String(row.ip ?? ''),
    port: Number(row.port) || 0,
    enabled: Number(row.enabled) !== 0,
  };
}

async function setMcpSettings(rootDir, settings = {}) {
  const database = await ensureDatabase(rootDir);
  const ip = String(settings.ip ?? '').trim();
  const port = Number(settings.port) || 0;
  const enabled = settings.enabled === false ? 0 : 1;

  database
    .prepare(
      `INSERT INTO mcp_settings (id, ip, port, enabled)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         ip = excluded.ip,
         port = excluded.port,
         enabled = excluded.enabled`
    )
    .run(ip, port, enabled);

  return { ip, port, enabled: enabled === 1 };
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

function normalizeActor(actor) {
  return actor === 'ui' || actor === 'agent' || actor === 'system'
    ? actor
    : 'system';
}

async function appendAuditLog(rootDir, event = {}) {
  const database = await ensureDatabase(rootDir);
  const actor = normalizeActor(event.actor);
  const result = event.result === 'failure' ? 'failure' : 'success';
  const ts = event.ts ? String(event.ts) : stamp();

  database
    .prepare(
      `INSERT INTO audit_log
         (ts, actor, action, target, result, error_code, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ts,
      actor,
      String(event.action ?? ''),
      String(event.target ?? ''),
      result,
      event.errorCode ? String(event.errorCode) : null,
      event.detail ? String(event.detail) : null
    );

  return { ts, actor, result };
}

async function listAuditLog(rootDir, limit = 100) {
  const database = await ensureDatabase(rootDir);
  const size = Number.isInteger(limit) && limit > 0 ? limit : 100;
  const rows = database
    .prepare(
      `SELECT id, ts, actor, action, target, result, error_code, detail
       FROM audit_log
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(size);

  return rows.map((row) => ({
    id: Number(row.id),
    ts: String(row.ts ?? ''),
    actor: String(row.actor ?? ''),
    action: String(row.action ?? ''),
    target: String(row.target ?? ''),
    result: String(row.result ?? ''),
    errorCode: row.error_code ? String(row.error_code) : null,
    detail: row.detail ? String(row.detail) : null,
  }));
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
  appendAuditLog,
  listAuditLog,
  closeAllDatabases,
};
