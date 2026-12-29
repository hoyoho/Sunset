const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const database = require('../database');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
  samePath,
} = require('./paths');
const { deleteWithTrash } = require('./delete-protection');
const { writeFileAtomic, renameWithRetry } = require('./atomic');
const { assertNotTimedOut } = require('./write-queue');
const { scanFolder, nextVersion, isVersionDirName, hasDocumentLeafContent } = require('./versions');
const { ASSET_TYPES, MAX_ASSET_BYTES } = require('./assets');
const { getTypeForFolderPath } = require('../document-types');
const { normalizeName } = require('./names');

async function assertNotDocumentLeafParent(rootDir, parent) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(parent));
  const depth = rel ? rel.split(path.sep).filter(Boolean).length : 0;
  if (depth < 2) return;
  let entries;
  try {
    entries = await fs.readdir(parent, { withFileTypes: true });
  } catch {
    return;
  }
  const type = getTypeForFolderPath(rootDir, parent);
  if (type.versioned === false) {
    const folderName = path.basename(parent).toLowerCase();
    const expectedExt =
      type.id === 'session-archive' && folderName !== 'checkpoint'
        ? '.jsonl'
        : '.md';
    const hasSameNameDoc = entries.some(
      (entry) =>
        entry.isFile() &&
        entry.name.toLowerCase() === `${folderName}${expectedExt}`
    );
    if (hasSameNameDoc) {
      throw new Error('当前目录已是文档目录，不能在其下新建子文档或子目录');
    }
    return;
  }
  if (await hasDocumentLeafContent(rootDir, parent, entries)) {
    throw new Error('当前目录已是文档目录，不能在其下新建子文档或子目录');
  }
}

async function createMarkdown(rootDir, folderPath, baseName) {
  if (typeof baseName !== 'string') throw new Error('参数无效');

  const parent = resolveWithinRoot(rootDir, folderPath);
  if (samePath(parent, rootDir)) {
    throw new Error('不能直接在工程根目录创建文档，请选择具体分类目录');
  }
  assertNotMetaPath(rootDir, parent);
  await assertRealPathWithinRoot(rootDir, parent);
  await assertNotDocumentLeafParent(rootDir, parent);
  const type = getTypeForFolderPath(rootDir, parent);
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
    await assertRealPathWithinRoot(rootDir, folder);
    const existingEntries = await fs.readdir(folder);
    if (existingEntries.length > 0) {
      throw new Error('同名目录已存在且非空，请换一个文档名称');
    }
  }
  await assertRealPathWithinRoot(rootDir, folder);

  const isVersioned = type.versioned !== false;
  const fileName = isVersioned
    ? `${base}_v0.1.md`
    : type.id === 'session-archive' && base.toLowerCase() !== 'checkpoint'
      ? `${base}.jsonl`
      : `${base}.md`;
  const targetDir = isVersioned ? path.join(folder, '_v0.1') : folder;
  const target = path.join(targetDir, fileName);

  let versionDirCreated = false;
  let fileCreated = false;
  try {
    if (isVersioned) {
      assertNotTimedOut();
      try {
        await fs.mkdir(targetDir);
        versionDirCreated = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      await assertRealPathWithinRoot(rootDir, targetDir);
    }

    assertNotTimedOut();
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

    assertNotTimedOut();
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
    assertNotTimedOut();
    await fs.copyFile(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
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
  assertNotTimedOut();

  // 先检查目标版本目录是否已存在且非空，避免无谓拷贝
  let existingEmptyVersionDir = false;
  try {
    await assertRealPathWithinRoot(rootDir, versionDir);
    const existingInVer = await fs.readdir(versionDir);
    if (existingInVer.length > 0) {
      throw new Error(`版本目录 _v${version} 已存在且非空`);
    }
    existingEmptyVersionDir = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // 在唯一临时暂存目录完成正文与附件拷贝，超时回滚只清理自有暂存目录，绝不误删重试新建的 _vX.Y
  const stagingDir = path.join(
    folder,
    `.tmp-iter-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  const stagedFile = path.join(stagingDir, fileName);
  const target = path.join(versionDir, fileName);

  const copiedFiles = [];
  const createdDirs = [];
  let stagingCreated = false;
  let renamedToVersionDir = false;
  try {
    await fs.mkdir(stagingDir);
    stagingCreated = true;
    await assertRealPathWithinRoot(rootDir, stagingDir);

    const content = (await fs.readFile(latest.filePath, 'utf8')).replace(
      /^\uFEFF/,
      ''
    );
    const next = content
      ? content.endsWith('\n')
        ? content
        : `${content}\n`
      : '';

    await writeFileAtomic(stagedFile, next);

    const sourceDir = path.dirname(latest.filePath);
    await copyAssetsBetweenDirs(
      rootDir,
      stagingDir,
      sourceDir,
      stagingDir,
      copiedFiles,
      createdDirs
    );
    assertNotTimedOut();

    if (existingEmptyVersionDir) {
      await fs.rmdir(versionDir).catch(() => {});
    }
    await renameWithRetry(stagingDir, versionDir, () => assertNotTimedOut());
    renamedToVersionDir = true;

    assertNotTimedOut();
    await database.setDocumentStatus(rootDir, folder, 'editable');
  } catch (error) {
    if (stagingCreated && !renamedToVersionDir) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    } else if (renamedToVersionDir) {
      // 仅在尚未超时（仍持有写队列锁）时清理刚落盘的 _vX.Y，避免超时后误删重试创建的同名版本
      let stillOwned = true;
      try {
        assertNotTimedOut();
      } catch {
        stillOwned = false;
      }
      if (stillOwned) {
        await fs.rm(versionDir, { recursive: true, force: true }).catch(() => {});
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
  if (samePath(parent, rootDir)) {
    throw new Error('不能直接在工程根目录创建目录，请选择具体分类目录');
  }
  assertNotMetaPath(rootDir, parent);
  await assertRealPathWithinRoot(rootDir, parent);
  await assertNotDocumentLeafParent(rootDir, parent);
  const base = normalizeName(name, { field: '目录名称' });

  const target = path.join(parent, base);
  assertNotTimedOut();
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
  if (samePath(folder, rootDir)) {
    throw new Error('不能对工程根目录设置文档状态');
  }
  assertNotMetaPath(rootDir, folder);
  await assertRealPathWithinRoot(rootDir, folder);
  const type = getTypeForFolderPath(rootDir, folder);
  if (type.versioned === false) {
    throw new Error('非版本化文档不支持状态流转');
  }
  assertNotTimedOut();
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
