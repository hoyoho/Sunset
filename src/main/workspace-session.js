'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const database = require('./database');
const { normalizeName } = require('./storage/names');
const {
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
  pathKey,
} = require('./storage/paths');
const { writeFileAtomic } = require('./storage/atomic');
const { enqueueWrite } = require('./storage/write-queue');
const { invalidateLogIndex } = require('./storage/log-reader');
const {
  SESSION_CHUNK_LINES,
  indexSessionTranscript,
  appendSessionTranscriptIndex,
  searchSessionsFts,
} = require('./fts-index');
const logger = require('./logger');

const SESSION_HISTORY_CATEGORY = '13_会话历史';
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_FULL_ARCHIVE_BYTES = 50 * 1024 * 1024;
const STREAM_SCAN_CHUNK_BYTES = 64 * 1024;
const MAX_FILE_META_CACHE = 128;

const fileMetaCache = new Map();
let closeHookRegistered = false;

function ensureDatabaseCloseHook() {
  if (closeHookRegistered || typeof database.onDatabaseClose !== 'function') return;
  closeHookRegistered = true;
  database.onDatabaseClose((closedKey) => {
    if (closedKey === null) {
      fileMetaCache.clear();
      return;
    }
    const prefix = closedKey.endsWith(path.sep) ? closedKey : `${closedKey}${path.sep}`;
    for (const key of Array.from(fileMetaCache.keys())) {
      if (key === closedKey || key.startsWith(prefix)) {
        fileMetaCache.delete(key);
      }
    }
  });
}

function invalidateSessionFileMeta(targetPath) {
  if (!targetPath) return;
  invalidateLogIndex(targetPath);
  const targetKey = pathKey(targetPath);
  const prefix = targetKey.endsWith(path.sep) ? targetKey : `${targetKey}${path.sep}`;
  for (const key of Array.from(fileMetaCache.keys())) {
    if (key === targetKey || key.startsWith(prefix)) {
      fileMetaCache.delete(key);
    }
  }
}

function maxTotalBytesForDoc(safeDoc) {
  return safeDoc === 'transcript_full'
    ? MAX_FULL_ARCHIVE_BYTES
    : MAX_TOTAL_ARCHIVE_BYTES;
}

function getCachedFileMeta(filePath, stat) {
  const key = pathKey(filePath);
  const entry = fileMetaCache.get(key);
  if (!entry) return null;
  const inoMatch =
    !entry.ino || !stat.ino || entry.ino === stat.ino;
  if (
    entry.size === stat.size &&
    entry.mtimeMs === stat.mtimeMs &&
    entry.ctimeMs === stat.ctimeMs &&
    inoMatch
  ) {
    // LRU refresh
    fileMetaCache.delete(key);
    fileMetaCache.set(key, entry);
    return entry;
  }
  fileMetaCache.delete(key);
  return null;
}

function setCachedFileMeta(filePath, meta) {
  ensureDatabaseCloseHook();
  invalidateLogIndex(filePath);
  const key = pathKey(filePath);
  fileMetaCache.delete(key);
  fileMetaCache.set(key, meta);
  while (fileMetaCache.size > MAX_FILE_META_CACHE) {
    const oldest = fileMetaCache.keys().next().value;
    if (oldest === undefined) break;
    fileMetaCache.delete(oldest);
  }
}

function deleteCachedFileMeta(filePath) {
  invalidateLogIndex(filePath);
  fileMetaCache.delete(pathKey(filePath));
}

function computeMetaForJsonlText(text, stat) {
  const normalized = String(text ?? '').replace(/^\uFEFF/, '');
  if (!normalized) {
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino || 0,
      totalLines: 0,
      endsWithNewline: true,
      tailChunkStartByte: 0,
    };
  }
  const base = normalized.replace(/\n+$/, '');
  const lines = base ? base.split('\n') : [];
  const totalLines = lines.length;
  const endsWithNewline = normalized.endsWith('\n');
  let tailChunkStartByte = stat.size;
  if (totalLines > 0 && totalLines % SESSION_CHUNK_LINES !== 0) {
    const startLineIdx = Math.floor(totalLines / SESSION_CHUNK_LINES) * SESSION_CHUNK_LINES;
    let byteOffset = 0;
    for (let i = 0; i < startLineIdx; i += 1) {
      byteOffset += Buffer.byteLength(lines[i], 'utf8') + 1;
    }
    tailChunkStartByte = byteOffset;
  }
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino || 0,
    totalLines,
    endsWithNewline,
    tailChunkStartByte,
  };
}

