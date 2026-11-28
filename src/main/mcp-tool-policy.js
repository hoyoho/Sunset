'use strict';

const { resolveTypeId, getType } = require('./document-types');

const READ_BASE = ['get_file_view', 'get_info', 'get_outline'];
const SOURCE_READ = ['read_source', 'search_source'];
const COMMENT_TOOLS = ['get_comments', 'add_comment', 'update_comment', 'delete_comment'];
const STATUS_TOOLS = ['get_status', 'set_status'];
const DELETE_TOOLS = ['delete_directory', 'delete_file'];

const TYPE_TOOLS = {
  default: [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS, ...STATUS_TOOLS,
    'create_file', 'create_directory', 'iterate_document',
    ...DELETE_TOOLS, 'write_source', 'patch_source'
  ],
  'commit-record': [
    ...READ_BASE, 'create_file', 'create_directory', ...SOURCE_READ, ...COMMENT_TOOLS,
    'get_status', 'get_entries', 'patch_entry', ...DELETE_TOOLS
  ],
  'test-case': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS, ...STATUS_TOOLS,
    'create_file', 'create_directory', 'iterate_document', ...DELETE_TOOLS,
    'get_entries', 'patch_entry'
  ],
  'allocated-requirement': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS, ...STATUS_TOOLS,
    'create_file', 'create_directory', 'iterate_document', ...DELETE_TOOLS,
    'get_entries', 'patch_entry'
  ],
  'system-requirement': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS, ...STATUS_TOOLS,
    'create_file', 'create_directory', 'iterate_document', ...DELETE_TOOLS,
    'get_entries', 'patch_entry'
  ],
  'issue-tracking': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS,
    'get_status', 'get_entries', 'patch_entry', ...DELETE_TOOLS
  ],
  'change-request': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS,
    'get_status', 'get_entries', 'patch_entry', ...DELETE_TOOLS
  ],
  'bug-record': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS,
    'get_status', 'get_entries', 'patch_entry', ...DELETE_TOOLS
  ],
  'issue-record': [
    ...READ_BASE, ...SOURCE_READ, ...COMMENT_TOOLS,
    'get_status', 'get_entries', 'patch_entry', ...DELETE_TOOLS
  ],
  'project-memory': [
    ...READ_BASE, 'create_file', 'create_directory', ...SOURCE_READ,
    'get_entries', 'patch_entry', ...DELETE_TOOLS
  ],
  specification: [
    ...READ_BASE, 'create_file', 'create_directory', ...SOURCE_READ,
    'write_source', 'patch_source', ...DELETE_TOOLS
  ],
  general: [
    ...READ_BASE, 'create_file', 'create_directory', ...SOURCE_READ,
    'write_source', 'patch_source', ...DELETE_TOOLS, ...COMMENT_TOOLS, 'get_status'
  ]
};

function allowedTools(typeId) {
  return TYPE_TOOLS[typeId] || TYPE_TOOLS.default;
}

function isToolAllowed(typeId, toolName) {
  return allowedTools(typeId).includes(toolName);
}

function toolsForCategory(category, document) {
  return allowedTools(resolveTypeId(category, document));
}

function inapplicableHint(typeId, toolName) {
  const type = getType(typeId);
  if (type.structured && (toolName === 'write_source' || toolName === 'patch_source')) {
    return '；结构化文档请用 patch_entry（新建：operation=insert + title + fields，不需要 entryId）';
  }
  if (!type.structured && toolName === 'patch_entry') {
    return '；自由文本请用 patch_source / write_source';
  }
  return '';
}

module.exports = {
  TYPE_TOOLS,
  allowedTools,
  isToolAllowed,
  toolsForCategory,
  inapplicableHint
};
