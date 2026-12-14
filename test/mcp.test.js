'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const files = require('../src/main/files');
const { closeAllDatabases } = require('../src/main/database');
const { createWorkspaceService } = require('../src/main/workspace');
const { createMcpService } = require('../src/main/mcp');

async function createContext(offset) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-mcp-'));
  await files.initializeFolders(root);
  const workspace = createWorkspaceService(() => root);
  const service = createMcpService({ rootDir: root, workspace });
  const port = 42000 + (offset || 0) * 1000 + (process.pid % 1000);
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
  assert.ok(names.includes('get_info'));
  assert.ok(names.includes('get_file_view'));
  assert.ok(names.includes('patch_entry'));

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
  assert.equal(second.matches[0].entryId, undefined);
  await call('set_status', { category, document, status: 'review' });
  const review = await call('get_info', { category, document });
  assert.ok(review.suggestedTools.includes('add_comment'));
  assert.ok(!review.suggestedTools.includes('patch_entry'));
  const detailed = await call('get_info', { category, document, verbose: true });
  assert.deepEqual(detailed.suggestedTools, review.suggestedTools);
  assert.deepEqual(detailed.statusTargets, ['baseline']);
  assert.ok(detailed.mcpTools.includes('patch_entry'));
  assert.ok(!detailed.availableTools.includes('patch_entry'));
  assert.ok(detailed.availableTools.includes('set_status'));
  assert.ok(!detailed.availableTools.includes('update_comment'));
  await call('add_comment', { category, document, line: 1, text: '补充边界情况' });
  const commented = await call('get_info', { category, document, verbose: true });
  assert.ok(commented.availableTools.includes('update_comment'));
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

  assert.equal((await call('save_memory', draft)).status, 'no_document');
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
  assert.equal(second.status, 'similar_entries');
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
  assert.equal(updated.entry.id, first.entry.id);
  assert.equal((await call('save_memory', { ...draft, allowSimilar: true })).status, 'inserted');
  assert.equal((await call('search_memory', {})).total, 2);

  await ctx.workspace.createFile(category, '发布');
  const selection = await call('save_memory', draft);
  assert.equal(selection.status, 'select_document');
  assert.equal(selection.documents.length, 2);
  const explicit = await call('save_memory', { ...draft, category, document: '发布' });
  assert.equal(explicit.status, 'inserted');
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

  const preflight = await request(ctx.port, {
    method: 'OPTIONS',
    headers: { Origin: 'http://127.0.0.1' }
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
    headers: { Origin: 'http://127.0.0.1' },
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

test('旧版 mcp_settings 表自动迁移 auth_token', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-mcp-migrate-'));
  const metaDir = path.join(root, '.sunset');
  fs.mkdirSync(metaDir, { recursive: true });
  const dbPath = path.join(metaDir, 'sunset.db');
  const legacyDb = new DatabaseSync(dbPath);
  const port = 45000 + (process.pid % 1000);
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

  await call('archive_session', {
    sessionId: 'mcp-jsonl-1',
    document: 'transcript_full',
    mode: 'replace',
    format: 'jsonl',
    content: [full0, full1].join('\n'),
  });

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

  // tools/list 针对 13_会话历史 应包含 archive_session，传非法 category 应返回 -32602
  const sessionToolsRes = await ctx.service.dispatch({
    id: 3,
    method: 'tools/list',
    params: { category: '13_会话历史' },
  });
  assert.ok(sessionToolsRes.result.tools.some((item) => item.name === 'archive_session'));

  const invalidCatToolsRes = await ctx.service.dispatch({
    id: 4,
    method: 'tools/list',
    params: { category: '../bad' },
  });
  assert.equal(invalidCatToolsRes.error.code, -32602);
});
