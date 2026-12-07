const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const database = require('./database');

const DEFAULT_PORT = 3927;
const SUPPORTED_PROTOCOL_VERSIONS = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
];

const AUDITED_TOOLS = new Set([
  'create_file',
  'create_directory',
  'delete_file',
  'iterate_document',
  'set_status',
  'write_source',
  'patch_source',
  'patch_entry',
  'add_comment',
  'update_comment',
  'delete_comment',
  'delete_directory',
]);

function auditTargetOf(args) {
  if (!args || typeof args !== 'object') return '';
  const category = typeof args.category === 'string' ? args.category : '';
  const document = typeof args.document === 'string' ? args.document : '';
  return [category, document].filter(Boolean).join('/');
}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const VIRTUAL_INTERFACE_PATTERN =
  /vEthernet|VMware|VirtualBox|WSL|Hyper-V|Loopback|TAP|TUN|docker|npcap|br-/i;

function listIpEntries() {
  const entries = [];
  const interfaces = os.networkInterfaces();

  for (const [name, list] of Object.entries(interfaces)) {
    for (const entry of list || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;

      entries.push({
        name,
        address: entry.address,
        virtual: VIRTUAL_INTERFACE_PATTERN.test(name) ? 1 : 0,
      });
    }
  }

  return entries.sort((a, b) => a.virtual - b.virtual);
}

function detectIps() {
  const addresses = listIpEntries().map((entry) => entry.address);
  return [...new Set(['127.0.0.1', '0.0.0.0', ...addresses])];
}

function defaultIp() {
  return '127.0.0.1';
}

function isLocalOrigin(origin, localIps = []) {
  if (origin === undefined || origin === null || origin === '') return true;
  if (typeof origin !== 'string') return false;

  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127(\.\d{1,3}){3}$/.test(host)
  ) {
    return true;
  }

  return localIps.some((ip) => String(ip).toLowerCase() === host);
}

function describeListenError(error, ip, port) {
  const code = error && error.code;
  if (code === 'EADDRINUSE') {
    return `端口 ${ip}:${port} 已被占用（可能有其他实例正在监听）`;
  }
  if (code === 'EADDRNOTAVAIL') {
    return `监听 IP ${ip} 在本机已不存在（网卡或虚拟网卡地址可能已变化），请重新选择监听 IP`;
  }
  if (code === 'EACCES') {
    return `没有权限监听 ${ip}:${port}（端口可能被系统保留）`;
  }
  return (error && error.message) || '启动 MCP 服务失败';
}

const VIEW_KEY_SCHEMA = {
  category: {
    type: 'string',
    description: '分类名称（可用 / 分隔多级目录）',
  },
  document: {
    type: 'string',
    description: '文档名称（文件视图的二级目录）',
  },
};

