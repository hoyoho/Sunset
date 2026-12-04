const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { stamp } = require('./time');
const { assertRealPathWithinRoot } = require('./storage/paths');

const META_DIR = '.sunset';
const DATABASE_FILE = 'sunset.db';

const DOCUMENT_STATUSES = ['baseline', 'editable', 'review'];

const DELETE_TASK_PHASES = ['created', 'moving', 'moved', 'deleting', 'cleaning_meta', 'done', 'failed'];

const AUDIT_ACTORS = ['ui', 'agent', 'system'];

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
  CREATE INDEX IF NOT EXISTS idx_document_comments_file ON document_comments(file_path);
  CREATE TABLE IF NOT EXISTS delete_tasks (
    task_id TEXT PRIMARY KEY,
    target_path TEXT NOT NULL,
    trash_path TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('created','moving','moved','deleting','cleaning_meta','done','failed')),
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_delete_tasks_phase ON delete_tasks(phase, updated_at);
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('ui','agent','system')),
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('success','failure')),
    error_code TEXT,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
  CREATE TABLE IF NOT EXISTS mcp_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    enabled INTEGER NOT NULL
  );
`;

// rootDir -> DatabaseSync，rootDir -> 打开中的 Promise
const databases = new Map();
const databasePromises = new Map();

function rootOf(rootDir) {
  return path.resolve(String(rootDir ?? ''));
}

function databasePath(rootDir) {
  return path.join(rootOf(rootDir), META_DIR, DATABASE_FILE);
}

async function fileExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把绝对路径折算为相对 rootDir 的 POSIX key。
 * 越界路径直接拒绝，避免数据库中出现工程目录之外的文件记录。
 */
function normalizeKey(rootDir, targetPath) {
  const root = rootOf(rootDir);
  const target = path.resolve(root, String(targetPath ?? ''));
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('路径不在当前目录内');
  }
  return relative.split(path.sep).join('/');
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (match) => `\\${match}`);
}

function mapComment(row) {
  return {
    id: row.comment_id,
    line: Number(row.line),
    quote: row.quote,
    text: row.text,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function commentRevision(comments) {
  return createHash('sha256').update(JSON.stringify(comments)).digest('hex');
}

function mapDeleteTask(row) {
  return {
    taskId: row.task_id,
    targetPath: row.target_path,
    trashPath: row.trash_path,
    phase: row.phase,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapAuditLog(row) {
  return {
    id: row.id,
    ts: row.ts,
    actor: row.actor,
    action: row.action,
    target: row.target,
    result: row.result,
    errorCode: row.error_code,
    detail: row.detail
  };
}

async function openDatabase(rootDir) {
  const root = rootOf(rootDir);
  const target = databasePath(root);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await assertRealPathWithinRoot(root, target);

  const db = new DatabaseSync(target);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('BEGIN');
    try {
      db.exec(SCHEMA_SQL);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 回滚失败时保留原始错误 */
      }
      throw error;
    }
  } catch (error) {
    try {
      db.close();
    } catch {
      /* 关闭失败不覆盖原始错误 */
    }
    throw error;
  }
  return db;
}

/** 取（或惰性打开）某个工作区的数据库连接，并发调用共享同一个 Promise */
function ensureDatabase(rootDir) {
  const root = rootOf(rootDir);
  const cached = databases.get(root);
  if (cached) return Promise.resolve(cached);
  const pending = databasePromises.get(root);
  if (pending) return pending;

  const promise = openDatabase(root).then(
    (db) => {
      databases.set(root, db);
      databasePromises.delete(root);
      return db;
    },
    (error) => {
      databasePromises.delete(root);
      throw error;
    }
  );
  databasePromises.set(root, promise);
  return promise;
}

// ---------- 文档状态 ----------

async function getDocumentStatus(rootDir, targetPath) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  const row = db
    .prepare('SELECT status FROM document_state WHERE document_path = ?')
    .get(key);
  return row ? row.status : null;
}

async function setDocumentStatus(rootDir, targetPath, status) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  const value = String(status ?? '');
  if (!DOCUMENT_STATUSES.includes(value)) {
    throw new Error(`无效的文档状态：${value}`);
  }
  const ts = stamp();
  db.prepare(`
    INSERT INTO document_state (document_path, status, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(document_path) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
  `).run(key, value, ts);
  return { status: value };
}

/** 删除目标自身的状态，并批量清理其子路径状态 */
async function removeDocumentState(rootDir, targetPath) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  if (!key) {
    db.prepare('DELETE FROM document_state WHERE document_path = ?').run(key);
    return;
  }
  const pattern = `${escapeLike(`${key}/`)}%`;
  db.prepare("DELETE FROM document_state WHERE document_path = ? OR document_path LIKE ? ESCAPE '\\'")
    .run(key, pattern);
}

// ---------- 评论 ----------

async function getComments(rootDir, targetPath) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  return db
    .prepare('SELECT * FROM document_comments WHERE file_path = ? ORDER BY line ASC, id ASC')
    .all(key)
    .map(mapComment);
}

async function countComments(rootDir, targetPath) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM document_comments WHERE file_path = ?')
    .get(key);
  return row ? Number(row.count) : 0;
}

/**
 * 一次 GROUP BY 查询多个文件的评论数。
 * 返回值以调用方传入的原始路径为键，数据库不存在时全部为 0。
 */
async function countCommentsForFiles(rootDir, targetPaths) {
  const inputs = Array.isArray(targetPaths) ? targetPaths : [];
  const pairs = inputs.map((item) => ({
    original: item,
    key: normalizeKey(rootDir, item)
  }));
  const result = new Map();
  if (!pairs.length) return result;

  const root = rootOf(rootDir);
  const exists = databases.has(root) || await fileExists(databasePath(root));
  if (!exists) {
    for (const pair of pairs) result.set(pair.original, 0);
    return result;
  }

  const db = await ensureDatabase(rootDir);
  const keys = [...new Set(pairs.map((pair) => pair.key))];
  const counts = new Map();
  const chunkSize = 400;
  for (let index = 0; index < keys.length; index += chunkSize) {
    const chunk = keys.slice(index, index + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT file_path, COUNT(*) AS count FROM document_comments WHERE file_path IN (${placeholders}) GROUP BY file_path`)
      .all(...chunk);
    for (const row of rows) counts.set(row.file_path, Number(row.count));
  }

  for (const pair of pairs) result.set(pair.original, counts.get(pair.key) || 0);
  return result;
}

