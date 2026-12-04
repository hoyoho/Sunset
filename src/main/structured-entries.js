'use strict';

const crypto = require('node:crypto');
const { markdownCell, splitCells, isTableLine } = require('./markdown-utils');

const HEADING_PATTERN = /^##\s+(.+?)\s*$/;
const SIMILAR_TITLE_THRESHOLD = 0.6;

/** 表格单元格还原：markdownCell 写入的 <br> 还原为换行 */
function cellText(value) {
  return String(value ?? '').replace(/<br\s*\/?>/gi, '\n');
}

/** 条目内容 hash：仅对 trimEnd 后的块文本取 sha1 前 8 位 */
function hashOf(blockText) {
  return crypto
    .createHash('sha1')
    .update(String(blockText).replace(/\s+$/, ''), 'utf8')
    .digest('hex')
    .slice(0, 8);
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(String(cell).trim()));
}

/**
 * 解析文档中的二级标题与紧随其后的字段表格。
 * 返回 { lines, entries }，无 ID 的标题块同样保留，由 addressableEntries 过滤。
 */
function parseDocument(content) {
  const lines = String(content ?? '').split('\n');
  const entries = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = HEADING_PATTERN.exec(lines[i]);
    if (!heading) continue;
    const title = heading[1].trim();

    let start = i + 1;
    while (start < lines.length && lines[start].trim() === '') start += 1;
    if (start >= lines.length || !isTableLine(lines[start])) continue;

    const rows = [];
    let end = start;
    while (end < lines.length && isTableLine(lines[end])) {
      const cells = splitCells(lines[end]);
      const label = (cells[0] || '').trim();
      if (label && label !== '字段' && !isSeparatorRow(cells)) {
        rows.push({ label, value: cellText(cells.slice(1).join('|')) });
      }
      end += 1;
    }

    const fieldMap = {};
    for (const row of rows) {
      if (fieldMap[row.label] === undefined) fieldMap[row.label] = row.value;
    }
    const blockText = lines.slice(i, end).join('\n');
    entries.push({
      title,
      line: i + 1,
      endLine: end,
      endIndex: end,
      rows,
      fieldMap,
      chars: rows.reduce((sum, row) => sum + row.value.length, 0),
      hash: hashOf(blockText),
      blockText
    });
  }

  return { lines, entries };
}

/** 条目标签 -> 配置字段值；fixedRows 中带 key 的行同样读取 */
function valuesOf(entry, config) {
  const values = {};
  for (const row of config.fixedRows || []) {
    if (!row.key) continue;
    values[row.key] = entry.fieldMap[row.label] === undefined ? '' : entry.fieldMap[row.label];
  }
  for (const field of config.fields || []) {
    values[field.key] = entry.fieldMap[field.label] === undefined ? '' : entry.fieldMap[field.label];
  }
  return values;
}

function entryIdOf(entry, config) {
  const value = entry.fieldMap[config.idLabel];
  return value === undefined ? '' : String(value).trim();
}

function addressableEntries(content, config) {
  return parseDocument(content).entries
    .map((entry) => {
      const id = entryIdOf(entry, config);
      return id ? { ...entry, id } : null;
    })
    .filter(Boolean);
}

function parseEntries(content, config) {
  return addressableEntries(content, config);
}

function tagsOf(value) {
  if (!value) return [];
  return String(value)
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 条目摘要：定位信息 + 可选 type/tags */
function summarizeEntry(entry, config) {
  const values = valuesOf(entry, config);
  const summary = {
    id: entryIdOf(entry, config),
    title: entry.title,
    line: entry.line,
    endLine: entry.endLine,
    chars: entry.chars,
    hash: entry.hash
  };
  const keys = new Set([
    ...(config.fixedRows || []).filter((row) => row.key).map((row) => row.key),
    ...(config.fields || []).map((field) => field.key)
  ]);
  if (keys.has('type') && values.type) summary.type = values.type;
  if (keys.has('tags')) summary.tags = tagsOf(values.tags);
  return summary;
}

function entrySummaries(content, config, options = {}) {
  return parseEntries(content, config).map((entry) => {
    const summary = summarizeEntry(entry, config);
    if (options.includeTags === false) delete summary.tags;
    return summary;
  });
}

function viewOf(entry, config, options = {}) {
  const view = summarizeEntry(entry, config);
  if (options.includeTags === false) delete view.tags;
  const fields = valuesOf(entry, config);
  delete fields[config.idKey];
  view.fields = fields;
  return view;
}

/** 条目详情：摘要 + fields（不含 ID 字段） */
function entriesView(content, config, options = {}) {
  return parseEntries(content, config).map((entry) => viewOf(entry, config, options));
}

function countEntries(content, config) {
  return parseEntries(content, config).length;
}

function findEntryIn(parsed, entryId, config) {
  const id = String(entryId ?? '').trim();
  if (!id) throw new Error('必须提供 entryId');
  const entry = parsed.entries.find((item) => entryIdOf(item, config) === id);
  if (!entry) throw new Error(`未找到条目：${id}`);
  return { ...entry, id };
}

function findEntry(content, config, entryId) {
  const id = String(entryId ?? '').trim();
  if (!id) return null;
  const entry = parseDocument(content).entries.find((item) => entryIdOf(item, config) === id);
  return entry ? { ...entry, id } : null;
}

function findEntryView(content, config, entryId, options = {}) {
  const entry = findEntry(content, config, entryId);
  return entry ? viewOf(entry, config, options) : null;
}

function normalizeForSimilar(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text) {
  const map = new Map();
  for (let i = 0; i < text.length - 1; i += 1) {
    const gram = text.slice(i, i + 2);
    map.set(gram, (map.get(gram) || 0) + 1);
  }
  return map;
}

function diceCoefficient(leftText, rightText) {
  const left = bigrams(leftText);
  const right = bigrams(rightText);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const [gram, count] of left) {
    intersection += Math.min(count, right.get(gram) || 0);
  }
  return (2 * intersection) / (leftText.length - 1 + (rightText.length - 1));
}

