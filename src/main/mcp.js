const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const database = require('./database');
const { enqueueWrite } = require('./storage/write-queue');
const { samePath } = require('./storage/paths');
const { createToolDefinitions } = require('./mcp-tools');
const logger = require('./logger');

const DEFAULT_PORT = 3927;
const LAST_PREFERRED_PORT = 3977;
const SUPPORTED_PROTOCOL_VERSIONS = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
];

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

const DETECT_IPS_TTL_MS = 5000;
let cachedDetectIps = null;
let cachedDetectIpsAt = 0;

function detectIps() {
  const now = Date.now();
  if (cachedDetectIps && now - cachedDetectIpsAt < DETECT_IPS_TTL_MS) {
    return [...cachedDetectIps];
  }
  const addresses = listIpEntries().map((entry) => entry.address);
  cachedDetectIps = [...new Set(['127.0.0.1', '0.0.0.0', ...addresses])];
  cachedDetectIpsAt = now;
  return [...cachedDetectIps];
}

function defaultIp() {
  return '127.0.0.1';
}

function isLoopbackHost(host) {
  const raw = String(host ?? '').trim().toLowerCase();
  if (!raw) return false;
  const value = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (value === 'localhost' || value === '::1') {
    return true;
  }
  if (net.isIPv4(value) && value.startsWith('127.')) {
    return true;
  }
  if (value.startsWith('::ffff:')) {
    const rest = value.slice(7);
    if (net.isIPv4(rest) && rest.startsWith('127.')) return true;
    if (/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(rest)) return true;
  }
  return false;
}

function isLoopbackIp(ip) {
  return isLoopbackHost(ip);
}

function generateAuthToken() {
  return crypto.randomBytes(24).toString('hex');
}

function verifyBearerToken(authHeader, expectedToken) {
  if (
    typeof authHeader !== 'string' ||
    typeof expectedToken !== 'string' ||
    !expectedToken
  ) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) return false;

  const actual = crypto.createHash('sha256').update(match[1].trim(), 'utf8').digest();
  const expected = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  return crypto.timingSafeEqual(actual, expected);
}

function displayHostFor(ip) {
  if (ip === '0.0.0.0') {
    return listIpEntries()[0]?.address || '127.0.0.1';
  }
  return ip;
}

function isLocalOrigin(origin, localIps = [], allowedPort = null, activeIp = null) {
  if (origin === undefined || origin === null || origin === '') return true;
  if (typeof origin !== 'string') return false;

  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }

  if (allowedPort !== null && allowedPort !== undefined) {
    const originPort = Number(
      url.port || (url.protocol === 'https:' ? 443 : 80)
    );
    if (originPort !== Number(allowedPort)) {
      return false;
    }
  }

  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (activeIp && activeIp !== '0.0.0.0') {
    const bound = activeIp.toLowerCase();
    if (isLoopbackHost(activeIp)) {
      return host === bound || host === 'localhost';
    }
    return host === bound;
  }
  if (isLoopbackHost(host)) {
    return true;
  }

  return localIps.some((ip) => String(ip).toLowerCase() === host);
}

function isAllowedHostHeader(hostHeader, localIps = [], expectedPort = null, activeIp = null) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@?#\\]/.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return false;
  }
  if (expectedPort !== null && expectedPort !== undefined) {
    const hostPort = Number(parsed.port || 80);
    if (hostPort !== Number(expectedPort)) {
      return false;
    }
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (activeIp && activeIp !== '0.0.0.0') {
    const bound = activeIp.toLowerCase();
    if (isLoopbackHost(activeIp)) {
      return host === bound || host === 'localhost';
    }
    return host === bound;
  }
  if (isLoopbackHost(host)) {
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

const MAX_INFLIGHT_BODIES = 16;
const BODY_READ_TIMEOUT_MS = 30_000;

function readBody(req, timeoutMs = BODY_READ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let oversized = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        req.pause();
        finishReject(
          Object.assign(new Error('读取请求体超时'), { code: 'REQUEST_TIMEOUT' })
        );
      }, timeoutMs);
    }

    req.on('data', (chunk) => {
      if (oversized || settled) return;
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        oversized = true;
        chunks.length = 0;
        req.pause();
        finishReject(
          Object.assign(new Error('请求体过大'), { code: 'PAYLOAD_TOO_LARGE' })
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('aborted', () => {
      finishReject(new Error('请求已中止'));
    });
    req.on('close', () => {
      if (!settled) {
        finishReject(new Error('连接已关闭'));
      }
    });
    req.on('error', finishReject);
  });
}

