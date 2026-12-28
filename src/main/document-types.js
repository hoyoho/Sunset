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
  ISSUE_RECORD_ACTIONS,
  CHANGE_ACTIONS,
  BUG_ACTIONS,
} = require('./entry-schemas');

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
  '综合目录',
  '会话历史',
];

const STATUS_LABELS = {
  editable: '编辑',
  baseline: '基线',
  review: '评审',
  stale: '已陈旧',
};

const DEFAULT_RULES = {
  createDocument: [null, 'editable'],
  iterate: ['baseline', 'review'],
  writeSource: ['editable'],
  writeEntries: [],
  addComment: ['review'],
  modifyComment: ['review'],
  deleteDocument: ['editable'],
  statusFrom: ['baseline', 'editable', 'review'],
  mcpStatusTo: ['baseline', 'review'],
};

const VERSIONED_STRUCTURED_RULES = {
  ...DEFAULT_RULES,
  writeEntries: ['editable'],
};

const {
  FREE_TEXT_MCP_TOOLS,
  STRUCTURED_MCP_TOOLS,
  NON_VERSIONED_STRUCTURED_MCP_TOOLS,
  ISSUE_MCP_TOOLS,
  MEMORY_MCP_TOOLS,
  SPECIFICATION_MCP_TOOLS,
  GENERAL_MCP_TOOLS,
  SESSION_ARCHIVE_MCP_TOOLS,
} = require('./mcp-tool-policy');

const NON_VERSIONED_RULES = {
  createDocument: [null, 'editable'],
  iterate: [],
  writeSource: ['editable'],
  writeEntries: ['editable'],
  addComment: [],
  modifyComment: [],
  deleteDocument: ['editable'],
  statusFrom: [],
  mcpStatusTo: [],
};

const NON_VERSIONED_COMMENT_RULES = {
  ...NON_VERSIONED_RULES,
  addComment: ['editable'],
  modifyComment: ['editable'],
};

const NON_VERSIONED_FREE_TEXT_RULES = {
  ...NON_VERSIONED_RULES,
  writeEntries: [],
};

const NON_VERSIONED_FREE_TEXT_COMMENT_RULES = {
  ...NON_VERSIONED_COMMENT_RULES,
  writeEntries: [],
};

const NON_VERSIONED_STRUCTURED_NO_SOURCE_RULES = {
  ...NON_VERSIONED_RULES,
  writeSource: [],
};

const NON_VERSIONED_STRUCTURED_STATUSES = {
  initial: 'editable',
  allowed: [],
  labels: STATUS_LABELS,
};

const NON_VERSIONED_STRUCTURED_CAPABILITIES = {
  edit: true,
  comment: true,
  writeSource: true,
  writeEntries: true,
  iterate: false,
  snapshot: false,
  delete: true,
  createFile: false,
};

