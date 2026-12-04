'use strict';

const path = require('node:path');
const { META_DIR_NAME } = require('./paths');

const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
  'COM\u00b9', 'COM\u00b2', 'COM\u00b3',
  'LPT\u00b9', 'LPT\u00b2', 'LPT\u00b3'
]);

const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;

/** Windows 保留名判定：取首个点前部分、去掉尾随空格与点后转大写 */
function isWindowsReservedName(name) {
  const base = String(name ?? '')
    .split('.')[0]
    .replace(/[. ]+$/, '')
    .toUpperCase();
  return RESERVED_NAMES.has(base);
}

/** 统一名称校验：空名、非法字符、Windows 保留名与 .sunset 元数据目录 */
function normalizeName(name, options = {}) {
  const {
    field = '名称',
    metaMessage = `${field}不能使用应用元数据目录名`,
    stripMarkdown = false
  } = options;
  let text = String(name ?? '').trim();
  if (stripMarkdown) {
    text = path.basename(text);
    if (text.toLowerCase().endsWith('.md')) text = text.slice(0, -3);
  }
  if (!text) throw new Error(`缺少${field}`);
  if (ILLEGAL_NAME_CHARS.test(text) || text === '.' || text === '..') {
    throw new Error(`${field}包含非法字符`);
  }
  if (isWindowsReservedName(text)) {
    throw new Error(`${field}使用了 Windows 保留名`);
  }
  if (text.toLowerCase() === META_DIR_NAME.toLowerCase()) {
    throw new Error(metaMessage);
  }
  return text;
}

module.exports = { isWindowsReservedName, normalizeName };
