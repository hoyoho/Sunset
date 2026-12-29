const fsNative = require('node:fs');
const path = require('node:path');
const { samePath } = require('./storage/paths');
const logger = require('./logger');

const MAX_WATCHER_RETRIES = 3;

function createWorkspaceWatcher(onChange) {
  let workspaceWatcher = null;
  let workspaceWatchRoot = null;
  let workspaceWatchTimer = null;
  let restartTimer = null;
  let retryCount = 0;

  function stopWorkspaceWatcher({ keepRetries = false } = {}) {
    if (workspaceWatchTimer) {
      clearTimeout(workspaceWatchTimer);
      workspaceWatchTimer = null;
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (!keepRetries) retryCount = 0;
    if (workspaceWatcher) {
      try {
        workspaceWatcher.close();
      } catch {
        // ignore watcher close errors
      }
      workspaceWatcher = null;
    }
    workspaceWatchRoot = null;
  }

  function scheduleWorkspaceFsChange(rootDir) {
    if (workspaceWatchTimer) clearTimeout(workspaceWatchTimer);
    workspaceWatchTimer = setTimeout(() => {
      workspaceWatchTimer = null;
      if (workspaceWatchRoot && samePath(workspaceWatchRoot, rootDir)) {
        onChange({ kind: 'fs', rootDir });
      }
    }, 180);
  }

  function scheduleRetry(failedRoot) {
    if (!failedRoot || retryCount >= MAX_WATCHER_RETRIES) return;
    retryCount += 1;
    const delayMs = 1000 * retryCount;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (fsNative.existsSync(failedRoot)) {
        startWorkspaceWatcher(failedRoot, { isRetry: true });
      }
    }, delayMs);
  }

  function startWorkspaceWatcher(rootDir, { isRetry = false } = {}) {
    const next =
      typeof rootDir === 'string' && rootDir ? path.resolve(rootDir) : null;

    if (workspaceWatcher && workspaceWatchRoot && next && samePath(workspaceWatchRoot, next)) {
      return;
    }
    stopWorkspaceWatcher({ keepRetries: isRetry });
    if (!next) return;

    try {
      workspaceWatcher = fsNative.watch(
        next,
        { recursive: true },
        (_event, filename) => {
          const name = Buffer.isBuffer(filename)
            ? filename.toString('utf8')
            : String(filename || '');
          // filename 为空时通常是操作系统事件缓冲区溢出通知，仍应触发一次刷新避免漏变更
          if (!name) {
            if (workspaceWatchRoot && samePath(workspaceWatchRoot, next)) {
              retryCount = 0;
              scheduleWorkspaceFsChange(next);
            }
            return;
          }

          const segments = name.split(/[\\/]+/);
          if (
            segments.some(
              (segment) =>
                segment === '.sunset' ||
                segment === '.git' ||
                segment === 'node_modules' ||
                segment.startsWith('.tmp-')
            )
          ) {
            return;
          }
          if (
            /\.(tmp|swp|swx)$/i.test(name) ||
            /(^|[\\/])~\$/.test(name) ||
            /(^|[\\/])\.DS_Store$/.test(name) ||
            /(^|[\\/])Thumbs\.db$/i.test(name)
          ) {
            return;
          }

          if (workspaceWatchRoot && samePath(workspaceWatchRoot, next)) {
            retryCount = 0;
            scheduleWorkspaceFsChange(next);
          }
        }
      );
      workspaceWatcher.on('error', (error) => {
        logger.warn('watcher', '工作区文件监听出错，尝试恢复', { error, retryCount });
        const failedRoot = workspaceWatchRoot;
        stopWorkspaceWatcher({ keepRetries: true });
        scheduleRetry(failedRoot);
      });
      workspaceWatchRoot = next;
    } catch (error) {
      logger.warn('watcher', '启动工作区文件监听失败', { error, rootDir: next, retryCount });
      workspaceWatcher = null;
      workspaceWatchRoot = null;
      if (isRetry) {
        scheduleRetry(next);
      }
    }
  }

  return { start: startWorkspaceWatcher, stop: stopWorkspaceWatcher };
}

module.exports = { createWorkspaceWatcher };
