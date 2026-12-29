'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const logger = require('./logger');

const FTS_SCHEMA_VERSION = '2';
const MAX_IDENTIFIER_TOKENS = 600;
const MAX_QUERY_TERMS = 24;
const FTS_CJK_STOPWORDS = new Set([
  '必须', '所有', '使用', '可以', '应该', '需要', '如果', '以及', '通过', '用于',
  '这个', '一个', '没有', '已经', '或者', '但是', '因为', '所以', '进行', '避免',
  '不要', '不得', '怎么', '如何', '帮我', '请问', '一下', '即可', '之后', '然后',
  '同时', '直接', '一条', '这种', '那样', '什么', '是否', '时候', '地方', '情况',
]);
const FTS_CJK_STOPWORD_SPLIT_RE = new RegExp(
  Array.from(FTS_CJK_STOPWORDS).join('|'),
  'g'
);

const initializedDbs = new WeakSet();
const ftsAvailableDbs = new WeakSet();

function isFtsSchemaInitialized(db) {
  return Boolean(db && initializedDbs.has(db));
}

function isFtsAvailable(db) {
  return Boolean(db && ftsAvailableDbs.has(db));
}

async function hasDatabaseFile(rootDir, database) {
  try {
    const dbPath = path.join(
      path.resolve(rootDir),
      database.META_FOLDER,
      database.DATABASE_FILE
    );
    await fs.access(dbPath);
    return true;
  } catch {
    return false;
  }
}

function normalizeRelativeKey(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(root, targetPath);
  const rel = path.relative(root, abs).split(path.sep).join('/') || '.';
  return process.platform === 'win32' ? rel.toLowerCase() : rel;
}

function runInImmediateTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw error;
  }
}

function optimizeFtsTable(db, tableName) {
  if (!db || (tableName !== 'memory_fts' && tableName !== 'session_fts')) {
    return;
  }
  try {
    db.exec(`INSERT INTO ${tableName}(${tableName}) VALUES('optimize')`);
  } catch {
    // non-fatal maintenance optimization
  }
}

