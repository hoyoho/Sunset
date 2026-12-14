const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const database = require('../database');
const logger = require('../logger');
const {
  resolveWithinRoot,
  assertRealPathWithinRoot,
  isMetaPath,
  samePath,
} = require('./paths');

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

  const segments = relative.split(path.sep).filter(Boolean);
  if (
    segments.some(
      (segment) => segment.replace(/[. ]+$/, '').toLowerCase() === TRASH_SEGMENT
    )
  ) {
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

  await database.createDeleteTask(root, {
    taskId,
    targetPath: toRelative(root, target),
    trashPath: trashRelative,
    phase: 'created',
  });

  try {
    await fs.mkdir(path.dirname(trashPath), { recursive: true });
    await database.updateDeleteTask(root, taskId, 'moving');
    await fs.rename(target, trashPath);
    await database.updateDeleteTask(root, taskId, 'moved');

    await database.updateDeleteTask(root, taskId, 'deleting');
    await fs.rm(trashPath, { recursive: true, force: true });
    await fs.rm(path.dirname(trashPath), { recursive: true, force: true });

    await database.updateDeleteTask(root, taskId, 'cleaning_meta');
    if (typeof options.onCleanup === 'function') {
      await options.onCleanup();
    }

    await database.updateDeleteTask(root, taskId, 'done');
    await database.removeDeleteTask(root, taskId);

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
  await assertRealPathWithinRoot(root, trash);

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
      await database.updateDeleteTask(root, taskId, 'moving');
      await fs.rename(target, trash);
      await database.updateDeleteTask(root, taskId, 'moved');
    }

    if (await pathExists(trash)) {
      await database.updateDeleteTask(root, taskId, 'deleting');
      await fs.rm(trash, { recursive: true, force: true });
    }
    if (await pathExists(trashTaskDir)) {
      await fs.rm(trashTaskDir, { recursive: true, force: true });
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
      if (!trashExists && phase === 'failed') {
        await database.removeDeleteTask(root, task.taskId);
        retried.push({ taskId: task.taskId, ok: true });
      } else if (trashExists && !(await pathExists(target))) {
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
        referencedDirs.add(path.dirname(trash));
      }
    } catch {
      // ignore invalid task paths
    }
  }

  const trashRoot = path.join(root, TRASH_SEGMENT, 'trash');
  let removed = 0;

  try {
    const entries = await fs.readdir(trashRoot, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(trashRoot, entry.name);
      if (referencedDirs.has(fullPath)) continue;
      await fs.rm(fullPath, { recursive: true, force: true });
      removed += 1;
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
