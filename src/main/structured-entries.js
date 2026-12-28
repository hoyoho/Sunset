const crypto = require('node:crypto');
const {
  isTableLine,
  markdownCell,
  splitCells,
} = require('./markdown-utils');
const {
  normalizeComparableTitle,
  stringBigrams,
  diceCoefficient,
} = require('./text-similarity');

const HEADING_PATTERN = /^##\s+(.+?)\s*$/;
const TOP_HEADING_PATTERN = /^#\s+\S/;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
// 标题相似度阈值：低于它不提示，避免每次插入都冒出无关条目。
// 0.6 能过滤掉「记忆A / 记忆B」这类只差一个字的短标题。
const SIMILAR_TITLE_THRESHOLD = 0.6;

function trimBlankEdges(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

function finalizeEntry(entry) {
  entry.extraLines = trimBlankEdges(entry.extraLines);
  delete entry.inFieldTable;
  delete entry.seenTableRow;
}

function parseEntryList(lines) {
  const entries = [];
  let current = null;
  let fence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.len
      ) {
        fence = null;
      }
      if (current) {
        current.inFieldTable = false;
        current.extraLines.push(line);
      }
      continue;
    }

    const openMatch = FENCE_OPEN_PATTERN.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = line.slice(openMatch[0].length);
      if (!(marker[0] === '`' && info.includes('`'))) {
        fence = { char: marker[0], len: marker.length };
        if (current) {
          current.inFieldTable = false;
          current.extraLines.push(line);
        }
        continue;
      }
    }

    if (TOP_HEADING_PATTERN.test(line)) {
      if (current) {
        current.endIndex = index;
        finalizeEntry(current);
        entries.push(current);
        current = null;
      }
      continue;
    }

    const match = HEADING_PATTERN.exec(line);
    if (match) {
      if (current) {
        current.endIndex = index;
        finalizeEntry(current);
        entries.push(current);
      }
      current = {
        title: match[1].trim(),
        line: index + 1,
        startIndex: index,
        endIndex: lines.length,
        fields: [],
        fieldMap: {},
        extraLines: [],
        inFieldTable: true,
        seenTableRow: false,
      };
      continue;
    }

    if (!current) continue;

    if (current.inFieldTable) {
      if (isTableLine(line)) {
        current.seenTableRow = true;
        const cells = splitCells(line);
        if (cells.length < 2) continue;

        const label = cells[0].trim();
        if (!label || label === '字段' || /^:?-{1,}:?$/.test(label)) continue;

        current.fields.push({ label, value: cells[1].trim() });
        current.fieldMap[label] = cells[1].trim();
        continue;
      }
      if (!line.trim()) {
        if (current.seenTableRow) {
          current.inFieldTable = false;
          current.extraLines.push(line);
        }
        continue;
      }
      current.inFieldTable = false;
    }

    current.extraLines.push(line);
  }

  if (current) {
    current.endIndex = lines.length;
    finalizeEntry(current);
    entries.push(current);
  }

  return entries;
}

function parseEntries(content) {
  return parseEntryList(String(content ?? '').replace(/\r\n?/g, '\n').split('\n'));
}

// 表格单元格用 <br> 表示换行，读出来还原成真实换行，方便 GUI 和 agent。
function cellText(value) {
  return String(value ?? '').replace(/<br\s*\/?>/gi, '\n');
}

function valuesOf(entry, config) {
  const values = {};
  for (const field of config.fields) {
    values[field.key] = cellText(entry.fieldMap[field.label]);
  }
  for (const row of config.fixedRows || []) {
    if (row.key) values[row.key] = cellText(entry.fieldMap[row.label]);
  }
  return values;
}

function unknownFieldsOf(entry, config) {
  const known = new Set([
    ...config.fields.map((field) => field.label),
    ...(config.fixedRows || []).map((row) => row.label),
  ]);
  return entry.fields.filter((field) => !known.has(field.label));
}

function entryIdOf(entry, config) {
  return String(entry.fieldMap[config.idLabel] ?? '').trim();
}

function parseDocument(content) {
  const lines = String(content ?? '').replace(/\r\n?/g, '\n').split('\n');
  return { lines, entries: parseEntryList(lines) };
}