/**
 * 相似标题：bigram Dice >= 0.6，按分数降序取前 limit（默认 3）。
 * entries 可传条目对象、摘要或纯标题字符串。
 */
function similarEntries(entries, title, limit = 3) {
  if (typeof entries === 'string') {
    const swapped = entries;
    entries = title;
    title = swapped;
  }
  const list = Array.isArray(entries) ? entries : [];
  const normalized = normalizeForSimilar(title);
  if (!normalized) return [];
  const size = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 3;
  return list
    .map((item) => (typeof item === 'string' ? item : item && item.title))
    .filter((itemTitle) => itemTitle && itemTitle !== title)
    .map((itemTitle) => ({
      title: itemTitle,
      score: Math.round(diceCoefficient(normalized, normalizeForSimilar(itemTitle)) * 100) / 100
    }))
    .filter((item) => item.score >= SIMILAR_TITLE_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, size);
}

/** 生成下一个顺序 ID，如 TC-001 */
function nextId(content, prefix) {
  const pattern = new RegExp(`${prefix}-(\\d+)`, 'g');
  let max = 0;
  let match;
  while ((match = pattern.exec(String(content ?? ''))) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

function normalizeFields(fields) {
  if (fields === undefined || fields === null) return {};
  if (typeof fields !== 'object' || Array.isArray(fields)) {
    throw new Error('fields 必须是对象');
  }
  return fields;
}

function labelOfKey(config, key) {
  if (key === 'title') return '标题';
  const field = (config.fields || []).find((item) => item.key === key);
  if (field) return field.label;
  const row = (config.fixedRows || []).find((item) => item.key === key);
  return row ? row.label : key;
}

/** 字段校验：未知字段白名单（insert 额外允许 title）与必填项 */
function validateFields(fields, config, mode = 'update') {
  const input = normalizeFields(fields);
  const allowed = new Set(['title']);
  for (const row of config.fixedRows || []) {
    if (row.key) allowed.add(row.key);
  }
  for (const field of config.fields || []) {
    allowed.add(field.key);
  }
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`未知字段：${key}`);
  }
  if (mode === 'insert') {
    for (const key of config.required || []) {
      const value = key === 'title' ? input.title : input[key];
      if (value === undefined || value === null || String(value).trim() === '') {
        throw new Error(`必填字段不能为空：${labelOfKey(config, key)}`);
      }
    }
  }
  return input;
}

/** 合并字段：ID 与 immutableKeys 不可修改，但原值回传放行 */
function mergeValues(entry, patch, config) {
  const current = valuesOf(entry, config);
  const values = { ...current };
  const immutable = new Set([config.idKey, ...(config.immutableKeys || [])]);
  for (const [key, raw] of Object.entries(patch || {})) {
    if (key === 'title') continue;
    const value = raw === undefined || raw === null ? '' : String(raw);
    if (immutable.has(key)) {
      if (value.trim() !== String(current[key] ?? '').trim()) {
        throw new Error(`${labelOfKey(config, key)} 不可修改`);
      }
      continue;
    }
    values[key] = value;
  }
  return values;
}

/** 渲染条目为行数组，始终渲染全部声明字段 */
function renderEntry(title, values, config) {
  const lines = [`## ${String(title).trim()}`, '', '| 字段 | 内容 |', '| --- | --- |'];
  for (const row of config.fixedRows || []) {
    const value = row.key ? values[row.key] : row.value;
    lines.push(`| ${markdownCell(row.label)} | ${markdownCell(value)} |`);
  }
  for (const field of config.fields || []) {
    lines.push(`| ${markdownCell(field.label)} | ${markdownCell(values[field.key])} |`);
  }
  return lines;
}

