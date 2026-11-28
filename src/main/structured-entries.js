'use strict';

const crypto = require('node:crypto');
const { getEntryConfig } = require('./entry-configs');
const { escapeCell, splitRow, unescapeCell, isTableRow, isSeparatorRow, normalizeNewlines } = require('./markdown-utils');
const { createError } = require('./errors');

function computeHash(blockText) {
  return crypto.createHash('sha1').update(String(blockText).replace(/\s+$/, ''), 'utf8').digest('hex').slice(0, 8);
}

function normalizeForSimilar(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text) {
  const set = new Map();
  for (let i = 0; i < text.length - 1; i += 1) {
    const gram = text.slice(i, i + 2);
    set.set(gram, (set.get(gram) || 0) + 1);
  }
  return set;
}

function diceCoefficient(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const [gram, count] of left) {
    intersection += Math.min(count, right.get(gram) || 0);
  }
  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

/** 相似标题：bigram Dice >= 0.6，最多 3 条 */
function similarTitles(title, titles) {
  const normalized = normalizeForSimilar(title);
  if (!normalized) return [];
  return titles
    .filter((item) => item && item !== title)
    .map((item) => ({ title: item, score: Math.round(diceCoefficient(normalized, normalizeForSimilar(item)) * 100) / 100 }))
    .filter((item) => item.score >= 0.6)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

function fieldRowsFromBlock(rawRows, config) {
  const rows = [];
  for (const raw of rawRows) {
    const label = raw[0].trim();
    if (!label) continue;
    const value = unescapeCell(raw.slice(1).join('|'));
    const key = config.labelKeys[label] || null;
    rows.push({ key, label, value });
  }
  return rows;
}

/**
 * 解析文档中的结构化条目。
 * 返回 { lines, blocks, entries }，blocks 包含没有 ID 的标题块。
 */
function parseDocument(content, typeId) {
  const config = getEntryConfig(typeId);
  const text = normalizeNewlines(content);
  const lines = text.split('\n');
  const blocks = [];
  if (!config) return { lines, blocks, entries: [] };

  let inFence = false;
  let fenceChar = '';
  for (let i = 0; i < lines.length; i += 1) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      const char = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    if (!/^##[ \t]+/.test(lines[i])) continue;
    const title = lines[i].replace(/^##[ \t]+/, '').trim();
    let start = i + 1;
    while (start < lines.length && lines[start].trim() === '') start += 1;
    if (start >= lines.length || !isTableRow(lines[start])) continue;
    const rawRows = [];
    let end = start;
    while (end < lines.length && isTableRow(lines[end])) {
      const cells = splitRow(lines[end]);
      const isHeader = cells[0] && cells[0].trim() === '字段';
      if (!isHeader && !isSeparatorRow(cells) && cells[0].trim() !== '') {
        rawRows.push(cells);
      }
      end += 1;
    }
    const rows = fieldRowsFromBlock(rawRows, config);
    const fieldMap = {};
    for (const row of rows) {
      if (row.key && fieldMap[row.key] === undefined) fieldMap[row.key] = row.value;
    }
    const idRow = rows.find((row) => row.label === config.idLabel);
    const id = idRow ? idRow.value.trim() : '';
    const blockText = lines.slice(i, end).join('\n');
    const chars = rows.reduce((sum, row) => sum + row.value.length, 0);
    blocks.push({
      title,
      id,
      line: i + 1,
      endLine: end,
      rows,
      fieldMap,
      chars,
      hash: computeHash(blockText),
      blockText
    });
  }
  return { lines, blocks, entries: blocks.filter((block) => block.id) };
}

function renderBlock(title, rows) {
  const lines = [`## ${String(title).trim()}`, '', '| 字段 | 内容 |', '| --- | --- |'];
  for (const row of rows) {
    lines.push(`| ${escapeCell(row.label)} | ${escapeCell(row.value)} |`);
  }
  return lines.join('\n');
}

function findEntry(parsed, config, entryId) {
  const entry = parsed.entries.find((item) => item.id === entryId);
  if (!entry) throw createError('E_ENTRY_NOT_FOUND', `未找到条目：${entryId}`);
  return entry;
}

function allowedFieldKeys(config) {
  const keys = new Set(config.fieldKeys);
  for (const fixed of config.fixedRows) keys.add(fixed.key);
  return keys;
}

function assertKnownFields(config, fields) {
  const allowed = allowedFieldKeys(config);
  for (const key of Object.keys(fields || {})) {
    if (key === 'title') continue;
    if (!allowed.has(key)) throw createError('E_UNKNOWN_FIELD', `未知字段：${key}`);
  }
}

function normalizeFields(fields) {
  if (fields === undefined || fields === null) return {};
  if (typeof fields !== 'object' || Array.isArray(fields)) {
    throw createError('E_INVALID_ARGUMENT', 'fields 必须是对象');
  }
  return fields;
}

function valueOf(fields, key) {
  if (!Object.prototype.hasOwnProperty.call(fields, key)) return undefined;
  const value = fields[key];
  return value === undefined || value === null ? '' : String(value);
}

function uniqueGeneratedId(config, content, parsed) {
  const existing = new Set(parsed.entries.map((entry) => entry.id));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = config.nextId(content);
    if (candidate && !existing.has(candidate)) return candidate;
  }
  throw createError('E_DUPLICATE_ID', '无法生成唯一 ID');
}

function insertEntry(content, typeId, args) {
  const config = getEntryConfig(typeId);
  if (!config) throw createError('E_NOT_STRUCTURED', '当前文档不是结构化文档');
  const title = String(args.title ?? '').trim();
  if (!title) throw createError('E_REQUIRED_FIELD', '标题不能为空');
  const fields = normalizeFields(args.fields);
  assertKnownFields(config, fields);

  const parsed = parseDocument(content, typeId);
  let id = valueOf(fields, config.idKey);
  if (id === undefined || id.trim() === '') {
    if (!config.nextId) throw createError('E_REQUIRED_FIELD', `${config.idLabel} 不能为空`);
    id = uniqueGeneratedId(config, normalizeNewlines(content), parsed);
  }
  id = id.trim();
  if (parsed.entries.some((entry) => entry.id === id)) {
    throw createError('E_DUPLICATE_ID', `条目 ID 重复：${id}`);
  }

  const rows = [];
  for (const fixed of config.fixedRows) {
    const provided = valueOf(fields, fixed.key);
    const value = fixed.key === config.idKey ? id : (provided === undefined ? (fixed.value || '') : provided);
    rows.push({ key: fixed.key, label: fixed.label, value });
  }
  for (const definition of config.fields) {
    const provided = valueOf(fields, definition.key);
    if (provided === undefined) continue;
    if (provided.trim() === '') continue;
    rows.push({ key: definition.key, label: definition.label, value: provided });
  }
  for (const key of config.required) {
    const row = rows.find((item) => item.key === key);
    if (!row || !String(row.value).trim()) {
      throw createError('E_REQUIRED_FIELD', `必填字段不能为空：${config.fieldLabels[key] || key}`);
    }
  }

  const block = renderBlock(title, rows);
  const text = normalizeNewlines(content);
  const trimmed = text.replace(/\s*$/, '');
  const prefix = trimmed ? `${trimmed}\n\n` : '';
  const newContent = `${prefix}${block}\n`;
  const startLine = prefix ? prefix.split('\n').length : 1;
  const newBlockLines = block.split('\n').length;
  const entry = {
    id,
    title,
    line: startLine,
    endLine: startLine + newBlockLines - 1,
    hash: computeHash(block)
  };
  const titles = parsed.entries.map((item) => item.title);
  const similar = similarTitles(title, titles);
  return {
    content: newContent,
    entry,
    range: { startLine: entry.line, endLine: entry.endLine },
    similar: similar.length ? similar : undefined
  };
}

function buildUpdatedRows(entry, config, fields, title) {
  const rows = [];
  const used = new Set();
  for (const fixed of config.fixedRows) {
    const provided = valueOf(fields, fixed.key);
    let value;
    if (fixed.key === config.idKey) value = entry.id;
    else if (provided !== undefined) value = provided;
    else if (entry.fieldMap[fixed.key] !== undefined) value = entry.fieldMap[fixed.key];
    else value = fixed.value || '';
    rows.push({ key: fixed.key, label: fixed.label, value });
    used.add(fixed.key);
  }
  for (const definition of config.fields) {
    const provided = valueOf(fields, definition.key);
    const current = entry.fieldMap[definition.key];
    const value = provided !== undefined ? provided : (current === undefined ? '' : current);
    if (!String(value).trim()) continue;
    rows.push({ key: definition.key, label: definition.label, value });
    used.add(definition.key);
  }
  for (const row of entry.rows) {
    if (row.key && used.has(row.key)) continue;
    if (row.key) continue;
    if (!String(row.value).trim()) continue;
    rows.push({ key: null, label: row.label, value: row.value });
  }
  return rows;
}

function updateEntry(content, typeId, args) {
  const config = getEntryConfig(typeId);
  if (!config) throw createError('E_NOT_STRUCTURED', '当前文档不是结构化文档');
  const entryId = String(args.entryId ?? '').trim();
  if (!entryId) throw createError('E_INVALID_ARGUMENT', '必须提供 entryId');
  const fields = normalizeFields(args.fields);
  assertKnownFields(config, fields);
  const parsed = parseDocument(content, typeId);
  const entry = findEntry(parsed, config, entryId);

  if (Object.prototype.hasOwnProperty.call(fields, config.idKey)) {
    const nextId = valueOf(fields, config.idKey).trim();
    if (nextId !== entry.id) throw createError('E_IMMUTABLE_FIELD', 'ID 不可修改');
  }
  for (const key of config.immutableKeys || []) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    const next = valueOf(fields, key).trim();
    const current = (entry.fieldMap[key] || '').trim();
    if (next !== current) {
      throw createError('E_IMMUTABLE_FIELD', `${config.fieldLabels[key] || key} 不可修改`);
    }
  }

  const nextTitle = args.title === undefined ? entry.title : String(args.title).trim();
  if (!nextTitle) throw createError('E_REQUIRED_FIELD', '标题不能为空');
  if (args.fields === undefined && args.title === undefined) {
    throw createError('E_INVALID_ARGUMENT', '必须提供 fields 或 title');
  }

  const changed = [];
  if (nextTitle !== entry.title) changed.push('title');
  for (const key of Object.keys(fields)) {
    if (key === config.idKey) continue;
    const next = valueOf(fields, key);
    const current = entry.fieldMap[key] === undefined ? '' : entry.fieldMap[key];
    if (String(next) !== String(current)) changed.push(key);
  }

  const rows = buildUpdatedRows(entry, config, fields, nextTitle);
  const block = renderBlock(nextTitle, rows);
  const blockLines = block.split('\n');
  const lines = parsed.lines.slice();
  lines.splice(entry.line - 1, entry.endLine - entry.line + 1, ...blockLines);
  const newStart = entry.line;
  const newEnd = newStart + blockLines.length - 1;
  return {
    content: lines.join('\n'),
    entry: {
      id: entry.id,
      title: nextTitle,
      line: newStart,
      endLine: newEnd,
      hash: computeHash(block)
    },
    oldRange: { startLine: entry.line, endLine: entry.endLine },
    range: { startLine: newStart, endLine: newEnd },
    changed
  };
}

