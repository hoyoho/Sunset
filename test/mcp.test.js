'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

const files = require('../src/main/files');
const { closeAllDatabases } = require('../src/main/database');
const { createWorkspaceService } = require('../src/main/workspace');
const { createMcpService } = require('../src/main/mcp');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function createContext() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-mcp-'));
  await files.initializeFolders(root);
  const workspace = createWorkspaceService(() => root);
  const service = createMcpService({ rootDir: root, workspace });
  const port = await getFreePort();
  return {
    root,
    workspace,
    service,
    port,
    cleanup() {
      closeAllDatabases();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function request(port, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: opts.path || '/mcp',
      method: opts.method || 'POST',
      headers: opts.headers || {}
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test('MCP HTTP 协议、工具列表与工具调用', async (t) => {
  const ctx = await createContext();
  t.after(async () => {
    await ctx.service.stop();
    ctx.cleanup();
  });

  const status = await ctx.service.updateSettings('127.0.0.1', ctx.port, true);
  assert.equal(status.running, true);
  assert.equal(status.endpoint, `http://127.0.0.1:${ctx.port}/mcp`);

  const initialize = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  });
  assert.equal(initialize.status, 200);
  assert.equal(initialize.json.jsonrpc, '2.0');
  assert.equal(initialize.json.id, 1);
  assert.ok(initialize.json.result);
  assert.ok(initialize.json.result.serverInfo);
  assert.ok(initialize.json.result.capabilities);

  const list = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  });
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((tool) => tool.name);
  assert.equal(names.length, 31);
  assert.ok(names.includes('get_info'));
  assert.ok(names.includes('get_file_view'));
  assert.ok(names.includes('patch_entry'));
  assert.ok(names.includes('manage_comments'));
  assert.ok(names.includes('search_sessions'));
  assert.ok(names.includes('consolidate_memory'));
  for (const toolName of ['save_memory', 'search_memory']) {
    const schemaTool = list.json.result.tools.find((tool) => tool.name === toolName);
    assert.deepEqual(schemaTool.inputSchema.properties.type.enum, [
      'constraint',
      'pitfall',
      'decision',
      'fact',
      'workflow',
    ]);
  }
  const saveMemoryTool = list.json.result.tools.find((tool) => tool.name === 'save_memory');
  assert.match(saveMemoryTool.description, /similar 字段/);
  assert.match(saveMemoryTool.description, /patch_entry/);
  assert.match(saveMemoryTool.inputSchema.properties.allowSimilar.description, /similar 列表/);
  for (const hidden of [
    'archive_session',
    'get_status',
    'get_comments',
    'add_comment',
    'update_comment',
    'delete_comment',
  ]) {
    assert.ok(!names.includes(hidden), `${hidden} should be hidden from tools/list`);
  }

  const info = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_info', arguments: { category: '08_测试用例' } }
    })
  });
  assert.equal(info.status, 200);
  assert.equal(info.json.result.isError, undefined);
  const infoPayload = JSON.parse(info.json.result.content[0].text);
  assert.equal(infoPayload.category.endsWith('测试用例'), true);

  const unknown = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} }
    })
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.error.code, -32602);
});

test('项目检索跨文档分页，按命中位置读取，并提示当前可用操作', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());
  async function call(name, args) {
    const reply = await ctx.service.dispatch({ id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  }
  for (const [category, document] of [['03_系统需求', '登录策略'], ['08_测试用例', '登录测试']]) {
    const file = await files.createMarkdown(ctx.root, path.join(ctx.root, category), document);
    fs.writeFileSync(file.filePath, '# 登录\n失败后允许重试\n');
  }
  const first = await call('search_project', { query: '重试', limit: 1 });
  assert.equal(first.nextOffset, 1);
  const second = await call('search_project', { query: '重试', limit: 1, offset: first.nextOffset });
  assert.equal(second.nextOffset, null);
  assert.notEqual(first.matches[0].document, second.matches[0].document);
  const { category, document, typeId, version, line } = second.matches[0];
  const filtered = await call('search_project', { query: '重试', typeId });
  assert.equal(filtered.matches.length, 1);
  const excerpt = await call('read_source', { category, document, version, offset: line, limit: 1 });
  assert.equal(excerpt.content, '失败后允许重试');
  const info = await call('get_info', { category, document });
  assert.ok(info.suggestedTools.includes('patch_entry'));
  assert.deepEqual(info.statusTargets, ['review']);
  assert.ok(info.suggestedTools.includes('set_status'));
  assert.equal(info.commentCount, 0);
  assert.equal(typeof info.createdAt, 'string');
  assert.equal(second.matches[0].entryId, undefined);
  await call('set_status', { category, document, status: 'review' });
  const review = await call('get_info', { category, document });
  assert.ok(review.suggestedTools.includes('manage_comments'));
  assert.equal(review.state.canAddComment, true);
  assert.equal(review.state.canModifyComment, false);
  assert.ok(!review.suggestedTools.includes('patch_entry'));
  const detailed = await call('get_info', { category, document, verbose: true });
  assert.deepEqual(detailed.suggestedTools, review.suggestedTools);
  assert.deepEqual(detailed.statusTargets, ['baseline']);
  assert.ok(detailed.mcpTools.includes('patch_entry'));
  assert.ok(detailed.mcpTools.includes('manage_comments'));
  assert.ok(!detailed.mcpTools.includes('get_status'));
  assert.ok(!detailed.mcpTools.includes('add_comment'));
  assert.ok(!detailed.mcpTools.includes('archive_session'));
  assert.ok(!detailed.availableTools.includes('patch_entry'));
  assert.ok(detailed.availableTools.includes('set_status'));
  assert.ok(detailed.availableTools.includes('manage_comments'));
  assert.ok(!detailed.availableTools.includes('get_status'));
  assert.ok(!detailed.availableTools.includes('update_comment'));
  await call('add_comment', { category, document, line: 1, text: '补充边界情况' });
  const commented = await call('get_info', { category, document, verbose: true });
  assert.equal(commented.state.canModifyComment, true);
  assert.equal(commented.commentCount, 1);
});

