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
const { scanFolder, nextVersion, isVersionDirName } = require('./versions');
const { ASSET_TYPES, MAX_ASSET_BYTES } = require('./assets');
const { getTypeForFolderPath } = require('../document-types');
const { normalizeName } = require('./names');

async function createMarkdown(rootDir, folderPath, baseName) {
  if (typeof baseName !== 'string') throw new Error('参数无效');

  const parent = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, parent);
  await assertRealPathWithinRoot(rootDir, parent);
  const type = getTypeForFolderPath(rootDir, folderPath);
  const base = normalizeName(baseName, {
    field: '文件名称',
    stripMarkdown: true,
    stripJsonl: type.id === 'session-archive',
  });

  const folder = path.join(parent, base);
  const existing = await scanFolder(rootDir, folder);
  if (existing.versions.length > 0) {
    throw new Error('同名文件已存在');
  }

  let folderCreated = false;
  try {
    await fs.mkdir(folder);
    folderCreated = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await assertRealPathWithinRoot(rootDir, folder);

  const isVersioned = type.versioned !== false;
  const fileName = isVersioned
    ? `${base}_v0.1.md`
    : type.id === 'session-archive'
      ? `${base}.jsonl`
      : `${base}.md`;
  const targetDir = isVersioned ? path.join(folder, '_v0.1') : folder;
  let versionDirCreated = false;
  if (isVersioned) {
    try {
      await fs.mkdir(targetDir);
      versionDirCreated = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await assertRealPathWithinRoot(rootDir, targetDir);
  }
  const target = path.join(targetDir, fileName);

  let fileCreated = false;
  try {
    try {
      await fs.writeFile(target, '', {
        encoding: 'utf8',
        flag: 'wx',
      });
      fileCreated = true;
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('同名文件已存在');
      throw error;
    }

    await database.setDocumentStatus(rootDir, folder, 'editable');
  } catch (error) {
    if (fileCreated) {
      await fs.unlink(target).catch(() => {});
    }
    if (versionDirCreated) {
      await fs.rmdir(targetDir).catch(() => {});
    }
    if (folderCreated) {
      await fs.rmdir(folder).catch(() => {});
    }
    throw error;
  }

  return { fileName, filePath: target, folderPath: folder };
}

async function ensureDirTracked(dirPath, rootStop, createdDirs) {
  const missing = [];
  let cur = path.resolve(dirPath);
  const stop = path.resolve(rootStop);
  while (cur && cur !== stop && cur !== path.dirname(cur)) {
    try {
      await fs.access(cur);
      break;
    } catch {
      missing.push(cur);
      cur = path.dirname(cur);
    }
  }
  if (missing.length > 0) {
    await fs.mkdir(dirPath, { recursive: true });
    for (let i = missing.length - 1; i >= 0; i -= 1) {
      createdDirs.push(missing[i]);
    }
  }
}

async function copyAssetsBetweenDirs(
  rootDir,
  destRootDir,
  sourceDir,
  destDir,
  copiedFiles = [],
  createdDirs = []
) {
  let entries;
  try {
    entries = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    if (entry.isDirectory() && isVersionDirName(entry.name)) continue;

    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(destDir, entry.name);

    if (entry.isDirectory()) {
      await copyAssetsBetweenDirs(
        rootDir,
        destRootDir,
        srcPath,
        dstPath,
        copiedFiles,
        createdDirs
      );
      continue;
    }

    if (!entry.isFile() || /\.(?:md|jsonl)$/i.test(entry.name)) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ASSET_TYPES[ext]) continue;

    let stat;
    try {
      stat = await fs.stat(srcPath);
    } catch {
      continue;
    }
    if (stat.size <= 0 || stat.size > MAX_ASSET_BYTES) continue;

    await ensureDirTracked(destDir, destRootDir, createdDirs);
    await assertRealPathWithinRoot(rootDir, dstPath);
    await assertRealPathWithinRoot(destRootDir, dstPath);
    try {
      const dstStat = await fs.lstat(dstPath);
      if (dstStat.isSymbolicLink()) {
        throw new Error('目标附件路径不能为符号链接');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.copyFile(srcPath, dstPath);
    copiedFiles.push(dstPath);
  }
}

async function iterateFolder(rootDir, folderPath) {
  let folder = resolveWithinRoot(rootDir, folderPath);
  if (isVersionDirName(path.basename(folder))) {
    folder = path.dirname(folder);
  }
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
  const versionDir = path.join(folder, `_v${version}`);
  let versionDirCreated = false;
  try {
    await fs.mkdir(versionDir);
    versionDirCreated = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await assertRealPathWithinRoot(rootDir, versionDir);
  const target = path.join(versionDir, fileName);

  const copiedFiles = [];
  const createdDirs = [];
  let fileWritten = false;
  try {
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
    fileWritten = true;

    const sourceDir = path.dirname(latest.filePath);
    await copyAssetsBetweenDirs(
      rootDir,
      versionDir,
      sourceDir,
      versionDir,
      copiedFiles,
      createdDirs
    );
    await database.setDocumentStatus(rootDir, folder, 'editable');
  } catch (error) {
    if (versionDirCreated) {
      await fs.rm(versionDir, { recursive: true, force: true }).catch(() => {});
    } else {
      if (fileWritten) {
        await fs.unlink(target).catch(() => {});
      }
      for (const copied of copiedFiles) {
        await fs.unlink(copied).catch(() => {});
      }
      for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
        await fs.rmdir(createdDirs[i]).catch(() => {});
      }
    }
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