const DOCUMENT_TYPES = {
  default: {
    id: 'default',
    editMode: 'free-text',
    versioned: true,
    statuses: {
      initial: 'baseline',
      allowed: ['baseline', 'editable', 'review'],
      labels: STATUS_LABELS,
    },
    capabilities: {
      edit: true,
      comment: true,
      writeSource: true,
      writeEntries: false,
      iterate: true,
      snapshot: true,
      delete: true,
    },
    rules: DEFAULT_RULES,
    actions: [],
    forms: {},
    mcpTools: FREE_TEXT_MCP_TOOLS,
  },
  'commit-record': {
    id: 'commit-record',
    editMode: 'structured',
    match: { category: '代码提交' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: true,
      writeSource: true,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      delete: true,
    },
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: COMMIT_ACTIONS,
    categoryActions: COMMIT_ACTIONS,
    forms: {
      'commit-record': COMMIT_FORM,
    },
    mcpTools: NON_VERSIONED_STRUCTURED_MCP_TOOLS,
  },
  'test-case': {
    id: 'test-case',
    editMode: 'structured',
    match: { category: '测试用例' },
    versioned: true,
    statuses: {
      initial: 'baseline',
      allowed: ['baseline', 'editable', 'review'],
      labels: STATUS_LABELS,
    },
    capabilities: {
      edit: true,
      comment: true,
      writeSource: false,
      writeEntries: true,
      iterate: true,
      snapshot: true,
      delete: true,
    },
    rules: VERSIONED_STRUCTURED_RULES,
    actions: TEST_CASE_ACTIONS,
    forms: {
      'test-case': TEST_CASE_FORM,
    },
    mcpTools: STRUCTURED_MCP_TOOLS,
  },
  'allocated-requirement': {
    id: 'allocated-requirement',
    editMode: 'structured',
    match: { category: '分配需求' },
    versioned: true,
    statuses: {
      initial: 'baseline',
      allowed: ['baseline', 'editable', 'review'],
      labels: STATUS_LABELS,
    },
    capabilities: {
      edit: true,
      comment: true,
      writeSource: false,
      writeEntries: true,
      iterate: true,
      snapshot: true,
      delete: true,
    },
    rules: VERSIONED_STRUCTURED_RULES,
    actions: AR_ACTIONS,
    forms: {
      'allocated-requirement': AR_FORM,
    },
    mcpTools: STRUCTURED_MCP_TOOLS,
  },
  'system-requirement': {
    id: 'system-requirement',
    editMode: 'structured',
    match: { category: '系统需求' },
    versioned: true,
    statuses: {
      initial: 'baseline',
      allowed: ['baseline', 'editable', 'review'],
      labels: STATUS_LABELS,
    },
    capabilities: {
      edit: true,
      comment: true,
      writeSource: false,
      writeEntries: true,
      iterate: true,
      snapshot: true,
      delete: true,
    },
    rules: VERSIONED_STRUCTURED_RULES,
    actions: SR_ACTIONS,
    forms: {
      'system-requirement': SR_FORM,
    },
    mcpTools: STRUCTURED_MCP_TOOLS,
  },
  'issue-tracking': {
    id: 'issue-tracking',
    editMode: 'structured',
    match: { category: '问题跟踪' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: [],
    categoryActions: [],
    forms: {},
    mcpTools: ISSUE_MCP_TOOLS,
  },
  'change-request': {
    id: 'change-request',
    editMode: 'structured',
    match: { category: '问题跟踪', document: '需求变更' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: CHANGE_ACTIONS,
    forms: {
      'change-request': CHANGE_FORM,
    },
    mcpTools: ISSUE_MCP_TOOLS,
  },
  'bug-record': {
    id: 'bug-record',
    editMode: 'structured',
    match: { category: '问题跟踪', document: '缺陷记录' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: BUG_ACTIONS,
    forms: {
      'bug-record': BUG_FORM,
    },
    mcpTools: ISSUE_MCP_TOOLS,
  },
  'issue-record': {
    id: 'issue-record',
    editMode: 'structured',
    match: { category: '问题跟踪', document: '综合问题' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: NON_VERSIONED_STRUCTURED_CAPABILITIES,
    rules: NON_VERSIONED_COMMENT_RULES,
    actions: ISSUE_RECORD_ACTIONS,
    forms: {
      'issue-record': ISSUE_FORM,
    },
    mcpTools: ISSUE_MCP_TOOLS,
  },
  'project-memory': {
    id: 'project-memory',
    editMode: 'structured',
    match: { category: '项目记忆' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: false,
      writeSource: false,
      writeEntries: true,
      iterate: false,
      snapshot: false,
      delete: true,
    },
    rules: NON_VERSIONED_STRUCTURED_NO_SOURCE_RULES,
    actions: MEMORY_ACTIONS,
    forms: {
      'memory-entry': MEMORY_FORM,
    },
    mcpTools: MEMORY_MCP_TOOLS,
  },
  specification: {
    id: 'specification',
    editMode: 'free-text',
    match: { category: '规范文件' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: false,
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      delete: true,
      createDirectory: true,
    },
    rules: NON_VERSIONED_FREE_TEXT_RULES,
    actions: [],
    forms: {},
    mcpTools: SPECIFICATION_MCP_TOOLS,
  },
  general: {
    id: 'general',
    editMode: 'free-text',
    match: { category: '综合目录' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: true,
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      delete: true,
      createDirectory: true,
    },
    rules: NON_VERSIONED_FREE_TEXT_COMMENT_RULES,
    actions: [],
    forms: {},
    mcpTools: GENERAL_MCP_TOOLS,
  },
  'session-archive': {
    id: 'session-archive',
    editMode: 'free-text',
    match: { category: '会话历史' },
    versioned: false,
    statuses: NON_VERSIONED_STRUCTURED_STATUSES,
    capabilities: {
      edit: true,
      comment: false,
      writeSource: true,
      writeEntries: false,
      iterate: false,
      snapshot: false,
      delete: true,
      createDirectory: true,
    },
    rules: NON_VERSIONED_FREE_TEXT_RULES,
    actions: [],
    forms: {},
    mcpTools: SESSION_ARCHIVE_MCP_TOOLS,
  },
};

function normalizeCategoryName(name) {
  return String(name || '').replace(/^\d+_/, '');
}

function firstSegment(value) {
  return String(value || '')
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter(Boolean)[0];
}

function findDocumentType(category, document) {
  const categoryName = normalizeCategoryName(firstSegment(category));
  const documentName = document ? normalizeCategoryName(document) : null;
  let categoryType = null;

  for (const type of Object.values(DOCUMENT_TYPES)) {
    if (!type.match || type.match.category !== categoryName) continue;

    if (!type.match.document) {
      if (!categoryType) categoryType = type;
      continue;
    }

    if (
      documentName &&
      normalizeCategoryName(type.match.document) === documentName
    ) {
      return type;
    }
  }

  return categoryType || DOCUMENT_TYPES.default;
}

function getDocumentType(category, document) {
  if (
    typeof category === 'string' &&
    Object.hasOwn(DOCUMENT_TYPES, category) &&
    document === undefined
  ) {
    return DOCUMENT_TYPES[category];
  }
  return findDocumentType(category, document);
}

function getTypeForFolderPath(rootDir, folderPath) {
  if (typeof rootDir !== 'string' || typeof folderPath !== 'string') {
    return DOCUMENT_TYPES.default;
  }

  const root = path.resolve(rootDir);
  const target = path.isAbsolute(folderPath)
    ? path.resolve(folderPath)
    : path.resolve(root, folderPath);
  const relative = path.relative(root, target);

  if (!relative || isOutsideRoot(relative)) {
    return DOCUMENT_TYPES.default;
  }

  const [category, document] = relative.split(path.sep).filter(Boolean);
  return findDocumentType(category, document);
}

module.exports = {
  DEFAULT_FOLDERS,
  STATUS_LABELS,
  getDocumentType,
  getTypeForFolderPath,
};
