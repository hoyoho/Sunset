'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const database = require('./database');
const { normalizeName } = require('./storage/names');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
} = require('./storage/paths');
const { writeFileAtomic } = require('./storage/atomic');

const SESSION_HISTORY_CATEGORY = '13_会话历史';
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_BYTES = 20 * 1024 * 1024;

function sanitizeSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('sessionId 必须是非空字符串');
  }
  const cleaned = sessionId
    .trim()
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '_')
    .slice(0, 64)
    .replace(/^[._-]+|[._-]+$/g, '');
  return normalizeName(cleaned || 'default', { field: '会话 ID' });
}

function createWorkspaceSessionOps({ getRoot, assertNotTimedOut, notify }) {
  async function ensureSafeDir(root, dirPath) {
    assertNotMetaPath(root, dirPath);
    await assertRealPathWithinRoot(root, dirPath);
    await fs.mkdir(dirPath, { recursive: true });
    await assertRealPathWithinRoot(root, dirPath);
  }

  async function archiveSession(args = {}) {
    const root = getRoot();
    const {
      sessionId,
      document = 'transcript',
      content,
      mode = 'append',
      format = 'jsonl',
      title,
    } = args;

    if (typeof content !== 'string') {
      throw new Error('content 必须是字符串');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_ARCHIVE_BYTES) {
      throw new Error('单次归档内容不能超过 2MB');
    }
    if (mode !== 'append' && mode !== 'replace') {
      throw new Error('mode 必须是 append 或 replace');
    }
    if (format !== 'markdown' && format !== 'jsonl') {
      throw new Error('format 必须是 markdown 或 jsonl');
    }

    const safeSession = sanitizeSessionId(sessionId);
    const safeDoc = normalizeName(document || 'transcript', {
      field: '归档文档',
      stripMarkdown: true,
      stripJsonl: true,
    });

    const categoryDir = resolveWithinRoot(
      root,
      path.join(root, SESSION_HISTORY_CATEGORY)
    );
    const sessionDir = resolveWithinRoot(
      root,
      path.join(root, SESSION_HISTORY_CATEGORY, safeSession)
    );
    const docFolder = resolveWithinRoot(
      root,
      path.join(root, SESSION_HISTORY_CATEGORY, safeSession, safeDoc)
    );
    const filePath = path.join(docFolder, `${safeDoc}.jsonl`);

    assertNotTimedOut();
    await ensureSafeDir(root, categoryDir);
    await ensureSafeDir(root, sessionDir);
    await ensureSafeDir(root, docFolder);
    await assertRealPathWithinRoot(root, filePath);

    const normalizedContent =
      format === 'jsonl'
        ? content.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
        : content.replace(/\r\n?/g, '\n').trimEnd();
    const category = `${SESSION_HISTORY_CATEGORY}/${safeSession}`;
    const archiveRef = `${category}/${safeDoc}`;

    let existing = null;
    try {
      existing = (await fs.readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    if (existing !== null && mode === 'append' && !normalizedContent) {
      const base = existing.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
      const totalLines = base ? base.split('\n').length : 0;
      return {
        status: 'unchanged',
        category,
        document: safeDoc,
        fileName: path.basename(filePath),
        archiveRef,
        startLine: totalLines,
        endLine: totalLines,
        totalLines,
        bytes: Buffer.byteLength(existing, 'utf8'),
      };
    }

    let finalText;
    let startLine;
    if (format === 'jsonl') {
      if (existing === null || mode === 'replace') {
        finalText = normalizedContent ? `${normalizedContent}\n` : '';
        startLine = normalizedContent ? 1 : 0;
      } else {
        const existingBase = existing.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
        const prefix = existingBase ? `${existingBase}\n` : '';
        startLine = existingBase ? existingBase.split('\n').length + 1 : 1;
        finalText = `${prefix}${normalizedContent}\n`;
      }
    } else if (existing === null || mode === 'replace') {
      const heading =
        typeof title === 'string' && title.trim()
          ? title.trim()
          : `${safeDoc} (${safeSession})`;
      const body = normalizedContent.startsWith('# ')
        ? normalizedContent
        : normalizedContent
          ? `# ${heading}\n\n${normalizedContent}`
          : `# ${heading}`;
      finalText = `${body}\n`;
      startLine = 1;
    } else {
      const existingBase = existing.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
      const prefix = existingBase ? `${existingBase}\n\n` : '';
      const prefixLineCount = prefix ? prefix.split('\n').length - 1 : 0;
      startLine = prefixLineCount + 1;
      finalText = `${prefix}${normalizedContent}\n`;
    }

    if (Buffer.byteLength(finalText, 'utf8') > MAX_TOTAL_ARCHIVE_BYTES) {
      throw new Error('归档文件总大小不能超过 20MB');
    }

    assertNotTimedOut();
    await writeFileAtomic(filePath, finalText);

    if (existing === null) {
      await database.setDocumentStatus(root, docFolder, 'editable');
    }

    const totalLines = finalText ? finalText.replace(/\n$/, '').split('\n').length : 0;
    const endLine = totalLines;

    notify({
      kind: 'source',
      category,
      document: safeDoc,
    });

    return {
      status: existing === null ? 'created' : mode === 'replace' ? 'replaced' : 'appended',
      category,
      document: safeDoc,
      fileName: path.basename(filePath),
      archiveRef,
      startLine,
      endLine,
      totalLines,
      bytes: Buffer.byteLength(finalText, 'utf8'),
    };
  }

  return { archiveSession };
}

module.exports = {
  SESSION_HISTORY_CATEGORY,
  sanitizeSessionId,
  createWorkspaceSessionOps,
};
