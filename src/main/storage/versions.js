const path = require('node:path');
const fs = require('node:fs/promises');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
  samePath,
} = require('./paths');
const { getTypeForFolderPath } = require('../document-types');
const { compareVersions, nextVersion } = require('../version-utils');

const FILE_PATTERN = /^(.+)_v(\d+(?:\.\d+)*)\.md$/i;
const VERSION_DIR_PATTERN = /^_v(\d+(?:\.\d+)*)$/i;

function isVersionDirName(name) {
  return VERSION_DIR_PATTERN.test(String(name ?? '').trim());
}

function isPlainDocumentFile(name, type, folderName = '') {
  if (type?.id === 'session-archive') {
    if (String(folderName || '').toLowerCase() === 'checkpoint') {
      return /\.md$/i.test(name);
    }
    return /\.jsonl$/i.test(name);
  }
  return /\.md$/i.test(name);
}

function stripPlainDocumentExt(name, type, folderName = '') {
  if (type?.id === 'session-archive') {
    if (String(folderName || '').toLowerCase() === 'checkpoint') {
      return name.replace(/\.md$/i, '');
    }
    return name.replace(/\.jsonl$/i, '');
  }
  return name.replace(/\.md$/i, '');
}

function documentFolderOfFile(filePath, rootDir) {
  const dir = path.dirname(String(filePath ?? ''));
  if (rootDir && samePath(dir, rootDir)) return dir;
  return isVersionDirName(path.basename(dir)) ? path.dirname(dir) : dir;
}

async function findVersionFileInSubdir(dirPath, expectedVersion, preferredBase) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const matches = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = FILE_PATTERN.exec(entry.name);
    if (!match || match[2] !== expectedVersion) continue;
    matches.push({
      version: expectedVersion,
      base: match[1].trim(),
      fileName: entry.name,
      filePath: path.join(dirPath, entry.name),
    });
  }
  if (matches.length === 0) return null;
  if (preferredBase) {
    const preferred = matches.find((item) => item.base === preferredBase);
    if (preferred) return preferred;
  }
  matches.sort((a, b) => a.fileName.localeCompare(b.fileName, 'zh-CN'));
  return matches[0];
}

async function hasDocumentLeafContent(rootDir, dirPath, entries) {
  const type = getTypeForFolderPath(rootDir, dirPath);
  const folderName = path.basename(dirPath);

  if (type.versioned === false) {
    const plainFiles = entries.filter(
      (entry) => entry.isFile() && isPlainDocumentFile(entry.name, type, folderName)
    );
    if (plainFiles.length === 0) return false;
    if (
      plainFiles.some(
        (entry) =>
          stripPlainDocumentExt(entry.name, type, folderName).toLowerCase() ===
          folderName.toLowerCase()
      )
    ) {
      return true;
    }
    // 非同名杂项 .md（如 README.md）：若子目录内仍有子文档，说明当前目录是中间分类目录而非叶子文档
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.name.startsWith('.') ||
        isVersionDirName(entry.name)
      ) {
        continue;
      }
      try {
        const subDir = path.join(dirPath, entry.name);
        const subType = getTypeForFolderPath(rootDir, subDir);
        const subEntries = await fs.readdir(subDir, {
          withFileTypes: true,
        });
        if (
          subEntries.some(
            (sub) =>
              (sub.isFile() && isPlainDocumentFile(sub.name, subType, entry.name)) ||
              (sub.isDirectory() && isVersionDirName(sub.name))
          )
        ) {
          return false;
        }
      } catch {
        // ignore unreadable subdir
      }
    }
    return true;
  }

  for (const entry of entries) {
    if (entry.isFile() && FILE_PATTERN.test(entry.name)) {
      return true;
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirMatch = VERSION_DIR_PATTERN.exec(entry.name);
    if (!dirMatch) continue;
    const found = await findVersionFileInSubdir(
      path.join(dirPath, entry.name),
      dirMatch[1],
      folderName
    );
    if (found) return true;
  }

  return false;
}

const MAX_FOLDER_DEPTH = 12;

async function listFolders(rootDir) {
  if (typeof rootDir !== 'string') throw new Error('参数无效');
  const root = path.resolve(rootDir);

  async function walk(dir, depth = 0) {
    if (depth > MAX_FOLDER_DEPTH) return [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    // 顶层根目录与一级分类（depth <= 1）永不视为文档叶子；depth >= 2 遇到文档叶子即终止递归。
    if (depth >= 2 && (await hasDocumentLeafContent(root, dir, entries))) {
      return [];
    }

    const folders = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          entry.name !== 'node_modules' &&
          !isVersionDirName(entry.name)
      )
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

    const nodes = [];
    for (const entry of folders) {
      const fullPath = path.join(dir, entry.name);
      nodes.push({
        name: entry.name,
        path: fullPath,
        children: await walk(fullPath, depth + 1),
      });
    }
    return nodes;
  }

  return walk(root, 0);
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

  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const type = getTypeForFolderPath(rootDir, folder);
  const folderName = path.basename(folder);
  const versions = new Map();
  const plainFiles = [];

  // 先扫描新版 _vX.Y/ 子目录，使其在同名版本号下优先于老版平铺文件
  if (type.versioned !== false) {
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirMatch = VERSION_DIR_PATTERN.exec(entry.name);
      if (!dirMatch) continue;

      const version = dirMatch[1];
      if (versions.has(version)) continue;

      const found = await findVersionFileInSubdir(
        path.join(folder, entry.name),
        version,
        folderName
      );
      if (found) {
        versions.set(version, found);
      }
    }
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    if (type.versioned !== false) {
      const match = FILE_PATTERN.exec(entry.name);
      if (match) {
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
    }

    if (isPlainDocumentFile(entry.name, type, folderName)) plainFiles.push(entry.name);
  }

  if (type.versioned === false) {
    const preferred = plainFiles.find(
      (name) => stripPlainDocumentExt(name, type, folderName) === folderName
    );
    const fileName =
      preferred ||
      plainFiles.sort((a, b) => a.localeCompare(b, 'zh-CN'))[0];

    if (fileName) {
      const base = stripPlainDocumentExt(fileName, type, folderName);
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
  VERSION_DIR_PATTERN,
  isVersionDirName,
  hasDocumentLeafContent,
  documentFolderOfFile,
  compareVersions,
  nextVersion,
  listFolders,
  scanFolder,
};