function checkSchemaType(val, expectedType) {
  const types = Array.isArray(expectedType) ? expectedType : [expectedType];
  return types.some((t) => {
    if (t === 'string') return typeof val === 'string';
    if (t === 'boolean') return typeof val === 'boolean';
    if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
    if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
    if (t === 'array') return Array.isArray(val);
    if (t === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
    return true;
  });
}

const ALIAS_ENUM_FIELDS = new Set([
  'save_memory:type',
  'save_memory:status',
  'search_memory:type',
  'search_memory:status',
]);

function validateToolArguments(toolName, schema, args) {
  const properties = schema?.properties;
  if (!properties || typeof properties !== 'object') return;
  for (const [key, propSchema] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key)) continue;
    const val = args[key];
    if (val === undefined) continue;
    if (val === null) {
      throw Object.assign(
        new Error(`参数 ${key} 不能为 null`),
        { code: 'INVALID_ARGUMENT' }
      );
    }
    const expectedType = propSchema?.type;
    if (expectedType && !checkSchemaType(val, expectedType)) {
      const types = Array.isArray(expectedType) ? expectedType : [expectedType];
      throw Object.assign(
        new Error(`参数 ${key} 类型无效，期望 ${types.join(' 或 ')}`),
        { code: 'INVALID_ARGUMENT' }
      );
    }
    if (Array.isArray(propSchema?.oneOf)) {
      const matchesOneOf = propSchema.oneOf.some((branch) => {
        if (branch.type && !checkSchemaType(val, branch.type)) return false;
        if (Array.isArray(val) && branch.items?.type) {
          return val.every((item) => checkSchemaType(item, branch.items.type));
        }
        return true;
      });
      if (!matchesOneOf) {
        throw Object.assign(
          new Error(`参数 ${key} 类型无效`),
          { code: 'INVALID_ARGUMENT' }
        );
      }
    }
    if (typeof val === 'string' && Number.isInteger(propSchema?.minLength) && val.length < propSchema.minLength) {
      throw Object.assign(
        new Error(`参数 ${key} 长度不能小于 ${propSchema.minLength}`),
        { code: 'INVALID_ARGUMENT' }
      );
    }
    if (typeof val === 'number') {
      if (typeof propSchema?.minimum === 'number' && val < propSchema.minimum) {
        throw Object.assign(
          new Error(`参数 ${key} 不能小于 ${propSchema.minimum}`),
          { code: 'INVALID_ARGUMENT' }
        );
      }
      if (typeof propSchema?.maximum === 'number' && val > propSchema.maximum) {
        throw Object.assign(
          new Error(`参数 ${key} 不能大于 ${propSchema.maximum}`),
          { code: 'INVALID_ARGUMENT' }
        );
      }
    }
    if (Array.isArray(val)) {
      if (Number.isInteger(propSchema?.minItems) && val.length < propSchema.minItems) {
        throw Object.assign(
          new Error(`参数 ${key} 至少需要 ${propSchema.minItems} 项`),
          { code: 'INVALID_ARGUMENT' }
        );
      }
      if (propSchema?.items?.type) {
        for (const item of val) {
          if (!checkSchemaType(item, propSchema.items.type)) {
            throw Object.assign(
              new Error(`参数 ${key} 数组元素类型无效，期望 ${propSchema.items.type}`),
              { code: 'INVALID_ARGUMENT' }
            );
          }
        }
      }
    }
    if (
      Array.isArray(propSchema?.enum) &&
      !ALIAS_ENUM_FIELDS.has(`${toolName}:${key}`) &&
      !propSchema.enum.includes(val)
    ) {
      throw Object.assign(
        new Error(`参数 ${key} 取值无效，允许：${propSchema.enum.join(', ')}`),
        { code: 'INVALID_ARGUMENT' }
      );
    }
  }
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
    this.isSiblingPort = options.isSiblingPort;
    this.isWorkspaceActive = options.isWorkspaceActive;
    this.settings = null;
    this.server = null;
    this.ip = null;
    this.port = null;
    this.error = null;
    this.inflightBodies = 0;
    this.inflightDispatches = 0;
    this.queue = Promise.resolve();
    this.workspace = options.workspace || null;
    const workspaceProxy = new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== 'string') return undefined;
          return (...args) => {
            if (!this.workspace) throw new Error('工作区服务未连接');
            return this.workspace[prop](...args);
          };
        },
      }
    );
    this.tools = createToolDefinitions(workspaceProxy);
  }

  enqueue(task) {
    const run = this.queue.then(() => task());
    this.queue = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  switchWorkspace(rootDir, previousRelease) {
    // 在服务队列里等待，避免快速切换时旧的启动请求越过后续停服请求。
    return this.enqueue(async () => {
      if (previousRelease) await previousRelease;
      return this.applyWorkspace(rootDir);
    });
  }

  async applyWorkspace(rootDir) {
    const next = rootDir ? path.resolve(rootDir) : null;

    if (this.rootDir === next || (this.rootDir && next && samePath(this.rootDir, next))) {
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

    // 先关闭旧工程的入口，再读取新工程配置。
    await this._stop();
    this.rootDir = next;

    if (!next) {
      this.settings = null;
      this.error = '未打开工程目录';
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
      return { ip: defaultIp(), port: DEFAULT_PORT, enabled: false, authToken: '' };
    }

    try {
      const stat = await fs.stat(this.rootDir).catch(() => null);
      if (!stat || !stat.isDirectory()) {
        return {
          ip: defaultIp(),
          port: DEFAULT_PORT,
          enabled: true,
          authToken: '',
          error: '工程目录不存在',
        };
      }

      const stored = await database.getMcpSettings(this.rootDir);
      if (!stored || !stored.ip) {
        return { ip: defaultIp(), port: DEFAULT_PORT, enabled: true, authToken: '', autoPort: true };
      }

      const ip = net.isIPv4(String(stored.ip).trim())
        ? String(stored.ip).trim()
        : defaultIp();
      const port =
        Number.isInteger(stored.port) &&
        stored.port > 0 &&
        stored.port <= 65535
          ? stored.port
          : DEFAULT_PORT;
      const enabled = stored.enabled !== false;
      let authToken = String(stored.authToken || '');

      if (!isLoopbackIp(ip) && (!authToken || !/^[0-9a-f]{32,128}$/i.test(authToken))) {
        authToken = generateAuthToken();
        await enqueueWrite(this.rootDir, () =>
          database.setMcpSettings(this.rootDir, {
            ip,
            port,
            enabled,
            authToken,
          })
        );
      }

      return { ip, port, enabled, authToken };
    } catch (error) {
      return {
        ip: defaultIp(),
        port: DEFAULT_PORT,
        enabled: true,
        authToken: '',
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

    if (this.settings.autoPort && this.isSiblingPort?.(this.settings.port)) {
      await this._startOnAvailablePort();
      try {
        const status = await this._updateSettings(defaultIp(), this.port, true);
        return { ...status, portAssigned: true };
      } catch (saveError) {
        await this._stop();
        throw saveError;
      }
    }

    try {
      await this._start(this.settings.ip, this.settings.port);
    } catch (error) {
      // 只为尚未配置过端口的工程避让其他窗口。用户指定的端口冲突仍交由用户处理。
      if (error.code === 'EADDRINUSE' && this.settings.autoPort && this.isSiblingPort?.(DEFAULT_PORT)) {
        await this._startOnAvailablePort();
        try {
          const status = await this._updateSettings(defaultIp(), this.port, true);
          return { ...status, portAssigned: true };
        } catch (saveError) {
          await this._stop();
          throw saveError;
        }
      }
    }
    return this.getStatus();
  }

  async _startOnAvailablePort() {
    // 直接绑定，避免检测通过后端口又被其他进程占用。
    for (let port = DEFAULT_PORT + 1; port <= LAST_PREFERRED_PORT; port++) {
      if (this.isSiblingPort?.(port)) continue;
      try {
        await this._start(defaultIp(), port);
        return;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
      }
    }
    await this._start(defaultIp(), 0);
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
        this.handle(req, res, server).catch((error) => {
          logger.error('mcp', 'HTTP 请求处理未捕获异常', { error });
          try {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(500);
              res.end();
            }
          } catch {
            // ignore
          }
        });
      });
      server.headersTimeout = 15_000;
      server.requestTimeout = 90_000;
      server.keepAliveTimeout = 10_000;
      server.maxConnections = 64;

      let listening = false;
      server.on('error', (error) => {
        if (!listening) {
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
          return;
        }
        logger.error('mcp', 'MCP HTTP 服务运行时出错', { error, ip, port });
        this.error = describeListenError(error, ip, port);
      });

      server.listen({ host: ip, port, exclusive: true }, () => {
        listening = true;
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

  updateSettings(ip, port, enabled, options) {
    return this.enqueue(() => this._updateSettings(ip, port, enabled, options));
  }

  async _updateSettings(ip, port, enabled, options = {}) {
    if (!this.rootDir) throw new Error('未打开工程目录');

    const trimmedIp = typeof ip === 'string' ? ip.trim() : '';
    const portNumber = Number(port);
    const enabledValue = enabled !== false;

    if (!trimmedIp) throw new Error('请输入监听 IP');
    if (!net.isIPv4(trimmedIp)) {
      throw new Error('监听 IP 需为 IPv4 地址');
    }
    if (
      !Number.isInteger(portNumber) ||
      portNumber < 1 ||
      portNumber > 65535
    ) {
      throw new Error('端口需为 1-65535 的整数');
    }

    let authToken =
      this.settings?.authToken ||
      (await database.getMcpSettings(this.rootDir))?.authToken ||
      '';
    if (options?.regenerateToken === true) {
      authToken = generateAuthToken();
    } else if (!isLoopbackIp(trimmedIp) && !/^[0-9a-f]{32,128}$/i.test(authToken)) {
      const candidate =
        typeof options?.authToken === 'string' ? options.authToken.trim() : '';
      authToken = /^[0-9a-f]{32,128}$/i.test(candidate)
        ? candidate.toLowerCase()
        : generateAuthToken();
    }

    const settings = {
      ip: trimmedIp,
      port: portNumber,
      enabled: enabledValue,
      authToken,
    };

    await enqueueWrite(this.rootDir, () =>
      database.setMcpSettings(this.rootDir, settings)
    );
    this.settings = settings;

    if (settings.enabled) {
      if (this.server && this.ip === settings.ip && this.port === settings.port) {
        this.error = null;
      } else {
        try {
          await this._start(settings.ip, settings.port);
        } catch {
          // keep the saved settings; status exposes the error
        }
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
    const activeIp = running ? this.ip : (this.settings?.ip ?? defaultIp());
    const authRequired = !isLoopbackIp(activeIp);

    return {
      ip: activeIp,
      port: running ? this.port : (this.settings?.port ?? DEFAULT_PORT),
      enabled,
      running,
      endpoint: running
        ? `http://${displayHostFor(this.ip)}:${this.port}/mcp`
        : null,
      authRequired,
      authToken: this.settings?.authToken || null,
      error: this.error || (hasSettings ? null : '未打开工程目录'),
      rootDir: this.rootDir,
      ipOptions: detectIps(),
    };
  }

  async handle(req, res, server = this.server) {
    if (server !== this.server || (this.isWorkspaceActive && !this.isWorkspaceActive(this.rootDir))) {
      res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(rpcError(null, -32000, '工程已关闭或切换，请重新连接')));
      return;
    }

    const activeIp = this.ip;
    const activePort = this.port;
    const activeToken = this.settings?.authToken;
    const origin = req.headers.origin;
    const hostOkLoopback =
      req.headers.host && isAllowedHostHeader(req.headers.host, [], activePort, activeIp);
    const originOkLoopback = isLocalOrigin(origin, [], activePort, activeIp);
    const needLocalIps = !hostOkLoopback || !originOkLoopback;
    const isNonLoopbackServer = Boolean(activeIp && !isLoopbackIp(activeIp));
    const localIps =
      needLocalIps && isNonLoopbackServer
        ? detectIps().filter((ip) => ip !== '0.0.0.0')
        : [];
    const allowedOriginIps = isNonLoopbackServer ? localIps : [];

    if (
      !req.headers.host ||
      (!hostOkLoopback && !isAllowedHostHeader(req.headers.host, localIps, activePort, activeIp)) ||
      (!originOkLoopback && !isLocalOrigin(origin, allowedOriginIps, activePort, activeIp))
    ) {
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
      'POST, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version'
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32600, '无效的请求路径')));
      return;
    }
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

    const rawContentType = String(req.headers['content-type'] || '');
    const primaryMime = rawContentType.split(';')[0].trim().toLowerCase();
    if (primaryMime !== 'application/json') {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(rpcError(null, -32600, 'Content-Type 必须为 application/json'))
      );
      return;
    }

    if (activeIp && !isLoopbackIp(activeIp)) {
      if (!verifyBearerToken(req.headers.authorization, activeToken)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(
          JSON.stringify(
            rpcError(null, -32600, '未授权访问，请提供有效的 Bearer Token')
          )
        );
        return;
      }
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > 16 * 1024 * 1024) {
      res.writeHead(413, {
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      res.end(JSON.stringify(rpcError(null, -32600, '请求体过大')));
      res.once('finish', () => req.destroy());
      return;
    }

    if (this.inflightBodies >= MAX_INFLIGHT_BODIES) {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      res.end(JSON.stringify(rpcError(null, -32000, '并发请求过多，请稍后重试')));
      return;
    }

    let body;
    this.inflightBodies += 1;
    try {
      body = await readBody(req);
    } catch (error) {
      if (res.writableEnded || res.destroyed) return;
      const status =
        error?.code === 'PAYLOAD_TOO_LARGE'
          ? 413
          : error?.code === 'REQUEST_TIMEOUT'
            ? 408
            : 400;
      const closeHeaders =
        status === 413 || status === 408
          ? { 'Content-Type': 'application/json', Connection: 'close' }
          : { 'Content-Type': 'application/json' };
      res.writeHead(status, closeHeaders);
      res.end(JSON.stringify(rpcError(null, -32600, error.message)));
      if (status === 413 || status === 408) {
        res.once('finish', () => req.destroy());
      }
      return;
    } finally {
      this.inflightBodies = Math.max(0, this.inflightBodies - 1);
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

    if (message.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (typeof message.id !== 'string' && typeof message.id !== 'number') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32600, '无效的 JSON-RPC id')));
      return;
    }

    // 旧端口可能还在等待队列停服，不能让旧工程的请求落到新工程。
    if (server !== this.server || (this.isWorkspaceActive && !this.isWorkspaceActive(this.rootDir))) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcError(message.id, -32000, '工程已关闭或切换，请重新连接')));
      return;
    }
    if (this.inflightDispatches >= MAX_INFLIGHT_BODIES) {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      res.end(JSON.stringify(rpcError(message.id, -32000, '并发请求过多，请稍后重试')));
      return;
    }

    const abortController = new AbortController();
    const onResClose = () => {
      if (!res.writableFinished) abortController.abort();
    };
    res.once('close', onResClose);
    this.inflightDispatches += 1;
    let response;
    try {
      response = await this.dispatch(message, { activeIp, signal: abortController.signal });
    } finally {
      this.inflightDispatches = Math.max(0, this.inflightDispatches - 1);
      res.removeListener('close', onResClose);
    }
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  }

  initializeResult(params) {
    const requested = params?.protocolVersion;
    return {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1],
      capabilities: { tools: {} },
      serverInfo: { name: 'sunset-mcp', version: '1.0.0' },
      instructions: 'Sunset是一套集多角色AI记忆管理、文档管理、代码配置管理于一体的工具包。新会话冷启动或收到上下文压缩恢复提示（如 [SUNSET_MEMORY_RECOVERY]）时，先以当前角色调用 get_context_brief 恢复红线约束、踩坑记录与工作现场 checkpoint；阶段里程碑或阻塞时用 save_checkpoint 更新进度；跨任务可复用的约束/踩坑/决策/事实/流程用 save_memory（传 role 与 type 自动分目录建档）。定位未知文档用 search_project，浏览目录用 get_file_view，版本差异核对用 diff_versions，追溯覆盖与影响面分析用 check_traceability。get_info(category, document?) 可查看指定目录或最新文档的字段和 suggestedTools。写入超时先读取目标确认结果。',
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

  async dispatch(message, requestContext = {}) {
    const { id, method, params } = message;

    try {
      if (method === 'initialize') {
        return rpcResult(id, this.initializeResult(params));
      }

      if (method === 'ping') {
        return rpcResult(id, {});
      }

      if (method === 'tools/list') {
        let tools = this.tools.filter((tool) => tool.hiddenFromList !== true);
        const category = params?.category;

        if (
          category &&
          this.workspace &&
          typeof this.workspace.getTypeInfo === 'function'
        ) {
          let info;
          try {
            info = this.workspace.getTypeInfo(category, params?.document);
          } catch (error) {
            throw new RpcError(-32602, error?.message || '无效的 category 参数');
          }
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

        const rawArgs = params?.arguments;
        if (
          rawArgs !== undefined &&
          (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
        ) {
          throw new RpcError(-32602, 'tools/call arguments 必须是对象');
        }
        const requiredSet = new Set(tool.inputSchema.required || []);
        const args = Object.create(null);
        if (rawArgs) {
          for (const [key, val] of Object.entries(rawArgs)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
              throw new RpcError(-32602, `非法参数名：${key}`);
            }
            if (val === null && !requiredSet.has(key)) continue;
            args[key] = val;
          }
        }
        try {
          const missing = (tool.inputSchema.required || []).filter(
            (key) => !Object.hasOwn(args, key) || args[key] === undefined || args[key] === null
          );
          if (missing.length) throw Object.assign(new Error(`缺少必填参数：${missing.join('、')}`), {
            code: 'MISSING_ARGUMENT', recovery: { required: missing },
          });
          validateToolArguments(name, tool.inputSchema, args);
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
            throw Object.assign(new Error(`工具 ${name} 不适用于该目录类型${hint}`), {
              code: 'TOOL_NOT_ALLOWED', recovery: { tool: 'get_info', category: args.category, document: args.document },
            });
          }
          const effectiveIp = requestContext.activeIp ?? this.ip;
          if (
            name === 'save_asset' &&
            args.sourcePath !== undefined &&
            args.sourcePath !== null &&
            String(args.sourcePath).trim() !== '' &&
            effectiveIp &&
            !isLoopbackIp(effectiveIp)
          ) {
            throw new Error('非本机监听模式禁止使用 sourcePath，请改用 dataBase64 或 textContent');
          }
          const result = await tool.handler(args, { signal: requestContext.signal });
          if (result && Array.isArray(result.__mcpContent)) {
            return rpcResult(id, { content: result.__mcpContent });
          }
          return rpcResult(id, {
            content: [
              { type: 'text', text: JSON.stringify(result) },
            ],
          });
        } catch (error) {
          return rpcResult(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  code: error.code || 'E_TOOL', message: error.message,
                  category: args.category, document: args.document,
                  recovery: error.recovery?.tool && error.recovery.tool !== 'get_file_view'
                    ? { category: args.category, document: args.document, ...error.recovery }
                    : error.recovery,
                }),
              },
            ],
            isError: true,
          });
        }
      }

      throw new RpcError(-32601, `未实现的方法：${method}`);
    } catch (error) {
      const code = Number.isInteger(error?.code) ? error.code : -32603;
      return rpcError(id, code, error?.message ?? '内部错误');
    }
  }
}

function createMcpService(options) {
  return new McpService(options);
}

module.exports = {
  createMcpService,
  detectIps,
  defaultIp,
  isLocalOrigin,
  isLoopbackIp,
  verifyBearerToken,
};
