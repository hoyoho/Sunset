'use strict';

const crypto = require('node:crypto');
const { nextId } = require('./structured-entries');
const {
  CASE_FIELDS,
  SR_FIELDS,
  AR_FIELDS,
  CHANGE_FIELDS,
  BUG_FIELDS,
  ISSUE_FIELDS,
  MEMORY_FIELDS,
  COMMIT_FIELDS,
  COMMIT_FORM
} = require('./entry-schemas');

/** 记忆条目使用不可预测的随机 ID，避免用户猜测或批量枚举 */
function memoryId() {
  return `mem-${crypto.randomBytes(4).toString('hex')}`;
}

const ENTRY_CONFIGS = {
  'test-case': {
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    fields: CASE_FIELDS,
    required: ['source', 'steps', 'expected'],
    nextId: (content) => nextId(content, 'TC')
  },
  'system-requirement': {
    fixedRows: [
      { label: 'ID', key: 'id' },
      { label: '层级', value: 'SR' }
    ],
    idLabel: 'ID',
    idKey: 'id',
    fields: SR_FIELDS,
    required: ['source', 'description', 'acceptance'],
    nextId: (content) => nextId(content, 'SR')
  },
  'allocated-requirement': {
    fixedRows: [
      { label: 'ID', key: 'id' },
      { label: '层级', value: 'AR' }
    ],
    idLabel: 'ID',
    idKey: 'id',
    fields: AR_FIELDS,
    required: ['parentSr', 'allocationTarget', 'description', 'acceptance'],
    nextId: (content) => nextId(content, 'AR')
  },
  'change-request': {
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    fields: CHANGE_FIELDS,
    required: ['reason', 'description', 'impact'],
    nextId: (content) => nextId(content, 'CHANGE')
  },
  'bug-record': {
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    fields: BUG_FIELDS,
    required: ['description', 'steps', 'expected', 'actual'],
    nextId: (content) => nextId(content, 'BUG')
  },
  'issue-record': {
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    fields: ISSUE_FIELDS,
    required: ['category', 'description'],
    nextId: (content) => nextId(content, 'ISSUE')
  },
  'project-memory': {
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    fields: MEMORY_FIELDS,
    required: ['content'],
    nextId: () => memoryId()
  },
  'commit-record': {
    fixedRows: [],
    idLabel: 'Commit ID',
    idKey: 'commit',
    fields: COMMIT_FIELDS,
    required: COMMIT_FORM.fields.filter((field) => field.required).map((field) => field.key),
    immutableKeys: ['commit']
  }
};

function getEntryConfig(typeId) {
  return ENTRY_CONFIGS[typeId] || null;
}

module.exports = { getEntryConfig };
