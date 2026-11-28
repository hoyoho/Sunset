'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { now } = require('./time');

function mapComment(row) {
  return {
    id: row.comment_id,
    commentId: row.comment_id,
    filePath: row.file_path,
    line: Number(row.line),
    quote: row.quote,
    text: row.text,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

class SunsetDatabase {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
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
      CREATE INDEX IF NOT EXISTS idx_document_comments_file_path ON document_comments(file_path);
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
    `);
  }

  // ---------- 文档状态 ----------

  getDocumentState(documentPath) {
    const row = this.db.prepare('SELECT status, updated_at FROM document_state WHERE document_path = ?').get(documentPath);
    return row ? { status: row.status, updatedAt: row.updated_at } : null;
  }

  setDocumentState(documentPath, status, updatedAt = now()) {
    this.db.prepare(`
      INSERT INTO document_state (document_path, status, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(document_path) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
    `).run(documentPath, status, updatedAt);
  }

  deleteDocumentState(documentPath) {
    this.db.prepare('DELETE FROM document_state WHERE document_path = ?').run(documentPath);
  }

  deleteDocumentStateUnder(directoryPath) {
    const prefix = directoryPath.endsWith('/') ? directoryPath : `${directoryPath}/`;
    this.db.prepare('DELETE FROM document_state WHERE document_path = ? OR document_path LIKE ?').run(directoryPath, `${prefix}%`);
  }

  // ---------- 评论 ----------

  listComments(filePath) {
    return this.db.prepare('SELECT * FROM document_comments WHERE file_path = ? ORDER BY line ASC, id ASC')
      .all(filePath)
      .map(mapComment);
  }

  getComment(filePath, commentId) {
    const row = this.db.prepare('SELECT * FROM document_comments WHERE file_path = ? AND comment_id = ?')
      .get(filePath, commentId);
    return row ? mapComment(row) : null;
  }

  insertComment(comment) {
    const ts = comment.createdAt || now();
    this.db.prepare(`
      INSERT INTO document_comments (file_path, comment_id, line, quote, text, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      comment.filePath,
      comment.commentId,
      comment.line,
      comment.quote ?? '',
      comment.text ?? '',
      comment.role ?? '',
      ts,
      comment.updatedAt || ts
    );
    return this.getComment(comment.filePath, comment.commentId);
  }

  updateComment(filePath, commentId, patch) {
    const current = this.getComment(filePath, commentId);
    if (!current) return null;
    const line = patch.line === undefined ? current.line : Number(patch.line);
    const quote = patch.quote === undefined ? current.quote : String(patch.quote);
    const text = patch.text === undefined ? current.text : String(patch.text);
    const role = patch.role === undefined ? current.role : String(patch.role);
    const contentChanged = quote !== current.quote || text !== current.text || role !== current.role;
    const updatedAt = contentChanged ? now() : current.updatedAt;
    this.db.prepare(`
      UPDATE document_comments SET line = ?, quote = ?, text = ?, role = ?, updated_at = ?
      WHERE file_path = ? AND comment_id = ?
    `).run(line, quote, text, role, updatedAt, filePath, commentId);
    return this.getComment(filePath, commentId);
  }

  deleteComment(filePath, commentId) {
    const row = this.getComment(filePath, commentId);
    if (!row) return false;
    this.db.prepare('DELETE FROM document_comments WHERE file_path = ? AND comment_id = ?').run(filePath, commentId);
    return true;
  }

  deleteCommentsInRange(filePath, startLine, endLine) {
    this.db.prepare('DELETE FROM document_comments WHERE file_path = ? AND line >= ? AND line <= ?')
      .run(filePath, startLine, endLine);
  }

  shiftCommentsAfter(filePath, afterLine, delta) {
    this.db.prepare('UPDATE document_comments SET line = line + ? WHERE file_path = ? AND line > ?')
      .run(delta, filePath, afterLine);
  }

  /** 条目更新后的评论行号平移 */
  remapCommentsForUpdate(filePath, oldStart, oldEnd, newEnd) {
    const rows = this.db.prepare('SELECT id, line FROM document_comments WHERE file_path = ?').all(filePath);
    const delta = newEnd - oldEnd;
    const update = this.db.prepare('UPDATE document_comments SET line = ? WHERE id = ?');
    for (const row of rows) {
      let line = Number(row.line);
      if (line > oldEnd) line += delta;
      if (line > oldStart && line > newEnd) line = newEnd;
      if (line < 1) line = 1;
      update.run(line, row.id);
    }
  }

  deleteCommentsForFile(filePath) {
    this.db.prepare('DELETE FROM document_comments WHERE file_path = ?').run(filePath);
  }

  deleteCommentsUnder(directoryPath) {
    const prefix = directoryPath.endsWith('/') ? directoryPath : `${directoryPath}/`;
    this.db.prepare('DELETE FROM document_comments WHERE file_path = ? OR file_path LIKE ?')
      .run(directoryPath, `${prefix}%`);
  }

  countComments(filePath) {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM document_comments WHERE file_path = ?').get(filePath);
    return row ? Number(row.count) : 0;
  }

  // ---------- 删除任务 ----------

  createDeleteTask(task) {
    const ts = now();
    this.db.prepare(`
      INSERT INTO delete_tasks (task_id, target_path, trash_path, phase, error_code, created_at, updated_at)
      VALUES (?, ?, ?, 'created', NULL, ?, ?)
    `).run(task.taskId, task.targetPath, task.trashPath, ts, ts);
  }

  updateDeleteTask(taskId, phase, errorCode = null) {
    this.db.prepare('UPDATE delete_tasks SET phase = ?, error_code = ?, updated_at = ? WHERE task_id = ?')
      .run(phase, errorCode, now(), taskId);
  }

  getDeleteTask(taskId) {
    const row = this.db.prepare('SELECT * FROM delete_tasks WHERE task_id = ?').get(taskId);
    return row || null;
  }

  listDeleteTasks() {
    return this.db.prepare('SELECT * FROM delete_tasks ORDER BY created_at ASC').all();
  }

  listPendingDeleteTasks() {
    return this.db.prepare("SELECT * FROM delete_tasks WHERE phase <> 'done' ORDER BY created_at ASC").all();
  }

  removeDeleteTask(taskId) {
    this.db.prepare('DELETE FROM delete_tasks WHERE task_id = ?').run(taskId);
  }

  // ---------- 审计 ----------

  recordAudit(entry) {
    try {
      this.db.prepare(`
        INSERT INTO audit_log (ts, actor, action, target, result, error_code, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        entry.ts || now(),
        entry.actor,
        entry.action,
        entry.target,
        entry.result,
        entry.errorCode || null,
        entry.detail || null
      );
    } catch {
      /* 审计失败不得影响主流程 */
    }
  }

  listAudit(limit = 100) {
    return this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(Number(limit));
  }

  // ---------- MCP 设置 ----------

  getMcpSettings() {
    const row = this.db.prepare('SELECT ip, port, enabled FROM mcp_settings WHERE id = 1').get();
    return row || null;
  }

  setMcpSettings(settings) {
    this.db.prepare(`
      INSERT INTO mcp_settings (id, ip, port, enabled) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET ip = excluded.ip, port = excluded.port, enabled = excluded.enabled
    `).run(settings.ip, settings.port, settings.enabled ? 1 : 0);
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { SunsetDatabase, mapComment };
