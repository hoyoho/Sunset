const { DEFAULT_FOLDERS } = require('./document-types');
const { initializeFolders } = require('./storage/bootstrap');
const {
  listFolders,
  scanFolder,
  isVersionDirName,
  documentFolderOfFile,
} = require('./storage/versions');
const {
  createMarkdown,
  createDirectory,
  iterateFolder,
  deleteDirectory,
  getDocumentState,
  setDocumentState,
} = require('./storage/documents');
const {
  assertWritableLatest,
  readMarkdown,
  readMarkdownText,
  saveComments,
  writeMarkdownContent,
} = require('./storage/markdown');
const {
  readLogWindow,
  readLogLine,
  searchLogFile,
  invalidateLogIndex,
} = require('./storage/log-reader');
const { resolveMarkdownPath } = require('./storage/paths');
const database = require('./database');

module.exports = {
  DEFAULT_FOLDERS,
  initializeFolders,
  listFolders,
  scanFolder,
  isVersionDirName,
  documentFolderOfFile,
  createMarkdown,
  createDirectory,
  iterateFolder,
  assertWritableLatest,
  readMarkdown,
  readMarkdownText,
  readLogWindow,
  readLogLine,
  searchLogFile,
  invalidateLogIndex,
  saveComments,
  countComments: database.countComments,
  countCommentsForFiles: database.countCommentsForFiles,
  writeMarkdownContent,
  deleteDirectory,
  getDocumentState,
  setDocumentState,
  resolveMarkdownPath,
};
