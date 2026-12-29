'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
} = require('./paths');
const { isWindowsReservedName } = require('./names');
const { writeFileAtomic } = require('./atomic');
const { stamp } = require('../time');

const SESSION_HISTORY_CATEGORY = '13_会话历史';
const CHECKPOINT_DOC_NAME = 'checkpoint';
const CHECKPOINT_FILE_NAME = 'checkpoint.md';
const DEFAULT_CHECKPOINT_SESSION_ID = '_default';

const SECTION_FIELDS = [
  { key: 'goal', heading: '目标' },
  { key: 'completed', heading: '已完成' },
  { key: 'currentState', heading: '当前状态' },
  { key: 'nextSteps', heading: '下一步' },
  { key: 'blockers', heading: '阻塞点' },
  { key: 'openFiles', heading: '关注文件' },
];

const FIELD_BY_HEADING = new Map(
  SECTION_FIELDS.map((item) => [item.heading, item.key])
);

function sanitizeSessionIdSegment(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[\\/]+/g, '_')
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 64);
  let end = cleaned.length;
  while (
    end > 0 &&
    (cleaned[end - 1] === '.' ||
      cleaned[end - 1] === '_' ||
      cleaned[end - 1] === '-')
  ) {
    end -= 1;
  }
  const safe = cleaned.slice(0, end);
  if (!safe || safe === '.' || safe === '..' || isWindowsReservedName(safe)) {
    return '';
  }
  return safe;
}

