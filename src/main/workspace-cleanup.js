const path = require('node:path');

function normalizeRoot(rootDir) {
  if (typeof rootDir !== 'string') return null;
  const text = rootDir.trim();
  if (!text) return null;
  return path.resolve(text);
}

/**
 * 工作区清理调度器。
 * 通过注入 cleanupTempFiles / cleanupTrash / enqueueWrite 复用清理实现，
 * 同一根目录连续调度只执行一次，避免重复扫描。
 */
function createWorkspaceCleanup({ cleanupTempFiles, cleanupTrash, enqueueWrite }) {
  let lastRoot = null;

  async function run(root) {
    // 清理失败不得阻塞工作区使用
    try {
      await cleanupTempFiles(root);
    } catch {
      /* 忽略临时文件清理失败 */
    }
    try {
      await cleanupTrash(root);
    } catch {
      /* 忽略回收站清理失败 */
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
    return Promise.resolve(enqueueWrite(root, () => run(root), { timeoutMs: 0 }))
      .catch(() => {});
  }

  return { mark, schedule };
}

module.exports = { createWorkspaceCleanup };
