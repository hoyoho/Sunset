const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const database = require('../database');
const { assertRealPathWithinRoot, resolveWithinRoot } = require('./paths');

const TRASH_SEGMENT = '.sunset';

function createTaskId() {
  return `del-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 相对 POSIX 路径（写入数据库） */
function toRelative(rootDir, targetPath) {
  const root = path.resolve(String(rootDir));
  const target = path.resolve(String(targetPath));
  return path.relative(root, target).split(path.sep).join('/');
}

/** 数据库相对路径 -> 绝对路径，并校验不超出工作区 */
function fromRelative(rootDir, relativePath) {
  const root = path.resolve(String(rootDir));
  const target = String(relativePath ?? '').split('/').join(path.sep);
  return resolveWithinRoot(root, target);
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function moveToTrash(targetPath, trashPath) {
  await fs.mkdir(path.dirname(trashPath), { recursive: true });
  try {
    await fs.rename(targetPath, trashPath);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fs.cp(targetPath, trashPath, { recursive: true });
    await fs.rm(targetPath, { recursive: true, force: true });
  }
}

async function cleanMetadata(rootDir, relativePath) {
  await database.removeDocumentState(rootDir, relativePath);
  await database.removeComments(rootDir, relativePath);
}

/**
 * 带回收站的删除：创建删除任务并逐阶段推进状态。
 * 删除失败时任务保留为 failed，可稍后 retryDelete 幂等重放。
 */
async function deleteWithTrash(rootDir, targetPath, options = {}) {
  const root = path.resolve(String(rootDir));
  const target = path.resolve(root, String(targetPath ?? ''));

  if (target === root) throw new Error('不能删除工作区根目录');
  const relative = path.relative(root, target);
  if (!relative) throw new Error('不能删除工作区根目录');
  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.some((segment) => segment.toLowerCase() === TRASH_SEGMENT)) {
    throw new Error('不能删除应用元数据目录');
  }
  const absolute = resolveWithinRoot(root, target);
  if (!(await pathExists(absolute))) throw new Error('目录不存在');
  await assertRealPathWithinRoot(root, absolute);

  const taskId = createTaskId();
  const trashRoot = path.join(root, TRASH_SEGMENT, 'trash');
  const trashPath = path.join(trashRoot, taskId, path.basename(absolute));

  await database.createDeleteTask(root, {
    taskId,
    targetPath: toRelative(root, absolute),
    trashPath: toRelative(root, trashPath)
  });

  try {
    await fs.mkdir(path.dirname(trashPath), { recursive: true });
    await database.updateDeleteTask(root, taskId, 'moving');
    await moveToTrash(absolute, trashPath);
    await database.updateDeleteTask(root, taskId, 'moved');

    await database.updateDeleteTask(root, taskId, 'deleting');
    await fs.rm(absolute, { recursive: true, force: true });
    await fs.rm(path.dirname(trashPath), { recursive: true, force: true });

    await database.updateDeleteTask(root, taskId, 'cleaning_meta');
    if (typeof options.onCleanup === 'function') {
      await options.onCleanup();
    } else {
      await cleanMetadata(root, relative);
    }

    await database.updateDeleteTask(root, taskId, 'done');
    await database.removeDeleteTask(root, taskId);
    return {
      deleted: true,
      taskId,
      targetPath: toRelative(root, absolute),
      trashPath: toRelative(root, trashPath)
    };
  } catch (error) {
    try {
      await database.updateDeleteTask(root, taskId, 'failed', error.code || 'E_IO');
    } catch {
      /* 任务状态更新失败不得覆盖原始错误 */
    }
    throw error;
  }
}

/**
 * 按任务记录幂等重放删除：
 * 根据目标/回收站当前的实际存在情况补做移动、删除与元数据清理。
 */
async function retryDelete(rootDir, taskId) {
  const root = path.resolve(String(rootDir));
  const task = await database.getDeleteTask(root, taskId);
  if (!task) throw new Error('删除任务不存在');

  const targetPath = fromRelative(root, task.targetPath);
  const trashPath = fromRelative(root, task.trashPath);
  const trashDir = path.dirname(trashPath);

  try {
    const targetExists = await pathExists(targetPath);
    const trashExists = await pathExists(trashPath);

    if (targetExists && !trashExists) {
      await database.updateDeleteTask(root, taskId, 'moving');
      await moveToTrash(targetPath, trashPath);
    }
    await database.updateDeleteTask(root, taskId, 'moved');

    if (await pathExists(trashPath)) {
      await database.updateDeleteTask(root, taskId, 'deleting');
      await fs.rm(trashPath, { recursive: true, force: true });
      await fs.rm(trashDir, { recursive: true, force: true });
    }
    if (await pathExists(targetPath)) {
      await fs.rm(targetPath, { recursive: true, force: true });
    }

    await database.updateDeleteTask(root, taskId, 'cleaning_meta');
    await cleanMetadata(root, task.targetPath);
    await database.updateDeleteTask(root, taskId, 'done');
    await database.removeDeleteTask(root, taskId);
    return { deleted: true, taskId };
  } catch (error) {
    try {
      await database.updateDeleteTask(root, taskId, 'failed', error.code || 'E_IO');
    } catch {
      /* 任务状态更新失败不得覆盖原始错误 */
    }
    throw error;
  }
}

/**
 * 先重试所有未完成删除任务，再清理 .sunset/trash 下未被任务引用的子目录。
 */
async function cleanupTrash(rootDir) {
  const root = path.resolve(String(rootDir));
  const retried = [];
  for (const task of await database.listDeleteTasks(root)) {
    try {
      await retryDelete(root, task.taskId);
      retried.push({ taskId: task.taskId, ok: true });
    } catch (error) {
      retried.push({ taskId: task.taskId, ok: false, error: error.message });
    }
  }

  const referenced = new Set();
  for (const task of await database.listDeleteTasks(root)) {
    try {
      referenced.add(path.dirname(fromRelative(root, task.trashPath)).toLowerCase());
    } catch {
      /* 任务路径损坏时忽略该引用 */
    }
  }

  const trashRoot = path.join(root, TRASH_SEGMENT, 'trash');
  let entries = [];
  try {
    entries = await fs.readdir(trashRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(trashRoot, entry.name);
    if (referenced.has(path.resolve(dirPath).toLowerCase())) continue;
    try {
      await fs.rm(dirPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* 删除失败静默忽略 */
    }
  }

  return { retried, removed };
}

module.exports = {
  deleteWithTrash,
  retryDelete,
  cleanupTrash
};
