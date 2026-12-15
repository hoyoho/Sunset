const path = require('node:path');
const fs = require('node:fs/promises');
const database = require('../database');
const { resolveMarkdownPath, assertRealPathWithinRoot } = require('./paths');
const { writeFileAtomic } = require('./atomic');
const { scanFolder, documentFolderOfFile } = require('./versions');
const { getTypeForFolderPath } = require('../document-types');

async function assertWritableLatest(rootDir, target, options = {}) {
  const raw = (await fs.readFile(target, 'utf8')).replace(/^\uFEFF/, '');
  const folder = documentFolderOfFile(target, rootDir);
  const type = getTypeForFolderPath(rootDir, folder);
  const comments = await database.getComments(rootDir, target);

  // 版本化文档和结构化源码编辑都要求没有评论，避免行号漂移。
  if (
    (type.versioned !== false || options.requireNoComments === true) &&
    comments.length > 0
  ) {
    throw Object.assign(new Error('文件包含评论，禁止编辑'), {
      code: 'DOCUMENT_HAS_COMMENTS', recovery: { tool: 'manage_comments', action: 'list' },
    });
  }

  const scan = await scanFolder(rootDir, folder);
  const latest = scan.versions?.[0];
  const latestPath = latest ? path.resolve(latest.filePath) : null;
  const targetPath = path.resolve(target);

  if (
    !latestPath ||
    latestPath.toLowerCase() !== targetPath.toLowerCase()
  ) {
    throw Object.assign(new Error('仅允许编辑最大版本'), {
      code: 'STALE_VERSION', recovery: { tool: 'get_info', latestVersion: latest?.version },
    });
  }

  // GUI 源码模式允许在任意状态下保存；MCP 写入不传 ignoreStatus，仍受状态约束。
  if (type.versioned !== false && options.ignoreStatus !== true) {
    const stored = await database.getDocumentStatus(rootDir, folder);
    const status = stored || type.statuses?.initial || 'baseline';
    if (status !== 'editable') {
      throw Object.assign(new Error('当前状态不可编辑'), {
        code: 'DOCUMENT_READ_ONLY', recovery: { tool: 'get_info', status },
      });
    }
  }

  return { raw, folder, comments };
}

async function writeMarkdownContent(rootDir, filePath, content, options = {}) {
  if (typeof content !== 'string') throw new Error('参数无效');

  const target = resolveMarkdownPath(rootDir, filePath);
  await assertRealPathWithinRoot(rootDir, target);
  await assertWritableLatest(rootDir, target, options);

  await writeFileAtomic(target, content);
  return { fileName: path.basename(target) };
}

async function readMarkdownText(rootDir, filePath) {
  const target = resolveMarkdownPath(rootDir, filePath);
  await assertRealPathWithinRoot(rootDir, target);
  return (await fs.readFile(target, 'utf8')).replace(/^\uFEFF/, '');
}

async function readMarkdown(rootDir, filePath) {
  const target = resolveMarkdownPath(rootDir, filePath);
  const content = await readMarkdownText(rootDir, target);
  const comments = await database.getComments(rootDir, target);
  return { content, comments };
}

async function saveComments(rootDir, filePath, comments) {
  const target = resolveMarkdownPath(rootDir, filePath);
  await assertRealPathWithinRoot(rootDir, target);
  await fs.access(target);
  const stored = await database.replaceComments(rootDir, target, comments);
  return { fileName: path.basename(target), comments: stored };
}

module.exports = {
  assertWritableLatest,
  writeMarkdownContent,
  readMarkdown,
  readMarkdownText,
  saveComments,
};