test('MCP 项目记忆发现、查重与更新', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());
  const category = '10_项目记忆';
  const draft = { title: '约定', content: '按模块运行测试', tags: '测试' };
  async function call(name, args) {
    const response = await ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(response.result.isError, undefined, response.result.content[0].text);
    return JSON.parse(response.result.content[0].text);
  }

  const emptySave = await call('save_memory', draft);
  assert.equal(emptySave.status, 'no_document');
  assert.equal(emptySave.saved, false);
  assert.match(emptySave.hint, /未写入/);
  await ctx.workspace.createFile(category, '开发');
  for (const partial of [{ category }, { document: '开发' }]) {
    const response = await ctx.service.dispatch({
      id: 1, method: 'tools/call',
      params: { name: 'save_memory', arguments: { ...draft, ...partial } },
    });
    assert.equal(response.result.isError, true);
    const error = JSON.parse(response.result.content[0].text);
    assert.equal(error.code, 'INCOMPLETE_TARGET');
    assert.deepEqual(error.recovery.provideTogether, ['category', 'document']);
    assert.deepEqual(error.recovery.omitTogether, ['category', 'document']);
    const lookup = error.recovery.lookup;
    assert.deepEqual((await call(lookup.tool, lookup.arguments)).documents, [{ category, document: '开发' }]);
  }
  assert.equal((await call('search_memory', { query: draft.title })).total, 0);

  const [first, second] = await Promise.all([
    call('save_memory', draft),
    call('save_memory', draft),
  ]);
  assert.equal(first.status, 'inserted');
  assert.equal(first.saved, true);
  assert.equal(second.status, 'similar_entries');
  assert.equal(second.saved, false);
  assert.match(second.hint, /尚未写入/);
  assert.equal(second.similar[0].id, first.entry.id);
  assert.equal(second.similar[0].preview, draft.content);

  const search = await call('search_memory', { query: '按模块' });
  assert.equal(search.total, 1);
  assert.equal(search.entries[0].document, first.document);
  assert.equal(search.entries[0].id, first.entry.id);
  const project = await call('search_project', { query: '按模块' });
  const hit = project.matches[0];
  assert.equal(hit.entryId, first.entry.id);
  const detail = await call('get_entries', {
    category: hit.category, document: hit.document, version: hit.version, entryId: hit.entryId,
  });
  assert.equal(detail.entry.fields.content, draft.content);

  const updated = await call('save_memory', {
    entryId: first.entry.id,
    expectHash: second.similar[0].hash,
    content: '提交前运行全部测试',
  });
  assert.equal(updated.status, 'updated');
  assert.equal(updated.saved, true);
  assert.equal(updated.entry.id, first.entry.id);
  const forcedInsert = await call('save_memory', { ...draft, allowSimilar: true });
  assert.equal(forcedInsert.status, 'inserted');
  assert.equal(forcedInsert.saved, true);
  assert.equal((await call('search_memory', {})).total, 2);

  await ctx.workspace.createFile(category, '发布');
  const selection = await call('save_memory', draft);
  assert.equal(selection.status, 'select_document');
  assert.equal(selection.saved, false);
  assert.match(selection.hint, /尚未写入/);
  assert.equal(selection.documents.length, 2);
  const explicit = await call('save_memory', { ...draft, category, document: '发布' });
  assert.equal(explicit.status, 'inserted');
  assert.equal(explicit.saved, true);
  assert.equal(explicit.document, '发布');
});

