const path = require('node:path');
const logger = require('./logger');
const { samePath } = require('./storage/paths');

function normalizeRoot(rootDir) {
  return typeof rootDir === 'string' && rootDir
    ? path.resolve(rootDir)
    : null;
}

function createWorkspaceCleanup({
  cleanupTempFiles,
  cleanupTrash,
  enqueueWrite,
  isActiveRoot = () => true,
}) {
  let lastRoot = null;

  async function run(root) {
    if (!isActiveRoot(root)) return null;
    try {
      await cleanupTempFiles(root);
    } catch (error) {
      logger.warn('workspace-cleanup', '清理临时文件失败', { root, error });
    }
    if (!isActiveRoot(root)) return null;
    return enqueueWrite(
      root,
      async () => {
        if (!isActiveRoot(root)) return;
        try {
          await cleanupTrash(root);
        } catch (error) {
          logger.warn('workspace-cleanup', '清理回收站失败', { root, error });
        }
      },
      { timeoutMs: 0 }
    );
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
    if (lastRoot && samePath(root, lastRoot)) return null;

    lastRoot = root;
    return run(root).catch((error) => {
      logger.warn('workspace-cleanup', '调度后台清理任务失败', { root, error });
    });
  }

  return { mark, schedule };
}

module.exports = { createWorkspaceCleanup };
