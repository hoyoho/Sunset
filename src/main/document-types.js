'use strict';

const path = require('node:path');
const { isOutsideRoot } = require('./storage/paths');
const {
  TEST_CASE_FORM,
  AR_FORM,
  SR_FORM,
  ISSUE_FORM,
  CHANGE_FORM,
  BUG_FORM,
  MEMORY_FORM,
  COMMIT_FORM,
  TEST_CASE_ACTIONS,
  AR_ACTIONS,
  SR_ACTIONS,
  MEMORY_ACTIONS,
  COMMIT_ACTIONS,
  CHANGE_ACTIONS,
  BUG_ACTIONS,
  ISSUE_RECORD_ACTIONS
} = require('./entry-schemas');
const {
  FREE_TEXT_MCP_TOOLS,
  STRUCTURED_MCP_TOOLS,
  NON_VERSIONED_STRUCTURED_MCP_TOOLS,
  ISSUE_MCP_TOOLS,
  MEMORY_MCP_TOOLS,
  SPECIFICATION_MCP_TOOLS,
  GENERAL_MCP_TOOLS
} = require('./mcp-tool-policy');

const DEFAULT_FOLDERS = [
  '原始需求',
  '初始需求',
  '系统需求',
  '架构设计',
  '分配需求',
  '详细设计',
  '代码提交',
  '测试用例',
  '问题跟踪',
  '项目记忆',
  '规范文件',
  '综合目录'
];

const STATUS_LABELS = {
  editable: '编辑',
  review: '评审',
  baseline: '基线',
  stale: '已陈旧'
};

// 版本化文档的通用规则：UI 状态切换走 statusFrom，MCP 另受 mcpStatusTo 限制
const DEFAULT_RULES = {
  createDocument: [null, 'editable'],
  iterate: ['baseline', 'review'],
  writeSource: ['editable'],
  writeEntries: [],
  addComment: ['review'],
  modifyComment: ['review'],
  deleteDocument: ['editable'],
  statusFrom: ['baseline', 'editable', 'review'],
  mcpStatusTo: ['review', 'baseline']
};

const VERSIONED_STRUCTURED_RULES = {
  ...DEFAULT_RULES,
  writeSource: [],
  writeEntries: ['editable']
};

const NON_VERSIONED_RULES = {
  createDocument: [null, 'editable'],
  iterate: [],
  writeSource: ['editable'],
  writeEntries: ['editable'],
  addComment: [],
  modifyComment: [],
  deleteDocument: ['editable'],
  statusFrom: [],
  mcpStatusTo: []
};

const NON_VERSIONED_COMMENT_RULES = {
  ...NON_VERSIONED_RULES,
  addComment: ['editable'],
  modifyComment: ['editable']
};

const NON_VERSIONED_FREE_TEXT_RULES = {
  ...NON_VERSIONED_RULES,
  writeEntries: []
};

const NON_VERSIONED_FREE_TEXT_COMMENT_RULES = {
  ...NON_VERSIONED_FREE_TEXT_RULES,
  addComment: ['editable'],
  modifyComment: ['editable']
};

const NON_VERSIONED_STRUCTURED_NO_SOURCE_RULES = {
  ...NON_VERSIONED_RULES,
  writeSource: []
};

const VERSIONED_STATUSES = {
  initial: 'baseline',
  allowed: ['baseline', 'editable', 'review'],
  labels: STATUS_LABELS
};

const NON_VERSIONED_STRUCTURED_STATUSES = {
  initial: 'editable',
  allowed: [],
  labels: STATUS_LABELS
};

