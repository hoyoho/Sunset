'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const { initializeWorkspace } = require('../src/main/storage/init-workspace');
const { SunsetDatabase } = require('../src/main/database');
const { Workspace } = require('../src/main/workspace');
const { McpService } = require('../src/main/mcp');

function createContext(offset) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-mcp-'));
  initializeWorkspace(root);
  const db = new SunsetDatabase(path.join(root, '.sunset', 'sunset.db'));
  const workspace = new Workspace({ root, db });
  const service = new McpService({ db });
  service.setWorkspace(workspace, root);
  const port = 42000 + (offset || 0) * 1000 + (process.pid % 1000);
  return {
    root,
    db,
    workspace,
    service,
    port,
    cleanup() {
      db.close();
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
  const ctx = createContext();
  t.after(async () => {
    await ctx.service.stop();
    ctx.cleanup();
  });

  const status = await ctx.service.saveSettings({ ip: '127.0.0.1', port: ctx.port, enabled: true });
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
      params: { name: 'get_info', arguments: { category: '测试用例' } }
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

test('MCP HTTP 错误语义', async (t) => {
  const ctx = createContext(1);
  t.after(async () => {
    await ctx.service.stop();
    ctx.cleanup();
  });
  await ctx.service.saveSettings({ ip: '127.0.0.1', port: ctx.port, enabled: true });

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
