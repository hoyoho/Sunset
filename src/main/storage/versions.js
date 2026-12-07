const path = require('node:path');
const fs = require('node:fs/promises');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
} = require('./paths');
const { getTypeForFolderPath } = require('../document-types');
const { compareVersions, nextVersion } = require('../version-utils');

const FILE_PATTERN = /^(.+)_v(\d+(?:\.\d+)*)\.md$/i;

async function listFolders(rootDir) {
  if (typeof rootDir !== 'string') throw new Error('参数无效');
  const root = path.resolve(rootDir);

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const folders = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

    const nodes = [];
    for (const entry of folders) {
      const fullPath = path.join(dir, entry.name);
      nodes.push({
        name: entry.name,
        path: fullPath,
        children: await walk(fullPath),
      });
    }
    return nodes;
  }

  return walk(root);
}

async function scanFolder(rootDir, folderPath) {
  const folder = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, folder);
  await assertRealPathWithinRoot(rootDir, folder);
  let entries;

  try {
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { exists: false, versions: [] };
    }
    throw error;
  }

  const type = getTypeForFolderPath(rootDir, folder);
  const versions = new Map();
  const plainFiles = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const match = FILE_PATTERN.exec(entry.name);
    if (match) {
      if (type.versioned === false) continue;

      const version = match[2];
      if (versions.has(version)) continue;

      versions.set(version, {
        version,
        base: match[1].trim(),
        fileName: entry.name,
        filePath: path.join(folder, entry.name),
      });
      continue;
    }

    if (/\.md$/i.test(entry.name)) plainFiles.push(entry.name);
  }

  if (type.versioned === false) {
    const folderName = path.basename(folder);
    const preferred = plainFiles.find(
      (name) => name.replace(/\.md$/i, '') === folderName
    );
    const fileName =
      preferred ||
      plainFiles.sort((a, b) => a.localeCompare(b, 'zh-CN'))[0];

    if (fileName) {
      const base = fileName.replace(/\.md$/i, '');
      versions.set('0.1', {
        version: '0.1',
        base,
        fileName,
        filePath: path.join(folder, fileName),
      });
    }
  }

  return {
    exists: true,
    versions: [...versions.values()].sort((a, b) =>
      compareVersions(b.version, a.version)
    ),
  };
}

module.exports = {
  FILE_PATTERN,
  compareVersions,
  nextVersion,
  listFolders,
  scanFolder,
};
