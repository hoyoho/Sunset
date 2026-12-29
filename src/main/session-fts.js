'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { assertRealPathWithinRoot } = require('./storage/paths');
const { stamp } = require('./time');
const {
  hasDatabaseFile,
  normalizeRelativeKey,
  runInImmediateTransaction,
  optimizeFtsTable,
  ensureFtsSchema,
  isFtsSchemaInitialized,
  expandCodeIdentifiers,
  buildFtsQueries,
} = require('./fts-core');
const logger = require('./logger');

const SESSION_HISTORY_CATEGORY = '13_会话历史';
const SESSION_CHUNK_LINES = 16;
const MAX_CHUNK_BODY_CHARS = 4000;
const OPTIMIZE_EVERY_CHUNKS = 32;

const pendingOptimizeChunks = new WeakMap();

function maybeOptimizeSessionFts(db, addedChunks = 1) {
  if (!db || addedChunks <= 0) return;
  const next = (pendingOptimizeChunks.get(db) || 0) + addedChunks;
  if (next >= OPTIMIZE_EVERY_CHUNKS) {
    pendingOptimizeChunks.set(db, 0);
    optimizeFtsTable(db, 'session_fts');
  } else {
    pendingOptimizeChunks.set(db, next);
  }
}

function stripInjectedBoilerplate(text) {
  let out = String(text ?? '');
  for (const [open, close] of [
    ['<agent_memory>', '</agent_memory>'],
    ['<relevant_memories>', '</relevant_memories>'],
    ['[SUNSET_MEMORY_RECOVERY]', '[/SUNSET_MEMORY_RECOVERY]'],
  ]) {
    let idx = out.indexOf(open);
    while (idx !== -1) {
      const end = out.indexOf(close, idx + open.length);
      if (end === -1) break;
      out = `${out.slice(0, idx)} ${out.slice(end + close.length)}`;
      idx = out.indexOf(open);
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function extractRecordText(record) {
  if (!record || typeof record !== 'object') return '';
  const parts = [];
  if (typeof record.role === 'string' && record.role) {
    parts.push(`[${record.role}]`);
  }
  if (typeof record.type === 'string' && record.type && record.type !== record.role) {
    parts.push(`(${record.type})`);
  }
  for (const field of ['text', 'content', 'summary', 'title', 'tool', 'name', 'output']) {
    const val = record[field];
    if (typeof val === 'string' && val.trim()) {
      parts.push(stripInjectedBoilerplate(val));
    }
  }
  if (Array.isArray(record.tool_calls)) {
    for (const call of record.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      if (typeof call.name === 'string' && call.name.trim()) {
        parts.push(call.name.trim());
      }
      if (typeof call.args === 'string' && call.args.trim()) {
        parts.push(stripInjectedBoilerplate(call.args).slice(0, 400));
      } else if (call.args && typeof call.args === 'object') {
        try {
          parts.push(stripInjectedBoilerplate(JSON.stringify(call.args)).slice(0, 400));
        } catch {
          // ignore
        }
      }
    }
  }
  if (Array.isArray(record.tool_results)) {
    for (const tr of record.tool_results) {
      if (!tr || typeof tr !== 'object') continue;
      if (typeof tr.name === 'string' && tr.name.trim()) {
        parts.push(tr.name.trim());
      }
      if (typeof tr.content === 'string' && tr.content.trim()) {
        parts.push(stripInjectedBoilerplate(tr.content).slice(0, 800));
      }
    }
  }
  if (Array.isArray(record.parts)) {
    for (const part of record.parts) {
      if (typeof part === 'string' && part.trim()) {
        parts.push(stripInjectedBoilerplate(part));
      } else if (part && typeof part === 'object') {
        for (const k of ['text', 'content', 'output', 'tool']) {
          if (typeof part[k] === 'string' && part[k].trim()) {
            parts.push(stripInjectedBoilerplate(part[k]));
          }
        }
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function buildSessionChunk(sessionId, chunkIndex, firstLine, rawLines) {
  const chunkTexts = [];
  const roles = new Set();
  let firstUserTitle = '';
  let lastPreview = '';

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = String(rawLines[i] ?? '').trim();
    if (!rawLine) continue;
    let lineText = '';
    let role = '';
    try {
      const parsed = JSON.parse(rawLine);
      role = String(parsed?.role || parsed?.type || '').toLowerCase();
      lineText = extractRecordText(parsed);
      if (!firstUserTitle && (role === 'user' || role === 'human')) {
        const cleanUser = stripInjectedBoilerplate(
          parsed?.text || parsed?.content || ''
        );
        if (cleanUser) firstUserTitle = cleanUser.slice(0, 120);
      }
      if (role === 'user' || role === 'assistant' || role === 'compaction_summary') {
        const rawBody = parsed?.text || parsed?.content || parsed?.summary || '';
        const cleanSnippet = rawBody ? stripInjectedBoilerplate(rawBody) : '';
        if (cleanSnippet) lastPreview = cleanSnippet.slice(0, 200);
      }
    } catch {
      lineText = stripInjectedBoilerplate(rawLine);
    }

    if (role) roles.add(role);
    if (lineText) chunkTexts.push(lineText);
  }

  const body = chunkTexts.join('\n').slice(0, MAX_CHUNK_BODY_CHARS);
  return {
    chunk: {
      chunkId: `${sessionId}#${chunkIndex}`,
      chunkIndex,
      firstLine,
      lastLine: firstLine + rawLines.length - 1,
      roleSummary: Array.from(roles).slice(0, 6).join(','),
      body,
      identifiers: expandCodeIdentifiers(body, 400),
    },
    firstUserTitle,
    lastPreview,
  };
}

function parseSessionTranscriptLines(content, sessionId) {
  const lines = String(content ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  let title = '';
  let preview = '';
  const chunks = [];

  for (let start = 0; start < lines.length; start += SESSION_CHUNK_LINES) {
    const end = Math.min(lines.length, start + SESSION_CHUNK_LINES);
    const chunkIndex = Math.floor(start / SESSION_CHUNK_LINES);
    const built = buildSessionChunk(
      sessionId,
      chunkIndex,
      start + 1,
      lines.slice(start, end)
    );
    if (!title && built.firstUserTitle) title = built.firstUserTitle;
    if (built.lastPreview) preview = built.lastPreview;
    chunks.push(built.chunk);
  }

  return {
    lineCount: lines.length,
    title: title || sessionId,
    preview,
    chunks,
  };
}

async function indexSessionTranscript(rootDir, database, payload) {
  const {
    sessionId,
    docName = 'transcript',
    filePath,
    content,
    mtimeMs = Date.now(),
    size,
    skipOptimize = false,
  } = payload;
  if (!sessionId || !filePath) return null;

  const db = await database.ensureDatabase(rootDir);
  const hasFts = ensureFtsSchema(db);
  const parsed = parseSessionTranscriptLines(content, sessionId);
  const fileKey = normalizeRelativeKey(rootDir, filePath);
  const byteSize = Number.isFinite(size)
    ? size
    : Buffer.byteLength(String(content ?? ''), 'utf8');
  const now = stamp();

  runInImmediateTransaction(db, () => {
    db.prepare('DELETE FROM session_chunks WHERE session_id = ?').run(sessionId);
    if (hasFts) {
      db.prepare('DELETE FROM session_fts WHERE session_id = ?').run(sessionId);
    }

    db.prepare(`
      INSERT INTO session_summaries (
        session_id, doc_name, file_path, title, preview,
        line_count, mtime_ms, size, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        doc_name = excluded.doc_name,
        file_path = excluded.file_path,
        title = excluded.title,
        preview = excluded.preview,
        line_count = excluded.line_count,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        updated_at = excluded.updated_at
    `).run(
      sessionId,
      docName,
      fileKey,
      parsed.title,
      parsed.preview,
      parsed.lineCount,
      Number(mtimeMs) || 0,
      byteSize,
      now
    );

    const insertChunk = db.prepare(`
      INSERT INTO session_chunks (
        chunk_id, session_id, chunk_index, first_line, last_line,
        role_summary, body, identifiers
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = hasFts
      ? db.prepare(`
          INSERT INTO session_fts (chunk_id, session_id, title, body, identifiers)
          VALUES (?, ?, ?, ?, ?)
        `)
      : null;

    for (const chunk of parsed.chunks) {
      insertChunk.run(
        chunk.chunkId,
        sessionId,
        chunk.chunkIndex,
        chunk.firstLine,
        chunk.lastLine,
        chunk.roleSummary,
        chunk.body,
        chunk.identifiers
      );
      if (insertFts) {
        insertFts.run(
          chunk.chunkId,
          sessionId,
          parsed.title,
          chunk.body,
          chunk.identifiers
        );
      }
    }
  });

  if (hasFts && !skipOptimize && parsed.chunks.length > 0) {
    maybeOptimizeSessionFts(db, parsed.chunks.length);
  }

  return {
    sessionId,
    docName,
    title: parsed.title,
    lineCount: parsed.lineCount,
    chunkCount: parsed.chunks.length,
  };
}

/**
 * O(1) 尾部增量更新会话 FTS5 索引：
 * 仅在现有 session_summaries 与追加前文件状态严格对齐时生效，否则返回 { fallbackRequired: true }
 * 由调用方自动回退全量重建自愈。
 */
async function appendSessionTranscriptIndex(rootDir, database, payload) {
  const {
    sessionId,
    docName = 'transcript',
    filePath,
    appendedLines,
    prevLineCount,
    prevSize,
    prevMtimeMs,
    tailChunkPrefixLines = [],
    mtimeMs = Date.now(),
    size,
  } = payload || {};

  if (
    !sessionId ||
    !filePath ||
    !Array.isArray(appendedLines) ||
    appendedLines.length === 0 ||
    !Number.isInteger(prevLineCount) ||
    prevLineCount < 0 ||
    !Number.isFinite(prevSize) ||
    prevSize < 0
  ) {
    return { fallbackRequired: true };
  }

  const expectedPrefixCount = prevLineCount % SESSION_CHUNK_LINES;
  if (
    !Array.isArray(tailChunkPrefixLines) ||
    tailChunkPrefixLines.length !== expectedPrefixCount
  ) {
    return { fallbackRequired: true };
  }

  const db = await database.ensureDatabase(rootDir);
  const hasFts = ensureFtsSchema(db);
  const existing = db
    .prepare(
      'SELECT doc_name, file_path, title, preview, line_count, size, mtime_ms FROM session_summaries WHERE session_id = ?'
    )
    .get(sessionId);

  const fileKey = normalizeRelativeKey(rootDir, filePath);
  const prevMtimeCheckFailed =
    Number.isFinite(prevMtimeMs) &&
    Math.floor(Number(existing?.mtime_ms)) !== Math.floor(prevMtimeMs);
  if (
    !existing ||
    existing.doc_name !== docName ||
    existing.file_path !== fileKey ||
    Number(existing.line_count) !== prevLineCount ||
    Number(existing.size) !== prevSize ||
    prevMtimeCheckFailed
  ) {
    return { fallbackRequired: true };
  }

  const combinedLines = [...tailChunkPrefixLines, ...appendedLines];
  const baseChunkIndex = Math.floor(prevLineCount / SESSION_CHUNK_LINES);
  const baseFirstLine = baseChunkIndex * SESSION_CHUNK_LINES + 1;
  const chunksToWrite = [];
  let foundUserTitle = '';
  let foundLastPreview = '';

  for (let start = 0; start < combinedLines.length; start += SESSION_CHUNK_LINES) {
    const end = Math.min(combinedLines.length, start + SESSION_CHUNK_LINES);
    const chunkOffset = Math.floor(start / SESSION_CHUNK_LINES);
    const built = buildSessionChunk(
      sessionId,
      baseChunkIndex + chunkOffset,
      baseFirstLine + start,
      combinedLines.slice(start, end)
    );
    if (!foundUserTitle && built.firstUserTitle) {
      foundUserTitle = built.firstUserTitle;
    }
    if (built.lastPreview) {
      foundLastPreview = built.lastPreview;
    }
    chunksToWrite.push(built.chunk);
  }

  // 若之前没有提取到真实用户标题而本批新出现了首条用户消息，回退一次全量索引以同步已有 FTS 行的 title 字段
  const hadRealTitle = Boolean(existing.title && existing.title !== sessionId);
  if (!hadRealTitle && foundUserTitle && foundUserTitle !== existing.title) {
    return { fallbackRequired: true };
  }

  const nextTitle = existing.title || sessionId;
  const nextPreview = foundLastPreview || existing.preview || '';
  const nextLineCount = prevLineCount + appendedLines.length;
  const byteSize = Number.isFinite(size) ? size : prevSize;
  const now = stamp();

  runInImmediateTransaction(db, () => {
    const staleChunks = db
      .prepare(
        'SELECT chunk_id FROM session_chunks WHERE session_id = ? AND chunk_index >= ?'
      )
      .all(sessionId, baseChunkIndex);
    if (staleChunks.length > 0) {
      db.prepare(
        'DELETE FROM session_chunks WHERE session_id = ? AND chunk_index >= ?'
      ).run(sessionId, baseChunkIndex);
      if (hasFts) {
        const delFtsChunk = db.prepare('DELETE FROM session_fts WHERE chunk_id = ?');
        for (const row of staleChunks) {
          delFtsChunk.run(row.chunk_id);
        }
      }
    }

    const insertChunk = db.prepare(`
      INSERT OR REPLACE INTO session_chunks (
        chunk_id, session_id, chunk_index, first_line, last_line,
        role_summary, body, identifiers
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = hasFts
      ? db.prepare(`
          INSERT INTO session_fts (chunk_id, session_id, title, body, identifiers)
          VALUES (?, ?, ?, ?, ?)
        `)
      : null;

    for (const chunk of chunksToWrite) {
      insertChunk.run(
        chunk.chunkId,
        sessionId,
        chunk.chunkIndex,
        chunk.firstLine,
        chunk.lastLine,
        chunk.roleSummary,
        chunk.body,
        chunk.identifiers
      );
      if (insertFts) {
        insertFts.run(
          chunk.chunkId,
          sessionId,
          nextTitle,
          chunk.body,
          chunk.identifiers
        );
      }
    }

    db.prepare(`
      UPDATE session_summaries
      SET title = ?, preview = ?, line_count = ?, mtime_ms = ?, size = ?, updated_at = ?
      WHERE session_id = ?
    `).run(
      nextTitle,
      nextPreview,
      nextLineCount,
      Number(mtimeMs) || 0,
      byteSize,
      now,
      sessionId
    );
  });

  if (hasFts && chunksToWrite.length > 0) {
    maybeOptimizeSessionFts(db, chunksToWrite.length);
  }

  return {
    fallbackRequired: false,
    incremental: true,
    sessionId,
    docName,
    title: nextTitle,
    lineCount: nextLineCount,
    updatedChunks: chunksToWrite.length,
  };
}

async function resolveSessionTranscriptTarget(rootDir, sessionDir) {
  const preferred = ['transcript', 'transcript_full'];
  for (const docName of preferred) {
    const candidate = path.join(sessionDir, docName, `${docName}.jsonl`);
    try {
      await assertRealPathWithinRoot(rootDir, candidate);
      const st = await fs.stat(candidate);
      if (st.isFile()) {
        return { docName, filePath: candidate, stat: st };
      }
    } catch {
      // try next
    }
  }
  try {
    const subEntries = await fs.readdir(sessionDir, { withFileTypes: true });
    for (const sub of subEntries) {
      if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith('.')) {
        continue;
      }
      const candidate = path.join(sessionDir, sub.name, `${sub.name}.jsonl`);
      try {
        await assertRealPathWithinRoot(rootDir, candidate);
        const st = await fs.stat(candidate);
        if (st.isFile()) {
          return { docName: sub.name, filePath: candidate, stat: st };
        }
      } catch {
        // continue
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function scanFoundSessions(rootDir, historyRoot) {
  let dirEntries = [];
  try {
    await assertRealPathWithinRoot(rootDir, historyRoot);
    dirEntries = await fs.readdir(historyRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, sessions: new Map() };
    }
    throw error;
  }

  const foundSessions = new Map();
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
      continue;
    }
    const sessionDir = path.join(historyRoot, entry.name);
    const target = await resolveSessionTranscriptTarget(rootDir, sessionDir);
    if (target) {
      foundSessions.set(entry.name, target);
    }
  }
  return { exists: true, sessions: foundSessions };
}

async function reconcileSessionIndex(rootDir, database, options = {}) {
  const {
    sessionCategory = SESSION_HISTORY_CATEGORY,
    enqueueWrite,
    isActive,
  } = options;
  if (typeof isActive === 'function' && !isActive()) {
    return { indexed: 0, deleted: 0, total: 0 };
  }

  const historyRoot = path.join(path.resolve(rootDir), sessionCategory);
  const initialScan = await scanFoundSessions(rootDir, historyRoot);
  if (!initialScan.exists) {
    if (await hasDatabaseFile(rootDir, database)) {
      const clearAll = async () => {
        if (typeof isActive === 'function' && !isActive()) return;
        // 写队列内复核目录确实仍不存在，避免误清并发新建的 13_会话历史
        const recheck = await scanFoundSessions(rootDir, historyRoot);
        if (recheck.exists && recheck.sessions.size > 0) return;
        const db = await database.ensureDatabase(rootDir);
        const hasFts = ensureFtsSchema(db);
        runInImmediateTransaction(db, () => {
          db.exec('DELETE FROM session_summaries');
          db.exec('DELETE FROM session_chunks');
          if (hasFts) db.exec('DELETE FROM session_fts');
        });
      };
      if (typeof enqueueWrite === 'function') {
        await enqueueWrite(rootDir, clearAll);
      } else {
        await clearAll();
      }
    }
    return { indexed: 0, deleted: 0, total: 0 };
  }

  const initialFound = initialScan.sessions;

  if (initialFound.size === 0 && !(await hasDatabaseFile(rootDir, database))) {
    return { indexed: 0, deleted: 0, total: 0 };
  }
  if (typeof isActive === 'function' && !isActive()) {
    return { indexed: 0, deleted: 0, total: 0 };
  }

  // 稳态无锁快路径：若 DB 已存在且 Schema 已初始化，先只读比对 session_summaries，零变更直接跳过 enqueueWrite
  if (typeof enqueueWrite === 'function' && (await hasDatabaseFile(rootDir, database))) {
    const db = await database.ensureDatabase(rootDir);
    if (typeof isActive === 'function' && !isActive()) {
      return { indexed: 0, deleted: 0, total: 0 };
    }
    if (isFtsSchemaInitialized(db)) {
      const existing = new Map();
      for (const row of db
        .prepare('SELECT session_id, doc_name, mtime_ms, size FROM session_summaries')
        .all()) {
        existing.set(row.session_id, {
          docName: row.doc_name,
          mtimeMs: Number(row.mtime_ms),
          size: Number(row.size),
        });
      }
      let dirty = existing.size !== initialFound.size;
      if (!dirty) {
        for (const [sessionId, target] of initialFound.entries()) {
          const prev = existing.get(sessionId);
          if (
            !prev ||
            prev.docName !== target.docName ||
            Math.floor(prev.mtimeMs) !== Math.floor(target.stat.mtimeMs) ||
            prev.size !== target.stat.size
          ) {
            dirty = true;
            break;
          }
        }
      }
      if (!dirty) {
        return { indexed: 0, deleted: 0, total: initialFound.size };
      }
    }
  }

  const performSync = async () => {
    if (typeof isActive === 'function' && !isActive()) {
      return { indexed: 0, deleted: 0, total: 0 };
    }
    // 在写队列内重新扫描目录与文件 stat，消除与并发 archive_session 的 TOCTOU 竞态
    const freshScan = await scanFoundSessions(rootDir, historyRoot);
    const foundSessions = freshScan.exists ? freshScan.sessions : new Map();

    const db = await database.ensureDatabase(rootDir);
    const hasFts = ensureFtsSchema(db);
    const existing = new Map();
    for (const row of db
      .prepare('SELECT session_id, doc_name, mtime_ms, size FROM session_summaries')
      .all()) {
      existing.set(row.session_id, {
        docName: row.doc_name,
        mtimeMs: Number(row.mtime_ms),
        size: Number(row.size),
      });
    }

    const toDelete = [];
    for (const sessionId of existing.keys()) {
      if (!foundSessions.has(sessionId)) toDelete.push(sessionId);
    }
    if (toDelete.length > 0) {
      runInImmediateTransaction(db, () => {
        const delSum = db.prepare('DELETE FROM session_summaries WHERE session_id = ?');
        const delChunks = db.prepare('DELETE FROM session_chunks WHERE session_id = ?');
        const delFts = hasFts
          ? db.prepare('DELETE FROM session_fts WHERE session_id = ?')
          : null;
        for (const sessionId of toDelete) {
          delSum.run(sessionId);
          delChunks.run(sessionId);
          if (delFts) delFts.run(sessionId);
        }
      });
    }

    let indexed = 0;
    let totalIndexedChunks = 0;
    for (const [sessionId, target] of foundSessions.entries()) {
      if (typeof isActive === 'function' && !isActive()) break;
      const prev = existing.get(sessionId);
      const mtimeMs = Math.floor(target.stat.mtimeMs);
      const size = target.stat.size;
      if (
        prev &&
        prev.docName === target.docName &&
        Math.floor(prev.mtimeMs) === mtimeMs &&
        prev.size === size
      ) {
        continue;
      }
      try {
        const content = await fs.readFile(target.filePath, 'utf8');
        if (typeof isActive === 'function' && !isActive()) break;
        const idxRes = await indexSessionTranscript(rootDir, database, {
          sessionId,
          docName: target.docName,
          filePath: target.filePath,
          content,
          mtimeMs,
          size,
          skipOptimize: true,
        });
        indexed += 1;
        totalIndexedChunks += Number(idxRes?.chunkCount || 0);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          logger.warn('fts', '索引会话归档失败', { sessionId, error });
        }
      }
    }

    if (hasFts && totalIndexedChunks > 0) {
      maybeOptimizeSessionFts(db, totalIndexedChunks);
    }

    return {
      indexed,
      deleted: toDelete.length,
      total: foundSessions.size,
    };
  };

  if (typeof enqueueWrite === 'function') {
    return enqueueWrite(rootDir, performSync);
  }
  return performSync();
}

function buildMatchSnippet(body, rawQuery, maxLen = 220) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;

  const lower = text.toLowerCase();
  const expanded = expandCodeIdentifiers(rawQuery, 16)
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const rawTerms = String(rawQuery ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const terms = Array.from(new Set([...rawTerms, ...expanded]));

  let hitPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (hitPos === -1 || idx < hitPos)) {
      hitPos = idx;
    }
  }
  if (hitPos === -1) return `${text.slice(0, maxLen)}...`;
  const start = Math.max(0, hitPos - 60);
  const end = Math.min(text.length, start + maxLen);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

async function searchSessionsFts(rootDir, database, options = {}) {
  const {
    query = '',
    sessionId = '',
    excludeSessionId = '',
    limit = 10,
    maxMatchesPerSession = 3,
    sessionCategory = SESSION_HISTORY_CATEGORY,
    enqueueWrite,
    isActive,
  } = options;

  const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
  const safePerSession = Math.max(1, Math.min(Number(maxMatchesPerSession) || 3, 10));
  const trimmedQuery = String(query ?? '').trim();
  const trimmedSessionId = String(sessionId ?? '').trim();
  const trimmedExcludeSessionId = String(excludeSessionId ?? '').trim();

  await reconcileSessionIndex(rootDir, database, {
    sessionCategory,
    enqueueWrite,
    isActive,
  });

  if (
    (typeof isActive === 'function' && !isActive()) ||
    !(await hasDatabaseFile(rootDir, database))
  ) {
    return {
      mode: trimmedQuery ? 'search' : 'list',
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      total: 0,
      sessions: [],
    };
  }

  const db = await database.ensureDatabase(rootDir);
  const hasFts = ensureFtsSchema(db);

  if (!trimmedQuery) {
    const whereClauses = [];
    const params = [];
    if (trimmedSessionId) {
      whereClauses.push('session_id = ?');
      params.push(trimmedSessionId);
    }
    if (trimmedExcludeSessionId) {
      whereClauses.push('session_id != ?');
      params.push(trimmedExcludeSessionId);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `
        SELECT session_id, doc_name, title, preview, line_count, mtime_ms, updated_at
        FROM session_summaries
        ${whereSql}
        ORDER BY mtime_ms DESC
        LIMIT ?
      `
      )
      .all(...params, safeLimit);

    return {
      mode: 'list',
      total: rows.length,
      sessions: rows.map((row) => ({
        sessionId: row.session_id,
        docName: row.doc_name,
        title: row.title,
        preview: row.preview,
        lineCount: Number(row.line_count || 0),
        updatedAt: row.updated_at,
        archiveRef: `${sessionCategory}/${row.session_id}/${row.doc_name}`,
        readHint: {
          tool: 'read_source',
          arguments: {
            category: `${sessionCategory}/${row.session_id}`,
            document: row.doc_name,
            offset: 1,
            limit: Math.min(40, Math.max(1, Number(row.line_count || 1))),
          },
        },
      })),
    };
  }

  let matchedRows = [];
  if (hasFts) {
    const { strictQuery, relaxedQuery, clauseCount } = buildFtsQueries(trimmedQuery);
    if (strictQuery || relaxedQuery) {
      try {
        const extraWhere = [];
        const extraParams = [];
        if (trimmedSessionId) {
          extraWhere.push('c.session_id = ?');
          extraParams.push(trimmedSessionId);
        }
        if (trimmedExcludeSessionId) {
          extraWhere.push('c.session_id != ?');
          extraParams.push(trimmedExcludeSessionId);
        }
        const extraSql = extraWhere.length > 0 ? ` AND ${extraWhere.join(' AND ')}` : '';
        const sql = `
          SELECT
            c.chunk_id,
            c.session_id,
            c.first_line,
            c.last_line,
            c.role_summary,
            c.body,
            s.doc_name,
            s.title,
            s.preview,
            s.line_count,
            s.mtime_ms,
            s.updated_at,
            bm25(session_fts, 0.0, 0.0, 3.0, 1.0, 2.0) AS rank
          FROM session_fts
          JOIN session_chunks c ON c.chunk_id = session_fts.chunk_id
          JOIN session_summaries s ON s.session_id = c.session_id
          WHERE session_fts MATCH ?${extraSql}
          ORDER BY rank ASC, s.mtime_ms DESC
          LIMIT ?
        `;
        const stmt = db.prepare(sql);
        const queryLimit = safeLimit * safePerSession * 3;
        const runQuery = (q) => stmt.all(q, ...extraParams, queryLimit);
        matchedRows = strictQuery ? runQuery(strictQuery) : [];
        if (
          matchedRows.length === 0 &&
          clauseCount >= 2 &&
          relaxedQuery &&
          relaxedQuery !== strictQuery
        ) {
          matchedRows = runQuery(relaxedQuery);
        }
      } catch (error) {
        logger.warn('fts', 'session_fts 查询失败', { error });
      }
    }
  } else {
    const likePattern = `%${trimmedQuery.toLowerCase()}%`;
    const extraWhere = [];
    const extraParams = [];
    if (trimmedSessionId) {
      extraWhere.push('c.session_id = ?');
      extraParams.push(trimmedSessionId);
    }
    if (trimmedExcludeSessionId) {
      extraWhere.push('c.session_id != ?');
      extraParams.push(trimmedExcludeSessionId);
    }
    const extraSql = extraWhere.length > 0 ? `${extraWhere.join(' AND ')} AND ` : '';
    const sql = `
      SELECT
        c.chunk_id, c.session_id, c.first_line, c.last_line, c.role_summary, c.body,
        s.doc_name, s.title, s.preview, s.line_count, s.mtime_ms, s.updated_at,
        -1.0 AS rank
      FROM session_chunks c
      JOIN session_summaries s ON s.session_id = c.session_id
      WHERE ${extraSql}(lower(c.body) LIKE ? OR lower(c.identifiers) LIKE ? OR lower(s.title) LIKE ?)
      ORDER BY s.mtime_ms DESC
      LIMIT ?
    `;
    matchedRows = db
      .prepare(sql)
      .all(...extraParams, likePattern, likePattern, likePattern, safeLimit * safePerSession * 2);
  }

  const grouped = new Map();
  for (const row of matchedRows) {
    const sid = row.session_id;
    let bucket = grouped.get(sid);
    if (!bucket) {
      bucket = {
        sessionId: sid,
        docName: row.doc_name,
        title: row.title,
        preview: row.preview,
        lineCount: Number(row.line_count || 0),
        updatedAt: row.updated_at,
        archiveRef: `${sessionCategory}/${sid}/${row.doc_name}`,
        bestScore: Number((-Number(row.rank || 0)).toFixed(4)),
        matches: [],
      };
      grouped.set(sid, bucket);
    }
    if (bucket.matches.length < safePerSession) {
      const firstLine = Number(row.first_line || 1);
      const lastLine = Number(row.last_line || firstLine);
      bucket.matches.push({
        firstLine,
        lastLine,
        roles: row.role_summary ? row.role_summary.split(',') : [],
        snippet: buildMatchSnippet(row.body, trimmedQuery),
        score: Number((-Number(row.rank || 0)).toFixed(4)),
        readHint: {
          tool: 'read_source',
          arguments: {
            category: `${sessionCategory}/${sid}`,
            document: row.doc_name,
            offset: firstLine,
            limit: Math.max(1, lastLine - firstLine + 1),
          },
        },
      });
    }
  }

  const sessions = Array.from(grouped.values())
    .sort((a, b) => b.bestScore - a.bestScore)
    .slice(0, safeLimit);

  return {
    mode: 'search',
    query: trimmedQuery,
    total: grouped.size,
    sessions,
  };
}

module.exports = {
  SESSION_HISTORY_CATEGORY,
  SESSION_CHUNK_LINES,
  extractRecordText,
  parseSessionTranscriptLines,
  indexSessionTranscript,
  appendSessionTranscriptIndex,
  reconcileSessionIndex,
  buildMatchSnippet,
  searchSessionsFts,
};
