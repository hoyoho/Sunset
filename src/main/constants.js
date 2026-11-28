'use strict';

const CATEGORY_NAMES = [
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

const ISSUE_SUBDIRECTORIES = ['需求变更', '缺陷记录', '综合问题'];

const STATUS = {
  EDITABLE: 'editable',
  REVIEW: 'review',
  BASELINE: 'baseline',
  STALE: 'stale'
};

const STATUS_LABELS = {
  editable: '编辑',
  review: '评审',
  baseline: '基线',
  stale: '已陈旧'
};

const STATUS_RANK = {
  editable: 1,
  review: 2,
  baseline: 3
};

const WRITE_TIMEOUT_MS = 10000;
const CONFIRM_DELETE_TIMEOUT_MS = 60000;

const MCP_DEFAULT_IP = '127.0.0.1';
const MCP_DEFAULT_PORT = 3927;
const MCP_PATH = '/mcp';
const MCP_MAX_BODY_BYTES = 10 * 1024 * 1024;

const VIEW_CONTEXT_FILE = 'view-context.json';

const IGNORED_SEGMENTS = new Set(['.sunset', '.git', 'node_modules']);
const IGNORED_FILE_PATTERNS = [/\.tmp$/i, /\.swp$/i, /\.swx$/i, /^~\$/, /^\.DS_Store$/i, /^Thumbs\.db$/i];

const VERSIONED_FILE_PATTERN = /^(.+)_v(\d+(?:\.\d+)*)\.md$/;

const DEFAULT_TEXT_EXT = '.md';

module.exports = {
  CATEGORY_NAMES,
  ISSUE_SUBDIRECTORIES,
  STATUS,
  STATUS_LABELS,
  STATUS_RANK,
  WRITE_TIMEOUT_MS,
  CONFIRM_DELETE_TIMEOUT_MS,
  MCP_DEFAULT_IP,
  MCP_DEFAULT_PORT,
  MCP_PATH,
  MCP_MAX_BODY_BYTES,
  VIEW_CONTEXT_FILE,
  IGNORED_SEGMENTS,
  IGNORED_FILE_PATTERNS,
  VERSIONED_FILE_PATTERN,
  DEFAULT_TEXT_EXT
};
