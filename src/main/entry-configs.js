const crypto = require('node:crypto');
const { nextId } = require('./structured-entries');
const {
  CASE_FIELDS,
  SR_FIELDS,
  AR_FIELDS,
  ISSUE_FIELDS,
  CHANGE_FIELDS,
  BUG_FIELDS,
  MEMORY_FIELDS,
  COMMIT_FORM,
} = require('./entry-schemas');

const COMMIT_FIELDS = COMMIT_FORM.fields.map((field) => ({
  key: field.key,
  label: field.label,
}));

const ENTRY_CONFIGS = {
  'test-case': {
    fields: CASE_FIELDS,
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    required: ['source', 'steps', 'expected'],
    nextId: (content) => nextId(content, 'TC'),
  },
  'system-requirement': {
    fields: SR_FIELDS,
    fixedRows: [
      { label: 'ID', key: 'id' },
      { label: '层级', value: 'SR' },
    ],
    idLabel: 'ID',
    idKey: 'id',
    required: ['source', 'description', 'acceptance'],
    nextId: (content) => nextId(content, 'SR'),
  },
  'allocated-requirement': {
    fields: AR_FIELDS,
    fixedRows: [
      { label: 'ID', key: 'id' },
      { label: '层级', value: 'AR' },
    ],
    idLabel: 'ID',
    idKey: 'id',
    required: [
      'parentSr',
      'allocationTarget',
      'description',
      'acceptance',
    ],
    nextId: (content) => nextId(content, 'AR'),
  },
  'change-request': {
    fields: CHANGE_FIELDS,
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    required: ['reason', 'description', 'impact'],
    nextId: (content) => nextId(content, 'CHANGE'),
  },
  'bug-record': {
    fields: BUG_FIELDS,
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    required: ['description', 'steps', 'expected', 'actual'],
    nextId: (content) => nextId(content, 'BUG'),
  },
  'issue-record': {
    fields: ISSUE_FIELDS,
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    required: ['category', 'description'],
    nextId: (content) => nextId(content, 'ISSUE'),
  },
  'project-memory': {
    fields: MEMORY_FIELDS,
    fixedRows: [{ label: 'ID', key: 'id' }],
    idLabel: 'ID',
    idKey: 'id',
    required: ['content'],
    nextId: () => `mem-${crypto.randomBytes(4).toString('hex')}`,
  },
  'commit-record': {
    fields: COMMIT_FIELDS,
    fixedRows: [],
    idLabel: 'Commit ID',
    idKey: 'commit',
    required: COMMIT_FORM.fields
      .filter((field) => field.required)
      .map((field) => field.key),
    immutableKeys: ['commit'],
  },
};

function getEntryConfig(typeId) {
  return Object.hasOwn(ENTRY_CONFIGS, typeId) ? ENTRY_CONFIGS[typeId] : null;
}

module.exports = { getEntryConfig };
