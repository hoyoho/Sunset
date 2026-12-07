const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const database = require('../database');
const { resolveWithinRoot, assertRealPathWithinRoot } = require('./paths');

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
  return path.isAbsolute(relative)
    ? relative
    : path.join(root, ...String(relative).split('/'));
}

async function deleteWithTrash(rootDir, targetPath, options = {}) {
  const root = path.resolve(rootDir);
  const target = resolveWithinRoot(root, targetPath);
  await assertRealPathWithinRoot(root, target);
  const relative = path.relative(root, target);

  if (!relative) throw new Error('不能删除根目录');

  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.some((segment) => segment.toLowerCase() === TRASH_SEGMENT)) {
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
      .catch(() => {});
    throw error;
  }
}

async function retryDelete(rootDir, taskId) {
  const root = path.resolve(rootDir);
  const task = await database.getDeleteTask(root, taskId);
  if (!task) throw new Error('删除任务不存在');

  const target = resolveWithinRoot(root, fromRelative(root, task.targetPath));
  const trash = resolveWithinRoot(root, fromRelative(root, task.trashPath));
  await assertRealPathWithinRoot(root, target);
  await assertRealPathWithinRoot(root, trash);

  try {
    if (await pathExists(target)) {
      await fs.mkdir(path.dirname(trash), { recursive: true });
      await database.updateDeleteTask(root, taskId, 'moving');
      await fs.rename(target, trash);
      await database.updateDeleteTask(root, taskId, 'moved');
    }

    if (await pathExists(trash)) {
      await database.updateDeleteTask(root, taskId, 'deleting');
      await fs.rm(trash, { recursive: true, force: true });
      await fs.rm(path.dirname(trash), { recursive: true, force: true });
    }

    await database.updateDeleteTask(root, taskId, 'cleaning_meta');
    await database.removeDocumentState(root, target);
    await database.removeComments(root, target);

    await database.updateDeleteTask(root, taskId, 'done');
    await database.removeDeleteTask(root, taskId);

    return { taskId, deleted: true };
  } catch (error) {
    await database
      .updateDeleteTask(root, taskId, 'failed', error.code || 'E_IO')
      .catch(() => {});
    throw error;
  }
}

async function cleanupTrash(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir) {
    return { retried: [], removed: 0 };
  }

  const root = path.resolve(rootDir);
  const retried = [];

  for (const task of await database.listDeleteTasks(root)) {
    try {
      await retryDelete(root, task.taskId);
      retried.push({ taskId: task.taskId, ok: true });
    } catch (error) {
      retried.push({
        taskId: task.taskId,
        ok: false,
        error: error.message,
      });
    }
  }

  const remaining = await database.listDeleteTasks(root);
  const referencedDirs = new Set(
    remaining.map((task) => path.dirname(fromRelative(root, task.trashPath)))
  );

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
