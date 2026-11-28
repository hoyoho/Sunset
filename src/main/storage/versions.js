'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { VERSIONED_FILE_PATTERN } = require('../constants');
const { sortVersionsDesc, compareVersions } = require('../version-utils');
const { compareZh } = require('./names');
const { normalizeNewlines } = require('../markdown-utils');
const { formatDate } = require('../time');

function countLines(content) {
  const text = normalizeNewlines(content);
  if (text === '') return 0;
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines.length;
}

function fileStats(filePath, content) {
  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  return {
    totalLines: countLines(content),
    totalBytes: Buffer.byteLength(content || '', 'utf8'),
    createdAt: stat ? formatDate(stat.birthtime) : '',
    updatedAt: stat ? formatDate(stat.mtime) : ''
  };
}

function listMarkdownFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isFile() && /\.md$/i.test(item.name) && !item.name.startsWith('.'))
      .map((item) => item.name);
  } catch {
    return [];
  }
  return names.sort(compareZh);
}

/**
 * 扫描文档目录中的版本文件，返回按版本降序排列的列表。
 * 非版本化文档固定视为 0.1，优先取与目录同名的 .md。
 */
function listVersions(docDir, options = {}) {
  const { versioned = true, documentName = path.basename(docDir) } = options;
  const files = listMarkdownFiles(docDir);
  let selected;
  if (versioned) {
    selected = files
      .map((fileName) => {
        const match = VERSIONED_FILE_PATTERN.exec(fileName);
        return match ? { version: match[2], fileName, base: match[1] } : null;
      })
      .filter(Boolean);
    selected.sort((a, b) => {
      const order = compareVersions(b.version, a.version);
      if (order !== 0) return order;
      return compareZh(a.fileName, b.fileName);
    });
  } else {
    const preferred = files.find((fileName) => fileName === `${documentName}.md`);
    const chosen = preferred || files[0];
    selected = chosen ? [{ version: '0.1', fileName: chosen, base: documentName }] : [];
  }
  return selected.map((item, index) => {
    const absPath = path.join(docDir, item.fileName);
    let content = '';
    try {
      content = normalizeNewlines(fs.readFileSync(absPath, 'utf8'));
    } catch {
      content = '';
    }
    return {
      version: item.version,
      fileName: item.fileName,
      base: item.base,
      isMax: index === 0,
      absPath,
      content,
      ...fileStats(absPath, content)
    };
  });
}

function findVersion(versions, version) {
  if (!version) return versions[0] || null;
  return versions.find((item) => item.version === version) || null;
}

function maxVersion(versions) {
  return versions[0] || null;
}

module.exports = {
  countLines,
  fileStats,
  listMarkdownFiles,
  listVersions,
  findVersion,
  maxVersion
};