function createToolDefinitions(workspace) {
  return [
    {
      name: 'get_file_view',
      description:
        '查看项目资料大纲（仅名称、类型和子节点；能力与字段说明用 get_info，动作/表单等 UI 元数据用 get_info(verbose: true)）',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: () => workspace.getFileView(),
    },
    {
      name: 'get_info',
      description:
        '获取目录或文档信息：类型、是否支持版本、能力、状态、字段说明（fieldGuide）。默认精简返回；verbose=true 时额外返回 actions/forms/mcpTools/版本列表等 UI 元数据。分类级查询的 state 只含 canCreateDocument',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          verbose: {
            type: 'boolean',
            description: '返回完整元数据（含 UI 用的 actions/forms/版本列表），默认 false',
          },
        },
        required: ['category'],
      },
      handler: (args) =>
        workspace.getInfo(args.category, args.document, {
          verbose: args.verbose === true,
        }),
    },
    {
      name: 'get_outline',
      description: '以文件视图 + 版本号为 Key 获取大纲（标题与行号）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getOutline(
          args.category,
          args.document,
          args.version
        ),
    },
    {
      name: 'get_entries',
      description:
        '获取结构化条目。默认只返回骨架（id/title/line/type/tags/chars/hash），不含正文；传 includeContent=true 返回完整字段。传 entryId 读取单条详情。支持 type/tag 过滤与 limit/offset 分页；includeTags=false 可省掉 tags 数组',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          entryId: { type: 'string', description: '可选，条目 ID（返回单条详情）' },
          includeContent: {
            type: 'boolean',
            description: '返回每条条目的完整字段，默认 false',
          },
          includeTags: {
            type: 'boolean',
            description:
              '列表结果是否返回 tags 数组，默认 true；只关心标题和定位时可传 false',
          },
          type: {
            type: 'string',
            description: '按条目的 type 字段过滤（仅该文档类型有 type 字段时有效）',
          },
          tag: {
            type: 'string',
            description: '按条目的 tags 字段过滤（仅项目记忆等有 tags 字段时有效）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: '最多返回条数（正整数，省略表示不限）',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description: '跳过条数，默认 0',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getEntries(args.category, args.document, {
          entryId: args.entryId,
          includeContent: args.includeContent === true,
          includeTags: args.includeTags !== false,
          type: args.type,
          tag: args.tag,
          limit: args.limit,
          offset: args.offset,
        }),
    },
    {
      name: 'create_file',
      description: '在指定分类下新增文件',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string', description: '文件名称（不含版本号）' },
        },
        required: ['category', 'name'],
      },
      handler: (args) => workspace.createFile(args.category, args.name),
    },
    {
      name: 'create_directory',
      description: '在指定分类下新增子目录（分类层级）',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string', description: '目录名称' },
        },
        required: ['category', 'name'],
      },
      handler: (args) =>
        workspace.createDirectory(args.category, args.name),
    },
    {
      name: 'patch_entry',
      description:
        '结构化条目编辑。新建用 operation=insert + title + fields（不需要 entryId）；更新用 operation=update 按字段合并；追加用 operation=append（仅限有 content 字段的类型）；删除用 operation=delete（含 ## 标题行，并同步调整评论行号）。仅最大版本、编辑状态。返回只含定位信息与 changed，不回传正文；insert 若命中相似标题会返回 similar',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          operation: {
            type: 'string',
            enum: ['update', 'insert', 'append', 'delete'],
            description:
              '默认 update；append 追加到 content 末尾；delete 删除整条（含标题行）',
          },
          entryId: {
            type: 'string',
            description: '条目 ID，update/append/delete 必填',
          },
          title: { type: 'string', description: '条目标题' },
          fields: {
            type: 'object',
            description:
              '要更新的字段；未传字段保持不变。字段用途与填写角色见 get_info.fieldGuide',
            additionalProperties: true,
          },
          text: {
            type: 'string',
            description: 'append 时追加的文本（可含换行，系统自动转义）',
          },
          expectHash: {
            type: 'string',
            description:
              'update/append/delete 时传入读取到的 hash；不一致则拒绝写入，避免覆盖或误删他人修改',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.patchEntry(args.category, args.document, args),
    },
    {
      name: 'patch_source',
      description:
        '自由文本精确编辑：按 oldString 字面匹配替换为 newString（类似编辑器 edit）；默认要求唯一匹配，replaceAll=true 替换全部；仅最大版本、编辑状态',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          oldString: {
            type: 'string',
            description: '要替换的原文，字面匹配，需包含足够上下文以保证唯一',
          },
          newString: {
            type: 'string',
            description: '替换后的内容',
          },
          replaceAll: {
            type: 'boolean',
            description: '替换所有匹配，默认 false',
          },
        },
        required: ['category', 'document', 'oldString', 'newString'],
      },
      handler: (args) =>
        workspace.patchSource(args.category, args.document, args),
    },
    {
      name: 'iterate_document',
      description:
        '将文档迭代到下一个版本（需基线或评审状态），新版本为可编辑状态',
      inputSchema: {
        type: 'object',
        properties: VIEW_KEY_SCHEMA,
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.iterateDocument(args.category, args.document),
    },
    {
      name: 'read_source',
      description:
        '按文件视图 + 版本号读取原文；支持 offset/limit 行范围和 headingPath 章节读取。默认返回 content；numbered=true 时只返回带行号的 numbered（不再返回 content）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
          offset: {
            type: 'number',
            description: '起始行号，从 1 开始；默认 1',
          },
          limit: {
            type: 'number',
            description: '最多返回行数；省略时返回整篇或整节',
          },
          headingPath: {
            type: 'array',
            items: { type: 'string' },
            description:
              '标题路径，从目标标题开始，如 ["3. 我的原始需求", "RR-001 ..."]',
          },
          numbered: {
            type: 'boolean',
            description: '返回「行号: 内容」格式，默认 false',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.readSource(args.category, args.document, {
          version: args.version,
          offset: args.offset,
          limit: args.limit,
          headingPath: args.headingPath,
          numbered: args.numbered === true,
        }),
    },
    {
      name: 'search_source',
      description:
        '在单个文档内检索关键词，返回命中行号、片段和上下文；单行默认截断到 500 字符，truncated 标记是否截断',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
          query: {
            type: 'string',
            description: '检索关键词，不能为空',
          },
          context: {
            type: 'integer',
            minimum: 0,
            description: '命中行前后返回的上下文行数，默认 1',
          },
          maxLineChars: {
            type: 'integer',
            minimum: 0,
            description: '单行最多返回字符数，默认 500；0 表示不截断',
          },
        },
        required: ['category', 'document', 'query'],
      },
      handler: (args) =>
        workspace.searchSource(args.category, args.document, {
          version: args.version,
          query: args.query,
          context: args.context,
          maxLineChars: args.maxLineChars,
        }),
    },
    {
      name: 'get_comments',
      description:
        '以文件视图 + 版本号为 Key 获取评论，含评论者角色 role、创建时间 createdAt 与更新时间 updatedAt',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getComments(
          args.category,
          args.document,
          args.version
        ),
    },
    {
      name: 'add_comment',
      description: '以文件视图 + 版本号为 Key 增加评论',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          line: { type: 'number', description: '行号，从 1 开始' },
          text: { type: 'string', description: '评论内容' },
          quote: { type: 'string', description: '引用文本，默认取对应行内容' },
          role: {
            type: 'string',
            description: '评论者角色，如 BA/SE/DEV/TEST/QA；默认 agent',
          },
        },
        required: ['category', 'document', 'line', 'text'],
      },
      handler: (args) => workspace.addComment(args.category, args.document, args),
    },
    {
      name: 'update_comment',
      description: '以文件视图 + 版本号为 Key 修改评论',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          commentId: { type: 'string', description: '评论 ID' },
          line: { type: 'number', description: '新的行号' },
          text: { type: 'string', description: '新的评论内容' },
          quote: { type: 'string', description: '新的引用文本' },
          role: { type: 'string', description: '新的评论者角色' },
        },
        required: ['category', 'document', 'commentId'],
      },
      handler: (args) =>
        workspace.updateComment(args.category, args.document, args),
    },
    {
      name: 'delete_comment',
      description: '以文件视图 + 版本号为 Key 删除评论',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          commentId: { type: 'string', description: '评论 ID' },
        },
        required: ['category', 'document', 'commentId'],
      },
      handler: (args) =>
        workspace.deleteComment(args.category, args.document, args),
    },
    {
      name: 'get_status',
      description:
        '以文件视图 + 版本号为 Key 查询状态（可编辑/已基线/已陈旧/评审中）、评论数、创建时间与更新时间',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getStatus(
          args.category,
          args.document,
          args.version
        ),
    },
    {
      name: 'set_status',
      description: '设置最大版本的状态（基线/评审）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          status: {
            type: 'string',
            enum: ['baseline', 'review'],
            description: '目标状态：baseline（基线）或 review（评审）',
          },
        },
        required: ['category', 'document', 'status'],
      },
      handler: (args) =>
        workspace.setStatus(
          args.category,
          args.document,
          args.status
        ),
    },
    {
      name: 'write_source',
      description:
        '以文件视图 + 版本号为 Key 写入原文（仅最大版本、编辑状态）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          content: {
            type: 'string',
            description: '新的 Markdown 原文',
          },
        },
        required: ['category', 'document', 'content'],
      },
      handler: (args) =>
        workspace.writeSource(
          args.category,
          args.document,
          args.content,
          args.version
        ),
    },
    {
      name: 'delete_file',
      description: '删除文档（含全部版本，需文档处于可删除状态）',
      inputSchema: {
        type: 'object',
        properties: VIEW_KEY_SCHEMA,
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.deleteFile(args.category, args.document),
    },
    {
      name: 'delete_directory',
      description:
        '删除分类目录（仅允许删除空目录；删除文档请用 delete_file）',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
        },
        required: ['category'],
      },
      handler: (args) => workspace.deleteDirectory(args.category),
    },
  ];
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

