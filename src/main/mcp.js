const http = require('node:http');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

const { getMcpSettings, setMcpSettings } = require('./database');
const { getTypeInfo } = require('./policy');

const DEFAULT_IP = '127.0.0.1';
const DEFAULT_PORT = 3927;
const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const AUDITED_TOOLS = new Set([
  'write_source',
  'patch_source',
  'patch_entry',
  'create_file',
  'create_directory',
  'iterate_document',
  'delete_file',
  'delete_directory',
  'set_status',
  'add_comment',
  'update_comment',
  'delete_comment'
]);

const VIRTUAL_INTERFACE_PATTERN = /virtual|vmware|vbox|virtualbox|hyper-v|vethernet|tap|tun|docker|wsl|loopback/i;

const VIEW_KEY_SCHEMA = {
  category: { type: 'string', description: '分类名，可带数字前缀。' },
  document: { type: 'string', description: '文档名，省略表示分类级。' }
};

class RpcError extends Error {
  constructor(code, message, id = null) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.rpcCode = code;
    this.id = id;
  }
}

function rpcError(code, message, id = null) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function writeJson(response, statusCode, payload) {
  if (response.writableEnded) return;
  if (!response.headersSent) {
    if (!response.hasHeader('Content-Type')) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    response.writeHead(statusCode);
  }
  response.end(payload === undefined ? '' : JSON.stringify(payload));
}

function isValidIpv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function listIpEntries() {
  const entries = [];
  const seen = new Set();
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (address.address.startsWith('169.254.')) continue;
      if (seen.has(address.address)) continue;
      seen.add(address.address);
      entries.push({
        ip: address.address,
        name,
        virtual: VIRTUAL_INTERFACE_PATTERN.test(name)
      });
    }
  }
  entries.sort((left, right) => Number(left.virtual) - Number(right.virtual) || left.ip.localeCompare(right.ip));
  return entries;
}

function detectIps() {
  const ips = ['127.0.0.1', '0.0.0.0'];
  for (const entry of listIpEntries()) {
    if (!ips.includes(entry.ip)) ips.push(entry.ip);
  }
  return ips;
}

function isLocalOrigin(origin, localIps) {
  if (origin === undefined || origin === null || origin === '') return true;
  if (origin === 'null') return false;
  let host = '';
  try {
    host = new URL(String(origin).trim()).hostname;
  } catch {
    return false;
  }
  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\./.test(host)) return true;
  return Array.isArray(localIps) && localIps.includes(host);
}

