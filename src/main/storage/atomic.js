const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

async function writeFileAtomic(target, content) {
  if (typeof target !== 'string' || typeof content !== 'string') {
    throw new Error('参数无效');
  }

  const dir = path.dirname(target);
  const suffix = crypto.randomBytes(6).toString('hex');
  const temp = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${suffix}.tmp`
  );

  let handle = null;
  try {
    handle = await fs.open(temp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temp, target);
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

async function cleanupTempFiles(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir) return 0;

  const root = path.resolve(rootDir);
  let removed = 0;

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (
          entry.name === '.sunset' ||
          entry.name === '.git' ||
          entry.name === 'node_modules' ||
          entry.name.startsWith('.tmp-')
        ) {
          continue;
        }
        await walk(path.join(dir, entry.name));
        continue;
      }

      if (
        entry.isFile() &&
        entry.name.startsWith('.tmp-') &&
        entry.name.endsWith('.tmp')
      ) {
        try {
          await fs.unlink(path.join(dir, entry.name));
          removed += 1;
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  await walk(root);
  return removed;
}

module.exports = { writeFileAtomic, cleanupTempFiles };