function extractSessionIdFromArchiveRef(archiveRef) {
  const normalized = String(archiveRef ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const prefix = `${SESSION_HISTORY_CATEGORY}/`;
  if (!normalized.startsWith(prefix)) return '';
  const rest = normalized.slice(prefix.length);
  const seg = rest.split('/')[0] || '';
  return sanitizeSessionIdSegment(seg);
}

function resolveCheckpointSessionId(rawSessionId, archiveRef = '') {
  if (rawSessionId !== undefined && rawSessionId !== null && String(rawSessionId).trim()) {
    const raw = String(rawSessionId).trim();
    if (raw === DEFAULT_CHECKPOINT_SESSION_ID) return DEFAULT_CHECKPOINT_SESSION_ID;
    const safe = sanitizeSessionIdSegment(raw);
    if (!safe) {
      throw new Error('sessionId 不合法');
    }
    return safe;
  }
  const fromRef = extractSessionIdFromArchiveRef(archiveRef);
  if (fromRef) return fromRef;
  return DEFAULT_CHECKPOINT_SESSION_ID;
}

function normalizeSingleLine(value, fallback = '') {
  const cleaned = String(value ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .trim();
  return cleaned || fallback;
}

function escapeTableCell(value) {
  return String(value ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

const RESERVED_SECTION_HEADING_RE =
  /^###\s+(?:目标|已完成|当前状态|下一步|阻塞点|关注文件)\s*$/;
const RESERVED_ESCAPED_LINE_RE =
  /^\\(#{1,2}\s|###\s+(?:目标|已完成|当前状态|下一步|阻塞点|关注文件)\s*$)/;

function escapeFieldBodyForCheckpoint(raw) {
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;

  for (const line of lines) {
    if (fence) {
      out.push(line);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.len
      ) {
        fence = null;
      }
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = line.slice(openMatch[0].length);
      if (!(marker[0] === '`' && info.includes('`'))) {
        fence = { char: marker[0], len: marker.length };
        out.push(line);
        continue;
      }
    }

    if (/^#{1,2}\s/.test(line) || RESERVED_SECTION_HEADING_RE.test(line)) {
      out.push(`\\${line}`);
    } else {
      out.push(line);
    }
  }

  // 若正文以未闭合代码围栏结束，自动补齐闭合围栏，防止吞噬后续字段与其他记录
  if (fence) {
    out.push(fence.char.repeat(fence.len));
  }
  return out.join('\n').trim();
}

function unescapeTableCell(value) {
  return String(value ?? '')
    .replace(/\\\|/g, '|')
    .trim();
}

function parseFieldRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = stripped.split(/(?<!\\)\|/).map(unescapeTableCell);
  if (cells.length < 2) return null;
  return { label: cells[0], value: cells[1] };
}

function trimBlankEdges(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

function parseCheckpointMarkdown(content, fallbackSessionId = DEFAULT_CHECKPOINT_SESSION_ID) {
  const normalized = String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  const lines = normalized.split('\n');
  const records = [];
  let current = null;
  let activeFieldKey = null;
  let fence = null;

  const flushField = () => {
    if (!current || !activeFieldKey) return;
    current[activeFieldKey] = trimBlankEdges(current._fieldLines).join('\n');
    current._fieldLines = [];
    activeFieldKey = null;
  };

  const flushRecord = () => {
    if (!current) return;
    flushField();
    records.push({
      sessionId: current.sessionId || fallbackSessionId,
      role: current.role || 'shared',
      taskKey: current.taskKey || 'default',
      goal: current.goal || '',
      completed: current.completed || '',
      currentState: current.currentState || '',
      nextSteps: current.nextSteps || '',
      blockers: current.blockers || '',
      openFiles: current.openFiles || '',
      archiveRef: current.archiveRef || '',
      updatedAt: current.updatedAt || '',
      category: `${SESSION_HISTORY_CATEGORY}/${current.sessionId || fallbackSessionId}`,
      document: CHECKPOINT_DOC_NAME,
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];

    if (fence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
      if (
        closeMatch &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.len
      ) {
        fence = null;
      }
      if (current && activeFieldKey) {
        current._fieldLines.push(raw);
      }
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (openMatch) {
      const marker = openMatch[1];
      const info = raw.slice(openMatch[0].length);
      if (!(marker[0] === '`' && info.includes('`'))) {
        fence = { char: marker[0], len: marker.length };
        if (current && activeFieldKey) {
          current._fieldLines.push(raw);
        }
        continue;
      }
    }

    if (/^#\s+\S/.test(raw)) {
      flushRecord();
      continue;
    }

    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) {
      flushRecord();
      const heading = h2[1].trim();
      const parts = heading.split(/\s*\/\s*/);
      const roleFromHeading = parts.length >= 2 ? parts[0].trim() : 'shared';
      const taskFromHeading =
        parts.length >= 2 ? parts.slice(1).join(' / ').trim() : heading;
      current = {
        sessionId: fallbackSessionId,
        role: roleFromHeading || 'shared',
        taskKey: taskFromHeading || 'default',
        goal: '',
        completed: '',
        currentState: '',
        nextSteps: '',
        blockers: '',
        openFiles: '',
        archiveRef: '',
        updatedAt: '',
        inTable: true,
        seenTableRow: false,
        _fieldLines: [],
      };
      continue;
    }

    if (!current) continue;

    const h3 = /^###\s+(.+?)\s*$/.exec(raw);
    if (h3 && FIELD_BY_HEADING.has(h3[1].trim())) {
      current.inTable = false;
      flushField();
      activeFieldKey = FIELD_BY_HEADING.get(h3[1].trim());
      current._fieldLines = [];
      continue;
    }

    if (activeFieldKey) {
      current._fieldLines.push(
        RESERVED_ESCAPED_LINE_RE.test(raw) ? raw.slice(1) : raw
      );
      continue;
    }

    if (current.inTable) {
      const row = parseFieldRow(raw);
      if (row) {
        current.seenTableRow = true;
        if (row.label === '字段' || /^:?-{1,}:?$/.test(row.label)) continue;
        if (row.label === '会话' && row.value) current.sessionId = row.value;
        else if (row.label === '角色' && row.value) current.role = row.value;
        else if (row.label === '任务' && row.value) current.taskKey = row.value;
        else if (row.label === '更新时间') current.updatedAt = row.value;
        else if (row.label === '会话归档') current.archiveRef = row.value;
      } else if (!raw.trim()) {
        if (current.seenTableRow) current.inTable = false;
      } else {
        current.inTable = false;
      }
    }
  }

  flushRecord();
  return records;
}

function serializeCheckpointMarkdown(sessionId, records) {
  const sorted = [...records].sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );
  const out = [`# 会话工作现场 Checkpoint（${sessionId}）`, ''];

  for (const cp of sorted) {
    const role = normalizeSingleLine(cp.role, 'shared');
    const taskKey = normalizeSingleLine(cp.taskKey, 'default');
    out.push(`## ${role} / ${taskKey}`);
    out.push('');
    out.push('| 字段 | 内容 |');
    out.push('| --- | --- |');
    out.push(`| 会话 | ${escapeTableCell(sessionId)} |`);
    out.push(`| 角色 | ${escapeTableCell(role)} |`);
    out.push(`| 任务 | ${escapeTableCell(taskKey)} |`);
    if (cp.updatedAt) {
      out.push(`| 更新时间 | ${escapeTableCell(cp.updatedAt)} |`);
    }
    if (cp.archiveRef) {
      out.push(`| 会话归档 | ${escapeTableCell(cp.archiveRef)} |`);
    }
    out.push('');

    for (const { key, heading } of SECTION_FIELDS) {
      const value = escapeFieldBodyForCheckpoint(cp[key]);
      if (!value) continue;
      out.push(`### ${heading}`);
      out.push('');
      out.push(value);
      out.push('');
    }
  }

  return `${out.join('\n').trimEnd()}\n`;
}

function getCheckpointPaths(rootDir, sessionId) {
  const sessionDir = resolveWithinRoot(
    rootDir,
    path.join(SESSION_HISTORY_CATEGORY, sessionId)
  );
  const checkpointDir = resolveWithinRoot(
    rootDir,
    path.join(sessionDir, CHECKPOINT_DOC_NAME)
  );
  const filePath = resolveWithinRoot(
    rootDir,
    path.join(checkpointDir, CHECKPOINT_FILE_NAME)
  );
  assertNotMetaPath(rootDir, sessionDir);
  assertNotMetaPath(rootDir, checkpointDir);
  assertNotMetaPath(rootDir, filePath);
  return { sessionDir, checkpointDir, filePath };
}

async function readSessionCheckpointFile(rootDir, sessionId) {
  const { filePath } = getCheckpointPaths(rootDir, sessionId);
  try {
    await assertRealPathWithinRoot(rootDir, filePath);
    const [stat, content] = await Promise.all([
      fs.stat(filePath),
      fs.readFile(filePath, 'utf8'),
    ]);
    return {
      exists: true,
      filePath,
      mtimeMs: Number(stat?.mtimeMs) || 0,
      records: parseCheckpointMarkdown(content, sessionId),
    };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, filePath, mtimeMs: 0, records: [] };
    }
    throw error;
  }
}

async function removeEmptyDirQuietly(dirPath) {
  try {
    const rest = await fs.readdir(dirPath);
    if (rest.length === 0) {
      await fs.rmdir(dirPath);
    }
  } catch {
    // ignore
  }
}

async function saveSessionCheckpoint(rootDir, payload = {}) {
  const role = normalizeSingleLine(payload.role, 'shared');
  const taskKey = normalizeSingleLine(payload.taskKey, 'default');
  const sessionId = resolveCheckpointSessionId(payload.sessionId, payload.archiveRef);
  const { sessionDir, checkpointDir, filePath } = getCheckpointPaths(rootDir, sessionId);

  const existingFile = await readSessionCheckpointFile(rootDir, sessionId);
  const existingIdx = existingFile.records.findIndex(
    (item) => item.role === role && item.taskKey === taskKey
  );
  const existing = existingIdx >= 0 ? existingFile.records[existingIdx] : null;

  const mergeField = (key) =>
    payload[key] !== undefined
      ? String(payload[key])
      : String(existing?.[key] ?? '');

  const updated = {
    sessionId,
    role,
    taskKey,
    goal: mergeField('goal'),
    completed: mergeField('completed'),
    currentState: mergeField('currentState'),
    nextSteps: mergeField('nextSteps'),
    blockers: mergeField('blockers'),
    openFiles: mergeField('openFiles'),
    archiveRef: mergeField('archiveRef'),
    updatedAt: stamp(),
    category: `${SESSION_HISTORY_CATEGORY}/${sessionId}`,
    document: CHECKPOINT_DOC_NAME,
  };

  // 将最新保存的记录置顶，确保同秒内 updatedAt 相同时最新写入排在最前
  const nextRecords = existingFile.records.filter(
    (_item, idx) => idx !== existingIdx
  );
  nextRecords.unshift(updated);

  await fs.mkdir(checkpointDir, { recursive: true });
  await assertRealPathWithinRoot(rootDir, sessionDir);
  await assertRealPathWithinRoot(rootDir, checkpointDir);
  await assertRealPathWithinRoot(rootDir, filePath);

  const markdown = serializeCheckpointMarkdown(sessionId, nextRecords);
  await writeFileAtomic(filePath, markdown);

  return {
    sessionId,
    category: `${SESSION_HISTORY_CATEGORY}/${sessionId}`,
    document: CHECKPOINT_DOC_NAME,
    filePath,
    checkpoint: updated,
  };
}

async function listSessionIdsWithCheckpoints(rootDir) {
  const historyDir = resolveWithinRoot(rootDir, SESSION_HISTORY_CATEGORY);
  assertNotMetaPath(rootDir, historyDir);
  let entries;
  try {
    await assertRealPathWithinRoot(rootDir, historyDir);
    entries = await fs.readdir(historyDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  const sessionIds = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
      continue;
    }
    sessionIds.push(entry.name);
  }
  return sessionIds;
}

async function listSessionCheckpoints(rootDir, options = {}) {
  const { sessionId, role, limit = 20 } = options;
  const maxRows = Math.max(1, Math.min(Number(limit) || 20, 100));
  const roleFilter =
    role !== undefined && String(role).trim() ? String(role).trim() : '';

  let targetSessionIds;
  if (sessionId !== undefined && sessionId !== null && String(sessionId).trim()) {
    targetSessionIds = [resolveCheckpointSessionId(sessionId)];
  } else {
    targetSessionIds = await listSessionIdsWithCheckpoints(rootDir);
  }

  const all = [];
  for (const sid of targetSessionIds) {
    let loaded;
    try {
      loaded = await readSessionCheckpointFile(rootDir, sid);
    } catch {
      continue;
    }
    if (!loaded.exists) continue;
    for (let idx = 0; idx < loaded.records.length; idx += 1) {
      const rec = loaded.records[idx];
      if (roleFilter && rec.role !== roleFilter) continue;
      all.push({ rec, mtimeMs: loaded.mtimeMs, order: idx });
    }
  }

  all.sort((a, b) => {
    const byStamp = String(b.rec.updatedAt || '').localeCompare(
      String(a.rec.updatedAt || '')
    );
    if (byStamp !== 0) return byStamp;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.order - b.order;
  });
  return all.slice(0, maxRows).map((item) => item.rec);
}

async function getSessionCheckpoint(rootDir, options = {}) {
  const { sessionId, role = 'shared', taskKey } = options;
  const roleKey = String(role ?? 'shared').trim() || 'shared';
  const taskFilter =
    taskKey !== undefined && String(taskKey).trim() ? String(taskKey).trim() : '';

  const list = await listSessionCheckpoints(rootDir, {
    ...(sessionId !== undefined && sessionId !== null && String(sessionId).trim()
      ? { sessionId }
      : {}),
    role: roleKey,
    limit: 100,
  });

  if (taskFilter) {
    return list.find((item) => item.taskKey === taskFilter) || null;
  }
  return list[0] || null;
}

async function deleteSessionCheckpoint(rootDir, options = {}) {
  const role = normalizeSingleLine(options.role, 'shared');
  const taskKey = normalizeSingleLine(options.taskKey, 'default');
  const hasExplicitSession =
    options.sessionId !== undefined &&
    options.sessionId !== null &&
    String(options.sessionId).trim().length > 0;

  const targetSessionIds = hasExplicitSession
    ? [resolveCheckpointSessionId(options.sessionId)]
    : await listSessionIdsWithCheckpoints(rootDir);

  let deleted = false;
  let lastSessionId = hasExplicitSession
    ? targetSessionIds[0]
    : DEFAULT_CHECKPOINT_SESSION_ID;

  for (const sid of targetSessionIds) {
    let loaded;
    try {
      loaded = await readSessionCheckpointFile(rootDir, sid);
    } catch (error) {
      if (hasExplicitSession) throw error;
      continue;
    }
    if (!loaded.exists) continue;
    const remaining = loaded.records.filter(
      (item) => !(item.role === role && item.taskKey === taskKey)
    );
    if (remaining.length === loaded.records.length) continue;

    deleted = true;
    lastSessionId = sid;
    const { sessionDir, checkpointDir, filePath } = getCheckpointPaths(rootDir, sid);
    if (remaining.length === 0) {
      await fs.unlink(filePath).catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
      });
      await removeEmptyDirQuietly(checkpointDir);
      if (sid === DEFAULT_CHECKPOINT_SESSION_ID) {
        await removeEmptyDirQuietly(sessionDir);
      }
    } else {
      await writeFileAtomic(filePath, serializeCheckpointMarkdown(sid, remaining));
    }
  }

  return {
    deleted,
    sessionId: lastSessionId,
    role,
    taskKey,
  };
}

module.exports = {
  SESSION_HISTORY_CATEGORY,
  CHECKPOINT_DOC_NAME,
  CHECKPOINT_FILE_NAME,
  DEFAULT_CHECKPOINT_SESSION_ID,
  sanitizeSessionIdSegment,
  extractSessionIdFromArchiveRef,
  resolveCheckpointSessionId,
  parseCheckpointMarkdown,
  serializeCheckpointMarkdown,
  saveSessionCheckpoint,
  getSessionCheckpoint,
  listSessionCheckpoints,
  deleteSessionCheckpoint,
};
