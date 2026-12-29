const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const database = require('../database');
const logger = require('../logger');
const {
  resolveWithinRoot,
  assertRealPathWithinRoot,
  isMetaPath,
  pathKey,
  samePath,
} = require('./paths');
const { renameWithRetry } = require('./atomic');
const { assertNotTimedOut } = require('./write-queue');

const TRASH_SEGMENT = '.sunset';

function createTaskId() {
  return `del-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function toRelative(root, target) {
  return path.relative(root, target).split(path.sep).join('/');
}

function fromRelative(root, relative) {
  const rel = String(relative ?? '').trim();
  if (!rel || path.isAbsolute(rel)) {
    throw new Error('删除任务路径无效');
  }
  return path.resolve(root, ...rel.split('/'));
}

function isSafeTaskId(taskId) {
  const id = String(taskId ?? '').trim();
  return (
    Boolean(id) &&
    id !== '.' &&
    id !== '..' &&
    !/[\\/\u0000-\u001f]/.test(id)
  );
}

function isSafeTrashTarget(root, trashPath, taskId) {
  if (!isSafeTaskId(taskId)) return false;
  const trashTaskDir = path.resolve(root, TRASH_SEGMENT, 'trash', String(taskId));
  const resolvedTrash = path.resolve(trashPath);
  const parent = path.dirname(resolvedTrash);
  if (!samePath(parent, trashTaskDir)) return false;
  if (samePath(resolvedTrash, trashTaskDir) || samePath(resolvedTrash, root)) {
    return false;
  }
  const base = path.basename(resolvedTrash);
  return Boolean(base && base !== '.' && base !== '..');
}

async function deleteWithTrash(rootDir, targetPath, options = {}) {
  const root = path.resolve(rootDir);
  const target = resolveWithinRoot(root, targetPath);
  await assertRealPathWithinRoot(root, target);
  const relative = path.relative(root, target);

  if (!relative) throw new Error('不能删除根目录');

  if (isMetaPath(root, target)) {
    throw new Error('不能删除应用元数据目录');
  }
  if (!(await pathExists(target))) {
    throw new Error('目录不存在');
  }

  const taskId = createTaskId();
  const trashPath = path.join(
    root,
    TRASH_SEGMENT,
    'trash',
    taskId,
    path.basename(target)
  );
  const trashRelative = toRelative(root, trashPath);

  assertNotTimedOut();
  await database.createDeleteTask(root, {
    taskId,
    targetPath: toRelative(root, target),
    trashPath: trashRelative,
    phase: 'created',
  });

  try {
    await fs.mkdir(path.dirname(trashPath), { recursive: true });
    await assertRealPathWithinRoot(root, path.dirname(trashPath), { allowMeta: true });
    assertNotTimedOut();
    await database.updateDeleteTask(root, taskId, 'moving');
    await renameWithRetry(target, trashPath, () => assertNotTimedOut());
    await database.updateDeleteTask(root, taskId, 'moved');

    await database.updateDeleteTask(root, taskId, 'deleting');
    let rmFailed = false;
    try {
      await fs.rm(trashPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await fs.rm(path.dirname(trashPath), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (rmError) {
      rmFailed = true;
      logger.warn('delete-protection', '清理回收站文件失败，将由后续清理兜底', {
        taskId,
        error: rmError,
      });
    }

    await database.updateDeleteTask(root, taskId, 'cleaning_meta');
    // 写操作超时宽限期后可能已有新请求重建同名目标：仅在未超时且目标仍不存在时清理元数据，避免误伤新建文档
    let timedOutBeforeCleanup = false;
    try {
      assertNotTimedOut();
    } catch {
      timedOutBeforeCleanup = true;
    }
    if (
      !timedOutBeforeCleanup &&
      typeof options.onCleanup === 'function' &&
      !(await pathExists(target))
    ) {
      await options.onCleanup();
    }

    if (timedOutBeforeCleanup) {
      return {
        deleted: true,
        taskId,
        targetPath: toRelative(root, target),
        trashPath: trashRelative,
      };
    }

    if (!rmFailed) {
      await database.updateDeleteTask(root, taskId, 'done');
      await database.removeDeleteTask(root, taskId);
    } else {
      await database.updateDeleteTask(root, taskId, 'deleting', 'E_RM_DEFERRED');
    }

    return {
      deleted: true,
      taskId,
      targetPath: toRelative(root, target),
      trashPath: trashRelative,
    };
  } catch (error) {
    await database
      .updateDeleteTask(root, taskId, 'failed', error.code || 'E_IO')
      .catch((dbError) => {
        logger.warn('delete-protection', '更新删除任务失败状态出错', {
          taskId,
          error: dbError,
        });
      });
    throw error;
  }
}

async function retryDelete(rootDir, taskId, options = {}) {
  const root = path.resolve(rootDir);
  const task = await database.getDeleteTask(root, taskId);
  if (!task) throw new Error('删除任务不存在');

  const target = resolveWithinRoot(root, fromRelative(root, task.targetPath));
  if (samePath(target, root) || isMetaPath(root, target)) {
    throw new Error('删除任务目标路径不安全');
  }
  const trash = resolveWithinRoot(root, fromRelative(root, task.trashPath));
  if (!isSafeTrashTarget(root, trash, task.taskId)) {
    throw new Error('删除任务回收站路径不安全');
  }
  await assertRealPathWithinRoot(root, target);
  await assertRealPathWithinRoot(root, trash, { allowMeta: true });

  const trashTaskDir = path.resolve(root, TRASH_SEGMENT, 'trash', String(task.taskId));
  const phase = String(task.phase || '');
  const canMoveFromTarget =
    options.allowMove !== false &&
    (phase === 'created' ||
      phase === 'moving' ||
      (phase === 'failed' && options.manual === true && !(await pathExists(trash))));

  try {
    if (canMoveFromTarget && (await pathExists(target))) {
      await fs.mkdir(trashTaskDir, { recursive: true });
      await assertRealPathWithinRoot(root, trashTaskDir, { allowMeta: true });
      await database.updateDeleteTask(root, taskId, 'moving');
      await renameWithRetry(target, trash);
      await database.updateDeleteTask(root, taskId, 'moved');
    }

    if (await pathExists(trash)) {
      await database.updateDeleteTask(root, taskId, 'deleting');
      await fs.rm(trash, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    if (await pathExists(trashTaskDir)) {
      await fs.rm(trashTaskDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    // Only remove document metadata when target no longer exists (i.e. delete actually happened)
    if (!(await pathExists(target))) {
      await database.updateDeleteTask(root, taskId, 'cleaning_meta');
      await database.removeDocumentState(root, target);
      await database.removeComments(root, target);
    }

    await database.updateDeleteTask(root, taskId, 'done');
    await database.removeDeleteTask(root, taskId);

    return { taskId, deleted: true };
  } catch (error) {
    await database
      .updateDeleteTask(root, taskId, 'failed', error.code || 'E_IO')
      .catch((dbError) => {
        logger.warn('delete-protection', '更新删除任务失败状态出错', {
          taskId,
          error: dbError,
        });
      });
    throw error;
  }
}

async function cleanupTrash(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir) {
    return { retried: [], removed: 0 };
  }

  const root = path.resolve(rootDir);
  const retried = [];
  const AUTO_RESUME_PHASES = new Set(['moved', 'deleting', 'cleaning_meta']);

  for (const task of await database.listDeleteTasks(root)) {
    try {
      const phase = String(task.phase || '');
      if (AUTO_RESUME_PHASES.has(phase)) {
        await retryDelete(root, task.taskId, { allowMove: false });
        retried.push({ taskId: task.taskId, ok: true });
        continue;
      }

      // Never delete an intact target for failed/created/moving tasks automatically
      const target = resolveWithinRoot(root, fromRelative(root, task.targetPath));
      if (samePath(target, root) || isMetaPath(root, target)) {
        throw new Error('删除任务目标路径不安全');
      }
      const trash = resolveWithinRoot(root, fromRelative(root, task.trashPath));
      if (!isSafeTrashTarget(root, trash, task.taskId)) {
        throw new Error('删除任务回收站路径不安全');
      }
      const trashExists = await pathExists(trash);
      const targetExists = await pathExists(target);
      if (!trashExists && phase === 'failed') {
        if (!targetExists) {
          await database.removeDocumentState(root, target);
          await database.removeComments(root, target);
        }
        await database.removeDeleteTask(root, task.taskId);
        retried.push({ taskId: task.taskId, ok: true });
      } else if (!trashExists && (phase === 'created' || phase === 'moving')) {
        const updatedMs = task.updatedAt
          ? Date.parse(String(task.updatedAt).replace(' ', 'T'))
          : NaN;
        if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > 5 * 60 * 1000) {
          if (!targetExists) {
            await database.removeDocumentState(root, target);
            await database.removeComments(root, target);
          }
          await database.removeDeleteTask(root, task.taskId);
          retried.push({ taskId: task.taskId, ok: true });
        }
      } else if (trashExists && targetExists && phase === 'failed') {
        await assertRealPathWithinRoot(root, path.dirname(trash), { allowMeta: true });
        await fs.rm(path.dirname(trash), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        await database.removeDeleteTask(root, task.taskId);
        retried.push({ taskId: task.taskId, ok: true });
      } else if (trashExists && !targetExists) {
        await retryDelete(root, task.taskId, { allowMove: false });
        retried.push({ taskId: task.taskId, ok: true });
      }
    } catch (error) {
      retried.push({
        taskId: task.taskId,
        ok: false,
        error: error.message,
      });
    }
  }

  const remaining = await database.listDeleteTasks(root);
  const referencedDirs = new Set();
  for (const task of remaining) {
    try {
      const trash = resolveWithinRoot(root, fromRelative(root, task.trashPath));
      if (isSafeTrashTarget(root, trash, task.taskId)) {
        referencedDirs.add(pathKey(path.dirname(trash)));
      }
    } catch {
      // ignore invalid task paths
    }
  }

  const trashRoot = path.join(root, TRASH_SEGMENT, 'trash');
  let removed = 0;

  try {
    await assertRealPathWithinRoot(root, trashRoot, { allowMeta: true });
    const entries = await fs.readdir(trashRoot, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(trashRoot, entry.name);
      if (referencedDirs.has(pathKey(fullPath))) continue;
      try {
        await assertRealPathWithinRoot(root, fullPath, { allowMeta: true });
        await fs.rm(fullPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        removed += 1;
      } catch (rmErr) {
        logger.warn('delete-protection', '清理孤儿回收站目录失败', {
          fullPath,
          error: rmErr,
        });
      }
    }
  } catch {
    // trash directory does not exist or cannot be read
  }

  return { retried, removed };
}

module.exports = {
  deleteWithTrash,
  retryDelete,
  cleanupTrash,
};