function appendEntry(content, typeId, args) {
  const config = getEntryConfig(typeId);
  if (!config || !config.contentKey) throw createError('E_CAPABILITY', '当前文档类型不支持追加');
  const entryId = String(args.entryId ?? '').trim();
  if (!entryId) throw createError('E_INVALID_ARGUMENT', '必须提供 entryId');
  if (args.fields !== undefined || args.title !== undefined) {
    throw createError('E_INVALID_ARGUMENT', '追加时不能同时提供 fields 或 title');
  }
  const text = String(args.text ?? '');
  if (!text.trim()) throw createError('E_REQUIRED_FIELD', '追加内容不能为空');
  const parsed = parseDocument(content, typeId);
  const entry = findEntry(parsed, config, entryId);
  const current = entry.fieldMap[config.contentKey] || '';
  const nextValue = current ? `${current}\n${text}` : text;
  const rows = buildUpdatedRows(entry, config, { [config.contentKey]: nextValue }, entry.title);
  const block = renderBlock(entry.title, rows);
  const blockLines = block.split('\n');
  const lines = parsed.lines.slice();
  lines.splice(entry.line - 1, entry.endLine - entry.line + 1, ...blockLines);
  const newEnd = entry.line + blockLines.length - 1;
  return {
    content: lines.join('\n'),
    entry: {
      id: entry.id,
      title: entry.title,
      line: entry.line,
      endLine: newEnd,
      hash: computeHash(block)
    },
    oldRange: { startLine: entry.line, endLine: entry.endLine },
    range: { startLine: entry.line, endLine: newEnd },
    appendedChars: text.length
  };
}

