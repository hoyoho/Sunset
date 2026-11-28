'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createError } = require('../errors');

const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const RESERVED_BASE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  'com\u00b9', 'com\u00b2', 'com\u00b3',
  'lpt\u00b9', 'lpt\u00b2', 'lpt\u00b3'
]);

function stripMarkdownExtension(name) {
  const text = String(name ?? '').trim();
  return text.toLowerCase().endsWith('.md') ? text.slice(0, -3) : text;
}

/** 校验名称，返回去掉 .md 后的安全名称 */
function validateName(name, options = {}) {
  const { stripExtension = false } = options;
  let text = String(name ?? '').trim();
  if (stripExtension) text = stripMarkdownExtension(text);
  if (!text) throw createError('E_INVALID_NAME', '名称不能为空');
  if (text === '.' || text === '..') throw createError('E_INVALID_NAME', '名称不能是 . 或 ..');
  if (ILLEGAL_NAME_CHARS.test(text)) throw createError('E_INVALID_NAME', '名称包含非法字符');
  if (text.toLowerCase() === '.sunset') throw createError('E_INVALID_NAME', '名称不能为 .sunset');
  const base = text.split('.')[0].toLowerCase();
  if (RESERVED_BASE_NAMES.has(base)) throw createError('E_INVALID_NAME', `名称为 Windows 保留名：${text}`);
  if (text.endsWith('.') || text.endsWith(' ')) throw createError('E_INVALID_NAME', '名称不能以点或空格结尾');
  return text;
}

function safeRealpath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

function isInsidePath(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertNoForbiddenSegment(relativePath) {
  const segments = String(relativePath).split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (segment.toLowerCase() === '.sunset') {
      throw createError('E_FORBIDDEN_PATH', '禁止访问 .sunset 目录');
    }
  }
}

/**
 * 校验目标路径位于 root 内；对已存在路径做 realpath 校验，
 * 对不存在的目标逐级向上 realpath，防止符号链接逃逸。
 */
function ensureInside(root, target) {
  const rootAbs = path.resolve(root);
  const targetAbs = path.resolve(target);
  if (!isInsidePath(rootAbs, targetAbs)) {
    throw createError('E_PATH_ESCAPE', '路径超出工程目录范围');
  }
  const relative = path.relative(rootAbs, targetAbs);
  assertNoForbiddenSegment(relative);

  const realRoot = safeRealpath(rootAbs) || rootAbs;
  let probe = targetAbs;
  const missing = [];
  while (probe !== rootAbs && path.dirname(probe) !== probe) {
    if (fs.existsSync(probe)) break;
    missing.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  if (!fs.existsSync(probe)) {
    throw createError('E_PATH_ESCAPE', '路径不存在于工程目录内');
  }
  const realProbe = safeRealpath(probe);
  const resolved = realProbe ? path.resolve(realProbe, ...missing) : path.resolve(probe, ...missing);
  if (!isInsidePath(realRoot, resolved)) {
    throw createError('E_PATH_ESCAPE', '路径通过符号链接逃逸出工程目录');
  }
  return targetAbs;
}

function resolveInRoot(root, relativePath) {
  const rootAbs = path.resolve(root);
  assertNoForbiddenSegment(relativePath);
  const target = path.resolve(rootAbs, String(relativePath));
  return ensureInside(rootAbs, target);
}

function toRelativePosix(root, target) {
  return path.relative(path.resolve(root), path.resolve(target)).split(path.sep).join('/');
}

function ensureDir(target) {
  fs.mkdirSync(target, { recursive: true });
  return target;
}

module.exports = {
  validateName,
  stripMarkdownExtension,
  ensureInside,
  isInsidePath,
  assertNoForbiddenSegment,
  resolveInRoot,
  toRelativePosix,
  safeRealpath,
  ensureDir
};