function advanceTailChunkStartByte(
  prevTotalLines,
  prevTailChunkStartByte,
  appendStartByte,
  appendedLines,
  newSize
) {
  let tailChunkStartByte = prevTailChunkStartByte;
  let offset = appendStartByte;
  for (let i = 0; i < appendedLines.length; i += 1) {
    const lineIndex0 = prevTotalLines + i;
    if (lineIndex0 % SESSION_CHUNK_LINES === 0) {
      tailChunkStartByte = offset;
    }
    offset += Buffer.byteLength(appendedLines[i], 'utf8') + 1;
  }
  const newTotalLines = prevTotalLines + appendedLines.length;
  if (newTotalLines % SESSION_CHUNK_LINES === 0) {
    tailChunkStartByte = newSize;
  }
  return tailChunkStartByte;
}

async function openWithRetry(filePath, flags) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await fs.open(filePath, flags);
    } catch (error) {
      lastError = error;
      if (
        (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') &&
        attempt < 4
      ) {
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

async function writeBufferAll(fh, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await fh.write(
      buffer,
      offset,
      buffer.length - offset,
      position + offset
    );
    if (!bytesWritten || bytesWritten <= 0) {
      throw new Error('归档增量写入未完成（bytesWritten=0）');
    }
    offset += bytesWritten;
  }
}

/**
 * 使用固定 64KB Buffer 流式扫描已有 JSONL 文件的逻辑行数、末尾换行状态和最后未满 chunk 起始字节偏移，
 * 避免冷启动/缓存失效时将 20MB+ 文件整份读入 V8 堆内存。
 */
async function scanJsonlFileMeta(filePath, fileSize) {
  if (fileSize === 0) {
    return {
      emptyOrBomOnly: true,
      needsNormalization: false,
      totalLines: 0,
      endsWithNewline: true,
      tailChunkStartByte: 0,
    };
  }
  const fh = await openWithRetry(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(STREAM_SCAN_CHUNK_BYTES, fileSize));
    let pos = 0;
    let firstRead = true;
    let hasBom = false;
    let hasCr = false;
    let prevByte = -1;
    let lastByte = -1;
    let trailingBlankLine = false;
    let newlineCount = 0;
    let lastChunkStartByte = 0;
    let sawContentAfterLastNewline = false;

    while (pos < fileSize) {
      const toRead = Math.min(buf.length, fileSize - pos);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) break;

      let startIdx = 0;
      if (firstRead) {
        firstRead = false;
        if (bytesRead >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
          hasBom = true;
          startIdx = 3;
          lastChunkStartByte = 3;
          if (fileSize === 3) {
            return {
              emptyOrBomOnly: true,
              needsNormalization: true,
              totalLines: 0,
              endsWithNewline: true,
              tailChunkStartByte: 0,
            };
          }
        }
      }

      for (let i = startIdx; i < bytesRead; i += 1) {
        const b = buf[i];
        if (b === 0x0d) {
          hasCr = true;
        }
        if (b === 0x0a) {
          if (prevByte === 0x0a || (pos === 0 && i === startIdx)) {
            trailingBlankLine = true;
          } else {
            trailingBlankLine = false;
          }
          newlineCount += 1;
          sawContentAfterLastNewline = false;
          if (newlineCount % SESSION_CHUNK_LINES === 0) {
            lastChunkStartByte = pos + i + 1;
          }
        } else {
          trailingBlankLine = false;
          sawContentAfterLastNewline = true;
        }
        prevByte = b;
        lastByte = b;
      }

      pos += bytesRead;
    }

    const endsWithNewline = lastByte === 0x0a;
    const totalLines = endsWithNewline
      ? newlineCount
      : newlineCount + (sawContentAfterLastNewline ? 1 : 0);
    const shortEof = pos !== fileSize;
    const needsNormalization = hasBom || hasCr || trailingBlankLine || shortEof;
    const tailChunkStartByte =
      totalLines % SESSION_CHUNK_LINES === 0 ? fileSize : lastChunkStartByte;

    return {
      emptyOrBomOnly: totalLines === 0,
      needsNormalization,
      totalLines,
      endsWithNewline,
      tailChunkStartByte,
    };
  } finally {
    await fh.close();
  }
}

