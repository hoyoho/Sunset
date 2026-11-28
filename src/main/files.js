'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { IGNORED_SEGMENTS } = require('./constants');
const { ensureInside, toRelativePosix, validateName } = require('./storage/paths');
const { stripNumericPrefix, compareZh } = require('./storage/names');
const { listVersions, findVersion } = require('./storage/versions');
const { atomicWriteFileSync } = require('./storage/atomic-write');
const { DeleteProtection } = require('./storage/delete-protection');
const { createError } = require('./errors');

/** 存储层门面：路径解析、名称匹配、文件读写与版本扫描 */
class Files {
  constructor({ root, db }) {
    this.root = path.resolve(root);
    this.db = db;
    this.deleteProtection = new DeleteProtection({ db, root: this.root });
  }

  listCategoryDirs() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((item) => item.isDirectory() && !IGNORED_SEGMENTS.has(item.name) && !item.name.startsWith('.'))
      .map((item) => ({ name: item.name, logical: stripNumericPrefix(item.name), absPath: path.join(this.root, item.name) }))
      .sort((a, b) => compareZh(a.name, b.name));
  }

  findCategory(category) {
    const requested = String(category ?? '').trim();
    if (!requested) throw createError('E_INVALID_ARGUMENT', 'category 不能为空');
    if (/[\\/]/.test(requested) || requested.includes('..')) {
      throw createError('E_INVALID_ARGUMENT', 'category 名称非法');
    }
    validateName(requested);
    const dirs = this.listCategoryDirs();
    const found = dirs.find((item) => item.name === requested || item.logical === requested);
    if (!found) throw createError('E_CATEGORY_NOT_FOUND', `分类不存在：${requested}`);
    return found;
  }

  listDocumentDirs(categoryPath) {
    let entries = [];
    try {
      entries = fs.readdirSync(categoryPath, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((item) => item.isDirectory() && !item.name.startsWith('.'))
      .map((item) => ({ name: item.name, logical: stripNumericPrefix(item.name), absPath: path.join(categoryPath, item.name) }))
      .sort((a, b) => compareZh(a.name, b.name));
  }

  findDocument(categoryPath, document) {
    const requested = String(document ?? '').trim();
    if (!requested) throw createError('E_INVALID_ARGUMENT', 'document 不能为空');
    if (/[\\/]/.test(requested) || requested.includes('..')) {
      throw createError('E_INVALID_ARGUMENT', 'document 名称非法');
    }
    validateName(requested);
    const docs = this.listDocumentDirs(categoryPath);
    const found = docs.find((item) => item.name === requested || item.logical === requested);
    if (!found) throw createError('E_DOCUMENT_NOT_FOUND', `文档不存在：${requested}`);
    return found;
  }

  versionsOf(docDir, options) {
    return listVersions(docDir, options);
  }

  pickVersion(versions, version) {
    const item = findVersion(versions, version);
    if (!item) {
      throw createError('E_VERSION_NOT_FOUND', `版本不存在：${version}`);
    }
    return item;
  }

  readText(targetPath) {
    ensureInside(this.root, targetPath);
    return fs.readFileSync(targetPath, 'utf8');
  }

  writeText(targetPath, content) {
    ensureInside(this.root, targetPath);
    atomicWriteFileSync(targetPath, content);
  }

  ensure(targetPath) {
    return ensureInside(this.root, targetPath);
  }

  relative(targetPath) {
    return toRelativePosix(this.root, targetPath);
  }
}

module.exports = { Files };
