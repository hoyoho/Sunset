const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SKIP_DIRS = new Set(['.sunset', '.git', 'node_modules']);

function tempName() {
  return `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`;
}

/** 异步原子写入：同目录临时文件独占创建，fsync 后 rename 覆盖目标 */
async function writeFileAtomic(targetPath, content, { beforeRename } = {}) {
  if (typeof targetPath !== 'string' || typeof content !== 'string') {
    throw new Error('参数无效');
  }
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, tempName());
  let handle = null;
  try {
    handle = await fs.open(tempPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    if (beforeRename) await beforeRename();
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* ignore */
      }
    }
    try {
      await fs.unlink(tempPath);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/** 递归清理遗留的 .tmp-* 临时文件，返回删除数量 */
async function cleanupTempFiles(rootDir) {
  const rootAbs = path.resolve(rootDir);
  let removed = 0;

  async function walk(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.tmp-')) continue;
        await walk(target);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith('.tmp-') || !entry.name.endsWith('.tmp')) continue;
      try {
        await fs.unlink(target);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  }

  await walk(rootAbs);
  return removed;
}

module.exports = { writeFileAtomic, cleanupTempFiles };