class McpService {
  constructor(options = {}) {
    this.rootDir = options.rootDir ? path.resolve(options.rootDir) : null;
    this.settings = null;
    this.server = null;
    this.ip = null;
    this.port = null;
    this.error = null;
    this.queue = Promise.resolve();
    this.workspace = options.workspace || null;
    this.audit = typeof options.audit === 'function' ? options.audit : null;
    this.tools = createToolDefinitions({
      getFileView: () => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.getFileView();
      },
      getInfo: (category, document, options) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.getInfo(category, document, options);
      },
      getOutline: (category, document, version) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.getOutline(category, document, version);
      },
      getEntries: (category, document, options) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.getEntries(category, document, options);
      },
      createFile: (category, name) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.createFile(category, name);
      },
      createDirectory: (category, name) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.createDirectory(category, name);
      },
      patchEntry: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.patchEntry(category, document, args);
      },
      patchSource: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.patchSource(category, document, args);
      },
      iterateDocument: (category, document) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.iterateDocument(category, document);
      },
      readSource: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.readSource(category, document, args);
      },
      searchSource: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.searchSource(category, document, args);
      },
      getComments: (category, document, version) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.getComments(category, document, version);
      },
      addComment: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.addComment(category, document, args);
      },
      updateComment: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.updateComment(category, document, args);
      },
      deleteComment: (category, document, args) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.deleteComment(category, document, args);
      },
      getStatus: (category, document, version) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.getStatus(category, document, version);
      },
      setStatus: (category, document, status) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.setStatus(category, document, status);
      },
      writeSource: (category, document, content, version) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.writeSource(
          category,
          document,
          content,
          version
        );
      },
      deleteDirectory: (category, document) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.deleteDirectory(category, document);
      },
      deleteFile: (category, document) => {
        if (!this.workspace) throw new Error('工作区服务未连接');
        return this.workspace.deleteFile(category, document);
      },
    });
  }

  enqueue(task) {
    const run = this.queue.then(() => task());
    this.queue = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  switchWorkspace(rootDir) {
    return this.enqueue(() => this.applyWorkspace(rootDir));
  }

  async applyWorkspace(rootDir) {
    const next = rootDir ? path.resolve(rootDir) : null;

    if (this.rootDir === next) {
      // 同一工程重新打开时，若之前因目录不存在/启动失败而停止，
      // 允许在目录恢复后重试一次启动。
      if (!next) return this.getStatus();
      if (this.server || this.settings?.enabled === false) {
        return this.getStatus();
      }
      try {
        return await this._startFromSettings();
      } catch (error) {
        this.error = `启动 MCP 服务失败：${error?.message ?? error}`;
        await this._stop();
        return this.getStatus();
      }
    }

    this.rootDir = next;

    if (!next) {
      this.settings = null;
      this.error = '未打开工程目录';
      await this._stop();
      return this.getStatus();
    }

    try {
      return await this._startFromSettings();
    } catch (error) {
      this.error = `启动 MCP 服务失败：${error?.message ?? error}`;
      await this._stop();
      return this.getStatus();
    }
  }

  async loadSettings() {
    if (!this.rootDir) {
      return { ip: defaultIp(), port: DEFAULT_PORT, enabled: false };
    }

    try {
      const stat = await fs.stat(this.rootDir).catch(() => null);
      if (!stat || !stat.isDirectory()) {
        return {
          ip: defaultIp(),
          port: DEFAULT_PORT,
          enabled: true,
          error: '工程目录不存在',
        };
      }

      const stored = await database.getMcpSettings(this.rootDir);
      if (!stored || !stored.ip) {
        return { ip: defaultIp(), port: DEFAULT_PORT, enabled: true };
      }

      return {
        ip: stored.ip,
        port:
          Number.isInteger(stored.port) &&
          stored.port > 0 &&
          stored.port <= 65535
            ? stored.port
            : DEFAULT_PORT,
        enabled: stored.enabled !== false,
      };
    } catch (error) {
      return {
        ip: defaultIp(),
        port: DEFAULT_PORT,
        enabled: true,
        error: `读取 MCP 配置失败：${error?.message ?? error}`,
      };
    }
  }

  startFromSettings() {
    return this.enqueue(() => this._startFromSettings());
  }

  async _startFromSettings() {
    if (!this.rootDir) {
      this.settings = null;
      this.error = '未打开工程目录';
      await this._stop();
      return this.getStatus();
    }

    this.settings = await this.loadSettings();
    this.error = this.settings.error || null;

    if (this.settings.enabled === false || this.settings.error) {
      await this._stop();
      return this.getStatus();
    }

    try {
      await this._start(this.settings.ip, this.settings.port);
    } catch {
      // 自动启动失败（例如端口已被占用、IP 已失效）时保持关闭，
      // 但保留用户的启用意图，失败原因由 getStatus().error 呈现。
    }
    return this.getStatus();
  }

  start(ip, port) {
    return this.enqueue(() => this._start(ip, port));
  }

  stop() {
    return this.enqueue(() => this._stop());
  }

  async _start(ip, port) {
    await this._stop();
    this.error = null;

    await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch(() => {
          try {
            res.writeHead(500);
            res.end();
          } catch {
            // ignore
          }
        });
      });

      server.once('error', (error) => {
        try {
          server.close();
        } catch {
          // ignore
        }
        this.server = null;
        this.ip = null;
        this.port = null;
        this.error = describeListenError(error, ip, port);
        reject(error);
      });

      server.listen(port, ip, () => {
        const address = server.address();
        this.server = server;
        this.ip = ip;
        this.port =
          address && typeof address === 'object' ? address.port : port;
        this.error = null;
        resolve();
      });
    });
  }

  async _stop() {
    const server = this.server;
    this.server = null;
    this.ip = null;
    this.port = null;
    if (!server) return;

    // server.close() 只停止接受新连接，并等待存量连接结束。
    // HTTP keep-alive 连接会让回调永不触发，导致停止/启动永久挂起，
    // 因此主动关闭空闲连接、必要时强制断开，并设置硬超时兜底。
    await new Promise((resolve) => {
      let settled = false;
      let forceTimer = null;
      let hardTimer = null;

      const done = () => {
        if (settled) return;
        settled = true;
        if (forceTimer) clearTimeout(forceTimer);
        if (hardTimer) clearTimeout(hardTimer);
        resolve();
      };

      try {
        server.close(done);
      } catch {
        done();
        return;
      }

      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }

      forceTimer = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      }, 800);

      hardTimer = setTimeout(done, 3000);
    });
  }

  updateSettings(ip, port, enabled) {
    return this.enqueue(() => this._updateSettings(ip, port, enabled));
  }

  async _updateSettings(ip, port, enabled) {
    if (!this.rootDir) throw new Error('未打开工程目录');

    const trimmedIp = typeof ip === 'string' ? ip.trim() : '';
    const portNumber = Number(port);
    const enabledValue = enabled !== false;

    if (!trimmedIp) throw new Error('请输入监听 IP');
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmedIp)) {
      throw new Error('监听 IP 需为 IPv4 地址');
    }
    if (
      !Number.isInteger(portNumber) ||
      portNumber < 1 ||
      portNumber > 65535
    ) {
      throw new Error('端口需为 1-65535 的整数');
    }

    const settings = {
      ip: trimmedIp,
      port: portNumber,
      enabled: enabledValue,
    };
    this.settings = settings;

    await database.setMcpSettings(this.rootDir, settings);

    if (settings.enabled) {
      try {
        await this._start(settings.ip, settings.port);
      } catch {
        // keep the saved settings; status exposes the error
      }
    } else {
      this.error = null;
      await this._stop();
    }

    return this.getStatus();
  }

  getStatus() {
    const hasSettings = Boolean(this.rootDir);
    const enabled =
      hasSettings &&
      (this.settings ? this.settings.enabled !== false : Boolean(this.server));
    const running = Boolean(this.server);

    return {
      ip: running ? this.ip : (this.settings?.ip ?? defaultIp()),
      port: running ? this.port : (this.settings?.port ?? DEFAULT_PORT),
      enabled,
      running,
      endpoint: running ? `http://${this.ip}:${this.port}/mcp` : null,
      error: this.error || (hasSettings ? null : '未打开工程目录'),
      rootDir: this.rootDir,
      ipOptions: detectIps(),
    };
  }

  async handle(req, res) {
    const origin = req.headers.origin;
    const localIps = detectIps().filter((ip) => ip !== '0.0.0.0');

    if (!isLocalOrigin(origin, localIps)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(rpcError(null, -32600, '仅允许本机来源访问'))
      );
      return;
    }

    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader(
      'Access-Control-Allow-Methods',
      'POST, GET, DELETE, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version'
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }

    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32600, error.message)));
      return;
    }

    let message;
    try {
      message = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32700, 'JSON 解析失败')));
      return;
    }

    if (Array.isArray(message)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32600, '不支持批量请求')));
      return;
    }

    if (
      !message ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string'
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32600, '无效的 JSON-RPC 请求')));
      return;
    }

    if (message.id === undefined || message.id === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    const response = await this.dispatch(message);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  }

  initializeResult(params) {
    const requested = params?.protocolVersion;
    return {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'sunset-mcp', version: '1.0.0' },
    };
  }

  isToolAllowed(name, args) {
    const category = args && args.category;
    if (!category) return true;
    if (!this.workspace || typeof this.workspace.getTypeInfo !== 'function') {
      return true;
    }

    const info = this.workspace.getTypeInfo(category, args && args.document);
    if (!info || !Array.isArray(info.mcpTools) || info.mcpTools.length === 0) {
      return true;
    }
    return info.mcpTools.includes(name);
  }

  recordAudit(event) {
    if (!this.audit) return;
    try {
      const result = this.audit(event);
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch {
      // audit failures must not affect tool execution
    }
  }

  async dispatch(message) {
    const { id, method, params } = message;

    try {
      if (method === 'initialize') {
        return rpcResult(id, this.initializeResult(params));
      }

      if (method === 'ping') {
        return rpcResult(id, {});
      }

      if (method === 'tools/list') {
        let tools = this.tools;
        const category = params?.category;

        if (
          category &&
          this.workspace &&
          typeof this.workspace.getTypeInfo === 'function'
        ) {
          const info = this.workspace.getTypeInfo(category, params?.document);
          if (Array.isArray(info?.mcpTools) && info.mcpTools.length > 0) {
            const allowed = new Set(info.mcpTools);
            tools = tools.filter((tool) => allowed.has(tool.name));
          }
        }

        return rpcResult(id, {
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        });
      }

      if (method === 'tools/call') {
        const name = params?.name;
        const tool = this.tools.find((item) => item.name === name);
        if (!tool) throw new RpcError(-32602, `未知工具：${name}`);

        const args = params?.arguments ?? {};
        if (!this.isToolAllowed(name, args)) {
          const info = this.workspace?.getTypeInfo?.(args.category, args.document);
          let hint = '';
          if (
            info?.editMode === 'structured' &&
            (name === 'write_source' || name === 'patch_source')
          ) {
            hint =
              '；结构化文档请用 patch_entry（新建：operation=insert + title + fields，不需要 entryId）';
          } else if (info?.editMode === 'free-text' && name === 'patch_entry') {
            hint = '；自由文本请用 patch_source / write_source';
          }
          throw new RpcError(-32602, `工具 ${name} 不适用于该目录类型${hint}`);
        }

        const startedAt = Date.now();
        try {
          const result = await tool.handler(args);
          if (AUDITED_TOOLS.has(name)) {
            this.recordAudit({
              actor: 'agent',
              action: name,
              target: auditTargetOf(args),
              result: 'success',
              detail: `durationMs=${Date.now() - startedAt}`,
            });
          }
          return rpcResult(id, {
            content: [
              { type: 'text', text: JSON.stringify(result, null, 2) },
            ],
          });
        } catch (error) {
          if (AUDITED_TOOLS.has(name)) {
            this.recordAudit({
              actor: 'agent',
              action: name,
              target: auditTargetOf(args),
              result: 'failure',
              errorCode: error.code || 'E_TOOL',
              detail: `durationMs=${Date.now() - startedAt}`,
            });
          }
          return rpcResult(id, {
            content: [
              {
                type: 'text',
                text: String(error?.message ?? error),
              },
            ],
            isError: true,
          });
        }
      }

      throw new RpcError(-32601, `未实现的方法：${method}`);
    } catch (error) {
      return rpcError(id, error.code ?? -32603, error.message ?? '内部错误');
    }
  }
}

function createMcpService(options) {
  return new McpService(options);
}

module.exports = { createMcpService, detectIps, defaultIp, isLocalOrigin };
