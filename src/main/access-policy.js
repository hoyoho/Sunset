'use strict';

const path = require('node:path');
const { scanFolder } = require('./files');
const { getDocumentStatus } = require('./database');
const { getTypeForFolderPath } = require('./document-types');
const { getCapabilities } = require('./policy');

function assertInsideRoot(rootDir, folderPath) {
  if (typeof rootDir !== 'string' || typeof folderPath !== 'string') return false;
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(rootAbs, folderPath);
  const relative = path.relative(rootAbs, targetAbs);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** 目录状态：目录不存在、分类级节点或无版本时返回 null，不抛错 */
async function getFolderStatus(rootDir, folderPath) {
  if (!assertInsideRoot(rootDir, folderPath)) return null;
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(rootAbs, folderPath);
  const relative = path.relative(rootAbs, targetAbs);
  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.length < 2) return null;

  const type = getTypeForFolderPath(rootDir, folderPath);
  const scanned = await scanFolder(rootDir, folderPath, { versioned: type.versioned });
  if (!scanned.exists || !scanned.versions.length) return null;

  if (!type.versioned) return type.statuses.initial;
  const status = await getDocumentStatus(rootDir, scanned.versions[0].filePath);
  return status || type.statuses.initial;
}

/** 能力断言：能力来源统一为 policy.getCapabilities */
function requireCapability(rootDir, folderPath, key, message) {
  const caps = getCapabilities(rootDir, folderPath);
  if (!caps.capabilities[key]) {
    throw new Error(message || '当前目录不支持该操作');
  }
  return caps;
}

/** 状态能力断言：先取目录状态，再按状态校验 state[key] */
async function requireStateCapability(rootDir, folderPath, key, message) {
  const status = await getFolderStatus(rootDir, folderPath);
  const caps = getCapabilities(rootDir, folderPath, status);
  if (!caps.state[key]) {
    throw new Error(message || '当前状态不允许该操作');
  }
  return caps;
}

async function requireSourceWrite(rootDir, folderPath, { fromGui = false } = {}) {
  const caps = getCapabilities(rootDir, folderPath);
  const structured = caps.editMode === 'structured';
  if (structured && !fromGui) throw new Error('结构化文档请用 patch_entry');
  requireCapability(rootDir, folderPath, fromGui ? 'guiSourceEdit' : 'writeSource');
  await requireStateCapability(rootDir, folderPath, structured ? 'canWriteEntries' : 'canWriteSource');
  return { requireNoComments: structured };
}

module.exports = {
  requireCapability,
  getFolderStatus,
  requireStateCapability,
  requireSourceWrite
};