test('MCP 目标校验、写入权限和错误恢复', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());
  async function call(name, args, expectedCode) {
    const reply = await ctx.service.dispatch({
      id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(reply.result.isError, expectedCode ? true : undefined, data.message);
    if (expectedCode) assert.equal(data.code, expectedCode, data.message);
    return data;
  }
  const typo = '99_不存在';
  await call('get_info', { category: typo }, 'CATEGORY_NOT_FOUND');
  await call('create_file', { category: typo, name: '文档' }, 'CATEGORY_NOT_FOUND');
  assert.equal(fs.existsSync(path.join(ctx.root, typo)), false);
  const issue = { category: '09_问题跟踪', document: '缺陷记录' };
  const mistake = await call('get_info', { category: Object.values(issue).join('/') }, 'DOCUMENT_AS_CATEGORY');
  const { tool, ...corrected } = mistake.recovery;
  const brief = await call(tool, corrected);
  const full = await call(tool, { ...corrected, verbose: true });
  assert.deepEqual(brief.capabilities, full.capabilities);
  assert.deepEqual(brief.state, full.state);
  assert.equal(brief.state.canCreateDocument, false);
  assert.equal(full.availableTools.includes('delete_file'), false);
  await call('delete_file', issue, 'CAPABILITY_DENIED');
  assert.ok(fs.existsSync(path.join(ctx.root, issue.category, issue.document, '缺陷记录.md')));

  const original = { category: '01_原始需求' };
  const category = await call('get_info', { ...original, verbose: true });
  assert.equal(category.capabilities.createDirectory, false);
  assert.equal(category.mcpTools.includes('create_directory'), false);
  await call('create_directory', { ...original, name: '意外目录' }, 'TOOL_NOT_ALLOWED');
  const nested = { category: '12_综合目录' };
  await call('create_directory', { ...nested, name: '合法子目录' });
  const target = { category: nested.category + '/合法子目录', document: '说明' };
  await call('create_file', { category: target.category, name: target.document });
  await call('write_source', { ...target, content: '正文' });
  const mismatch = await call('patch_source', { ...target, oldString: '其他', newString: '替换' }, 'TEXT_NOT_FOUND');
  const { tool: read, ...location } = mismatch.recovery;
  assert.equal((await call(read, location)).content, '正文');
  await call('read_source', original, 'MISSING_ARGUMENT');
  await call('get_info', { ...original, document: '不存在' }, 'DOCUMENT_NOT_FOUND');
  const cases = { category: '08_测试用例', document: '测试' };
  await call('create_file', { category: cases.category, name: cases.document });
  const editable = await call('get_info', { ...cases, verbose: true });
  assert.equal(editable.state.canWriteSource, false);
  assert.equal(editable.state.canWriteEntries, true);
  await call('patch_entry', { ...cases, operation: 'insert', title: '登录', fields: {
    source: 'SR-001', steps: '提交凭据', expected: '进入首页',
  } });
  const version = editable.latestVersion;
  const blocked = await call('add_comment', { ...cases, version, line: 1, text: '评审' }, 'STATE_NOT_ALLOWED');
  assert.equal(blocked.recovery.tool, 'get_info');
  assert.equal(blocked.recovery.currentStatus, 'editable');
  assert.deepEqual(blocked.recovery.allowedStatuses, ['review']);
  assert.deepEqual(blocked.recovery.optionalTransition.arguments, { ...cases, status: 'review' });
  assert.equal(blocked.recovery.optionalTransition.tool, 'set_status');
  assert.match(blocked.recovery.optionalTransition.when, /送审/);
  const after = await call('get_status', cases);
  assert.equal(after.status, 'editable');
  assert.equal(after.version, version);
  assert.equal(after.commentCount, 0);
  assert.deepEqual((await call('get_comments', { ...cases, version })).comments, []);
});

test('MCP HTTP 错误语义', async (t) => {
  const ctx = await createContext(1);
  t.after(async () => {
    await ctx.service.stop();
    ctx.cleanup();
  });
  await ctx.service.updateSettings('127.0.0.1', ctx.port, true);

  const forbidden = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  });
  assert.equal(forbidden.status, 403);

  const wrongPath = await request(ctx.port, {
    path: '/other',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  });
  assert.equal(wrongPath.status, 404);

  const wrongMethod = await request(ctx.port, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json' }
  });
  assert.equal(wrongMethod.status, 405);

  const crossPortOrigin = await request(ctx.port, {
    method: 'OPTIONS',
    headers: { Origin: 'http://127.0.0.1:5173' }
  });
  assert.equal(crossPortOrigin.status, 403);

  const preflight = await request(ctx.port, {
    method: 'OPTIONS',
    headers: { Origin: `http://127.0.0.1:${ctx.port}` }
  });
  assert.equal(preflight.status, 204);

  const badJson = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: '{bad'
  });
  assert.equal(badJson.status, 400);

  const batch = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }])
  });
  assert.equal(batch.status, 400);

  const notification = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  });
  assert.equal(notification.status, 202);
});

