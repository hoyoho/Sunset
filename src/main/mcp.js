'use strict';

const http = require('node:http');
const os = require('node:os');
const { URL } = require('node:url');

const {
  MCP_DEFAULT_IP,
  MCP_DEFAULT_PORT,
  MCP_PATH,
  MCP_MAX_BODY_BYTES
} = require('./constants');
const { createError } = require('./errors');
const { resolveTypeId } = require('./document-types');
const { allowedTools, isToolAllowed, inapplicableHint } = require('./mcp-tool-policy');

const TOOLS = [
  {
    name: 'get_file_view',
    description: '获取工程目录树（仅目录，不包含文件）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'get_info',
    description: '获取分类或文档的类型、能力、状态与字段指南。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '分类名，可带数字前缀。' },
        document: { type: 'string', description: '文档名，省略表示查询分类级信息。' },
        verbose: { type: 'boolean', description: '返回表单、动作、版本等完整信息。' }
      },
      required: ['category'],
      additionalProperties: false
    }
  },
  {
    name: 'get_outline',
    description: '获取文档标题大纲。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        version: { type: 'string', description: '版本号，省略表示最大版本。' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  },
  {
    name: 'read_source',
    description: '按行或章节读取 Markdown 源码。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        version: { type: 'string' },
        offset: { type: 'integer', minimum: 1, description: '起始行，从 1 开始。' },
        limit: { type: 'integer', minimum: 1, description: '读取行数。' },
        headingPath: { type: 'array', items: { type: 'string' }, description: '标题路径数组。' },
        numbered: { type: 'boolean', description: '返回带行号的文本。' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  },
  {
    name: 'search_source',
    description: '在文档中执行大小写不敏感的字面子串检索。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        version: { type: 'string' },
        query: { type: 'string' },
        context: { type: 'integer', minimum: 0, description: '上下文行数，默认 1。' },
        maxLineChars: { type: 'integer', minimum: 0, description: '单行最大字符数，0 表示不截断。' }
      },
      required: ['category', 'document', 'query'],
      additionalProperties: false
    }
  },
  {
    name: 'get_comments',
    description: '读取文档版本的评论。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        version: { type: 'string' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  },
  {
    name: 'add_comment',
    description: '在评审状态的文档上新增行级评论。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        version: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        text: { type: 'string' },
        quote: { type: 'string' },
        role: { type: 'string', description: '评论角色，默认 agent。' }
      },
      required: ['category', 'document', 'line', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'update_comment',
    description: '修改评论内容或行号。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        commentId: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        text: { type: 'string' },
        quote: { type: 'string' },
        role: { type: 'string' }
      },
      required: ['category', 'document', 'commentId'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_comment',
    description: '删除评论。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        commentId: { type: 'string' }
      },
      required: ['category', 'document', 'commentId'],
      additionalProperties: false
    }
  },
  {
    name: 'get_status',
    description: '获取文档版本的评审状态。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        version: { type: 'string' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  },
  {
    name: 'set_status',
    description: '将文档状态向前推进到评审或基线。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        status: { type: 'string', enum: ['baseline', 'review'] }
      },
      required: ['category', 'document', 'status'],
      additionalProperties: false
    }
  },
  {
    name: 'create_file',
    description: '在分类下创建文档目录与初始版本文件。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        name: { type: 'string' }
      },
      required: ['category', 'name'],
      additionalProperties: false
    }
  },
  {
    name: 'create_directory',
    description: '在分类下创建子目录。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        name: { type: 'string' }
      },
      required: ['category', 'name'],
      additionalProperties: false
    }
  },
  {
    name: 'iterate_document',
    description: '基于当前最大版本迭代生成下一版本。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_file',
    description: '删除文档目录（移入回收站后可重试）。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_directory',
    description: '删除空的分类目录。',
    inputSchema: {
      type: 'object',
      properties: { category: { type: 'string' } },
      required: ['category'],
      additionalProperties: false
    }
  },
  {
    name: 'write_source',
    description: '整体写入自由文本文档的源码。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        content: { type: 'string' },
        version: { type: 'string' }
      },
      required: ['category', 'document', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'patch_source',
    description: '精确替换自由文本文档中的字符串。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        oldString: { type: 'string' },
        newString: { type: 'string' },
        replaceAll: { type: 'boolean' }
      },
      required: ['category', 'document', 'oldString', 'newString'],
      additionalProperties: false
    }
  },
  {
    name: 'get_entries',
    description: '读取结构化文档的条目骨架或单条详情。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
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
    }
  },
  {
    name: 'patch_entry',
    description: '新增、更新、追加或删除结构化条目。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        document: { type: 'string' },
        operation: { type: 'string', enum: ['update', 'insert', 'append', 'delete'], description: '默认 update。' },
        entryId: { type: 'string' },
        title: { type: 'string' },
        fields: { type: 'object', description: '字段 key -> 值。' },
        text: { type: 'string', description: 'append 操作追加的文本。' },
        expectHash: { type: 'string', description: '条目期望 hash。' },
        version: { type: 'string' }
      },
      required: ['category', 'document'],
      additionalProperties: false
    }
  }
];