async function readTailChunkLines(filePath, startByte, endByte) {
  if (endByte <= startByte) return [];
  const length = endByte - startByte;
  const fh = await openWithRetry(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fh.read(buf, offset, length - offset, startByte + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const text = buf
      .subarray(0, offset)
      .toString('utf8')
      .replace(/\r\n?/g, '\n')
      .replace(/\n+$/, '');
    return text ? text.split('\n') : [];
  } finally {
    await fh.close();
  }
}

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
    const maxTotalBytes = maxTotalBytesForDoc(safeDoc);

    // 高频热路径：format === 'jsonl' && mode === 'append' 且已有文件时走 O(1) 增量追加 + 尾部 FTS 增量更新
    if (format === 'jsonl' && mode === 'append') {
      let existingStat = null;
      try {
        existingStat = await fs.stat(filePath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }

      if (existingStat && existingStat.isFile() && existingStat.size > 0) {
        let meta = getCachedFileMeta(filePath, existingStat);
        let fallbackToFullRewrite = false;
        if (!meta) {
          let scanned;
          try {
            scanned = await scanJsonlFileMeta(filePath, existingStat.size);
          } catch (err) {
            if (err?.code === 'ENOENT') {
              fallbackToFullRewrite = true;
            } else {
              throw err;
            }
          }
          if (!fallbackToFullRewrite && scanned) {
            if (scanned.emptyOrBomOnly || scanned.needsNormalization) {
              fallbackToFullRewrite = true;
            } else {
              meta = {
                size: existingStat.size,
                mtimeMs: existingStat.mtimeMs,
                ctimeMs: existingStat.ctimeMs,
                ino: existingStat.ino || 0,
                totalLines: scanned.totalLines,
                endsWithNewline: scanned.endsWithNewline,
                tailChunkStartByte: scanned.tailChunkStartByte,
              };
              setCachedFileMeta(filePath, meta);
            }
          }
        }

        if (!fallbackToFullRewrite && meta) {
          if (!normalizedContent) {
            return {
              status: 'unchanged',
              category,
              document: safeDoc,
              fileName: path.basename(filePath),
              archiveRef,
              startLine: meta.totalLines,
              endLine: meta.totalLines,
              totalLines: meta.totalLines,
              bytes: existingStat.size,
            };
          }

          const prefix = meta.endsWithNewline ? '' : '\n';
          const payloadBuf = Buffer.from(`${prefix}${normalizedContent}\n`, 'utf8');
          if (existingStat.size + payloadBuf.length > maxTotalBytes) {
            throw new Error(
              `归档文件总大小不能超过 ${Math.round(maxTotalBytes / (1024 * 1024))}MB`
            );
          }

          // 若为 transcript 且上一 chunk 未满 16 行，仅读取最后 <=15 行（数 KB）用于尾部 FTS5 精确重建
          let tailChunkPrefixLines = [];
          if (
            safeDoc === 'transcript' &&
            meta.totalLines % SESSION_CHUNK_LINES !== 0 &&
            meta.tailChunkStartByte >= 0 &&
            meta.tailChunkStartByte < existingStat.size
          ) {
            try {
              tailChunkPrefixLines = await readTailChunkLines(
                filePath,
                meta.tailChunkStartByte,
                existingStat.size
              );
            } catch (err) {
              if (err?.code === 'ENOENT') {
                deleteCachedFileMeta(filePath);
                fallbackToFullRewrite = true;
              } else {
                throw err;
              }
            }
          }

          let originalSize = existingStat.size;
          if (!fallbackToFullRewrite) {
            assertNotTimedOut();
            let fh = null;
            try {
              fh = await openWithRetry(filePath, 'r+');
            } catch (err) {
              if (err?.code === 'ENOENT') {
                deleteCachedFileMeta(filePath);
                fallbackToFullRewrite = true;
              } else {
                throw err;
              }
            }
            if (fh) {
              let wroteAnything = false;
              try {
                const liveStat = await fh.stat();
                const inoMismatch =
                  Boolean(existingStat.ino && liveStat.ino && liveStat.ino !== existingStat.ino);
                if (
                  liveStat.size !== existingStat.size ||
                  liveStat.mtimeMs !== existingStat.mtimeMs ||
                  liveStat.ctimeMs !== existingStat.ctimeMs ||
                  inoMismatch
                ) {
                  // 极罕见的外部并发修改：放弃增量追加，回退到全量原子写入
                  fallbackToFullRewrite = true;
                  deleteCachedFileMeta(filePath);
                } else {
                  assertNotTimedOut();
                  originalSize = liveStat.size;
                  wroteAnything = true;
                  await writeBufferAll(fh, payloadBuf, originalSize);
                  await fh.datasync();
                }
              } catch (writeErr) {
                deleteCachedFileMeta(filePath);
                if (wroteAnything) {
                  await fh.truncate(originalSize).catch(() => {});
                  await fh.datasync().catch(() => {});
                }
                throw writeErr;
              } finally {
                await fh.close();
              }
            }
          }

          if (!fallbackToFullRewrite) {
            const newStat = await fs.stat(filePath);
            const expectedNewSize = originalSize + payloadBuf.length;
            const sizeConsistent = newStat.size === expectedNewSize;
            const appendedLines = normalizedContent.split('\n');
            const newTotalLines = meta.totalLines + appendedLines.length;
            const appendStartByte = originalSize + Buffer.byteLength(prefix, 'utf8');
            if (sizeConsistent) {
              const nextTailChunkStartByte = advanceTailChunkStartByte(
                meta.totalLines,
                meta.tailChunkStartByte,
                appendStartByte,
                appendedLines,
                newStat.size
              );
              setCachedFileMeta(filePath, {
                size: newStat.size,
                mtimeMs: newStat.mtimeMs,
                ctimeMs: newStat.ctimeMs,
                ino: newStat.ino || 0,
                totalLines: newTotalLines,
                endsWithNewline: true,
                tailChunkStartByte: nextTailChunkStartByte,
              });
            } else {
              deleteCachedFileMeta(filePath);
            }

            if (safeDoc === 'transcript') {
              try {
                const incRes = sizeConsistent
                  ? await appendSessionTranscriptIndex(root, database, {
                      sessionId: safeSession,
                      docName: safeDoc,
                      filePath,
                      appendedLines,
                      prevLineCount: meta.totalLines,
                      prevSize: originalSize,
                      prevMtimeMs: Math.floor(existingStat.mtimeMs),
                      tailChunkPrefixLines,
                      mtimeMs: Math.floor(newStat.mtimeMs),
                      size: newStat.size,
                    })
                  : { fallbackRequired: true };
                if (incRes?.fallbackRequired) {
                  const fullContent = await fs.readFile(filePath, 'utf8');
                  await indexSessionTranscript(root, database, {
                    sessionId: safeSession,
                    docName: safeDoc,
                    filePath,
                    content: fullContent,
                    mtimeMs: Math.floor(newStat.mtimeMs),
                    size: newStat.size,
                  });
                }
              } catch (error) {
                logger.warn('session', '更新会话 FTS5 增量索引失败', {
                  sessionId: safeSession,
                  error,
                });
              }
            }

            notify({
              kind: 'source',
              category,
              document: safeDoc,
            });

            return {
              status: 'appended',
              category,
              document: safeDoc,
              fileName: path.basename(filePath),
              archiveRef,
              startLine: meta.totalLines + 1,
              endLine: newTotalLines,
              totalLines: newTotalLines,
              bytes: newStat.size,
            };
          }
        }
      }
    }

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

    if (Buffer.byteLength(finalText, 'utf8') > maxTotalBytes) {
      throw new Error(
        `归档文件总大小不能超过 ${Math.round(maxTotalBytes / (1024 * 1024))}MB`
      );
    }

    assertNotTimedOut();
    await writeFileAtomic(filePath, finalText);

    let writtenStat = null;
    const expectedWrittenBytes = Buffer.byteLength(finalText, 'utf8');
    if (format === 'jsonl') {
      try {
        writtenStat = await fs.stat(filePath);
        if (writtenStat.size === expectedWrittenBytes) {
          setCachedFileMeta(filePath, computeMetaForJsonlText(finalText, writtenStat));
        } else {
          deleteCachedFileMeta(filePath);
        }
      } catch {
        deleteCachedFileMeta(filePath);
      }
    } else {
      deleteCachedFileMeta(filePath);
    }

    if (existing === null) {
      await database.setDocumentStatus(root, docFolder, 'editable');
    }

    if (format === 'jsonl' && safeDoc === 'transcript') {
      try {
        const st = writtenStat || (await fs.stat(filePath));
        await indexSessionTranscript(root, database, {
          sessionId: safeSession,
          docName: safeDoc,
          filePath,
          content: finalText,
          mtimeMs: Math.floor(st.mtimeMs),
          size: st.size,
        });
      } catch (error) {
        logger.warn('session', '更新会话 FTS5 索引失败', {
          sessionId: safeSession,
          error,
        });
      }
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

  async function searchSessions(args = {}) {
    const root = getRoot();
    const {
      query = '',
      sessionId = '',
      excludeSessionId = '',
      limit = 10,
      maxMatchesPerSession = 3,
    } = args;
    if (typeof query !== 'string') {
      throw new Error('query 必须是字符串');
    }
    if (typeof sessionId !== 'string') {
      throw new Error('sessionId 必须是字符串');
    }
    if (typeof excludeSessionId !== 'string') {
      throw new Error('excludeSessionId 必须是字符串');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error('limit 必须是 1 到 50 的整数');
    }
    return searchSessionsFts(root, database, {
      query,
      sessionId,
      excludeSessionId,
      limit,
      maxMatchesPerSession,
      sessionCategory: SESSION_HISTORY_CATEGORY,
      enqueueWrite,
      isActive: () => {
        try {
          return getRoot() === root;
        } catch {
          return false;
        }
      },
    });
  }

  return { archiveSession, searchSessions };
}

module.exports = {
  SESSION_HISTORY_CATEGORY,
  MAX_TOTAL_ARCHIVE_BYTES,
  MAX_FULL_ARCHIVE_BYTES,
  sanitizeSessionId,
  invalidateSessionFileMeta,
  createWorkspaceSessionOps,
};
