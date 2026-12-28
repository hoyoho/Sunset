const { META_DIR_NAME } = require('./paths');

const RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
  'COM¹',
  'COM²',
  'COM³',
  'LPT¹',
  'LPT²',
  'LPT³',
]);

function isWindowsReservedName(value) {
  const name = String(value ?? '').trim();
  if (!name) return false;

  const base = name.split('.')[0].replace(/[ .]+$/, '').toUpperCase();
  return RESERVED_NAMES.has(base);
}

function normalizeName(value, options = {}) {
  const field = options.field || '名称';
  const metaMessage =
    options.metaMessage || `${field}不能使用应用元数据目录名`;
  let name = String(value ?? '').trim();

  if (!name) throw new Error(`缺少${field}`);
  if (
    /[\\/:*?"<>|\u0000-\u001f]/.test(name) ||
    name === '.' ||
    name === '..'
  ) {
    throw new Error(`${field}包含非法字符`);
  }

  if (options.stripMarkdown) {
    const extPattern = options.stripJsonl ? /\.(?:md|jsonl)$/i : /\.md$/i;
    name = name.replace(extPattern, '').trim();
  }

  if (!name) throw new Error(`缺少${field}`);
  if (
    /[\\/:*?"<>|\u0000-\u001f]/.test(name) ||
    name === '.' ||
    name === '..' ||
    /\.$/.test(name)
  ) {
    throw new Error(`${field}包含非法字符`);
  }
  if (isWindowsReservedName(name)) {
    throw new Error(`${field}使用了 Windows 保留名`);
  }
  if (/^_v\d+(?:\.\d+)*$/i.test(name)) {
    throw new Error(`${field}不能使用版本保留名（_v版本号）`);
  }
  if (name.replace(/[. ]+$/, '').toLowerCase() === META_DIR_NAME) {
    throw new Error(metaMessage);
  }
  if (name.startsWith('.')) {
    throw new Error(`${field}不能以 . 开头`);
  }

  return name;
}

module.exports = { isWindowsReservedName, normalizeName };