function deleteEntry(content, typeId, args) {
  const config = getEntryConfig(typeId);
  if (!config) throw createError('E_NOT_STRUCTURED', '当前文档不是结构化文档');
  const entryId = String(args.entryId ?? '').trim();
  if (!entryId) throw createError('E_INVALID_ARGUMENT', '必须提供 entryId');
  const parsed = parseDocument(content, typeId);
  const entry = findEntry(parsed, config, entryId);
  const lines = parsed.lines.slice();
  lines.splice(entry.line - 1, entry.endLine - entry.line + 1);
  return {
    content: lines.join('\n'),
    entry: { id: entry.id, title: entry.title },
    range: { startLine: entry.line, endLine: entry.endLine }
  };
}

function splitTags(value) {
  if (!value) return [];
  return String(value)
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function toSkeleton(entry, typeId, options = {}) {
  const config = getEntryConfig(typeId);
  const skeleton = {
    id: entry.id,
    title: entry.title,
    line: entry.line,
    endLine: entry.endLine,
    chars: entry.chars,
    hash: entry.hash
  };
  if (config && config.fieldKeys.includes('type') && entry.fieldMap.type !== undefined) {
    skeleton.type = entry.fieldMap.type;
  }
  if (config && config.fieldKeys.includes('tags')) {
    skeleton.tags = splitTags(entry.fieldMap.tags);
    if (options.includeTags === false) delete skeleton.tags;
  }
  return skeleton;
}

function toFieldObject(entry, config) {
  const fields = {};
  for (const row of entry.rows) {
    const key = row.key || row.label;
    if (key === config.idKey) continue;
    fields[key] = row.value;
  }
  return fields;
}

module.exports = {
  computeHash,
  similarTitles,
  parseDocument,
  insertEntry,
  updateEntry,
  appendEntry,
  deleteEntry,
  renderBlock,
  toSkeleton,
  toFieldObject,
  splitTags
};
