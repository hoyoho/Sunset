const { DEFAULT_FOLDERS, STATUS_LABELS, getDocumentType, getTypeForFolderPath } = require('./document-types');
const { initializeFolders, ISSUE_DOCUMENTS } = require('./storage/bootstrap');
const { FILE_PATTERN, compareVersions, nextVersion, listFolders, scanFolder } = require('./storage/versions');
const {
  createMarkdown,
  createDirectory,
  iterateFolder,
  deleteDirectory,
  getDocumentState,
  setDocumentState
} = require('./storage/documents');
const {
  assertWritableLatest,
  writeMarkdownContent,
  readMarkdown,
  saveComments
} = require('./storage/markdown');
const { countComments, countCommentsForFiles } = require('./database');

/**
 * 存储层门面：汇总类型解析、工作区初始化、版本扫描、
 * 文档/目录操作、Markdown 读写与评论计数。
 * 所有函数由调用方显式传入 rootDir，不再持有实例状态。
 */
module.exports = {
  DEFAULT_FOLDERS,
  STATUS_LABELS,
  getDocumentType,
  getTypeForFolderPath,
  initializeFolders,
  ISSUE_DOCUMENTS,
  FILE_PATTERN,
  compareVersions,
  nextVersion,
  listFolders,
  scanFolder,
  createMarkdown,
  createDirectory,
  iterateFolder,
  deleteDirectory,
  getDocumentState,
  setDocumentState,
  assertWritableLatest,
  writeMarkdownContent,
  readMarkdown,
  saveComments,
  countComments,
  countCommentsForFiles
};
