'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function tempName() {
  return `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`;
}

/** 原子写入：同目录临时文件 -> 写入并 fsync -> rename 覆盖 */
function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, tempName());
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w');
    fs.writeFileSync(fd, content ?? '', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

module.exports = { atomicWriteFileSync, tempName };