function describeListenError(error, ip, port) {
  if (error && error.code === 'EADDRINUSE') {
    return `端口 ${ip}:${port} 已被占用（可能有其他实例正在监听）`;
  }
  if (error && error.code === 'EADDRNOTAVAIL') {
    return `监听 IP ${ip} 在本机已不存在（网卡或虚拟网卡地址可能已变化），请重新选择监听 IP`;
  }
  if (error && error.code === 'EACCES') {
    return `没有权限监听 ${ip}:${port}（端口可能被系统保留）`;
  }
  return (error && error.message) || '启动 MCP 服务失败';
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    request.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        const error = new Error('请求体超过 10MB 限制');
        error.statusCode = 413;
        reject(error);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function auditTargetOf(args = {}) {
  const category = typeof args.category === 'string' ? args.category : '';
  const document = typeof args.document === 'string'
    ? args.document
    : (typeof args.name === 'string' ? args.name : '');
  if (category && document) return `${category}/${document}`;
  return category || document || '';
}

function createToolDefinitions(workspace) {
  const requireWorkspace = () => {
    if (!workspace) throw new Error('工作区服务未连接');
    return workspace;
  };

  const tools = [
    {
      name: 'get_file_view',
      description: '获取工程目录树（仅目录，不包含文件）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: () => requireWorkspace().getFileView()
    },
    {
      name: 'get_info',
      description: '获取分类或文档的类型、能力与状态；verbose 为真时返回动作、表单与版本等完整信息。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          verbose: { type: 'boolean', description: '返回动作、表单、字段指南与版本等完整信息。' }
        },
        required: ['category'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().getInfo(args.category, args.document, {
        verbose: args.verbose === true
      })
    },
    {
      name: 'get_outline',
      description: '获取文档标题大纲。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，省略表示最大版本。' }
        },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().getOutline(args.category, args.document, args.version)
    },
    {
      name: 'read_source',
      description: '按行或章节读取 Markdown 源码；numbered 为真时只返回带行号的 numbered 文本。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string' },
          offset: { type: 'integer', minimum: 1, description: '起始行，从 1 开始。' },
          limit: { type: 'integer', minimum: 1, description: '读取行数。' },
          headingPath: { type: 'array', items: { type: 'string' }, description: '标题路径数组。' },
          numbered: { type: 'boolean', description: '返回带行号的文本。' }
        },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().readSource(args.category, args.document, {
        version: args.version,
        offset: args.offset,
        limit: args.limit,
        headingPath: args.headingPath,
        numbered: args.numbered
      })
    },
    {
      name: 'search_source',
      description: '在文档中执行大小写不敏感的字面子串检索。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string' },
          query: { type: 'string' },
          context: { type: 'integer', minimum: 0, description: '上下文行数，默认 1。' },
          maxLineChars: { type: 'integer', minimum: 0, description: '单行最大字符数，0 表示不截断。' }
        },
        required: ['category', 'document', 'query'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().searchSource(args.category, args.document, {
        version: args.version,
        query: args.query,
        context: args.context,
        maxLineChars: args.maxLineChars
      })
    },
    {
      name: 'get_comments',
      description: '读取文档版本的评论。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string' }
        },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().getComments(args.category, args.document, args.version)
    },
    {
      name: 'add_comment',
      description: '在评审状态的文档上新增行级评论。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          text: { type: 'string' },
          quote: { type: 'string' },
          role: { type: 'string', description: '评论角色，默认 agent。' }
        },
        required: ['category', 'document', 'line', 'text'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().addComment(args.category, args.document, {
        version: args.version,
        line: args.line,
        text: args.text,
        quote: args.quote,
        role: args.role === undefined ? 'agent' : args.role
      }, { actor: 'agent' })
    },
    {
      name: 'update_comment',
      description: '修改评论内容或行号。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          commentId: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          text: { type: 'string' },
          quote: { type: 'string' },
          role: { type: 'string' }
        },
        required: ['category', 'document', 'commentId'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().updateComment(args.category, args.document, {
        commentId: args.commentId,
        line: args.line,
        text: args.text,
        quote: args.quote,
        role: args.role
      }, { actor: 'agent' })
    },
    {
      name: 'delete_comment',
      description: '删除评论。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          commentId: { type: 'string' }
        },
        required: ['category', 'document', 'commentId'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().deleteComment(args.category, args.document, {
        commentId: args.commentId
      }, { actor: 'agent' })
    },
    {
      name: 'get_status',
      description: '获取文档版本的评审状态。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string' }
        },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().getStatus(args.category, args.document, args.version)
    },
    {
      name: 'set_status',
      description: '将文档状态向前推进到评审或基线。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          status: { type: 'string', enum: ['baseline', 'review'] }
        },
        required: ['category', 'document', 'status'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().setStatus(args.category, args.document, args.status, {
        actor: 'agent'
      })
    },
    {
      name: 'create_file',
      description: '在分类下创建文档目录与初始版本文件。',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string' }
        },
        required: ['category', 'name'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().createFile(args.category, args.name, { actor: 'agent' })
    },
    {
      name: 'create_directory',
      description: '在分类下创建子目录。',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string' }
        },
        required: ['category', 'name'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().createDirectory(args.category, args.name, { actor: 'agent' })
    },
    {
      name: 'iterate_document',
      description: '基于当前最大版本迭代生成下一版本。',
      inputSchema: {
        type: 'object',
        properties: { ...VIEW_KEY_SCHEMA },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().iterateDocument(args.category, args.document, { actor: 'agent' })
    },
    {
      name: 'delete_file',
      description: '删除文档目录（移入回收站后可重试）。',
      inputSchema: {
        type: 'object',
        properties: { ...VIEW_KEY_SCHEMA },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().deleteFile(args.category, args.document, { actor: 'agent' })
    },
    {
      name: 'delete_directory',
      description: '删除空的分类目录。',
      inputSchema: {
        type: 'object',
        properties: { category: VIEW_KEY_SCHEMA.category },
        required: ['category'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().deleteDirectory(args.category, undefined, { actor: 'agent' })
    },
    {
      name: 'write_source',
      description: '用完整 Markdown 覆盖自由文本文档。先用 read_source 读取目标版本，再传入该结果的 sourceHash 检测冲突。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          content: { type: 'string' },
          version: { type: 'string' },
          expectHash: { type: 'string', description: 'read_source 返回的整份文件 sourceHash。' }
        },
        required: ['category', 'document', 'content'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().writeSource(
        args.category,
        args.document,
        args.content,
        args.version,
        { actor: 'agent', expectHash: args.expectHash }
      )
    },
    {
      name: 'patch_source',
      description: '精确替换自由文本文档中的字符串。默认要求唯一匹配，传入 read_source 的 sourceHash 可检测读取后发生的变更。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          oldString: { type: 'string' },
          newString: { type: 'string' },
          replaceAll: { type: 'boolean' },
          version: { type: 'string' },
          expectHash: { type: 'string', description: 'read_source 返回的整份文件 sourceHash。' }
        },
        required: ['category', 'document', 'oldString', 'newString'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().patchSource(args.category, args.document, {
        oldString: args.oldString,
        newString: args.newString,
        replaceAll: args.replaceAll,
        version: args.version,
        expectHash: args.expectHash
      }, { actor: 'agent' })
    },
    {
      name: 'get_entries',
      description: '读取结构化文档的条目骨架；默认只返回骨架，entryId 或 includeContent 为真时返回单条详情。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          entryId: { type: 'string' },
          includeContent: { type: 'boolean' },
          includeTags: { type: 'boolean' },
          type: { type: 'string' },
          tag: { type: 'string' },
          limit: { type: 'integer', minimum: 1 },
          offset: { type: 'integer', minimum: 0 }
        },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().getEntries(args.category, args.document, {
        entryId: args.entryId,
        includeContent: args.includeContent,
        includeTags: args.includeTags,
        type: args.type,
        tag: args.tag,
        limit: args.limit,
        offset: args.offset
      })
    },
    {
      name: 'patch_entry',
      description: '新增、更新、追加或删除结构化条目；operation 支持 update/insert/append/delete，默认 update。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          operation: {
            type: 'string',
            enum: ['update', 'insert', 'append', 'delete'],
            description: '默认 update。'
          },
          entryId: { type: 'string' },
          title: { type: 'string' },
          fields: { type: 'object', description: '字段 key -> 值。' },
          text: { type: 'string', description: 'append 操作追加的文本。' },
          expectHash: { type: 'string', description: '条目期望 hash。' },
          version: { type: 'string' }
        },
        required: ['category', 'document'],
        additionalProperties: false
      },
      handler: (args) => requireWorkspace().patchEntry(args.category, args.document, {
        operation: args.operation,
        entryId: args.entryId,
        title: args.title,
        fields: args.fields,
        text: args.text,
        expectHash: args.expectHash,
        version: args.version
      }, { actor: 'agent' })
    }
  ];

  return tools.map((tool) => ({
    ...tool,
    handler: async (args) => tool.handler(args)
  }));
}

