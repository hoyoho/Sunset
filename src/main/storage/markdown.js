const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { getTypeForFolderPath } = require('../document-types');
const { resolveMarkdownPath, assertRealPathWithinRoot } = require('./paths');
const { scanFolder } = require('./versions');
const { writeFileAtomic } = require('./atomic');
const database = require('../database');

function sourceHash(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 写入前的统一校验：
 * - 必须是最大版本；
 * - 版本化文档（或显式 requireNoComments）不得包含评论，避免行号漂移；
 * - 版本化文档未传 ignoreStatus 时状态必须为 editable。
 * 返回读取到的内容，供调用方复用。
 */
async function assertWritableLatest(rootDir, filePath, options = {}) {
  const root = path.resolve(String(rootDir));
  const target = resolveMarkdownPath(root, filePath);
  await assertRealPathWithinRoot(root, target);

  let raw = '';
  try {
    raw = await fs.readFile(target, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    raw = '';
  }
  const content = raw.replace(/^\uFEFF/, '');

  const folder = path.dirname(target);
  const type = getTypeForFolderPath(root, folder);
  const scan = await scanFolder(root, folder, { versioned: type.versioned });
  const max = scan.versions[0];
  if (max && path.resolve(max.filePath).toLowerCase() !== path.resolve(target).toLowerCase()) {
    throw new Error('仅允许编辑最大版本');
  }

  const commentCount = await database.countComments(root, target);
  if ((type.versioned || options.requireNoComments) && commentCount > 0) {
    throw new Error('文件包含评论，禁止编辑');
  }

  if (type.versioned && !options.ignoreStatus) {
    const status = await database.getDocumentStatus(root, target);
    if (status !== 'editable') throw new Error('当前状态不可编辑');
  }

  return {
    filePath: target,
    fileName: path.basename(target),
    content,
    type,
    max
  };
}

/** 原子覆盖写 Markdown 文件 */
async function writeMarkdownContent(rootDir, filePath, content, options = {}) {
  const info = await assertWritableLatest(rootDir, filePath, options);
  const text = String(content ?? '');
  const beforeRename = options.expectHash === undefined ? undefined : async () => {
    const raw = await fs.readFile(info.filePath, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (raw === null || sourceHash(raw) !== options.expectHash) {
      const error = new Error('E_SOURCE_CONFLICT：文件已变更，请保留草稿，重新读取并合并后再保存。');
      error.code = 'E_SOURCE_CONFLICT';
      throw error;
    }
  };
  await writeFileAtomic(info.filePath, text, { beforeRename });
  return { fileName: info.fileName, sourceHash: sourceHash(text) };
}

/** 读取 Markdown：剥 BOM 并附带该文件的评论 */
async function readMarkdown(rootDir, filePath) {
  const root = path.resolve(String(rootDir));
  const target = resolveMarkdownPath(root, filePath);
  await assertRealPathWithinRoot(root, target);

  const raw = await fs.readFile(target, 'utf8');
  const content = raw.replace(/^\uFEFF/, '');
  const comments = await database.getComments(root, target);
  return {
    filePath: target,
    fileName: path.basename(target),
    content,
    sourceHash: sourceHash(raw),
    comments,
    commentCount: comments.length
  };
}

/** 整表替换评论：先校验 .md 路径与文件存在，再写库并回传存储结果 */
async function saveComments(rootDir, filePath, comments, expectedRevision) {
  const root = path.resolve(String(rootDir));
  const target = resolveMarkdownPath(root, filePath);
  await assertRealPathWithinRoot(root, target);

  const stat = await fs.stat(target).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error('文件不存在');

  const saved = await database.replaceComments(root, target, comments, expectedRevision);
  return { comments: saved, commentCount: saved.length };
}

module.exports = {
  assertWritableLatest,
  writeMarkdownContent,
  readMarkdown,
  saveComments
};
