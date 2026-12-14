const path = require('node:path');
const logger = require('./logger');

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
    } catch (error) {
      logger.warn('workspace-cleanup', '清理临时文件失败', { root, error });
    }
    try {
      await cleanupTrash(root);
    } catch (error) {
      logger.warn('workspace-cleanup', '清理回收站失败', { root, error });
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
    }).catch((error) => {
      logger.warn('workspace-cleanup', '调度后台清理任务失败', { root, error });
    });
  }

  return { mark, schedule };
}

module.exports = { createWorkspaceCleanup, normalizeRoot };