class McpService {
  constructor({ rootDir = null, workspace = null, audit = null } = {}) {
    this.rootDir = rootDir ? path.resolve(rootDir) : null;
    this.workspace = workspace || null;
    this.audit = typeof audit === 'function' ? audit : null;
    this.server = null;
    this.running = false;
    this.error = '未打开工程目录';
    this.loadedRoot = null;
    this.settings = { ip: DEFAULT_IP, port: DEFAULT_PORT, enabled: true };
    this.queue = Promise.resolve();
    this.lastStartErrorCode = '';
  }

  enqueue(operation) {
    const run = this.queue.then(operation, operation);
    this.queue = run.catch(() => {});
    return run;
  }

  async loadSettings(rootDir) {
    const root = rootDir ? path.resolve(rootDir) : null;
    if (!root) return { ip: DEFAULT_IP, port: DEFAULT_PORT, enabled: true };
    try {
      const stat = await fsPromises.stat(root);
      if (!stat.isDirectory()) throw new Error('目录不存在');
    } catch {
      return { ip: DEFAULT_IP, port: DEFAULT_PORT, enabled: true };
    }
    let stored = null;
    try {
      stored = await getMcpSettings(root);
    } catch {
      stored = null;
    }
    return this.normalizeStoredSettings(stored);
  }