test('MCP 非本机监听要求 Bearer Token 鉴权并支持重置', async (t) => {
  const ctx = await createContext(2);
  let activeService = ctx.service;
  t.after(async () => {
    await activeService.stop();
    ctx.cleanup();
  });

  const previewToken = 'A1B2C3D4E5F6'.repeat(4).toLowerCase();
  const status = await ctx.service.updateSettings('0.0.0.0', ctx.port, true, {
    authToken: previewToken.toUpperCase(),
  });
  assert.equal(status.running, true);
  assert.equal(status.authRequired, true);
  assert.equal(status.authToken, previewToken);
  assert.ok(!status.endpoint.includes('0.0.0.0'));

  const noAuth = await request(ctx.port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers['www-authenticate'], 'Bearer');

  const wrongAuth = await request(ctx.port, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer invalid-token',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(wrongAuth.status, 401);

  const preflight = await request(ctx.port, {
    method: 'OPTIONS',
    headers: { Origin: `http://127.0.0.1:${ctx.port}` },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['access-control-allow-headers'], /Authorization/i);

  const ok = await request(ctx.port, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${previewToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.result, {});

  // 模拟重启服务与来回切换本机/非本机 IP：已写入 sunset.db 的令牌保持不变
  await activeService.stop();
  activeService = createMcpService({ rootDir: ctx.root, workspace: ctx.workspace });
  const restarted = await activeService.startFromSettings();
  assert.equal(restarted.running, true);
  assert.equal(restarted.authToken, previewToken);

  const loopback = await activeService.updateSettings('127.0.0.1', ctx.port, true);
  assert.equal(loopback.authRequired, false);
  assert.equal(loopback.authToken, previewToken);

  const restored = await activeService.updateSettings('0.0.0.0', ctx.port, true, {
    authToken: 'f'.repeat(48),
  });
  assert.equal(restored.authRequired, true);
  assert.equal(restored.authToken, previewToken);

  const rotated = await activeService.updateSettings('0.0.0.0', ctx.port, true, {
    regenerateToken: true,
  });
  assert.notEqual(rotated.authToken, previewToken);

  const staleAuth = await request(ctx.port, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${previewToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  });
  assert.equal(staleAuth.status, 401);

  const freshAuth = await request(ctx.port, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${rotated.authToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
  });
  assert.equal(freshAuth.status, 200);
});

test('MCP 自动分配端口跳过其他窗口、外部占用和受限端口，只在候选耗尽后使用系统端口', async () => {
  const service = createMcpService({ isSiblingPort: port => port === 3928 });
  const attempts = [];
  let available = 3931;
  service._start = async (ip, port) => {
    assert.equal(ip, '127.0.0.1');
    attempts.push(port);
    if (port !== available) {
      throw Object.assign(new Error('占用或受限'), { code: port === 3930 ? 'EACCES' : 'EADDRINUSE' });
    }
  };
  await service._startOnAvailablePort();
  assert.deepEqual(attempts, [3929, 3930, 3931]);

  available = 0;
  attempts.length = 0;
  await service._startOnAvailablePort();
  assert.deepEqual(attempts, [...Array.from({ length: 49 }, (_, i) => 3929 + i), 0]);
});

test('旧版 mcp_settings 表自动迁移 auth_token', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-mcp-migrate-'));
  const metaDir = path.join(root, '.sunset');
  fs.mkdirSync(metaDir, { recursive: true });
  const dbPath = path.join(metaDir, 'sunset.db');
  const legacyDb = new DatabaseSync(dbPath);
  const port = await getFreePort();
  legacyDb.exec(`
    CREATE TABLE mcp_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ip TEXT NOT NULL,
      port INTEGER NOT NULL,
      enabled INTEGER NOT NULL
    );
    INSERT INTO mcp_settings (id, ip, port, enabled)
    VALUES (1, '0.0.0.0', ${port}, 1);
  `);
  legacyDb.close();

  const workspace = createWorkspaceService(() => root);
  const service = createMcpService({ rootDir: root, workspace });
  t.after(async () => {
    await service.stop();
    closeAllDatabases();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const status = await service.startFromSettings();
  assert.equal(status.running, true);
  assert.equal(status.authRequired, true);
  assert.ok(typeof status.authToken === 'string' && status.authToken.length >= 32);

  const denied = await request(port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(denied.status, 401);
});

test('MCP diff_versions 版本对比与 check_traceability 追溯分析', async (t) => {
  const ctx = await createContext(3);
  t.after(() => ctx.cleanup());

  async function call(name, args, expectedCode) {
    const reply = await ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(reply.result.isError, expectedCode ? true : undefined, data.message);
    if (expectedCode) assert.equal(data.code, expectedCode, data.message);
    return data;
  }

  await call('create_file', { category: '04_架构设计', name: '架构说明' });
  await call('write_source', {
    category: '04_架构设计',
    document: '架构说明',
    content: '# 架构\n第一版方案\n结尾\n',
  });
  await call('diff_versions', { category: '04_架构设计', document: '架构说明' }, 'NO_PREVIOUS_VERSION');

  await call('set_status', { category: '04_架构设计', document: '架构说明', status: 'review' });
  await call('iterate_document', { category: '04_架构设计', document: '架构说明' });
  await call('patch_source', {
    category: '04_架构设计',
    document: '架构说明',
    oldString: '第一版方案',
    newString: '第二版方案\n补充细节',
  });

  const diff = await call('diff_versions', { category: '04_架构设计', document: '架构说明' });
  assert.equal(diff.fromVersion, '0.1');
  assert.equal(diff.toVersion, '0.2');
  assert.deepEqual(diff.stats, { added: 2, removed: 1, unchanged: 3 });
  assert.match(diff.unified, /-第一版方案\n\+第二版方案\n\+补充细节/);

  await call('create_file', { category: '03_系统需求', name: '系统需求' });
  await call('patch_entry', {
    category: '03_系统需求',
    document: '系统需求',
    operation: 'insert',
    title: '需求一',
    fields: { source: 'IR-001', description: '支持导出', acceptance: '导出成功' },
  });
  await call('patch_entry', {
    category: '03_系统需求',
    document: '系统需求',
    operation: 'insert',
    title: '需求二',
    fields: { source: 'IR-002', description: '支持导入', acceptance: '导入成功' },
  });

  await call('create_file', { category: '05_分配需求', name: '分配需求' });
  await call('patch_entry', {
    category: '05_分配需求',
    document: '分配需求',
    operation: 'insert',
    title: '导出模块',
    fields: {
      parentSr: 'SR-001',
      allocationTarget: 'exporter',
      description: '实现导出',
      acceptance: '生成文件',
    },
  });

  await call('create_file', { category: '08_测试用例', name: '测试用例' });
  await call('patch_entry', {
    category: '08_测试用例',
    document: '测试用例',
    operation: 'insert',
    title: '导出用例',
    fields: {
      source: 'AR-001',
      steps: '点击导出',
      expected: '下载文件',
    },
  });

  const trace = await call('check_traceability', {});
  assert.equal(trace.summary.srTotal, 2);
  assert.equal(trace.summary.srWithAr, 1);
  assert.equal(trace.summary.srWithTc, 1);
  assert.deepEqual(trace.orphans.srWithoutAr.map((x) => x.id), ['SR-002']);

  const impact = await call('check_traceability', { entryId: 'SR-001' });
  assert.equal(impact.entry.id, 'SR-001');
  assert.deepEqual(impact.downstream.map((x) => x.id), ['AR-001', 'TC-001']);
});

test('MCP archive_session 写入 13_会话历史并支持 search_source 与 read_source 回读', async (t) => {
  const ctx = await createContext(0);
  t.after(() => ctx.cleanup());
  async function call(name, args) {
    const reply = await ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  }

  const archived = await call('archive_session', {
    sessionId: 'mcp-sess-42',
    document: 'output-deadbeef',
    mode: 'replace',
    title: 'Tool Output deadbeef',
    content: ['line 1', 'UNIQUE_STACK_TRACE_LINE', 'line 3'].join('\n'),
  });
  assert.equal(archived.archiveRef, '13_会话历史/mcp-sess-42/output-deadbeef');
  assert.equal(archived.fileName, 'output-deadbeef.jsonl');
  assert.equal(
    fs.existsSync(
      path.join(ctx.root, '13_会话历史', 'mcp-sess-42', 'output-deadbeef', 'output-deadbeef.jsonl')
    ),
    true
  );

  const searchRes = await call('search_source', {
    category: archived.category,
    document: archived.document,
    query: 'UNIQUE_STACK_TRACE_LINE',
  });
  assert.equal(searchRes.total, 1);

  const readRes = await call('read_source', {
    category: archived.category,
    document: archived.document,
    offset: searchRes.matches[0].line,
    limit: 2,
  });
  assert.match(readRes.content, /UNIQUE_STACK_TRACE_LINE/);

  const crossSession = await call('search_project', {
    query: 'UNIQUE_STACK_TRACE_LINE',
    typeId: 'session-archive',
  });
  assert.equal(crossSession.matches.length, 1);
  assert.equal(crossSession.matches[0].category, archived.category);
  assert.equal(crossSession.matches[0].document, archived.document);

  // 验证 format: 'jsonl' 通过 MCP 写入后可按精确行号回读双文件，且 search_project 对同会话同行号去重
  const compact0 = JSON.stringify({ step_index: 0, role: 'user', content: 'SHARED_HIT_WORD' });
  const compact1 = JSON.stringify({
    step_index: 1,
    role: 'tool',
    content: '<truncated 100 bytes>',
    truncated_fields: ['content'],
  });
  const full0 = JSON.stringify({ step_index: 0, role: 'user', content: 'SHARED_HIT_WORD' });
  const full1 = JSON.stringify({ step_index: 1, role: 'tool', content: 'MCP_JSONL_EXACT ONLY_IN_FULL_LINE' });

  await call('archive_session', {
    sessionId: 'mcp-jsonl-1',
    document: 'transcript',
    mode: 'replace',
    format: 'jsonl',
    content: compact0,
  });
  const appendRes = await call('archive_session', {
    sessionId: 'mcp-jsonl-1',
    document: 'transcript',
    mode: 'append',
    format: 'jsonl',
    content: compact1,
  });
  assert.equal(appendRes.startLine, 2);
  assert.equal(appendRes.fileName, 'transcript.jsonl');

  await call('archive_session', {
    sessionId: 'mcp-jsonl-1',
    document: 'transcript_full',
    mode: 'replace',
    format: 'jsonl',
    content: [full0, full1].join('\n'),
  });

  assert.equal(
    fs.existsSync(path.join(ctx.root, '13_会话历史', 'mcp-jsonl-1', 'transcript', 'transcript.jsonl')),
    true
  );
  assert.equal(
    fs.existsSync(path.join(ctx.root, '13_会话历史', 'mcp-jsonl-1', 'transcript_full', 'transcript_full.jsonl')),
    true
  );
  const assetsList = await call('list_assets', {
    category: appendRes.category,
    document: 'transcript',
  });
  assert.deepEqual(assetsList.assets, []);
  const badAssetExt = await ctx.service.dispatch({
    id: 99,
    method: 'tools/call',
    params: {
      name: 'save_asset',
      arguments: {
        category: appendRes.category,
        document: 'transcript',
        name: 'extra.jsonl',
        textContent: '{"a":1}\n',
      },
    },
  });
  assert.equal(badAssetExt.result.isError, true);

  const line2Read = await call('read_source', {
    category: appendRes.category,
    document: 'transcript_full',
    offset: 2,
    limit: 1,
  });
  assert.ok(JSON.parse(line2Read.content).content.includes('MCP_JSONL_EXACT'));

  // 默认 search_project（不传 typeId）不混入 13_会话历史
  const defaultSearch = await call('search_project', {
    query: 'SHARED_HIT_WORD',
  });
  assert.equal(defaultSearch.matches.length, 0);

  // 同会话同行的词仅返回 transcript 一次，不双份重复命中
  const dedupHits = await call('search_project', {
    query: 'SHARED_HIT_WORD',
    typeId: 'session-archive',
  });
  assert.equal(dedupHits.matches.length, 1);
  assert.equal(dedupHits.matches[0].document, 'transcript');

  // 被 compact 截断掉的词仍能从 transcript_full 精确召回
  const fullOnlyHits = await call('search_project', {
    query: 'ONLY_IN_FULL_LINE',
    typeId: 'session-archive',
  });
  assert.equal(fullOnlyHits.matches.length, 1);
  assert.equal(fullOnlyHits.matches[0].document, 'transcript_full');
  assert.equal(fullOnlyHits.matches[0].line, 2);

  // 验证 13_会话历史 允许调用 get_status 查询创建与更新时间
  const statusRes = await call('get_status', {
    category: appendRes.category,
    document: 'transcript',
  });
  assert.equal(statusRes.status, 'editable');
  assert.ok(statusRes.createdAt);
  assert.ok(statusRes.updatedAt);

  // read_source 若误将子目录放进 document（包含 /），返回 INVALID_DOCUMENT_PATH 及精准拆分建议
  const badPathReply = await ctx.service.dispatch({
    id: 2,
    method: 'tools/call',
    params: {
      name: 'read_source',
      arguments: {
        category: '13_会话历史',
        document: 'mcp-jsonl-1/transcript',
      },
    },
  });
  assert.equal(badPathReply.result.isError, true);
  const badPayload = JSON.parse(badPathReply.result.content[0].text);
  assert.equal(badPayload.code, 'INVALID_DOCUMENT_PATH');
  assert.deepEqual(badPayload.recovery, {
    category: '13_会话历史/mcp-jsonl-1',
    document: 'transcript',
  });

  // tools/list 对 AI 隐藏纯内部工具 archive_session（仍允许直接 tools/call），传非法 category 应返回 -32602
  const allToolsRes = await ctx.service.dispatch({
    id: 2,
    method: 'tools/list',
    params: {},
  });
  assert.equal(
    allToolsRes.result.tools.some((item) => item.name === 'archive_session'),
    false
  );

  const sessionToolsRes = await ctx.service.dispatch({
    id: 3,
    method: 'tools/list',
    params: { category: '13_会话历史' },
  });
  assert.equal(
    sessionToolsRes.result.tools.some((item) => item.name === 'archive_session'),
    false
  );
  assert.ok(sessionToolsRes.result.tools.some((item) => item.name === 'read_source'));
  assert.ok(sessionToolsRes.result.tools.some((item) => item.name === 'read_asset'));

  const invalidCatToolsRes = await ctx.service.dispatch({
    id: 4,
    method: 'tools/list',
    params: { category: '../bad' },
  });
  assert.equal(invalidCatToolsRes.error.code, -32602);
});

test('MCP 通用附件管理：save_asset / list_assets / read_asset / delete_asset 与 diff_versions 附件变更', async (t) => {
  const ctx = await createContext(0);
  t.after(() => ctx.cleanup());

  async function dispatchTool(name, args) {
    return ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
  }

  async function call(name, args) {
    const reply = await dispatchTool(name, args);
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  }

  const category = '04_架构设计';
  const document = '附件演进';
  await call('create_file', { category, name: document });
  await call('write_source', {
    category,
    document,
    content: '# 架构\n![架构图](./aaa.png)\n[指标](./data.csv)\n',
  });

  const pngV1 = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.from('VERSION1'),
  ]);
  const srcImgPath = path.join(ctx.root, 'tmp_input_v1.png');
  fs.writeFileSync(srcImgPath, pngV1);

  // 1. save_asset 支持 sourcePath（PNG）、textContent（SVG/CSV）
  const savedPng = await call('save_asset', {
    category,
    document,
    name: 'aaa.png',
    sourcePath: srcImgPath,
  });
  fs.unlinkSync(srcImgPath);
  assert.equal(savedPng.version, '0.1');
  assert.equal(savedPng.relativePath, './aaa.png');
  assert.equal(savedPng.markdown, '![aaa](./aaa.png)');

  const savedCsv = await call('save_asset', {
    category,
    document,
    name: 'data.csv',
    textContent: 'col1,col2\n1,2\n',
  });
  assert.equal(savedCsv.markdown, '[data](./data.csv)');

  const savedSvg = await call('save_asset', {
    category,
    document,
    name: 'images/flow.svg',
    textContent: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
  });
  assert.equal(savedSvg.relativePath, './images/flow.svg');

  // 拒绝非法扩展名、魔数不匹配与越界路径
  const badExt = await dispatchTool('save_asset', {
    category,
    document,
    name: 'run.exe',
    dataBase64: Buffer.from('MZ').toString('base64'),
  });
  assert.equal(badExt.result.isError, true);

  const badMagic = await dispatchTool('save_asset', {
    category,
    document,
    name: 'fake.png',
    dataBase64: Buffer.from('not-a-png').toString('base64'),
  });
  assert.equal(badMagic.result.isError, true);

  const badTrav = await dispatchTool('save_asset', {
    category,
    document,
    name: '../escape.png',
    dataBase64: pngV1.toString('base64'),
  });
  assert.equal(badTrav.result.isError, true);

  // 2. read_asset 返回 MCP 原生 image 块（位图）与 textContent（SVG/CSV）
  const readPngReply = await dispatchTool('read_asset', {
    category,
    document,
    name: 'aaa.png',
  });
  assert.equal(readPngReply.result.isError, undefined);
  assert.equal(readPngReply.result.content.length, 2);
  assert.equal(readPngReply.result.content[1].type, 'image');
  assert.equal(readPngReply.result.content[1].mimeType, 'image/png');
  assert.equal(readPngReply.result.content[1].data, pngV1.toString('base64'));

  const readSvg = await call('read_asset', {
    category,
    document,
    name: 'images/flow.svg',
  });
  assert.match(readSvg.textContent, /<svg\b/);

  // 3. 迭代 v0.2：仅改写 aaa.png 且删掉 data.csv，正文不改，v0.1 原附件不受影响，diffVersions 报出变化
  await call('set_status', { category, document, status: 'review' });
  const deniedEdit = await dispatchTool('save_asset', {
    category,
    document,
    name: 'aaa.png',
    dataBase64: pngV1.toString('base64'),
  });
  assert.equal(deniedEdit.result.isError, true);

  await call('iterate_document', { category, document });

  const pngV2 = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.from('VERSION2_OPTIMIZED'),
  ]);
  await call('save_asset', {
    category,
    document,
    name: 'aaa.png',
    dataBase64: `data:image/png;base64,${pngV2.toString('base64')}`,
  });
  await call('delete_asset', { category, document, name: 'data.csv' });
  await call('save_asset', {
    category,
    document,
    name: 'extra.puml',
    textContent: '@startuml\nA -> B\n@enduml\n',
  });

  // v0.1 仍然完整保留旧图与旧 csv
  const v1Assets = await call('list_assets', { category, document, version: '0.1' });
  assert.equal(v1Assets.total, 3);
  const v1Png = await dispatchTool('read_asset', {
    category,
    document,
    version: '0.1',
    name: 'aaa.png',
  });
  assert.equal(v1Png.result.content[1].data, pngV1.toString('base64'));

  const diff = await call('diff_versions', { category, document });
  assert.equal(diff.stats.added, 0);
  assert.equal(diff.stats.removed, 0);
  assert.deepEqual(
    diff.assetChanges.map((item) => ({ name: item.name, change: item.change })),
    [
      { name: 'aaa.png', change: 'modified' },
      { name: 'data.csv', change: 'removed' },
      { name: 'extra.puml', change: 'added' },
    ]
  );
});

test('MCP 附件安全与大图传输：8.5MB HTTP 上传、13_会话历史附件与 sourcePath 边界', async (t) => {
  const ctx = await createContext(8);
  t.after(async () => {
    await ctx.service.stop();
    ctx.cleanup();
  });

  await ctx.service.updateSettings('127.0.0.1', ctx.port, true);

  const postTool = async (name, args) => {
    const res = await request(ctx.port, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const payload = res.json?.result?.content?.[0]?.text;
    return {
      isError: Boolean(res.json?.result?.isError),
      data: payload ? JSON.parse(payload) : null,
      raw: res.json,
    };
  };

  await postTool('create_file', { category: '04_架构设计', name: '大图验证' });

  // 8.5MB PNG 二进制 + base64 JSON 包装约 11.33MB，必须能通过 HTTP readBody 上传
  const targetBytes = Math.floor(8.5 * 1024 * 1024);
  const bigPng = Buffer.alloc(targetBytes, 0x61);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bigPng, 0);

  const bigSave = await postTool('save_asset', {
    category: '04_架构设计',
    document: '大图验证',
    name: '架构大图 (v1).png',
    dataBase64: bigPng.toString('base64'),
  });
  assert.equal(bigSave.isError, false, JSON.stringify(bigSave.data));
  assert.equal(bigSave.data.bytes, targetBytes);
  assert.match(bigSave.data.markdown, /!\[架构大图 \(v1\)\]\(\.\/架构大图%20%28v1%29\.png\)/);

  // 13_会话历史/<ses>/transcript 附件写入与回读
  await postTool('archive_session', {
    sessionId: 'ses-asset-1',
    document: 'transcript',
    content: '{"role":"user","text":"see screenshot"}\n',
  });
  const smallPng = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.from('SESSION_IMG'),
  ]);
  const sesSave = await postTool('save_asset', {
    category: '13_会话历史/ses-asset-1',
    document: 'transcript',
    name: 'img-1234.png',
    dataBase64: smallPng.toString('base64'),
  });
  assert.equal(sesSave.isError, false, JSON.stringify(sesSave.data));

  const sesRead = await postTool('read_asset', {
    category: '13_会话历史/ses-asset-1',
    document: 'transcript',
    name: 'img-1234.png',
  });
  assert.equal(sesRead.isError, false);
  assert.equal(sesRead.raw.result.content[1].type, 'image');
  assert.equal(sesRead.raw.result.content[1].data, smallPng.toString('base64'));

  // 禁止通过 sourcePath 读取非同类扩展文件（如 .env）
  const secretFile = path.join(ctx.root, '.env');
  fs.writeFileSync(secretFile, 'API_KEY=secret\n', 'utf8');
  const blockedSrc = await postTool('save_asset', {
    category: '04_架构设计',
    document: '大图验证',
    name: 'leak.txt',
    sourcePath: secretFile,
  });
  assert.equal(blockedSrc.isError, true);
  assert.match(blockedSrc.data.message, /不匹配|不允许|禁止|路径/);

  // 模拟非本机监听模式时禁止使用 sourcePath
  const legitPng = path.join(ctx.root, 'ok.png');
  fs.writeFileSync(legitPng, smallPng);
  const prevIp = ctx.service.ip;
  ctx.service.ip = '0.0.0.0';
  try {
    const remoteBlocked = await ctx.service.dispatch({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'save_asset',
        arguments: {
          category: '04_架构设计',
          document: '大图验证',
          name: 'ok.png',
          sourcePath: legitPng,
        },
      },
    });
    const parsed = JSON.parse(remoteBlocked.result.content[0].text);
    assert.match(parsed.message, /非本机监听模式禁止使用 sourcePath/);
  } finally {
    ctx.service.ip = prevIp;
  }
});

