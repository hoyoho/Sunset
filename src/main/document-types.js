'use strict';

const { stripNumericPrefix } = require('./storage/names');

const COMMON_RULES = {
  createDocument: [null, 'editable'],
  iterate: ['baseline', 'review'],
  writeSource: ['editable'],
  writeEntries: [],
  addComment: ['review'],
  modifyComment: ['review'],
  deleteDocument: ['editable'],
  statusFrom: ['baseline', 'editable', 'review']
};

const NON_VERSIONED_STRUCTURED_RULES = {
  createDocument: [null, 'editable'],
  iterate: [],
  writeSource: ['editable'],
  writeEntries: ['editable'],
  addComment: ['editable'],
  modifyComment: ['editable'],
  deleteDocument: ['editable'],
  statusFrom: []
};

const BASE_CAPABILITIES = {
  edit: true,
  comment: true,
  writeSource: true,
  writeEntries: false,
  iterate: true,
  snapshot: true,
  delete: true,
  createFile: true,
  createDirectory: false
};

function defineType(definition) {
  return {
    label: definition.id,
    versioned: true,
    structured: false,
    commentable: true,
    editMode: 'source',
    ...definition,
    capabilities: { ...BASE_CAPABILITIES, ...(definition.capabilities || {}) },
    rules: { ...COMMON_RULES, ...(definition.rules || {}) }
  };
}

const TYPE_DEFINITIONS = {
  default: defineType({
    id: 'default',
    label: '自由文本',
    versioned: true,
    structured: false,
    commentable: true,
    editMode: 'source',
    capabilities: {},
    rules: {}
  }),

  'commit-record': defineType({
    id: 'commit-record',
    label: '代码提交',
    versioned: false,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      comment: true,
      writeSource: true,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      createFile: false,
      createDirectory: false
    },
    rules: { ...NON_VERSIONED_STRUCTURED_RULES }
  }),

  'test-case': defineType({
    id: 'test-case',
    label: '测试用例',
    versioned: true,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: false,
      writeEntries: true
    },
    rules: { ...COMMON_RULES, writeSource: [], writeEntries: ['editable'] }
  }),

  'allocated-requirement': defineType({
    id: 'allocated-requirement',
    label: '分配需求',
    versioned: true,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: false,
      writeEntries: true
    },
    rules: { ...COMMON_RULES, writeSource: [], writeEntries: ['editable'] }
  }),

  'system-requirement': defineType({
    id: 'system-requirement',
    label: '系统需求',
    versioned: true,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: false,
      writeEntries: true
    },
    rules: { ...COMMON_RULES, writeSource: [], writeEntries: ['editable'] }
  }),

  'issue-tracking': defineType({
    id: 'issue-tracking',
    label: '问题跟踪',
    versioned: false,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: true,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      createFile: false,
      createDirectory: false
    },
    rules: { ...NON_VERSIONED_STRUCTURED_RULES }
  }),

  'change-request': defineType({
    id: 'change-request',
    label: '需求变更',
    versioned: false,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: true,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      createFile: false,
      createDirectory: false
    },
    rules: { ...NON_VERSIONED_STRUCTURED_RULES }
  }),

  'bug-record': defineType({
    id: 'bug-record',
    label: '缺陷记录',
    versioned: false,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: true,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      createFile: false,
      createDirectory: false
    },
    rules: { ...NON_VERSIONED_STRUCTURED_RULES }
  }),

  'issue-record': defineType({
    id: 'issue-record',
    label: '综合问题',
    versioned: false,
    structured: true,
    commentable: true,
    editMode: 'structured',
    capabilities: {
      writeSource: true,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      createFile: false,
      createDirectory: false
    },
    rules: { ...NON_VERSIONED_STRUCTURED_RULES }
  }),

  'project-memory': defineType({
    id: 'project-memory',
    label: '项目记忆',
    versioned: false,
    structured: true,
    commentable: false,
    editMode: 'structured',
    capabilities: {
      comment: false,
      writeSource: false,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      createFile: true,
      createDirectory: false
    },
    rules: {
      ...NON_VERSIONED_STRUCTURED_RULES,
      writeSource: [],
      addComment: [],
      modifyComment: []
    }
  }),

  specification: defineType({
    id: 'specification',
    label: '规范文件',
    versioned: false,
    structured: false,
    commentable: false,
    editMode: 'source',
    capabilities: {
      comment: false,
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      createFile: true,
      createDirectory: true
    },
    rules: {
      ...NON_VERSIONED_STRUCTURED_RULES,
      writeEntries: [],
      addComment: [],
      modifyComment: []
    }
  }),

  general: defineType({
    id: 'general',
    label: '综合目录',
    versioned: false,
    structured: false,
    commentable: true,
    editMode: 'source',
    capabilities: {
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      createFile: true,
      createDirectory: true
    },
    rules: {
      ...NON_VERSIONED_STRUCTURED_RULES,
      writeEntries: []
    }
  })
};

const EXACT_TYPE_MAP = {
  '问题跟踪/需求变更': 'change-request',
  '问题跟踪/缺陷记录': 'bug-record',
  '问题跟踪/综合问题': 'issue-record'
};

const CATEGORY_TYPE_MAP = {
  代码提交: 'commit-record',
  测试用例: 'test-case',
  分配需求: 'allocated-requirement',
  系统需求: 'system-requirement',
  问题跟踪: 'issue-tracking',
  项目记忆: 'project-memory',
  规范文件: 'specification',
  综合目录: 'general'
};

function resolveTypeId(category, document) {
  const categoryName = stripNumericPrefix(category || '');
  const documentName = stripNumericPrefix(document || '');
  if (documentName) {
    const exact = EXACT_TYPE_MAP[`${categoryName}/${documentName}`];
    if (exact) return exact;
  }
  const byCategory = CATEGORY_TYPE_MAP[categoryName];
  if (byCategory) return byCategory;
  return 'default';
}

function getType(typeId) {
  return TYPE_DEFINITIONS[typeId] || TYPE_DEFINITIONS.default;
}

function listTypes() {
  return Object.keys(TYPE_DEFINITIONS);
}

module.exports = {
  TYPE_DEFINITIONS,
  EXACT_TYPE_MAP,
  CATEGORY_TYPE_MAP,
  resolveTypeId,
  getType,
  listTypes
};