  normalizeStoredSettings(stored) {
    if (!stored || typeof stored !== 'object') {
      return { ip: DEFAULT_IP, port: DEFAULT_PORT, enabled: true };
    }
    const ip = typeof stored.ip === 'string' && isValidIpv4(stored.ip.trim())
      ? stored.ip.trim()
      : DEFAULT_IP;
    const port = Number(stored.port);
    return {
      ip,
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT,
      enabled: stored.enabled === undefined ? true : Boolean(stored.enabled)
    };
  }

  async switchWorkspace(rootDir, workspace) {
    return this.enqueue(async () => {
      const root = rootDir ? path.resolve(rootDir) : null;
      const sameWorkspace = this.rootDir === root && this.workspace === workspace && this.loadedRoot === root;
      this.rootDir = root;
      this.workspace = workspace || null;
      if (!root) {
        await this._stop();
        this.loadedRoot = null;
        this.error = '未打开工程目录';
        return this.getStatus();
      }
      if (sameWorkspace) return this.getStatus();
      this.settings = await this.loadSettings(root);
      this.loadedRoot = root;
      this.error = '';
      await this._stop();
      if (this.settings.enabled) await this._applyWorkspace();
      return this.getStatus();
    });
  }

  async startFromSettings() {
    return this.enqueue(async () => {
      if (!this.rootDir) {
        this.error = '未打开工程目录';
        return this.getStatus();
      }
      this.settings = await this.loadSettings(this.rootDir);
      this.loadedRoot = this.rootDir;
      this.error = '';
      await this._stop();
      if (this.settings.enabled) await this._applyWorkspace();
      return this.getStatus();
    });
  }