test('MCP manage_comments 统一评论入口与 DOCUMENT_HAS_COMMENTS 恢复提示', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  async function call(name, args, expectError = false) {
    const res = await ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const parsed = JSON.parse(res.result.content[0].text);
    if (expectError) {
      assert.equal(res.result.isError, true);
      return parsed;
    }
    assert.equal(res.result.isError, undefined, res.result.content[0].text);
    return parsed;
  }

  const target = { category: '04_架构设计', document: '评论流转' };
  await call('create_file', { category: target.category, name: target.document });
  await call('write_source', { ...target, content: '# 架构\n第一段\n第二段\n' });
  await call('set_status', { ...target, status: 'review' });

  const empty = await call('manage_comments', { ...target, action: 'list' });
  assert.deepEqual(empty.comments, []);

  const missingAdd = await call('manage_comments', { ...target, action: 'add', line: 2 }, true);
  assert.equal(missingAdd.code, 'MISSING_ARGUMENT');

  const added = await call('manage_comments', {
    ...target,
    action: 'add',
    line: 2,
    text: '补充容灾说明',
    role: 'ARCH',
  });
  const commentId = added.comment.id;
  assert.ok(commentId);

  const listed = await call('manage_comments', { ...target, action: 'list' });
  assert.equal(listed.comments.length, 1);
  assert.equal(listed.comments[0].text, '补充容灾说明');

  // 文档存在未清理评论时调用 patch_source 触发 DOCUMENT_HAS_COMMENTS，recovery 指向 manage_comments(action="list")
  const blocked = await call(
    'patch_source',
    { ...target, oldString: '第一段', newString: '第一段修改' },
    true
  );
  assert.equal(blocked.code, 'DOCUMENT_HAS_COMMENTS');
  assert.deepEqual(blocked.recovery, {
    category: target.category,
    document: target.document,
    tool: 'manage_comments',
    action: 'list',
  });

  const missingUpdate = await call('manage_comments', { ...target, action: 'update', text: 'x' }, true);
  assert.equal(missingUpdate.code, 'MISSING_ARGUMENT');
  const blankUpdate = await call(
    'manage_comments',
    { ...target, action: 'update', commentId: '   ', text: 'x' },
    true
  );
  assert.equal(blankUpdate.code, 'MISSING_ARGUMENT');

  await call('manage_comments', {
    ...target,
    action: 'update',
    commentId,
    text: '补充多活容灾说明',
  });
  const afterUpdate = await call('manage_comments', { ...target, action: 'list' });
  assert.equal(afterUpdate.comments[0].text, '补充多活容灾说明');

  await call('manage_comments', { ...target, action: 'delete', commentId });
  const afterDelete = await call('manage_comments', { ...target, action: 'list' });
  assert.equal(afterDelete.comments.length, 0);

  const invalidAction = await call('manage_comments', { ...target, action: 'purge' }, true);
  assert.equal(invalidAction.code, 'INVALID_ARGUMENT');
});

