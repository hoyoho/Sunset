'use strict';

const crypto = require('node:crypto');
const { FIELDS, REQUIRED } = require('./entry-schemas');

function nextSequentialId(content, prefix) {
  const pattern = new RegExp(`${prefix}-(\\d+)`, 'g');
  let max = 0;
  let match;
  while ((match = pattern.exec(content)) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

function nextMemoryId() {
  return `mem-${crypto.randomBytes(4).toString('hex')}`;
}

const CONFIGS = {
  'test-case': {
    fixedRows: [{ key: 'id', label: 'ID' }],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['test-case'],
    nextId: (content) => nextSequentialId(content, 'TC'),
    immutableKeys: []
  },
  'system-requirement': {
    fixedRows: [
      { key: 'id', label: 'ID' },
      { key: 'level', label: '层级', value: 'SR' }
    ],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['system-requirement'],
    nextId: (content) => nextSequentialId(content, 'SR'),
    immutableKeys: []
  },
  'allocated-requirement': {
    fixedRows: [
      { key: 'id', label: 'ID' },
      { key: 'level', label: '层级', value: 'AR' }
    ],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['allocated-requirement'],
    nextId: (content) => nextSequentialId(content, 'AR'),
    immutableKeys: []
  },
  'change-request': {
    fixedRows: [{ key: 'id', label: 'ID' }],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['change-request'],
    nextId: (content) => nextSequentialId(content, 'CHANGE'),
    immutableKeys: []
  },
  'bug-record': {
    fixedRows: [{ key: 'id', label: 'ID' }],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['bug-record'],
    nextId: (content) => nextSequentialId(content, 'BUG'),
    immutableKeys: []
  },
  'issue-record': {
    fixedRows: [{ key: 'id', label: 'ID' }],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['issue-record'],
    nextId: (content) => nextSequentialId(content, 'ISSUE'),
    immutableKeys: []
  },
  'project-memory': {
    fixedRows: [{ key: 'id', label: 'ID' }],
    idLabel: 'ID',
    idKey: 'id',
    required: REQUIRED['project-memory'],
    nextId: () => nextMemoryId(),
    immutableKeys: [],
    contentKey: 'content'
  },
  'commit-record': {
    fixedRows: [],
    idLabel: 'Commit ID',
    idKey: 'commit',
    required: REQUIRED['commit-record'],
    nextId: null,
    immutableKeys: ['commit']
  }
};

function getEntryConfig(typeId) {
  const config = CONFIGS[typeId];
  if (!config) return null;
  const fields = FIELDS[typeId] || [];
  return {
    ...config,
    fields,
    fieldKeys: fields.map((item) => item.key),
    fieldLabels: Object.fromEntries(fields.map((item) => [item.key, item.label])),
    labelKeys: Object.fromEntries(fields.map((item) => [item.label, item.key]))
  };
}

function hasEntryConfig(typeId) {
  return Boolean(CONFIGS[typeId]);
}

module.exports = {
  CONFIGS,
  getEntryConfig,
  hasEntryConfig,
  nextSequentialId,
  nextMemoryId
};
