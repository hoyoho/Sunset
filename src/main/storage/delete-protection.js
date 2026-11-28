'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createError } = require('../errors');
const { toRelativePosix } = require('./paths');

class DeleteProtection {
  constructor({ db, root, logger = null }) {
    this.db = db;
    this.root = path.resolve(root);
    this.logger = logger;
  }

  trashRoot() {
    return path.join(this.root, '.sunset', 'trash');
  }

  createTask(targetPath) {
    const taskId = `del-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const trashPath = path.join(this.trashRoot(), taskId, path.basename(targetPath));
    this.db.createDeleteTask({
      taskId,
      targetPath: toRelativePosix(this.root, targetPath),
      trashPath: toRelativePosix(this.root, trashPath)
    });
    return { taskId, trashPath };
  }

  moveToTrash(targetPath, trashPath) {
    fs.mkdirSync(path.dirname(trashPath), { recursive: true });
    try {
      fs.renameSync(targetPath, trashPath);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.cpSync(targetPath, trashPath, { recursive: true });
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  }

  cleanMetadata(targetRelative) {
    this.db.deleteDocumentStateUnder(targetRelative);
    this.db.deleteCommentsUnder(targetRelative);
  }

  async deletePath(targetPath) {
    if (!fs.existsSync(targetPath)) {
      throw createError('E_NOT_FOUND', '目标不存在');
    }
    const { taskId, trashPath } = this.createTask(targetPath);
    const targetRelative = toRelativePosix(this.root, targetPath);
    try {
      this.db.updateDeleteTask(taskId, 'moving');
      this.moveToTrash(targetPath, trashPath);
      this.db.updateDeleteTask(taskId, 'moved');
      this.db.updateDeleteTask(taskId, 'deleting');
      fs.rmSync(trashPath, { recursive: true, force: true });
      this.db.updateDeleteTask(taskId, 'cleaning_meta');
      this.cleanMetadata(targetRelative);
      this.db.updateDeleteTask(taskId, 'done');
      this.db.removeDeleteTask(taskId);
      return { taskId, deleted: true };
    } catch (error) {
      this.db.updateDeleteTask(taskId, 'failed', error.code || 'E_IO');
      throw error;
    }
  }

  async retryDelete(taskId) {
    const task = this.db.getDeleteTask(taskId);
    if (!task) throw createError('E_TASK_NOT_FOUND', '删除任务不存在');
    const targetPath = path.join(this.root, task.target_path);
    const trashPath = path.join(this.root, task.trash_path);
    try {
      if (fs.existsSync(targetPath) && !fs.existsSync(trashPath)) {
        this.db.updateDeleteTask(taskId, 'moving');
        this.moveToTrash(targetPath, trashPath);
      }
      this.db.updateDeleteTask(taskId, 'moved');
      if (fs.existsSync(trashPath)) {
        this.db.updateDeleteTask(taskId, 'deleting');
        fs.rmSync(trashPath, { recursive: true, force: true });
      }
      this.db.updateDeleteTask(taskId, 'cleaning_meta');
      this.cleanMetadata(task.target_path);
      this.db.updateDeleteTask(taskId, 'done');
      this.db.removeDeleteTask(taskId);
      return { taskId, deleted: true };
    } catch (error) {
      this.db.updateDeleteTask(taskId, 'failed', error.code || 'E_IO');
      throw error;
    }
  }

  /** 重试所有未完成任务，并清理未被任务引用的 trash 子目录 */
  async cleanupTrash() {
    const results = [];
    for (const task of this.db.listPendingDeleteTasks()) {
      try {
        await this.retryDelete(task.task_id);
        results.push({ taskId: task.task_id, ok: true });
      } catch (error) {
        results.push({ taskId: task.task_id, ok: false, error: error.message });
      }
    }
    const referenced = new Set(
      this.db.listDeleteTasks().map((task) => path.basename(path.dirname(path.join(this.root, task.trash_path))))
    );
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.trashRoot(), { withFileTypes: true }).filter((item) => item.isDirectory());
    } catch {
      dirs = [];
    }
    for (const dir of dirs) {
      if (!referenced.has(dir.name)) {
        fs.rmSync(path.join(this.trashRoot(), dir.name), { recursive: true, force: true });
      }
    }
    return results;
  }
}

module.exports = { DeleteProtection };
