const path = require('node:path');
const fs = require('node:fs/promises');
const database = require('../database');
const { resolveMarkdownPath, assertRealPathWithinRoot, samePath } = require('./paths');
const { writeFileAtomic } = require('./atomic');
const { assertNotTimedOut } = require('./write-queue');
const { invalidateLogIndex } = require('./log-reader');
const { scanFolder, documentFolderOfFile } = require('./versions');
const { getTypeForFolderPath } = require('../document-types');
const { diffLines, mergeMarkdown } = require('../diff');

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

  if (!latestPath || !samePath(latestPath, targetPath)) {
    throw Object.assign(new Error('仅允许编辑最大版本'), {
      code: 'STALE_VERSION', recovery: { tool: 'get_info', latestVersion: latest?.version },
    });
  }

  if (type.versioned !== false) {
    const stored = await database.getDocumentStatus(rootDir, folder);
    const status = stored || type.statuses?.initial || 'baseline';
    if (status !== 'editable') {
      throw Object.assign(new Error('当前状态不可编辑，请迭代新版本后修改'), {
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
  const { raw } = await assertWritableLatest(rootDir, target, options);
  const fileName = path.basename(target);
  const { baseContent } = options;
  let next = content;
  if (baseContent !== undefined && baseContent !== raw && content !== raw) {
    next = options.requireExactBase ? null : mergeMarkdown(baseContent, content, raw);
    if (next === null) {
      return {
        fileName, conflict: true, diskContent: raw,
        diff: diffLines(raw, content, { context: 2 }).unified,
      };
    }
  }

  if (next !== raw) {
    await writeFileAtomic(target, next, async () => {
      // 写队列串行化了 GUI 与 MCP，另在原子替换前检查外部编辑器的写入。
      const latest = (await fs.readFile(target, 'utf8')).replace(/^\uFEFF/, '');
      if (latest !== raw) throw new Error('磁盘内容再次变化，草稿已保留，请重新保存');
    });
    invalidateLogIndex(target);
  }
  return next === content ? { fileName } : { fileName, merged: true, content: next };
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
  assertNotTimedOut();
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
