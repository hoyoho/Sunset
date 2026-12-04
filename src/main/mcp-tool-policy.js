'use strict';

// 通用工具：视图、信息、大纲、建删、源码读写、评论、状态、条目
const BASE_MCP_TOOLS = [
  'get_file_view',
  'get_info',
  'get_outline',
  'read_source',
  'search_source',
  'create_file',
  'create_directory',
  'iterate_document',
  'delete_file',
  'delete_directory',
  'get_comments',
  'add_comment',
  'update_comment',
  'delete_comment',
  'get_status',
  'set_status'
];

// 分类节点只读工具
const DIRECTORY_MCP_TOOLS = [
  'get_file_view',
  'get_info',
  'get_outline'
];

const COMMENT_MCP_TOOLS = ['get_comments', 'add_comment', 'update_comment', 'delete_comment'];
const STATUS_MCP_TOOLS = ['get_status', 'set_status'];
const ENTRY_MCP_TOOLS = ['get_entries', 'patch_entry'];

const FREE_TEXT_MCP_TOOLS = [...BASE_MCP_TOOLS, 'write_source', 'patch_source'];

const STRUCTURED_MCP_TOOLS = [...BASE_MCP_TOOLS, ...ENTRY_MCP_TOOLS];

// 非版本化结构化清单：版本化与非版本化共用同一族工具，按需在派生清单中裁剪
const NON_VERSIONED_STRUCTURED_MCP_TOOLS = [...STRUCTURED_MCP_TOOLS];

const ISSUE_MCP_TOOLS = NON_VERSIONED_STRUCTURED_MCP_TOOLS.filter(
  (tool) => tool !== 'create_file' && tool !== 'create_directory'
);

const MEMORY_MCP_TOOLS = BASE_MCP_TOOLS
  .filter((tool) => !COMMENT_MCP_TOOLS.includes(tool) && !STATUS_MCP_TOOLS.includes(tool))
  .concat(ENTRY_MCP_TOOLS);

const SPECIFICATION_MCP_TOOLS = FREE_TEXT_MCP_TOOLS.filter(
  (tool) => !COMMENT_MCP_TOOLS.includes(tool)
);

// 综合目录合并规范文件的写源码能力与评论/状态工具
const GENERAL_MCP_TOOLS = [
  ...SPECIFICATION_MCP_TOOLS,
  ...COMMENT_MCP_TOOLS,
  'get_status'
].filter((tool, index, list) => list.indexOf(tool) === index);

module.exports = {
  BASE_MCP_TOOLS,
  DIRECTORY_MCP_TOOLS,
  FREE_TEXT_MCP_TOOLS,
  STRUCTURED_MCP_TOOLS,
  NON_VERSIONED_STRUCTURED_MCP_TOOLS,
  ISSUE_MCP_TOOLS,
  MEMORY_MCP_TOOLS,
  SPECIFICATION_MCP_TOOLS,
  GENERAL_MCP_TOOLS
};
