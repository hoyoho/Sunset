const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { assertNotTimedOut } = require('./write-queue');

async function renameWithRetry(temp, target, beforeReplace) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (beforeReplace) await beforeReplace();
    try {
      await fs.rename(temp, target);
      return;
    } catch (error) {
      const transient =
        error &&
        (error.code === 'EPERM' ||
          error.code === 'EACCES' ||
          error.code === 'EBUSY');
      if (!transient || attempt === maxAttempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

async function writeFileAtomic(target, content, beforeReplace) {
  const isBuffer = Buffer.isBuffer(content);
  if (typeof target !== 'string' || (!isBuffer && typeof content !== 'string')) {
    throw new Error('参数无效');
  }
  assertNotTimedOut();

  let existingMode = null;
  if (process.platform !== 'win32') {
    try {
      const stat = await fs.stat(target);
      existingMode = stat.mode & 0o777;
    } catch {
      existingMode = null;
    }
  }

  const dir = path.dirname(target);
  const suffix = crypto.randomBytes(6).toString('hex');
  const temp = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${suffix}.tmp`
  );

  let handle = null;
  try {
    handle = await fs.open(temp, 'wx', existingMode ?? 0o600);
    await handle.writeFile(content, isBuffer ? undefined : 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    if (existingMode !== null) {
      await fs.chmod(temp, existingMode).catch(() => {});
    }
    await renameWithRetry(temp, target, async () => {
      assertNotTimedOut();
      if (beforeReplace) await beforeReplace();
    });
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close errors
      }
    }
    try {
      await fs.unlink(temp);
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
}

const TEMP_CLEANUP_MIN_AGE_MS = 60 * 1000;
const MAX_TEMP_CLEANUP_DEPTH = 12;

async function cleanupTempFiles(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir) return 0;

  const root = path.resolve(rootDir);
  const currentPidPrefix = `.tmp-${process.pid}-`;
  const now = Date.now();
  let removed = 0;

  async function walk(dir, depth = 0) {
    if (depth > MAX_TEMP_CLEANUP_DEPTH) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (
          entry.name === '.sunset' ||
          entry.name === '.git' ||
          entry.name === 'node_modules' ||
          entry.name.startsWith('.tmp-')
        ) {
          continue;
        }
        await walk(path.join(dir, entry.name), depth + 1);
        continue;
      }

      if (
        entry.isFile() &&
        entry.name.startsWith('.tmp-') &&
        entry.name.endsWith('.tmp')
      ) {
        if (entry.name.startsWith(currentPidPrefix)) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const stat = await fs.lstat(fullPath);
          if (stat.isSymbolicLink()) continue;
          if (now - stat.mtimeMs < TEMP_CLEANUP_MIN_AGE_MS) continue;
          await fs.unlink(fullPath);
          removed += 1;
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  await walk(root, 0);
  return removed;
}

module.exports = { writeFileAtomic, renameWithRetry, cleanupTempFiles };
