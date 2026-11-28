'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { IGNORED_SEGMENTS } = require('./constants');
const { DeleteProtection } = require('./storage/delete-protection');

/** 递归清理残留的 .tmp 临时文件 */
function cleanupTempFiles(root) {
  let removed = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_SEGMENTS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && /^\.tmp-.*\.tmp$/i.test(entry.name)) {
        try {
          fs.unlinkSync(path.join(dir, entry.name));
          removed += 1;
        } catch {
          /* ignore */
        }
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return removed;
}

async function cleanupWorkspace(root, db) {
  const removedTemp = cleanupTempFiles(root);
  const guard = new DeleteProtection({ db, root });
  const trash = await guard.cleanupTrash();
  return { removedTemp, trash };
}

module.exports = { cleanupTempFiles, cleanupWorkspace, DeleteProtection };
