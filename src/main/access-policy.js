const files = require('./files');
const { getCapabilities } = require('./policy');

function requireCapability(rootDir, folderPath, key) {
  const caps = getCapabilities(rootDir, folderPath);
  if (!caps.capabilities || caps.capabilities[key] !== true) {
    throw new Error('当前目录不支持该操作');
  }
  return caps;
}

async function getFolderStatus(rootDir, folderPath) {
  const scan = await files.scanFolder(rootDir, folderPath);
  if (!scan.exists || !scan.versions || scan.versions.length === 0) {
    return null;
  }
  const state = await files.getDocumentState(rootDir, folderPath);
  return state.status || 'baseline';
}

function requireStateCapability(
  rootDir,
  folderPath,
  status,
  key,
  message = '当前状态不可执行该操作'
) {
  const caps = getCapabilities(rootDir, folderPath, status);
  if (!caps.state || caps.state[key] !== true) {
    throw new Error(message);
  }
  return caps;
}

module.exports = {
  requireCapability,
  getFolderStatus,
  requireStateCapability,
};