function ensureFtsSchema(db) {
  if (initializedDbs.has(db)) {
    return ftsAvailableDbs.has(db);
  }

  runInImmediateTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_files (
        file_path TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        document TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_index (
        entry_id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        scope TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        identifiers TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_memory_index_file
        ON memory_index (file_path);

      CREATE TABLE IF NOT EXISTS session_summaries (
        session_id TEXT PRIMARY KEY,
        doc_name TEXT NOT NULL DEFAULT 'transcript',
        file_path TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        line_count INTEGER NOT NULL DEFAULT 0,
        mtime_ms REAL NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_session_summaries_mtime
        ON session_summaries (mtime_ms DESC);

      CREATE TABLE IF NOT EXISTS session_chunks (
        chunk_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        first_line INTEGER NOT NULL,
        last_line INTEGER NOT NULL,
        role_summary TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        identifiers TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_session_chunks_session
        ON session_chunks (session_id, chunk_index);

      CREATE TABLE IF NOT EXISTS memory_meta (
        meta_key TEXT PRIMARY KEY,
        meta_value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const verRow = db
      .prepare("SELECT meta_value FROM memory_meta WHERE meta_key = 'fts_schema_version'")
      .get();
    const prevVersion = verRow ? String(verRow.meta_value || '') : '';

    try {
      // Schema 版本升级（如 v1 unicode61 -> v2 porter unicode61）：重建 memory_fts 并触发增量回填
      if (prevVersion !== FTS_SCHEMA_VERSION) {
        db.exec('DROP TABLE IF EXISTS memory_fts');
        db.exec('DELETE FROM memory_files');
      }

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          entry_id UNINDEXED,
          title,
          tags,
          scope,
          source,
          content,
          identifiers,
          tokenize='porter unicode61 remove_diacritics 2',
          prefix='1 2 3'
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(
          chunk_id UNINDEXED,
          session_id UNINDEXED,
          title,
          body,
          identifiers,
          tokenize='unicode61 remove_diacritics 2',
          prefix='1 2 3'
        );
      `);

      if (prevVersion !== FTS_SCHEMA_VERSION) {
        db.prepare(`
          INSERT INTO memory_meta (meta_key, meta_value, updated_at)
          VALUES ('fts_schema_version', ?, ?)
          ON CONFLICT(meta_key) DO UPDATE SET
            meta_value = excluded.meta_value,
            updated_at = excluded.updated_at
        `).run(FTS_SCHEMA_VERSION, new Date().toISOString());
      }
      ftsAvailableDbs.add(db);
    } catch (error) {
      logger.warn('fts', 'FTS5 不可用，降级为 SQLite LIKE 检索', { error });
    }
  });

  initializedDbs.add(db);
  return ftsAvailableDbs.has(db);
}

/**
 * 展开代码标识符（camelCase / PascalCase / snake_case / kebab-case / 路径段）
 * 并为中文连续串补充 2-gram，使 FTS5 对中英文及代码符号均有高召回。
 * 时间复杂度 O(N)，无回溯正则。
 */
function expandCodeIdentifiers(text, maxTokens = MAX_IDENTIFIER_TOKENS) {
  const raw = String(text ?? '');
  if (!raw) return '';

  const tokens = [];
  const seen = new Set();
  const push = (tok) => {
    if (!tok || seen.size >= maxTokens) return;
    const lower = tok.toLowerCase();
    if (lower.length < 2 && !/[\u4e00-\u9fff]/.test(lower)) return;
    if (seen.has(lower)) return;
    seen.add(lower);
    tokens.push(lower);
  };

  // 1. ASCII identifier & path expansion
  const asciiMatches = raw.match(/[A-Za-z0-9_./\\:-]{2,}/g) || [];
  for (const rawWord of asciiMatches) {
    if (seen.size >= maxTokens) break;
    const trimmed = rawWord.replace(/^[./\\:-]+|[./\\:-]+$/g, '');
    if (!trimmed) continue;
    push(trimmed);

    const segments = trimmed.split(/[_\-./\\:]+/).filter(Boolean);
    for (const seg of segments) {
      if (seen.size >= maxTokens) break;
      push(seg);
      const parts = [];
      let start = 0;
      for (let i = 1; i < seg.length; i += 1) {
        const prev = seg.charCodeAt(i - 1);
        const cur = seg.charCodeAt(i);
        const next = i + 1 < seg.length ? seg.charCodeAt(i + 1) : 0;
        const prevLower = prev >= 97 && prev <= 122;
        const prevUpper = prev >= 65 && prev <= 90;
        const prevDigit = prev >= 48 && prev <= 57;
        const curUpper = cur >= 65 && cur <= 90;
        const curLower = cur >= 97 && cur <= 122;
        const curDigit = cur >= 48 && cur <= 57;
        const nextLower = next >= 97 && next <= 122;

        const isBoundary =
          (prevLower && curUpper) ||
          (prevUpper && curUpper && nextLower) ||
          (prevDigit && (curUpper || curLower)) ||
          ((prevLower || prevUpper) && curDigit);
        if (isBoundary) {
          parts.push(seg.slice(start, i));
          start = i;
        }
      }
      if (start > 0 && start < seg.length) {
        parts.push(seg.slice(start));
      }
      for (const part of parts) {
        push(part);
      }
    }
  }

  // 2. CJK contiguous run bigram expansion
  const cjkRuns = raw.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (seen.size >= maxTokens) break;
    if (run.length <= 6) {
      push(run);
    }
    if (run.length >= 2) {
      const cap = Math.min(run.length - 1, 64);
      for (let i = 0; i < cap; i += 1) {
        if (seen.size >= maxTokens) break;
        push(run.slice(i, i + 2));
      }
    }
  }

  return tokens.join(' ');
}

function quoteFtsToken(tok) {
  return `"${String(tok).replace(/"/g, '""')}"`;
}

function buildFtsClauses(rawQuery, maxClauses = 12) {
  const raw = String(rawQuery ?? '').trim();
  if (!raw) return [];

  const clauses = [];
  const seenClause = new Set();
  // 先把中英文无缝拼接词拆开（如 "为什么我的opencode记忆插入"），保留空格与标点分隔的词段
  const rawWords = raw
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2')
    .split(/[\s,，。！？?!；;、()（）【】[\]「」"']+/)
    .filter(Boolean);

  for (const word of rawWords) {
    if (clauses.length >= maxClauses) break;
    const expanded = expandCodeIdentifiers(word, 24)
      .split(/\s+/)
      .filter(Boolean);
    if (expanded.length === 0) {
      const cleaned = word.replace(/["*^()[\]{}:]/g, '').trim();
      if (cleaned && !seenClause.has(cleaned.toLowerCase())) {
        seenClause.add(cleaned.toLowerCase());
        clauses.push({
          strict: quoteFtsToken(cleaned.toLowerCase()),
          tokens: [cleaned.toLowerCase()],
        });
      }
      continue;
    }

    if (/^[\u4e00-\u9fff]+$/.test(word)) {
      const maxBigrams = word.length <= 6 ? 6 : 16;
      const cleanedSegs = word
        .replace(FTS_CJK_STOPWORD_SPLIT_RE, ' ')
        .split(/\s+/)
        .filter((s) => s.length >= 2);
      const cleanBigrams = [];
      for (const seg of cleanedSegs) {
        for (let i = 0; i < seg.length - 1 && cleanBigrams.length < maxBigrams; i += 1) {
          cleanBigrams.push(seg.slice(i, i + 2));
        }
      }
      const rawBigrams =
        word.length >= 2
          ? Array.from(
              { length: Math.min(word.length - 1, maxBigrams) },
              (_, i) => word.slice(i, i + 2)
            )
          : [word];
      const bigrams = cleanBigrams.length > 0 ? cleanBigrams : rawBigrams;
      const key = bigrams.join('&');
      if (!seenClause.has(key)) {
        seenClause.add(key);
        // 短词（<=6字，如 "样式隔离" / "量子编译"）用 AND 保持高精度；
        // 无空格中文长句（>6字，如 "帮我看看支付网关超时的问题"）用 OR 覆盖全句关键词，避免首 6 个 2-gram 强 AND 导致 0 命中
        const strict =
          bigrams.length > 1
            ? word.length <= 6
              ? `(${bigrams.map(quoteFtsToken).join(' AND ')})`
              : `(${bigrams.map(quoteFtsToken).join(' OR ')})`
            : quoteFtsToken(bigrams[0]);
        clauses.push({
          strict,
          tokens: bigrams,
        });
      }
      continue;
    }

    const whole = expanded[0];
    const subParts = expanded.slice(1, 5);
    const key = `${whole}|${subParts.join('&')}`;
    if (!seenClause.has(key)) {
      seenClause.add(key);
      const strict =
        subParts.length >= 2
          ? `(${quoteFtsToken(whole)} OR (${subParts.map(quoteFtsToken).join(' AND ')}))`
          : quoteFtsToken(whole);
      clauses.push({
        strict,
        tokens: subParts.length > 0 ? [whole, ...subParts] : [whole],
      });
    }
  }

  return clauses;
}

function buildFtsQueries(rawQuery, maxTerms = MAX_QUERY_TERMS) {
  const clauses = buildFtsClauses(rawQuery, 12);
  if (clauses.length === 0) {
    return { strictQuery: '', relaxedQuery: '', clauseCount: 0 };
  }

  const strictQuery = clauses.map((c) => c.strict).join(' AND ');
  const relaxedTokens = [];
  const seen = new Set();
  for (const c of clauses) {
    for (const tok of c.tokens) {
      if (seen.size >= maxTerms) break;
      if (seen.has(tok)) continue;
      seen.add(tok);
      relaxedTokens.push(quoteFtsToken(tok));
    }
  }
  const relaxedQuery = relaxedTokens.join(' OR ');
  return { strictQuery, relaxedQuery, clauseCount: clauses.length };
}

function buildSafeFtsQuery(rawQuery, maxTerms = MAX_QUERY_TERMS) {
  const { strictQuery, relaxedQuery } = buildFtsQueries(rawQuery, maxTerms);
  return strictQuery || relaxedQuery;
}

function normalizeBm25Scores(rows) {
  const scores = new Map();
  if (!Array.isArray(rows) || rows.length === 0) return scores;

  let maxPositive = 0;
  const parsed = [];
  for (const row of rows) {
    const raw = Number(row.rank);
    const positive = Number.isFinite(raw) ? Math.max(0.0001, -raw) : 0.0001;
    if (positive > maxPositive) maxPositive = positive;
    parsed.push({ id: row.entry_id, positive });
  }

  for (const item of parsed) {
    const rel = maxPositive > 0 ? item.positive / maxPositive : 0;
    const sat = item.positive / (item.positive + 2.5);
    const norm = Math.min(1, Math.max(0.05, rel * 0.65 + sat * 0.35));
    scores.set(item.id, Number(norm.toFixed(4)));
  }
  return scores;
}

module.exports = {
  FTS_SCHEMA_VERSION,
  MAX_IDENTIFIER_TOKENS,
  MAX_QUERY_TERMS,
  hasDatabaseFile,
  normalizeRelativeKey,
  runInImmediateTransaction,
  optimizeFtsTable,
  ensureFtsSchema,
  isFtsSchemaInitialized,
  isFtsAvailable,
  expandCodeIdentifiers,
  quoteFtsToken,
  buildFtsClauses,
  buildFtsQueries,
  buildSafeFtsQuery,
  normalizeBm25Scores,
};
