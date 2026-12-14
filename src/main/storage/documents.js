const path = require('node:path');
const fs = require('node:fs/promises');
const database = require('../database');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
} = require('./paths');
const { deleteWithTrash } = require('./delete-protection');
const { writeFileAtomic } = require('./atomic');
const { scanFolder, nextVersion } = require('./versions');
const { getTypeForFolderPath } = require('../document-types');
const { normalizeName } = require('./names');

async function createMarkdown(rootDir, folderPath, baseName) {
  if (typeof baseName !== 'string') throw new Error('参数无效');

  const parent = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, parent);
  await assertRealPathWithinRoot(rootDir, parent);
  const base = normalizeName(baseName, {
    field: '文件名称',
    stripMarkdown: true,
  });

  const folder = path.join(parent, base);
  let folderCreated = false;
  try {
    await fs.mkdir(folder);
    folderCreated = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await assertRealPathWithinRoot(rootDir, folder);

  const type = getTypeForFolderPath(rootDir, folderPath);
  const fileName =
    type.versioned === false ? `${base}.md` : `${base}_v0.1.md`;
  const target = path.join(folder, fileName);

  try {
    await fs.writeFile(target, '', {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('同名文件已存在');
    throw error;
  }

  try {
    await database.setDocumentStatus(rootDir, folder, 'editable');
  } catch (error) {
    await fs.unlink(target).catch(() => {});
    if (folderCreated) {
      await fs.rmdir(folder).catch(() => {});
    }
    throw error;
  }

  return { fileName, filePath: target, folderPath: folder };
}

async function iterateFolder(rootDir, folderPath) {
  const folder = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, folder);
  await assertRealPathWithinRoot(rootDir, folder);
  const type = getTypeForFolderPath(rootDir, folder);
  if (!type.versioned) throw new Error('当前目录不支持版本迭代');

  const scan = await scanFolder(rootDir, folder);

  if (!scan.exists) throw new Error('文件夹不存在');
  if (scan.versions.length === 0) throw new Error('未找到可迭代的文档');

  const latest = scan.versions[0];
  const base = latest.base || path.basename(folder);
  const version = nextVersion(latest.version);
  const fileName = `${base}_v${version}.md`;
  const target = path.join(folder, fileName);

  let exists = false;
  try {
    await fs.access(target);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) throw new Error(`版本 v${version} 的文件已存在`);

  const content = (await fs.readFile(latest.filePath, 'utf8')).replace(
    /^\uFEFF/,
    ''
  );
  const next = content
    ? content.endsWith('\n')
      ? content
      : `${content}\n`
    : '';

  await writeFileAtomic(target, next);

  try {
    await database.setDocumentStatus(rootDir, folder, 'editable');
  } catch (error) {
    await fs.unlink(target).catch(() => {});
    throw error;
  }

  return {
    fileName,
    filePath: target,
    version,
    sourceVersion: latest.version,
  };
}

async function createDirectory(rootDir, folderPath, name) {
  const parent = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, parent);
  await assertRealPathWithinRoot(rootDir, parent);
  const base = normalizeName(name, { field: '目录名称' });

  const target = path.join(parent, base);
  try {
    await fs.mkdir(target, { recursive: false });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('同名目录已存在');
    throw error;
  }

  return { name: base, folderPath: target };
}

async function deleteDirectory(rootDir, folderPath) {
  const target = resolveWithinRoot(rootDir, folderPath);

  return deleteWithTrash(rootDir, target, {
    onCleanup: async () => {
      await database.removeDocumentState(rootDir, target);
      await database.removeComments(rootDir, target);
    },
  });
}

async function getDocumentState(rootDir, folderPath) {
  const folder = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, folder);
  await assertRealPathWithinRoot(rootDir, folder);
  const type = getTypeForFolderPath(rootDir, folder);
  if (type.versioned === false) {
    return { status: type.statuses?.initial || 'editable' };
  }
  const fallback = type.statuses?.initial || 'baseline';
  const stored = await database.getDocumentStatus(rootDir, folder);
  return { status: stored || fallback };
}

async function setDocumentState(rootDir, folderPath, status) {
  const folder = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, folder);
  await assertRealPathWithinRoot(rootDir, folder);
  const type = getTypeForFolderPath(rootDir, folder);
  if (type.versioned === false) {
    throw new Error('非版本化文档不支持状态流转');
  }
  const result = await database.setDocumentStatus(rootDir, folder, status);
  return { status: result.status };
}

module.exports = {
  createMarkdown,
  createDirectory,
  iterateFolder,
  deleteDirectory,
  getDocumentState,
  setDocumentState,
};