/**
 * 整表替换某个文件的评论：按 comment_id 保留 createdAt；
 * quote/text/role 未变时保留 updatedAt（仅行号平移不算内容变化）。
 */
async function replaceComments(rootDir, targetPath, comments, expectedRevision) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  const items = Array.isArray(comments) ? comments : [];
  const ts = stamp();

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare('SELECT * FROM document_comments WHERE file_path = ? ORDER BY line ASC, id ASC')
      .all(key);
    if (expectedRevision !== undefined && commentRevision(existing.map(mapComment)) !== expectedRevision) {
      const error = new Error('E_COMMENT_CONFLICT：评论已被其他操作更新，请刷新后重试。');
      error.code = 'E_COMMENT_CONFLICT';
      throw error;
    }
    const previous = new Map(existing.map((row) => [row.comment_id, row]));
    db.prepare('DELETE FROM document_comments WHERE file_path = ?').run(key);
    const insert = db.prepare(`
      INSERT INTO document_comments (file_path, comment_id, line, quote, text, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id ?? item.commentId ?? '');
      const lineNumber = Number(item.line);
      const line = Number.isInteger(lineNumber) && lineNumber >= 1 ? lineNumber : 1;
      const quote = item.quote === undefined || item.quote === null ? '' : String(item.quote);
      const text = item.text === undefined || item.text === null ? '' : String(item.text);
      const role = item.role === undefined || item.role === null ? '' : String(item.role);
      const old = previous.get(id);
      const createdAt = old ? old.created_at : (item.createdAt ? String(item.createdAt) : ts);
      let updatedAt;
      if (old && old.quote === quote && old.text === text && old.role === role) {
        updatedAt = old.updated_at;
      } else {
        updatedAt = item.updatedAt ? String(item.updatedAt) : ts;
      }
      insert.run(key, id, line, quote, text, role, createdAt, updatedAt);
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败时保留原始错误 */
    }
    throw error;
  }
  return getComments(rootDir, targetPath);
}

/** 删除目标文件的评论，并清理其子路径下的评论 */
async function removeComments(rootDir, targetPath) {
  const db = await ensureDatabase(rootDir);
  const key = normalizeKey(rootDir, targetPath);
  if (!key) {
    db.prepare('DELETE FROM document_comments WHERE file_path = ?').run(key);
    return;
  }
  const pattern = `${escapeLike(`${key}/`)}%`;
  db.prepare("DELETE FROM document_comments WHERE file_path = ? OR file_path LIKE ? ESCAPE '\\'")
    .run(key, pattern);
}

// ---------- 删除任务 ----------

function normalizeDeletePhase(phase) {
  const value = String(phase ?? '');
  if (!DELETE_TASK_PHASES.includes(value)) {
    throw new Error(`无效的删除任务阶段：${value}`);
  }
  return value;
}

async function createDeleteTask(rootDir, task = {}) {
  const db = await ensureDatabase(rootDir);
  const taskId = String(task.taskId ?? '');
  if (!taskId) throw new Error('缺少删除任务 ID');
  const targetPath = normalizeKey(rootDir, task.targetPath);
  const trashPath = normalizeKey(rootDir, task.trashPath);
  const ts = stamp();
  db.prepare(`
    INSERT INTO delete_tasks (task_id, target_path, trash_path, phase, error_code, created_at, updated_at)
    VALUES (?, ?, ?, 'created', NULL, ?, ?)
  `).run(taskId, targetPath, trashPath, ts, ts);
  return { taskId, phase: 'created' };
}

async function updateDeleteTask(rootDir, taskId, phase, errorCode = null) {
  const db = await ensureDatabase(rootDir);
  const id = String(taskId ?? '');
  const value = normalizeDeletePhase(phase);
  const code = errorCode === undefined || errorCode === null ? null : String(errorCode);
  db.prepare('UPDATE delete_tasks SET phase = ?, error_code = ?, updated_at = ? WHERE task_id = ?')
    .run(value, code, stamp(), id);
  return { taskId: id, phase: value };
}

async function getDeleteTask(rootDir, taskId) {
  const db = await ensureDatabase(rootDir);
  const row = db
    .prepare('SELECT * FROM delete_tasks WHERE task_id = ?')
    .get(String(taskId ?? ''));
  return row ? mapDeleteTask(row) : null;
}

async function listDeleteTasks(rootDir) {
  const db = await ensureDatabase(rootDir);
  return db
    .prepare('SELECT * FROM delete_tasks ORDER BY rowid ASC')
    .all()
    .map(mapDeleteTask);
}

async function removeDeleteTask(rootDir, taskId) {
  const db = await ensureDatabase(rootDir);
  db.prepare('DELETE FROM delete_tasks WHERE task_id = ?').run(String(taskId ?? ''));
}

// ---------- 审计 ----------

async function appendAuditLog(rootDir, event = {}) {
  try {
    const db = await ensureDatabase(rootDir);
    const actor = AUDIT_ACTORS.includes(event.actor) ? event.actor : 'system';
    const result = event.result === 'failure' ? 'failure' : 'success';
    let detail = null;
    if (event.detail !== undefined && event.detail !== null) {
      detail = String(event.detail);
    } else if (event.durationMs !== undefined && event.durationMs !== null) {
      detail = `durationMs=${event.durationMs}`;
    }
    db.prepare(`
      INSERT INTO audit_log (ts, actor, action, target, result, error_code, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.ts ? String(event.ts) : stamp(),
      actor,
      String(event.action ?? ''),
      String(event.target ?? ''),
      result,
      event.errorCode === undefined || event.errorCode === null ? null : String(event.errorCode),
      detail
    );
  } catch {
    /* 审计失败不得影响主流程 */
  }
}