const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]));

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

function isValidIpv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function isVirtualInterface(name) {
  return /virtual|vmware|vbox|virtualbox|hyper-v|vethernet|tap|tun|docker|wsl|loopback/i.test(String(name));
}

function ipv4Options() {
  const options = ['127.0.0.1', '0.0.0.0'];
  const interfaces = os.networkInterfaces();
  const physical = [];
  const virtual = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (address.address.startsWith('169.254.')) continue;
      (isVirtualInterface(name) ? virtual : physical).push(address.address);
    }
  }
  for (const ip of [...physical, ...virtual]) {
    if (!options.includes(ip)) options.push(ip);
  }
  return options;
}

function localAddressSet() {
  const set = new Set(['127.0.0.1', '::1', 'localhost', '0.0.0.0']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      set.add(address.address);
    }
  }
  return set;
}

function hostFromOrigin(origin) {
  const text = String(origin).trim();
  try {
    return new URL(text).hostname;
  } catch {
    return '';
  }
}

function isLocalOrigin(origin, localAddresses) {
  if (origin === undefined || origin === null || origin === '' || origin === 'null') return true;
  const host = hostFromOrigin(origin).replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\./.test(host)) return true;
  return localAddresses.has(host);
}

function describeListenError(error, settings) {
  if (error && error.code === 'EADDRINUSE') {
    return `端口 ${settings.ip}:${settings.port} 已被占用（可能有其他实例正在监听）`;
  }
  if (error && error.code === 'EADDRNOTAVAIL') {
    return `监听 IP ${settings.ip} 在本机已不存在（网卡或虚拟网卡地址可能已变化），请重新选择监听 IP`;
  }
  if (error && error.code === 'EACCES') {
    return `没有权限监听 ${settings.ip}:${settings.port}（端口可能被系统保留）`;
  }
  return (error && error.message) || '启动 MCP 服务失败';
}

class McpService {
  constructor({ db }) {
    this.db = db;
    this.workspace = null;
    this.rootDir = null;
    this.server = null;
    this.running = false;
    this.error = '';
    this.settings = {
      ip: MCP_DEFAULT_IP,
      port: MCP_DEFAULT_PORT,
      enabled: true
    };
  }

  setWorkspace(workspace, rootDir) {
    this.workspace = workspace;
    this.rootDir = rootDir;
  }

  getSettings() {
    const stored = this.db.getMcpSettings();
    if (!stored) {
      return { ip: MCP_DEFAULT_IP, port: MCP_DEFAULT_PORT, enabled: true };
    }
    return {
      ip: isValidIpv4(stored.ip) ? stored.ip : MCP_DEFAULT_IP,
      port: Number.isInteger(Number(stored.port)) && Number(stored.port) >= 1 && Number(stored.port) <= 65535
        ? Number(stored.port)
        : MCP_DEFAULT_PORT,
      enabled: Boolean(stored.enabled)
    };
  }

