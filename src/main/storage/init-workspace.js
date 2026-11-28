'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CATEGORY_NAMES, ISSUE_SUBDIRECTORIES } = require('../constants');
const { categoryDirectoryName, stripNumericPrefix } = require('./names');
const { atomicWriteFileSync } = require('./atomic-write');

function findOrCreateCategory(root, name, index) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory());
  } catch {
    entries = [];
  }
  const existing = entries.find((item) => stripNumericPrefix(item.name) === name);
  if (existing) {
    return { name: existing.name, created: false };
  }
  const dirName = categoryDirectoryName(index, name);
  fs.mkdirSync(path.join(root, dirName), { recursive: true });
  return { name: dirName, created: true };
}

/** 初始化工作区目录结构，返回新建/已存在数量 */
function initializeWorkspace(root) {
  fs.mkdirSync(root, { recursive: true });
  let created = 0;
  let existing = 0;
  const categories = [];
  CATEGORY_NAMES.forEach((name, index) => {
    const result = findOrCreateCategory(root, name, index);
    categories.push(result.name);
    if (result.created) created += 1;
    else existing += 1;
  });

  const issueDirName = categories[CATEGORY_NAMES.indexOf('问题跟踪')];
  const issueDir = path.join(root, issueDirName);
  for (const sub of ISSUE_SUBDIRECTORIES) {
    const dir = path.join(issueDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sub}.md`);
    if (!fs.existsSync(file)) {
      atomicWriteFileSync(file, '');
    }
  }
  return { created, existing, categories };
}

module.exports = { initializeWorkspace };