async function listAuditLog(rootDir, limit = 100) {
  const db = await ensureDatabase(rootDir);
  const size = Number.isFinite(Number(limit)) ? Number(limit) : 100;
  return db
    .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
    .all(size)
    .map(mapAuditLog);
}

// ---------- MCP 设置 ----------

async function getMcpSettings(rootDir) {
  const root = rootOf(rootDir);
  if (!databases.has(root) && !(await fileExists(databasePath(root)))) return null;
  const db = await ensureDatabase(rootDir);
  const row = db.prepare('SELECT ip, port, enabled FROM mcp_settings WHERE id = 1').get();
  if (!row) return null;
  return { ip: row.ip, port: Number(row.port), enabled: Number(row.enabled) === 1 };
}

async function setMcpSettings(rootDir, settings = {}) {
  const db = await ensureDatabase(rootDir);
  const ip = String(settings.ip ?? '').trim();
  const port = Number(settings.port);
  const enabled = Boolean(settings.enabled);
  db.prepare(`
    INSERT INTO mcp_settings (id, ip, port, enabled) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET ip = excluded.ip, port = excluded.port, enabled = excluded.enabled
  `).run(ip, port, enabled ? 1 : 0);
  return { ip, port, enabled };
}

function closeAllDatabases() {
  for (const db of databases.values()) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  databases.clear();
  databasePromises.clear();
}

module.exports = {
  DELETE_TASK_PHASES,
  ensureDatabase,
  normalizeKey,
  getDocumentStatus,
  setDocumentStatus,
  removeDocumentState,
  getComments,
  commentRevision,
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
  getMcpSettings,
  setMcpSettings,
  closeAllDatabases
};