  async updateSettings(ip, port, enabled) {
    return this.enqueue(async () => {
      if (!this.rootDir) throw new Error('未打开工程目录');
      const nextIp = String(ip ?? DEFAULT_IP).trim();
      if (!isValidIpv4(nextIp)) throw new Error('监听 IP 必须是 IPv4 地址');
      const nextPort = Number(port);
      if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
        throw new Error('端口必须是 1-65535 的整数');
      }
      const settings = {
        ip: nextIp,
        port: nextPort,
        enabled: enabled === undefined ? true : Boolean(enabled)
      };
      await setMcpSettings(this.rootDir, settings);
      this.settings = settings;
      this.loadedRoot = this.rootDir;
      this.error = '';
      if (!settings.enabled) {
        await this._stop();
        return this.getStatus();
      }
      await this._start();
      return this.getStatus();
    });
  }

  start() {
    return this.enqueue(async () => {
      await this._applyWorkspace();
      return this.getStatus();
    });
  }

  stop() {
    return this.enqueue(async () => {
      await this._stop();
      return this.getStatus();
    });
  }

  getStatus() {
    const enabled = Boolean(this.rootDir && this.settings.enabled);
    return {
      ip: this.settings.ip,
      port: this.settings.port,
      enabled,
      running: this.running,
      endpoint: this.running ? `http://${this.settings.ip}:${this.settings.port}${MCP_PATH}` : null,
      error: this.error,
      rootDir: this.rootDir || '',
      ipOptions: detectIps()
    };
  }

  async _applyWorkspace() {
    if (!this.rootDir) {
      this.error = '未打开工程目录';
      return;
    }
    if (!this.workspace) {
      this.error = '工作区服务未连接';
      return;
    }
    if (!this.settings.enabled) return;
    await this._start();
    if (this.running) return;
    if (this.lastStartErrorCode !== 'ENOENT') return;
    try {
      const stat = await fsPromises.stat(this.rootDir);
      if (stat.isDirectory()) await this._start();
    } catch {
      /* 目录仍不可用时保留启动错误 */
    }
  }

  async _start() {
    await this._stop();
    this.error = '';
    this.lastStartErrorCode = '';
    if (!this.rootDir) {
      this.error = '未打开工程目录';
      return;
    }
    if (!this.workspace) {
      this.error = '工作区服务未连接';
      return;
    }
    if (!this.settings.enabled) return;

    const server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        try {
          writeJson(response, 500, rpcError(-32603, (error && error.message) || '内部错误'));
        } catch {
          /* 连接已关闭 */
        }
      });
    });
    this.server = server;

    await new Promise((resolve) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        server.removeListener('listening', onListening);
        server.removeListener('error', onError);
        if (error) {
          this.server = null;
          this.running = false;
          this.lastStartErrorCode = error.code || '';
          this.error = describeListenError(error, this.settings.ip, this.settings.port);
        } else {
          this.running = true;
          this.error = '';
        }
        resolve();
      };
      const onListening = () => finish(null);
      const onError = (error) => finish(error);
      server.once('listening', onListening);
      server.once('error', onError);
      server.listen(this.settings.port, this.settings.ip);
    });

    if (this.running) {
      server.on('error', (error) => {
        this.error = describeListenError(error, this.settings.ip, this.settings.port);
      });
    }
  }

  async _stop() {
    const server = this.server;
    this.server = null;
    this.running = false;
    if (!server) return;
    await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        try {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        } catch {
          /* ignore */
        }
        finish();
      }, 3000);
      try {
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        } catch {
          /* ignore */
        }
      }, 800);
      try {
        server.close(finish);
      } catch {
        finish();
      }
    });
  }

  async handle(request, response) {
    const origin = request.headers.origin;
    if (!isLocalOrigin(origin, detectIps())) {
      writeJson(response, 403, rpcError(-32600, '仅允许本机来源访问 MCP 服务'));
      return;
    }
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    response.setHeader('Allow-Methods', 'POST, OPTIONS');
    response.setHeader('Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');

    let pathname = '/';
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname !== MCP_PATH) {
      writeJson(response, 404, rpcError(-32601, 'Not Found'));
      return;
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      writeJson(response, 405, rpcError(-32600, 'Method Not Allowed'));
      return;
    }

    let raw;
    try {
      raw = await readBody(request);
    } catch (error) {
      writeJson(response, error.statusCode || 400, rpcError(-32600, error.message || '请求体读取失败'));
      return;
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      writeJson(response, 400, rpcError(-32700, 'JSON 解析失败'));
      return;
    }
    if (Array.isArray(body)) {
      writeJson(response, 400, rpcError(-32600, '不支持批量请求'));
      return;
    }
    if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      writeJson(response, 400, rpcError(-32600, '无效的 JSON-RPC 请求', body && body.id !== undefined ? body.id : null));
      return;
    }
    if (body.id === undefined || body.id === null) {
      response.writeHead(202);
      response.end();
      return;
    }

    try {
      const result = await this.dispatch(body);
      writeJson(response, 200, result);
    } catch (error) {
      if (error instanceof RpcError) {
        writeJson(response, 200, rpcError(error.rpcCode, error.message, error.id === null ? body.id : error.id));
        return;
      }
      writeJson(response, 200, rpcError(-32603, (error && error.message) || '内部错误', body.id));
    }
  }

  async dispatch(body) {
    const { id, method, params } = body;
    if (method === 'initialize') {
      return { jsonrpc: '2.0', id, result: this.initializeResult(params) };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: await this.listTools(params) } };
    }
    if (method === 'tools/call') {
      return this.callTool(id, params || {});
    }
    throw new RpcError(-32601, `未实现的方法：${method}`, id);
  }

  initializeResult(params) {
    const requested = params && params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'sunset-mcp', version: '1.0.0' },
      instructions: '先用 get_file_view 定位文档，再用 get_info 确认能力、版本与字段。自由文本局部修改用 read_source 和 patch_source，写入时传入 sourceHash 作为 expectHash。结构化内容用 get_entries 和 patch_entry。评论行号应来自同一版本的原文。'
    };
  }

  async typeInfoFor(args) {
    if (!this.workspace) return null;
    if (!args || typeof args.category !== 'string' || !args.category) return null;
    try {
      return getTypeInfo(args.category, args.document);
    } catch {
      return null;
    }
  }

  async listTools(params) {
    let tools = createToolDefinitions(this.workspace);
    if (params && typeof params.category === 'string' && params.category) {
      const info = await this.typeInfoFor(params);
      const allowed = info && Array.isArray(info.mcpTools) ? info.mcpTools : [];
      if (allowed.length) tools = tools.filter((tool) => allowed.includes(tool.name));
    }
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema
    }));
  }

  async isToolAllowed(name, args) {
    const info = await this.typeInfoFor(args);
    if (!info) return true;
    const allowed = Array.isArray(info.mcpTools) ? info.mcpTools : [];
    if (!allowed.length) return true;
    return allowed.includes(name);
  }

  async recordAudit(name, args, result, errorCode, durationMs) {
    if (!AUDITED_TOOLS.has(name) || !this.audit) return;
    try {
      await this.audit({
        rootDir: this.rootDir || '',
        actor: 'agent',
        action: name,
        target: auditTargetOf(args),
        result,
        errorCode: result === 'failure' ? (errorCode || 'E_TOOL') : null,
        durationMs: Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0
      });
    } catch {
      /* 审计失败不影响工具执行 */
    }
  }

  async callTool(id, params) {
    const name = params.name;
    const tool = createToolDefinitions(this.workspace).find((item) => item.name === name);
    if (!tool) throw new RpcError(-32602, `未知工具：${name}`, id);
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (!(await this.isToolAllowed(name, args))) {
      throw new RpcError(-32602, `工具 ${name} 不适用于该目录类型`, id);
    }
    const startedAt = Date.now();
    try {
      const data = await tool.handler(args);
      await this.recordAudit(name, args, 'success', '', Date.now() - startedAt);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify(data === undefined ? null : data, null, 2)
          }]
        }
      };
    } catch (error) {
      await this.recordAudit(
        name,
        args,
        'failure',
        (error && error.code) || 'E_TOOL',
        Date.now() - startedAt
      );
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{
            type: 'text',
            text: (error && error.message) || '工具执行失败'
          }],
          isError: true
        }
      };
    }
  }
}

function createMcpService(options = {}) {
  return new McpService(options);
}

module.exports = {
  createMcpService,
  createToolDefinitions,
  isLocalOrigin,
  describeListenError,
  detectIps,
  listIpEntries,
  RpcError
};