  async saveSettings(input = {}) {
    const ip = String(input.ip ?? MCP_DEFAULT_IP).trim();
    if (!isValidIpv4(ip)) throw createError('E_INVALID_IP', '监听 IP 必须是 IPv4 地址');
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw createError('E_INVALID_PORT', '端口必须是 1-65535 的整数');
    }
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    this.db.setMcpSettings({ ip, port, enabled });
    await this.start();
    return this.getStatus();
  }

  getStatus() {
    const settings = this.getSettings();
    return {
      ip: settings.ip,
      port: settings.port,
      enabled: settings.enabled,
      running: this.running,
      endpoint: this.running ? `http://${settings.ip}:${settings.port}${MCP_PATH}` : '',
      error: this.error,
      rootDir: this.rootDir || '',
      ipOptions: ipv4Options()
    };
  }

  async start() {
    await this.stop();
    this.error = '';
    if (!this.workspace || !this.rootDir) {
      this.error = '未打开工程目录';
      return this.getStatus();
    }
    const settings = this.getSettings();
    if (!settings.enabled) {
      return this.getStatus();
    }
    this.settings = settings;
    const server = http.createServer((request, response) => {
      this.handleHttp(request, response).catch((error) => {
        if (!response.headersSent) {
          response.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        response.end(JSON.stringify({ error: error.message }));
      });
    });
    this.server = server;
    await new Promise((resolve) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        this.server = null;
        this.running = false;
        this.error = describeListenError(error, settings);
        resolve();
      };
      const onListening = () => {
        server.removeListener('error', onError);
        this.running = true;
        this.error = '';
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(settings.port, settings.ip);
    });
    return this.getStatus();
  }

  async stop() {
    const server = this.server;
    this.server = null;
    this.running = false;
    if (!server) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          server.closeAllConnections();
        } catch {
          /* ignore */
        }
        resolve();
      }, 3000);
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      setTimeout(() => {
        try {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        } catch {
          /* ignore */
        }
      }, 800);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  sendJson(response, statusCode, payload) {
    if (response.headersSent) return;
    response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(payload === undefined ? '' : JSON.stringify(payload));
  }

  async handleHttp(request, response) {
    const origin = request.headers.origin;
    const localAddresses = localAddressSet();
    if (!isLocalOrigin(origin, localAddresses)) {
      this.sendJson(response, 403, { error: '仅允许本机来源访问 MCP 服务' });
      return;
    }
    response.setHeader('Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    response.setHeader('Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    let pathname = '/';
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname !== MCP_PATH) {
      this.sendJson(response, 404, { error: 'Not Found' });
      return;
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      this.sendJson(response, 405, { error: 'Method Not Allowed' });
      return;
    }

    const chunks = [];
    let size = 0;
    let aborted = false;
    await new Promise((resolve) => {
      request.on('data', (chunk) => {
        if (aborted) return;
        size += chunk.length;
        if (size > MCP_MAX_BODY_BYTES) {
          aborted = true;
          this.sendJson(response, 413, { error: '请求体超过 10MB 限制' });
          request.destroy();
          resolve();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', resolve);
      request.on('error', resolve);
    });
    if (aborted) return;

    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      this.sendJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'JSON 解析失败' }
      });
      return;
    }
    if (Array.isArray(body)) {
      this.sendJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: '不支持批量请求' }
      });
      return;
    }
    if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      this.sendJson(response, 400, {
        jsonrpc: '2.0',
        id: body && body.id !== undefined ? body.id : null,
        error: { code: -32600, message: '无效的 JSON-RPC 请求' }
      });
      return;
    }
    const isNotification = body.id === undefined || body.id === null;
    if (isNotification) {
      response.writeHead(202);
      response.end();
      return;
    }
    const result = await this.dispatch(body);
    this.sendJson(response, 200, result);
  }

  async dispatch(body) {
    const { id, method, params } = body;
    try {
      if (method === 'initialize') {
        const requested = params && params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'sunset-mcp', version: '1.0.0' }
          }
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: this.listTools(params) } };
      }
      if (method === 'tools/call') {
        return await this.callTool(id, params || {});
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `未实现的方法：${method}` }
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error.message || '内部错误' }
      };
    }
  }

  listTools(params) {
    let tools = TOOLS;
    if (params && params.category) {
      const typeId = resolveTypeId(params.category, params.document);
      const names = new Set(allowedTools(typeId));
      tools = TOOLS.filter((tool) => names.has(tool.name));
    }
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema
    }));
  }

  typeIdFor(args) {
    if (!args || !args.category) return null;
    return resolveTypeId(args.category, args.document);
  }

  async callTool(id, params) {
    const name = params.name;
    const tool = TOOL_MAP.get(name);
    if (!tool) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `未知工具：${name}` }
      };
    }
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const typeId = this.typeIdFor(args);
    if (typeId && !isToolAllowed(typeId, name)) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `工具 ${name} 不适用于该目录类型${inapplicableHint(typeId, name)}`
        }
      };
    }
    try {
      const result = await this.runTool(name, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result === undefined ? null : result, null, 2) }]
        }
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: error.message || '工具执行失败' }],
          isError: true
        }
      };
    }
  }

  runTool(name, args) {
    if (!this.workspace) throw createError('E_NO_WORKSPACE', '未打开工程目录');
    const ws = this.workspace;
    switch (name) {
      case 'get_file_view':
        return ws.getFileView();
      case 'get_info': {
        const info = ws.getInfo(args.category, args.document, { verbose: args.verbose === true });
        const allowed = allowedTools(info.typeId);
        info.capabilities.writeSource = allowed.includes('write_source');
        info.capabilities.writeEntries = allowed.includes('patch_entry');
        info.state.canWriteSource = info.state.canWriteSource && allowed.includes('write_source');
        info.state.canWriteEntries = info.state.canWriteEntries && allowed.includes('patch_entry');
        return info;
      }
      case 'get_outline':
        return ws.getOutline(args.category, args.document, args.version);
      case 'read_source':
        return ws.readSource(args.category, args.document, {
          version: args.version,
          offset: args.offset,
          limit: args.limit,
          headingPath: args.headingPath,
          numbered: args.numbered
        });
      case 'search_source':
        return ws.searchSource(args.category, args.document, {
          version: args.version,
          query: args.query,
          context: args.context,
          maxLineChars: args.maxLineChars
        });
      case 'get_comments':
        return ws.getComments(args.category, args.document, args.version);
      case 'add_comment':
        return ws.addComment(args.category, args.document, {
          version: args.version,
          line: args.line,
          text: args.text,
          quote: args.quote,
          role: args.role === undefined ? 'agent' : args.role
        }, { actor: 'agent' });
      case 'update_comment':
        return ws.updateComment(args.category, args.document, {
          commentId: args.commentId,
          line: args.line,
          text: args.text,
          quote: args.quote,
          role: args.role
        }, { actor: 'agent' });
      case 'delete_comment':
        return ws.deleteComment(args.category, args.document, { commentId: args.commentId }, { actor: 'agent' });
      case 'get_status':
        return ws.getStatus(args.category, args.document, args.version);
      case 'set_status':
        return ws.setStatus(args.category, args.document, args.status, { actor: 'agent' });
      case 'create_file':
        return ws.createFile(args.category, args.name, { actor: 'agent' });
      case 'create_directory':
        return ws.createDirectory(args.category, args.name, { actor: 'agent' });
      case 'iterate_document':
        return ws.iterateDocument(args.category, args.document, { actor: 'agent' });
      case 'delete_file':
        return ws.deleteFile(args.category, args.document, { actor: 'agent' });
      case 'delete_directory':
        return ws.deleteDirectory(args.category, undefined, { actor: 'agent' });
      case 'write_source':
        return ws.writeSource(args.category, args.document, args.content, args.version, { actor: 'agent' });
      case 'patch_source':
        return ws.patchSource(args.category, args.document, {
          oldString: args.oldString,
          newString: args.newString,
          replaceAll: args.replaceAll
        }, { actor: 'agent' });
      case 'get_entries':
        return ws.getEntries(args.category, args.document, {
          entryId: args.entryId,
          includeContent: args.includeContent,
          includeTags: args.includeTags,
          type: args.type,
          tag: args.tag,
          limit: args.limit,
          offset: args.offset
        });
      case 'patch_entry':
        return ws.patchEntry(args.category, args.document, {
          operation: args.operation,
          entryId: args.entryId,
          title: args.title,
          fields: args.fields,
          text: args.text,
          expectHash: args.expectHash,
          version: args.version
        }, { actor: 'agent' });
      default:
        throw createError('E_UNKNOWN_TOOL', `未知工具：${name}`);
    }
  }
}

module.exports = {
  McpService,
  TOOLS,
  TOOL_MAP,
  ipv4Options,
  isLocalOrigin,
  isValidIpv4,
  describeListenError
};