test('MCP patch_source 原子批量 edits 模式与全量回滚', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  async function call(name, args, expectError = false) {
    const res = await ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const parsed = JSON.parse(res.result.content[0].text);
    if (expectError) {
      assert.equal(res.result.isError, true);
      return parsed;
    }
    assert.equal(res.result.isError, undefined, res.result.content[0].text);
    return parsed;
  }

  const target = { category: '04_架构设计', document: '批量编辑' };
  await call('create_file', { category: target.category, name: target.document });
  await call('write_source', {
    ...target,
    content: '# 标题\r\nTODO: 第一步\r\n保留行\r\nTODO: 第二步\r\n标签 foo\r\n标签 foo\r\n',
  });

  // 多处非重叠修改（含 replaceAll）与 LF/CRLF 自动匹配
  const ok = await call('patch_source', {
    ...target,
    edits: [
      { oldString: '# 标题\nTODO: 第一步', newString: '# 标题\nDONE: 第一步' },
      { oldString: 'TODO: 第二步', newString: 'DONE: 第二步' },
      { oldString: '标签 foo', newString: '标签 bar', replaceAll: true },
    ],
  });
  assert.equal(ok.editCount, 3);
  assert.equal(ok.replaced, 4);
  assert.ok(ok.bytes > 0);

  const afterOk = await call('read_source', target);
  assert.equal(
    afterOk.content,
    '# 标题\nDONE: 第一步\n保留行\nDONE: 第二步\n标签 bar\n标签 bar\n'
  );
  const diskPath = path.join(ctx.root, '04_架构设计', '批量编辑', '_v0.1', '批量编辑_v0.1.md');
  assert.equal(
    fs.readFileSync(diskPath, 'utf8'),
    '# 标题\r\nDONE: 第一步\r\n保留行\r\nDONE: 第二步\r\n标签 bar\r\n标签 bar\r\n'
  );

  // 部分失败：一个命中 + 一个未命中 -> 整批回滚，原文不变
  const beforeFail = afterOk.content;
  const partialFail = await call(
    'patch_source',
    {
      ...target,
      edits: [
        { oldString: '保留行', newString: '已修改行' },
        { oldString: '不存在的片段', newString: 'x' },
      ],
    },
    true
  );
  assert.equal(partialFail.code, 'TEXT_NOT_FOUND');
  assert.equal((await call('read_source', target)).content, beforeFail);

  // 区间重叠 -> TEXT_OVERLAP 且原文不变
  const overlapFail = await call(
    'patch_source',
    {
      ...target,
      edits: [
        { oldString: 'DONE: 第一步', newString: 'X' },
        { oldString: '第一步', newString: 'Y' },
      ],
    },
    true
  );
  assert.equal(overlapFail.code, 'TEXT_OVERLAP');
  assert.equal((await call('read_source', target)).content, beforeFail);

  // edits 与 oldString 混用 -> INVALID_ARGUMENT
  const mixed = await call(
    'patch_source',
    {
      ...target,
      oldString: '保留行',
      newString: '新行',
      edits: [{ oldString: '保留行', newString: '新行' }],
    },
    true
  );
  assert.equal(mixed.code, 'INVALID_ARGUMENT');

  // 两者都缺失 -> MISSING_ARGUMENT
  const empty = await call('patch_source', target, true);
  assert.equal(empty.code, 'MISSING_ARGUMENT');
});

test('二轮深挖回归：MCP tools/call 拦截原型污染键（__proto__/constructor/prototype）', async (t) => {
  const ctx = await createContext(0);
  t.after(() => ctx.cleanup());

  const pollutedArgs = JSON.parse(
    '{"category":"04_架构设计","name":"测试","__proto__":{"polluted":true}}'
  );
  const protoRes = await ctx.service.dispatch({
    id: 1,
    method: 'tools/call',
    params: { name: 'create_file', arguments: pollutedArgs },
  });
  assert.equal(protoRes.error?.code, -32602);
  assert.match(protoRes.error?.message || '', /非法参数名：__proto__/);

  const ctorRes = await ctx.service.dispatch({
    id: 2,
    method: 'tools/call',
    params: {
      name: 'create_file',
      arguments: { category: '04_架构设计', name: '测试', constructor: {} },
    },
  });
  assert.equal(ctorRes.error?.code, -32602);
});
