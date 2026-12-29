const BASE_MCP_TOOLS = [
  'get_file_view',
  'get_info',
  'get_outline',
  'diff_versions',
  'create_file',
  'create_directory',
  'iterate_document',
  'read_source',
  'search_source',
  'save_asset',
  'read_asset',
  'list_assets',
  'delete_asset',
  'manage_comments',
  'get_comments',
  'add_comment',
  'update_comment',
  'delete_comment',
  'get_status',
  'set_status',
  'delete_directory',
  'delete_file',
];

const DIRECTORY_MCP_TOOLS = ['get_file_view', 'get_info', 'get_outline'];

const FREE_TEXT_MCP_TOOLS = [
  ...BASE_MCP_TOOLS,
  'write_source',
  'patch_source',
];

const STRUCTURED_MCP_TOOLS = [
  ...BASE_MCP_TOOLS,
  'get_entries',
  'patch_entry',
];

const NON_VERSIONED_STRUCTURED_MCP_TOOLS = [
  ...DIRECTORY_MCP_TOOLS,
  'create_file',
  'create_directory',
  'read_source',
  'search_source',
  'save_asset',
  'read_asset',
  'list_assets',
  'delete_asset',
  'manage_comments',
  'get_comments',
  'add_comment',
  'update_comment',
  'delete_comment',
  'get_status',
  'get_entries',
  'patch_entry',
  'delete_directory',
  'delete_file',
];

const ISSUE_MCP_TOOLS = NON_VERSIONED_STRUCTURED_MCP_TOOLS.filter(
  (tool) => tool !== 'create_file' && tool !== 'create_directory'
);

const MEMORY_MCP_TOOLS = [
  ...DIRECTORY_MCP_TOOLS,
  'get_context_brief',
  'search_memory',
  'save_memory',
  'save_checkpoint',
  'get_checkpoint',
  'audit_memory',
  'consolidate_memory',
  'create_file',
  'create_directory',
  'read_source',
  'search_source',
  'save_asset',
  'read_asset',
  'list_assets',
  'delete_asset',
  'get_entries',
  'patch_entry',
  'delete_directory',
  'delete_file',
];

const SPECIFICATION_MCP_TOOLS = [
  ...DIRECTORY_MCP_TOOLS,
  'create_file',
  'create_directory',
  'read_source',
  'search_source',
  'save_asset',
  'read_asset',
  'list_assets',
  'delete_asset',
  'write_source',
  'patch_source',
  'delete_directory',
  'delete_file',
];

const GENERAL_MCP_TOOLS = [
  ...SPECIFICATION_MCP_TOOLS,
  'manage_comments',
  'get_comments',
  'add_comment',
  'update_comment',
  'delete_comment',
  'get_status',
];

const SESSION_ARCHIVE_MCP_TOOLS = [
  ...SPECIFICATION_MCP_TOOLS,
  'get_status',
  'archive_session',
  'search_sessions',
];

module.exports = {
  FREE_TEXT_MCP_TOOLS,
  STRUCTURED_MCP_TOOLS,
  NON_VERSIONED_STRUCTURED_MCP_TOOLS,
  ISSUE_MCP_TOOLS,
  MEMORY_MCP_TOOLS,
  SPECIFICATION_MCP_TOOLS,
  GENERAL_MCP_TOOLS,
  SESSION_ARCHIVE_MCP_TOOLS,
};
