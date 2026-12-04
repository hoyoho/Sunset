const fs = require('node:fs/promises');
const path = require('node:path');
const { getTypeForFolderPath } = require('../document-types');
const { normalizeName } = require('./names');
const { assertRealPathWithinRoot, resolveWithinRoot } = require('./paths');
const { scanFolder, nextVersion } = require('./versions');
const database = require('../database');
const { deleteWithTrash } = require('./delete-protection');

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function statOrNull(target) {
  try {
    return await fs.stat(target);
  } catch {
    return null;
  }
}

/** 取得文档目录当前的最新版本文件；传入文件路径时直接返回该文件 */
async function latestFile(rootDir, targetPath) {
  const stat = await statOrNull(targetPath);
  if (stat && stat.isFile()) return targetPath;
  const scan = await scanFolder(rootDir, targetPath);
  return scan.versions[0] || null;
}

/**
 * 新建文档：校验名称后创建同名子目录，按类型写入
 * `${base}.md` 或 `${base}_v0.1.md`，并初始化状态为编辑中。
 */
async function createMarkdown(rootDir, folderPath, name) {
  const root = path.resolve(String(rootDir));
  const parent = resolveWithinRoot(root, folderPath);
  const base = normalizeName(name, { stripMarkdown: true });
  await assertRealPathWithinRoot(root, parent);

  const type = getTypeForFolderPath(root, parent);
  const targetDir = resolveWithinRoot(root, path.join(parent, base));
  const fileName = type.versioned ? `${base}_v0.1.md` : `${base}.md`;
  const filePath = path.join(targetDir, fileName);

  try {
    await fs.mkdir(targetDir);
    await fs.writeFile(filePath, '', { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('同名文件已存在');
    throw error;
  }

  await assertRealPathWithinRoot(root, filePath);
  await database.setDocumentStatus(root, filePath, 'editable');
  return {
    name: base,
    folderPath: targetDir,
    fileName,
    filePath,
    version: '0.1'
  };
}

/** 新建目录：只允许在当前分类/文档目录下建一级子目录 */
async function createDirectory(rootDir, folderPath, name) {
  const root = path.resolve(String(rootDir));
  const parent = resolveWithinRoot(root, folderPath);
  const directoryName = normalizeName(name);
  await assertRealPathWithinRoot(root, parent);

  const targetDir = resolveWithinRoot(root, path.join(parent, directoryName));
  try {
    await fs.mkdir(targetDir);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('同名目录已存在');
    throw error;
  }
  return { name: directoryName, folderPath: targetDir };
}

/**
 * 迭代版本：仅版本化类型可用；复制最新版本内容，
 * 剥 BOM、补齐结尾换行后以独占方式写入新版本文件。
 */
async function iterateFolder(rootDir, folderPath) {
  const root = path.resolve(String(rootDir));
  const folder = resolveWithinRoot(root, folderPath);
  const type = getTypeForFolderPath(root, folder);
  if (!type.versioned) throw new Error('当前文档类型不支持迭代');

  const scan = await scanFolder(root, folder);
  const max = scan.versions[0];
  if (!max) throw new Error('文档没有可用的 Markdown 文件');

  const version = nextVersion(max.version);
  const fileName = `${max.base}_v${version}.md`;
  const filePath = path.join(folder, fileName);
  if (await pathExists(filePath)) throw new Error('版本文件已存在');

  const raw = await fs.readFile(max.filePath);
  let content = raw.toString('utf8').replace(/^\uFEFF/, '');
  if (!content.endsWith('\n')) content += '\n';
  await fs.writeFile(filePath, content, { flag: 'wx' });
  await assertRealPathWithinRoot(root, filePath);
  await database.setDocumentStatus(root, filePath, 'editable');

  return {
    fileName,
    filePath,
    version,
    sourceVersion: max.version
  };
}

/**
 * 删除目录（或文档目录）：委托带回收站的删除，
 * 并清理该路径下的文档状态与评论。
 */
async function deleteDirectory(rootDir, folderPath, options = {}) {
  const root = path.resolve(String(rootDir));
  const folder = resolveWithinRoot(root, folderPath);
  return deleteWithTrash(root, folder, {
    ...options,
    onCleanup: async () => {
      await database.removeDocumentState(root, folder);
      await database.removeComments(root, folder);
      if (typeof options.onCleanup === 'function') await options.onCleanup();
    }
  });
}

/** 读取文档状态：非版本化类型固定返回初始状态 */
async function getDocumentState(rootDir, folderPath) {
  const root = path.resolve(String(rootDir));
  const folder = resolveWithinRoot(root, folderPath);
  const type = getTypeForFolderPath(root, folder);
  const initial = type.statuses?.initial || 'editable';
  if (!type.versioned) return initial;

  const max = await latestFile(root, folder);
  if (!max) return null;
  const status = await database.getDocumentStatus(root, typeof max === 'string' ? max : max.filePath);
  return status || initial;
}

/** 切换文档状态：非版本化类型拒绝流转 */
async function setDocumentState(rootDir, folderPath, status) {
  const root = path.resolve(String(rootDir));
  const folder = resolveWithinRoot(root, folderPath);
  const type = getTypeForFolderPath(root, folder);
  if (!type.versioned) throw new Error('当前文档类型不支持切换状态');

  const value = String(status ?? '');
  const allowed = type.statuses?.allowed || [];
  if (!allowed.includes(value)) throw new Error(`无效状态：${value}`);

  const max = await latestFile(root, folder);
  if (!max) throw new Error('文档没有可用的 Markdown 文件');
  await database.setDocumentStatus(root, typeof max === 'string' ? max : max.filePath, value);
  return { status: value };
}

module.exports = {
  createMarkdown,
  createDirectory,
  iterateFolder,
  deleteDirectory,
  getDocumentState,
  setDocumentState
};
