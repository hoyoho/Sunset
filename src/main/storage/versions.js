'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { compareVersions, nextVersion } = require('../version-utils');
const { resolveWithinRoot, assertNotMetaPath, assertRealPathWithinRoot } = require('./paths');

const FILE_PATTERN = /^(.+)_v(\d+(?:\.\d+)*)\.md$/i;

/** 递归列出目录树，仅保留非隐藏目录，按中文排序 */
async function listFolders(rootDir) {
  const rootAbs = path.resolve(rootDir);

  async function walk(dir) {
    let entries = [];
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
      const folderPath = path.join(dir, entry.name);
      nodes.push({
        name: entry.name,
        path: folderPath,
        children: await walk(folderPath)
      });
    }
    return nodes;
  }

  return walk(rootAbs);
}

/**
 * 扫描文档目录，返回 {exists, versions}。
 * 版本化类型只识别 FILE_PATTERN 文件并按版本号去重降序；
 * 非版本化类型优先取与目录同名的 .md，否则取字典序第一个，版本固定 0.1。
 */
async function scanFolder(rootDir, folderPath, options = {}) {
  const folderAbs = resolveWithinRoot(rootDir, folderPath);
  assertNotMetaPath(rootDir, folderAbs);
  await assertRealPathWithinRoot(rootDir, folderAbs);

  let entries;
  try {
    entries = await fs.readdir(folderAbs, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { exists: false, versions: [] };
    }
    throw error;
  }

  const files = entries
    .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name) && !entry.name.startsWith('.'))
    .map((entry) => entry.name);

  const versioned = options.versioned !== false;
  if (versioned) {
    const byVersion = new Map();
    for (const fileName of files) {
      const match = FILE_PATTERN.exec(fileName);
      if (!match) continue;
      if (!byVersion.has(match[2])) {
        byVersion.set(match[2], { version: match[2], base: match[1], fileName });
      }
    }
    const versions = [...byVersion.values()]
      .map((item) => ({ ...item, filePath: path.join(folderAbs, item.fileName) }))
      .sort((a, b) => compareVersions(b.version, a.version));
    return { exists: true, versions };
  }

  const documentName = options.documentName || path.basename(folderAbs);
  const sorted = [...files].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const chosen = sorted.find((fileName) => fileName === `${documentName}.md`) || sorted[0];
  const versions = chosen
    ? [{ version: '0.1', base: documentName, fileName: chosen, filePath: path.join(folderAbs, chosen) }]
    : [];
  return { exists: true, versions };
}

module.exports = {
  FILE_PATTERN,
  compareVersions,
  nextVersion,
  listFolders,
  scanFolder
};
