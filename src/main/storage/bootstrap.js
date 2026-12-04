const fs = require('node:fs/promises');
const path = require('node:path');
const { DEFAULT_FOLDERS } = require('../document-types');
const database = require('../database');
const { assertRealPathWithinRoot } = require('./paths');

const ISSUE_CATEGORY = '问题跟踪';
const ISSUE_DOCUMENTS = ['需求变更', '缺陷记录', '综合问题'];

/** 为问题跟踪分类创建三个子目录及同名空 Markdown 文件 */
async function initializeIssueDocuments(baseDir, issueDir) {
  for (const name of ISSUE_DOCUMENTS) {
    const target = path.join(issueDir, name);
    await fs.mkdir(target, { recursive: true });
    await assertRealPathWithinRoot(baseDir, target);
    const file = path.join(target, `${name}.md`);
    try {
      await fs.writeFile(file, '', { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

/**
 * 初始化工作区：按序号前缀创建默认分类目录，遇到问题跟踪时补齐子目录与空文件，
 * 最后初始化元数据库。返回 { dir, created, existed } 名称数组。
 */
async function initializeFolders(rootDir, folderNames = DEFAULT_FOLDERS) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('工作区目录不能为空');
  }
  const baseDir = path.resolve(rootDir);
  await fs.mkdir(baseDir, { recursive: true });

  const names = Array.isArray(folderNames) ? folderNames : [];
  const created = [];
  const existed = [];
  let position = 0;

  for (const raw of names) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    position += 1;
    const dirName = path.basename(`${String(position).padStart(2, '0')}_${name}`);
    const target = path.join(baseDir, dirName);

    let alreadyExists = true;
    try {
      await fs.access(target);
    } catch {
      alreadyExists = false;
    }
    await fs.mkdir(target, { recursive: true });
    await assertRealPathWithinRoot(baseDir, target);

    if (alreadyExists) existed.push(dirName);
    else created.push(dirName);

    if (name === ISSUE_CATEGORY) {
      await initializeIssueDocuments(baseDir, target);
    }
  }

  await database.ensureDatabase(baseDir);
  return { dir: baseDir, created, existed };
}

module.exports = { initializeFolders, ISSUE_DOCUMENTS };
