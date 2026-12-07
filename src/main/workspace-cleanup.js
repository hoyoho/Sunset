const path = require('node:path');

function normalizeRoot(rootDir) {
  return typeof rootDir === 'string' && rootDir
    ? path.resolve(rootDir)
    : null;
}

function createWorkspaceCleanup({
  cleanupTempFiles,
  cleanupTrash,
  enqueueWrite,
}) {
  let lastRoot = null;

  async function run(root) {
    try {
      await cleanupTempFiles(root);
    } catch {
      // cleanup failures must not block workspace usage
    }
    try {
      await cleanupTrash(root);
    } catch {
      // cleanup failures must not block workspace usage
    }
  }

  function mark(rootDir) {
    lastRoot = normalizeRoot(rootDir);
  }

  function schedule(rootDir) {
    const root = normalizeRoot(rootDir);

    if (!root) {
      lastRoot = null;
      return null;
    }
    if (root === lastRoot) return null;

    lastRoot = root;
    return enqueueWrite(root, () => run(root), {
      timeoutMs: 0,
    }).catch(() => {});
  }

  return { mark, schedule };
}

module.exports = { createWorkspaceCleanup, normalizeRoot };
