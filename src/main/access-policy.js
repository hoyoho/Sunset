const files = require('./files');
const { getCapabilities } = require('./policy');

function requireCapability(rootDir, folderPath, key, status) {
  const caps = getCapabilities(rootDir, folderPath, status);
  if (!caps.capabilities || caps.capabilities[key] !== true) {
    throw Object.assign(new Error('当前目录不支持该操作'), {
      code: 'CAPABILITY_DENIED', recovery: { tool: 'get_info' },
    });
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
    throw Object.assign(new Error(message), {
      code: 'STATE_NOT_ALLOWED', recovery: { tool: 'get_info', status },
    });
  }
  return caps;
}

module.exports = {
  requireCapability,
  getFolderStatus,
  requireStateCapability,
};