function findRawEntryOrNull(entries, entryId, config) {
  const id = String(entryId ?? '').trim();
  const matches = entries.filter((item) => entryIdOf(item, config) === id);
  if (matches.length > 1) {
    const err = new Error(
      `检测到重复的条目 ID：${id}（共 ${matches.length} 处），请先人工去重后再修改或删除`
    );
    err.code = 'DUPLICATE_ENTRY_ID';
    throw err;
  }
  return matches[0] || null;
}

function findRawEntry(entries, entryId, config) {
  const entry = findRawEntryOrNull(entries, entryId, config);
  if (!entry) throw new Error(`条目不存在：${entryId}`);
  return entry;
}

function entryBlock(lines, entry) {
  return lines.slice(entry.startIndex, entry.endIndex).join('\n');
}

function hashOf(text) {
  return crypto
    .createHash('sha1')
    // 去掉尾部空行：纯格式调整不应改变 hash，避免 expectHash 误报冲突。
    .update(String(text ?? '').trimEnd())
    .digest('hex')
    .slice(0, 8);
}

function tagsOf(values) {
  return String(values.tags ?? '')
    .split(/[,，]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

// 列表用的骨架：只保留定位和判断所需的字段，不含正文。
function summarizeEntry(
  entry,
  config,
  block,
  values = valuesOf(entry, config)
) {
  const summary = {
    id: entryIdOf(entry, config),
    title: entry.title,
    line: entry.line,
    endLine: entry.endIndex,
    // 粗略体积，供调用方在读详情前判断值不值得读。
    chars: Object.values(values).reduce(
      (total, value) => total + String(value ?? '').length,
      0
    ),
    hash: hashOf(block),
  };

  // valuesOf 只会产出配置里声明过的字段，按 key 是否存在判断即可。
  if ('type' in values) summary.type = values.type ?? '';
  if ('tags' in values) summary.tags = tagsOf(values);
  if ('scope' in values && values.scope) summary.scope = values.scope;
  if ('status' in values && values.status) summary.status = values.status;
  if ('pinned' in values && values.pinned) summary.pinned = values.pinned;

  return summary;
}

function entryView(entry, lines, config) {
  const values = valuesOf(entry, config);
  const fields = { ...values };
  // ID 已经是 entry.id，字段里不再重复。
  if (config.idKey) delete fields[config.idKey];

  return {
    ...summarizeEntry(entry, config, entryBlock(lines, entry), values),
    fields,
  };
}

// 没有 ID 的块（分节标题、手写说明）不可寻址，不进入条目列表。
function addressableEntries(entries, config) {
  return entries.filter((entry) => entryIdOf(entry, config) !== '');
}

function entrySummaries(content, config) {
  const { lines, entries } = parseDocument(content);
  return addressableEntries(entries, config).map((entry) =>
    summarizeEntry(entry, config, entryBlock(lines, entry))
  );
}

function entryLocations(content, config) {
  const locations = parseEntries(content).map((entry) => ({
    id: entryIdOf(entry, config),
    line: entry.line,
    endLine: entry.endIndex,
  }));
  const seen = new Set();
  const ambiguous = new Set();
  for (const { id } of locations) {
    if (seen.has(id)) ambiguous.add(id);
    seen.add(id);
  }
  return locations.filter(({ id }) => id && !ambiguous.has(id));
}

// 详情：骨架 + 完整字段。
function entriesView(content, config) {
  const { lines, entries } = parseDocument(content);
  return addressableEntries(entries, config).map((entry) =>
    entryView(entry, lines, config)
  );
}

function countEntries(content, config) {
  return addressableEntries(parseEntries(content), config).length;
}

function findEntry(content, entryId, config) {
  const { lines, entries } = parseDocument(content);
  const entry = findRawEntryOrNull(entries, entryId, config);
  return entry ? summarizeEntry(entry, config, entryBlock(lines, entry)) : null;
}

function findEntryView(content, entryId, config) {
  const { lines, entries } = parseDocument(content);
  const entry = findRawEntryOrNull(entries, entryId, config);
  return entry ? entryView(entry, lines, config) : null;
}

function sanitizeHeadingTitle(title) {
  return String(title ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function renderEntry(entry, config) {
  const lines = [
    `## ${sanitizeHeadingTitle(entry.title)}`,
    '',
    '| 字段 | 内容 |',
    '| --- | --- |',
  ];

  for (const row of config.fixedRows || []) {
    const value = row.key ? entry.values[row.key] : row.value;
    lines.push(
      `| ${markdownCell(row.label)} | ${markdownCell(value)} |`
    );
  }

  for (const field of config.fields) {
    lines.push(
      `| ${markdownCell(field.label)} | ${markdownCell(
        entry.values[field.key]
      )} |`
    );
  }

  for (const field of entry.unknownFields || []) {
    lines.push(
      `| ${markdownCell(field.label)} | ${markdownCell(field.value)} |`
    );
  }

  if (Array.isArray(entry.extraLines) && entry.extraLines.length > 0) {
    lines.push('', ...entry.extraLines);
  }

  return lines;
}

function nextId(content, prefix) {
  const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}-(\\d+)\\b`, 'g');
  let max = 0;
  for (const match of String(content ?? '').matchAll(pattern)) {
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > max) max = num;
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

function validateFields(values, config, mode) {
  for (const key of config.required || []) {
    if (!String(values[key] ?? '').trim()) {
      const field = config.fields.find((item) => item.key === key);
      throw new Error(`字段不能为空：${field?.label || key}`);
    }
  }

  if (mode === 'insert') {
    const allowed = new Set([
      'title',
      ...config.fields.map((field) => field.key),
      ...(config.fixedRows || [])
        .filter((row) => row.key)
        .map((row) => row.key),
    ]);
    for (const key of Object.keys(values)) {
      if (!allowed.has(key)) throw new Error(`未知字段：${key}`);
    }
  }
}

function mergeValues(entry, patch, config) {
  const values = valuesOf(entry, config);
  const allowed = new Set([
    ...config.fields.map((field) => field.key),
    ...(config.fixedRows || [])
      .filter((row) => row.key)
      .map((row) => row.key),
  ]);
  // 条目 ID 永远是主键，不允许改；immutableKeys 用于其他只读字段。
  const immutable = new Set(config.immutableKeys || []);
  if (config.idKey) immutable.add(config.idKey);

  for (const [key, value] of Object.entries(patch || {})) {
    if (key === 'title') continue;
    if (!allowed.has(key)) throw new Error(`未知字段：${key}`);
    if (immutable.has(key)) {
      // 允许原样回传（GUI 表单会带全字段），真正改动才拒绝。
      if (String(value ?? '').trim() === String(values[key] ?? '').trim()) {
        continue;
      }
      throw new Error(`字段不可修改：${key}`);
    }
    values[key] = value;
  }

  return values;
}

function spliceEntry(lines, entry, blockLines) {
  lines.splice(
    entry.startIndex,
    entry.endIndex - entry.startIndex,
    ...blockLines,
    ''
  );
}

function updateEntry(content, entryId, patch, config) {
  const { lines, entries } = parseDocument(content);
  const entry = findRawEntry(entries, entryId, config);

  const beforeValues = valuesOf(entry, config);
  const beforeTitle = sanitizeHeadingTitle(entry.title);

  const values = mergeValues(entry, patch, config);
  const title =
    patch && typeof patch.title === 'string' && patch.title.trim()
      ? sanitizeHeadingTitle(patch.title)
      : beforeTitle;
  if (config.fields.some((field) => field.key === 'title')) {
    values.title = title;
  }
  validateFields(values, config, 'update');

  const changed = [];
  if (title !== beforeTitle) {
    changed.push('title');
  }
  for (const key of Object.keys(patch || {})) {
    if (key === 'title') continue;
    if (markdownCell(beforeValues[key]) !== markdownCell(values[key])) {
      changed.push(key);
    }
  }

  const block = renderEntry(
    {
      title,
      values,
      unknownFields: unknownFieldsOf(entry, config),
      extraLines: entry.extraLines,
    },
    config
  );
  spliceEntry(lines, entry, block);

  const nextContent = `${lines.join('\n').replace(/\s+$/, '')}\n`;
  const id = entryIdOf(entry, config);
  const updated = parseDocument(nextContent).entries.find(
    (item) => entryIdOf(item, config) === id
  );

  return {
    content: nextContent,
    entry: {
      id: entryIdOf(entry, config),
      title,
      values,
    },
    changed,
    oldRange: { startLine: entry.line, endLine: entry.endIndex },
    newRange: updated
      ? { startLine: updated.line, endLine: updated.endIndex }
      : { startLine: entry.line, endLine: entry.endIndex },
  };
}

function insertEntry(content, fields, config) {
  const values = { ...(fields || {}) };
  if (config.idKey) {
    const rawIdVal =
      values[config.idKey] !== undefined && values[config.idKey] !== null
        ? String(values[config.idKey])
        : '';
    if (/[\r\n]/.test(rawIdVal)) {
      throw new Error('条目 ID 不能包含换行符');
    }
    const trimmedId = rawIdVal.trim();
    if (trimmedId) {
      values[config.idKey] = trimmedId;
    } else if (config.nextId) {
      values[config.idKey] = config.nextId(content);
    } else {
      values[config.idKey] = '';
    }
  }
  validateFields(values, config, 'insert');

  const title =
    typeof values.title === 'string' ? sanitizeHeadingTitle(values.title) : '';

  if (!title) throw new Error('标题不能为空');

  const id = config.idKey
    ? String(values[config.idKey] ?? '').trim()
    : '';
  if (
    id &&
    parseEntries(content).some(
      (entry) => entryIdOf(entry, config) === id
    )
  ) {
    throw new Error(`条目 ID 已存在：${id}`);
  }

  const block = renderEntry(
    {
      title,
      values,
      unknownFields: [],
    },
    config
  );

  const base = String(content ?? '').replace(/\s+$/, '');
  const next = base ? `${base}\n\n${block.join('\n')}\n` : `${block.join('\n')}\n`;

  return {
    content: next,
    entry: {
      id: String(values[config.idKey] ?? ''),
      title,
      values,
    },
  };
}

function appendEntry(content, entryId, text, config, fieldKey = 'content') {
  const field = config.fields.find((item) => item.key === fieldKey);
  if (!field) throw new Error(`当前文件类型不支持追加字段：${fieldKey}`);

  const { entries } = parseDocument(content);
  const entry = findRawEntry(entries, entryId, config);

  const addition = String(text ?? '');
  if (!addition.trim()) throw new Error('追加内容不能为空');

  const current = valuesOf(entry, config)[fieldKey] ?? '';
  const next = current ? `${current}\n${addition}` : addition;

  return updateEntry(content, entryId, { [fieldKey]: next }, config);
}

// 普通结构化条目只比较标题，项目记忆的标题和正文由 memory-engine 统一匹配。
function similarEntries(content, title, config, limit = 3, options = {}) {
  const target = normalizeComparableTitle(title);
  if (!target) return [];

  const targetGrams = stringBigrams(target);
  const excludeSet = new Set(
    (Array.isArray(options.excludeIds) ? options.excludeIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
  );

  return addressableEntries(parseEntries(content), config)
    .filter((entry) => !excludeSet.has(entryIdOf(entry, config)))
    .map((entry) => {
      const candidate = normalizeComparableTitle(entry.title);
      return {
        id: entryIdOf(entry, config),
        title: entry.title,
        score: candidate === target ? 1 : diceCoefficient(targetGrams, stringBigrams(candidate)),
      };
    })
    .filter((item) => item.score >= SIMILAR_TITLE_THRESHOLD)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((item) => ({ ...item, score: Number(item.score.toFixed(2)) }));
}

function deleteEntry(content, entryId, config) {
  const { lines, entries } = parseDocument(content);
  const entry = findRawEntry(entries, entryId, config);

  const range = {
    startLine: entry.line,
    endLine: entry.endIndex,
  };

  lines.splice(entry.startIndex, entry.endIndex - entry.startIndex);

  const remaining = lines.join('\n').replace(/\s+$/, '');

  return {
    content: remaining ? `${remaining}\n` : '',
    entry: {
      id: entryIdOf(entry, config),
      title: entry.title,
    },
    range,
  };
}

module.exports = {
  parseEntries,
  valuesOf,
  entryIdOf,
  entriesView,
  entrySummaries,
  entryLocations,
  countEntries,
  findEntry,
  findEntryView,
  updateEntry,
  appendEntry,
  insertEntry,
  deleteEntry,
  similarEntries,
  nextId,
};
