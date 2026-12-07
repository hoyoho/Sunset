const { DEFAULT_FOLDERS } = require('./document-types');
const { initializeFolders } = require('./storage/bootstrap');
const { listFolders, scanFolder } = require('./storage/versions');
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
  saveComments,
  writeMarkdownContent,
} = require('./storage/markdown');
const { resolveMarkdownPath } = require('./storage/paths');
const database = require('./database');

module.exports = {
  DEFAULT_FOLDERS,
  initializeFolders,
  listFolders,
  scanFolder,
  createMarkdown,
  createDirectory,
  iterateFolder,
  assertWritableLatest,
  readMarkdown,
  saveComments,
  countComments: database.countComments,
  countCommentsForFiles: database.countCommentsForFiles,
  writeMarkdownContent,
  deleteDirectory,
  getDocumentState,
  setDocumentState,
  resolveMarkdownPath,
};