/** 用新块替换旧条目区间，并在块后补一个空行，避免相邻条目粘连 */
function spliceEntry(lines, entry, blockLines) {
  let end = entry.endIndex;
  while (end < lines.length && lines[end].trim() === '') end += 1;
  lines.splice(entry.line - 1, end - (entry.line - 1), ...blockLines, '');
}

function insertEntry(content, fields, config) {
  const input = normalizeFields(fields);
  const title = String(input.title ?? '').trim();
  if (!title) throw new Error('标题不能为空');
  validateFields(input, config, 'insert');

  let id = String(input[config.idKey] ?? '').trim();
  if (!id) {
    if (typeof config.nextId !== 'function') throw new Error(`${config.idLabel} 不能为空`);
    id = String(config.nextId(content) ?? '').trim();
    if (!id) throw new Error(`${config.idLabel} 不能为空`);
  }
  if (parseEntries(content, config).some((entry) => entry.id === id)) {
    throw new Error('条目 ID 已存在');
  }

  const values = { ...input, [config.idKey]: id };
  for (const row of config.fixedRows || []) {
    if (row.key && values[row.key] === undefined) values[row.key] = row.value || '';
  }
  const blockLines = renderEntry(title, values, config);
  const blockText = blockLines.join('\n');
  const base = String(content ?? '').replace(/\s+$/, '');
  const newContent = base ? `${base}\n\n${blockText}\n` : `${blockText}\n`;
  return { content: newContent, entry: { id, title, values } };
}

function updateEntry(content, entryId, patch, config) {
  const input = patch && typeof patch === 'object' ? patch : {};
  const hasFields = input.fields !== undefined;
  const hasTitle = input.title !== undefined;
  if (!hasFields && !hasTitle) throw new Error('必须提供 fields 或 title');

  const fields = normalizeFields(input.fields);
  validateFields(fields, config, 'update');

  const parsed = parseDocument(content);
  const entry = findEntryIn(parsed, entryId, config);
  const title = hasTitle ? String(input.title ?? '').trim() : entry.title;
  if (!title) throw new Error('标题不能为空');

  const values = mergeValues(entry, fields, config);
  const blockLines = renderEntry(title, values, config);
  const lines = parsed.lines.slice();
  spliceEntry(lines, entry, blockLines);

  let nextContent = lines.join('\n').replace(/\s+$/, '');
  if (nextContent) nextContent += '\n';

  const newEntry = parseEntries(nextContent, config).find((item) => item.id === entry.id);
  const newRange = newEntry
    ? { startLine: newEntry.line, endLine: newEntry.endLine }
    : { startLine: entry.line, endLine: entry.line + blockLines.length - 1 };

  return {
    content: nextContent,
    entry: {
      id: entry.id,
      title,
      line: newRange.startLine,
      endLine: newRange.endLine,
      hash: hashOf(blockLines.join('\n'))
    }
  };
}

function appendEntry(content, entryId, text, config, fieldKey) {
  const id = String(entryId ?? '').trim();
  if (!id) throw new Error('必须提供 entryId');
  const value = String(text ?? '');
  if (!value.trim()) throw new Error('追加内容不能为空');

  const key = fieldKey || ((config.fields || []).some((field) => field.key === 'content') ? 'content' : '');
  if (!key || !(config.fields || []).some((field) => field.key === key)) {
    throw new Error(`未知字段：${key}`);
  }

  const entry = findEntryIn(parseDocument(content), id, config);
  const current = valuesOf(entry, config)[key] || '';
  const next = current ? `${current}\n${value}` : value;
  const result = updateEntry(content, id, { fields: { [key]: next } }, config);
  result.appendedChars = value.length;
  return result;
}

function deleteEntry(content, entryId, config) {
  const id = String(entryId ?? '').trim();
  if (!id) throw new Error('必须提供 entryId');
  const parsed = parseDocument(content);
  const entry = findEntryIn(parsed, id, config);
  const lines = parsed.lines.slice();
  let end = entry.endIndex;
  while (end < lines.length && lines[end].trim() === '') end += 1;
  lines.splice(entry.line - 1, end - (entry.line - 1));

  let nextContent = lines.join('\n').replace(/\s+$/, '');
  if (nextContent) nextContent += '\n';
  return {
    content: nextContent,
    entry: { id: entry.id, title: entry.title },
    range: { startLine: entry.line, endLine: entry.endIndex }
  };
}

module.exports = {
  parseEntries,
  valuesOf,
  entryIdOf,
  addressableEntries,
  summarizeEntry,
  entrySummaries,
  entriesView,
  countEntries,
  findEntry,
  findEntryView,
  similarEntries,
  nextId,
  insertEntry,
  updateEntry,
  appendEntry,
  deleteEntry
};
