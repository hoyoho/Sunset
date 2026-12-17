const fsNative = require('node:fs');
const path = require('node:path');
const logger = require('./logger');

function createWorkspaceWatcher(onChange) {
  let workspaceWatcher = null;
  let workspaceWatchRoot = null;
  let workspaceWatchTimer = null;

  function stopWorkspaceWatcher() {
    if (workspaceWatchTimer) {
      clearTimeout(workspaceWatchTimer);
      workspaceWatchTimer = null;
    }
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
      if (workspaceWatchRoot === rootDir) onChange({ kind: 'fs', rootDir });
    }, 180);
  }

  function startWorkspaceWatcher(rootDir) {
    const next =
      typeof rootDir === 'string' && rootDir ? path.resolve(rootDir) : null;

    if (workspaceWatcher && workspaceWatchRoot === next) return;
    stopWorkspaceWatcher();
    if (!next) return;

    try {
      workspaceWatcher = fsNative.watch(
        next,
        { recursive: true },
        (_event, filename) => {
          const name = Buffer.isBuffer(filename)
            ? filename.toString('utf8')
            : String(filename || '');
          if (!name) return;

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

          if (workspaceWatchRoot === next) scheduleWorkspaceFsChange(next);
        }
      );
      workspaceWatcher.on('error', (error) => {
        logger.warn('watcher', '工作区文件监听出错，已停止监听', { error });
        stopWorkspaceWatcher();
      });
      workspaceWatchRoot = next;
    } catch (error) {
      logger.warn('watcher', '启动工作区文件监听失败', { error, rootDir: next });
      workspaceWatcher = null;
      workspaceWatchRoot = null;
    }
  }

  return { start: startWorkspaceWatcher, stop: stopWorkspaceWatcher };
}

module.exports = { createWorkspaceWatcher };
