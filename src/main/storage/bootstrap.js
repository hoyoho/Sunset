const path = require('node:path');
const fs = require('node:fs/promises');
const database = require('../database');
const { DEFAULT_FOLDERS } = require('../document-types');
const { assertRealPathWithinRoot } = require('./paths');
const { normalizeName } = require('./names');

const ISSUE_FOLDER_NAME = '问题跟踪';
const ISSUE_DOCUMENTS = ['需求变更', '缺陷记录', '综合问题'];
const MEMORY_FOLDER_NAME = '项目记忆';
const SHARED_MEMORY_DIR = '共享';

async function initializeIssueDocuments(rootDir, categoryDir) {
  await assertRealPathWithinRoot(rootDir, categoryDir);
  for (const name of ISSUE_DOCUMENTS) {
    const folder = path.join(categoryDir, name);
    await assertRealPathWithinRoot(rootDir, folder);
    await fs.mkdir(folder, { recursive: true });
    await assertRealPathWithinRoot(rootDir, folder);

    const target = path.join(folder, `${name}.md`);
    await assertRealPathWithinRoot(rootDir, target);
    try {
      await fs.writeFile(target, '', { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function initializeMemoryDirectories(rootDir, categoryDir) {
  await assertRealPathWithinRoot(rootDir, categoryDir);
  const sharedDir = path.join(categoryDir, SHARED_MEMORY_DIR);
  await assertRealPathWithinRoot(rootDir, sharedDir);
  await fs.mkdir(sharedDir, { recursive: true });
  await assertRealPathWithinRoot(rootDir, sharedDir);
}

async function initializeFolders(rootDir, folderNames = DEFAULT_FOLDERS) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('参数无效');
  }

  const baseDir = path.resolve(rootDir);
  const created = [];
  const existed = [];

  await fs.mkdir(baseDir, { recursive: true });
  await assertRealPathWithinRoot(baseDir, baseDir);

  let position = 0;

  for (const name of Array.isArray(folderNames) ? folderNames : []) {
    const trimmed = String(name).trim();
    if (!trimmed) continue;

    position += 1;
    const prefix = String(position).padStart(2, '0');
    const safeName = normalizeName(`${prefix}_${trimmed}`, { field: '目录名称' });

    const target = path.join(baseDir, safeName);
    await assertRealPathWithinRoot(baseDir, target);
    let alreadyExists = false;
    try {
      await fs.access(target);
      alreadyExists = true;
    } catch {
      alreadyExists = false;
    }

    await fs.mkdir(target, { recursive: true });
    await assertRealPathWithinRoot(baseDir, target);
    (alreadyExists ? existed : created).push(safeName);

    if (trimmed === ISSUE_FOLDER_NAME) {
      await initializeIssueDocuments(baseDir, target);
    } else if (trimmed === MEMORY_FOLDER_NAME) {
      await initializeMemoryDirectories(baseDir, target);
    }
  }

  await database.ensureDatabase(baseDir);

  return { dir: baseDir, created, existed };
}

module.exports = {
  ISSUE_DOCUMENTS,
  SHARED_MEMORY_DIR,
  initializeFolders,
};
