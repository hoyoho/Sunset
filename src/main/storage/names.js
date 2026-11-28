'use strict';

function stripNumericPrefix(name) {
  return String(name ?? '').replace(/^\d+_/, '');
}

function categoryDirectoryName(index, name) {
  return `${String(index + 1).padStart(2, '0')}_${name}`;
}

function parseVersionedFileName(fileName) {
  const match = /^(.+)_v(\d+(?:\.\d+)*)\.md$/.exec(String(fileName ?? ''));
  if (!match) return null;
  return { base: match[1], version: match[2], fileName };
}

function compareZh(a, b) {
  return String(a).localeCompare(String(b), 'zh-CN');
}

module.exports = {
  stripNumericPrefix,
  categoryDirectoryName,
  parseVersionedFileName,
  compareZh
};