const VERSIONED_FREE_TEXT_CAPABILITIES = {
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

const VERSIONED_STRUCTURED_CAPABILITIES = {
  edit: true,
  comment: true,
  writeSource: false,
  writeEntries: true,
  iterate: true,
  snapshot: true,
  delete: true,
  createFile: true,
  createDirectory: false
};

// 非版本化结构化：可编辑条目与源码，但不可迭代、无快照、不可新建文件
const NON_VERSIONED_STRUCTURED_CAPABILITIES = {
  edit: true,
  comment: true,
  writeSource: true,
  writeEntries: true,
  iterate: false,
  snapshot: false,
  delete: true,
  createFile: false
};

const DOCUMENT_TYPES = {
  default: {
    id: 'default',
    versioned: true,
    editMode: 'free-text',
    statuses: VERSIONED_STATUSES,
    capabilities: VERSIONED_FREE_TEXT_CAPABILITIES,
    rules: DEFAULT_RULES,
    actions: [],
    forms: {},
    mcpTools: FREE_TEXT_MCP_TOOLS
  },

  'commit-record': {
    id: 'commit-record',
    versioned: false,
    editMode: 'structured',
    match: { category: '代码提交' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: COMMIT_ACTIONS,
    categoryActions: COMMIT_ACTIONS,
    forms: { 'commit-record': COMMIT_FORM },
    mcpTools: NON_VERSIONED_STRUCTURED_MCP_TOOLS
  },

  'test-case': {
    id: 'test-case',
    versioned: true,
    editMode: 'structured',
    match: { category: '测试用例' },
    statuses: VERSIONED_STATUSES,
    capabilities: VERSIONED_STRUCTURED_CAPABILITIES,
    rules: VERSIONED_STRUCTURED_RULES,
    actions: TEST_CASE_ACTIONS,
    forms: { 'test-case': TEST_CASE_FORM },
    mcpTools: STRUCTURED_MCP_TOOLS
  },

  'allocated-requirement': {
    id: 'allocated-requirement',
    versioned: true,
    editMode: 'structured',
    match: { category: '分配需求' },
    statuses: VERSIONED_STATUSES,
    capabilities: VERSIONED_STRUCTURED_CAPABILITIES,
    rules: VERSIONED_STRUCTURED_RULES,
    actions: AR_ACTIONS,
    forms: { 'allocated-requirement': AR_FORM },
    mcpTools: STRUCTURED_MCP_TOOLS
  },

  'system-requirement': {
    id: 'system-requirement',
    versioned: true,
    editMode: 'structured',
    match: { category: '系统需求' },
    statuses: VERSIONED_STATUSES,
    capabilities: VERSIONED_STRUCTURED_CAPABILITIES,
    rules: VERSIONED_STRUCTURED_RULES,
    actions: SR_ACTIONS,
    forms: { 'system-requirement': SR_FORM },
    mcpTools: STRUCTURED_MCP_TOOLS
  },

  'issue-tracking': {
    id: 'issue-tracking',
    versioned: false,
    editMode: 'structured',
    match: { category: '问题跟踪' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: [],
    forms: {},
    mcpTools: ISSUE_MCP_TOOLS
  },

  'change-request': {
    id: 'change-request',
    versioned: false,
    editMode: 'structured',
    match: { category: '问题跟踪', document: '需求变更' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: CHANGE_ACTIONS,
    forms: { 'change-request': CHANGE_FORM },
    mcpTools: ISSUE_MCP_TOOLS
  },

  'bug-record': {
    id: 'bug-record',
    versioned: false,
    editMode: 'structured',
    match: { category: '问题跟踪', document: '缺陷记录' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: BUG_ACTIONS,
    forms: { 'bug-record': BUG_FORM },
    mcpTools: ISSUE_MCP_TOOLS
  },

  'issue-record': {
    id: 'issue-record',
    versioned: false,
    editMode: 'structured',
    match: { category: '问题跟踪', document: '综合问题' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: ISSUE_RECORD_ACTIONS,
    forms: { 'issue-record': ISSUE_FORM },
    mcpTools: ISSUE_MCP_TOOLS
  },

  'project-memory': {
    id: 'project-memory',
    versioned: false,
    editMode: 'structured',
    match: { category: '项目记忆' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      ...NON_VERSIONED_STRUCTURED_CAPABILITIES,
      comment: false
    },
    rules: NON_VERSIONED_STRUCTURED_NO_SOURCE_RULES,
    actions: MEMORY_ACTIONS,
    forms: { 'memory-entry': MEMORY_FORM },
    mcpTools: MEMORY_MCP_TOOLS
  },

  specification: {
    id: 'specification',
    versioned: false,
    editMode: 'free-text',
    match: { category: '规范文件' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: false,
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      delete: true,
      createFile: true,
      createDirectory: true
    },
    rules: NON_VERSIONED_FREE_TEXT_RULES,
    actions: [],
    forms: {},
    mcpTools: SPECIFICATION_MCP_TOOLS
  },

  general: {
    id: 'general',
    versioned: false,
    editMode: 'free-text',
    match: { category: '综合目录' },
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: true,
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      delete: true,
      createFile: true,
      createDirectory: true
    },
    rules: NON_VERSIONED_FREE_TEXT_COMMENT_RULES,
    actions: [],
    forms: {},
    mcpTools: GENERAL_MCP_TOOLS
  }
};

/** 去掉目录名前的数字前缀，如 03_系统需求 -> 系统需求 */
function normalizeCategoryName(name) {
  return String(name ?? '').trim().replace(/^\d+_/, '');
}

function firstSegment(value) {
  const segments = String(value ?? '').split(/[\\/]+/).filter(Boolean);
  return segments.length ? segments[0].trim() : '';
}

/** 按分类名与文档名匹配类型：先找分类级类型，再按文档名精确命中 */
function findDocumentType(category, document) {
  const categoryName = normalizeCategoryName(category);
  const documentName = normalizeCategoryName(document);
  const types = Object.values(DOCUMENT_TYPES);
  const categoryType = types.find(
    (type) => type.match && !type.match.document && categoryName && type.match.category === categoryName
  ) || null;

  if (documentName) {
    const exact = types.find(
      (type) => type.match
        && type.match.document
        && type.match.category === categoryName
        && type.match.document === documentName
    );
    if (exact) return exact;
  }
  return categoryType || DOCUMENT_TYPES.default;
}

/** 兼容旧调用：第一个参数直接传 typeId 时返回该类型 */
function getDocumentType(category, document) {
  if (document === undefined && Object.prototype.hasOwnProperty.call(DOCUMENT_TYPES, String(category))) {
    return DOCUMENT_TYPES[String(category)];
  }
  return findDocumentType(category, document);
}

/** 按真实目录路径解析类型：取相对路径前两段作为分类与文档 */
function getTypeForFolderPath(rootDir, folderPath) {
  if (typeof rootDir !== 'string' || typeof folderPath !== 'string') return DOCUMENT_TYPES.default;
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(rootAbs, folderPath);
  if (isOutsideRoot(rootAbs, targetAbs)) return DOCUMENT_TYPES.default;

  const relative = path.relative(rootAbs, targetAbs);
  if (!relative) return DOCUMENT_TYPES.default;
  const segments = relative.split(path.sep).filter(Boolean);
  const category = firstSegment(segments.join(path.sep));
  if (!category) return DOCUMENT_TYPES.default;
  return getDocumentType(category, segments[1]);
}

module.exports = {
  DEFAULT_FOLDERS,
  STATUS_LABELS,
  getDocumentType,
  getTypeForFolderPath
};
