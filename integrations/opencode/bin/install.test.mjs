import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildOpencodePlugin } from '../../../scripts/build-opencode-plugin.mjs';
import {
  stripJsonc,
  parseJsonc,
  parseArgs,
  installPlugin,
  setPluginEnabled,
  uninstallPlugin,
} from './install.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

test('stripJsonc 与 parseJsonc 正确处理注释、尾逗号与字符串中的 URL', () => {
  const raw = `{
    // 顶部注释
    "mcp": {
      "sunset": { "url": "http://127.0.0.1:3927/mcp" } /* 行内块注释 */
    },
    "plugins": [
      "existing-plugin",
    ],
  }`;
  const parsed = parseJsonc(raw);
  assert.equal(parsed.mcp.sunset.url, 'http://127.0.0.1:3927/mcp');
  assert.deepEqual(parsed.plugins, ['existing-plugin']);
  assert.ok(!stripJsonc(raw).includes('顶部注释'));
});

test('parseArgs 正确解析安装与卸载参数', () => {
  const opts = parseArgs([
    '--project',
    './my-app',
    '--role',
    'DEV',
    '--url',
    'http://127.0.0.1:4000/mcp',
    '--pulse-interval',
    '20',
    '--no-cold-start',
    '--auto-memory',
    '--no-auto-consolidate',
  ]);
  assert.equal(opts.mode, 'project');
  assert.equal(opts.projectDir, './my-app');
  assert.equal(opts.role, 'DEV');
  assert.equal(opts.sunsetUrl, 'http://127.0.0.1:4000/mcp');
  assert.equal(opts.pulseInterval, 20);
  assert.equal(opts.coldStart, false);
  assert.equal(opts.autoMemory, true);
  assert.equal(opts.autoConsolidate, false);
  assert.equal(parseArgs(['--no-auto-memory', '--auto-consolidate']).autoMemory, false);
  assert.equal(parseArgs(['--no-auto-memory', '--auto-consolidate']).autoConsolidate, true);
});

test('OpenCode 插件可编译为单文件并支持全局/工程安装、幂等更新与卸载', async () => {
  const { outFile } = await buildOpencodePlugin({ pluginRoot: PLUGIN_ROOT });
  assert.equal(fs.existsSync(outFile), true);
  const bundleCode = fs.readFileSync(outFile, 'utf8');
  assert.match(bundleCode, /from\s+["']@opencode\/plugin["']/);
  assert.match(bundleCode, /sunset-memory-compaction/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-oc-install-'));
  try {
    const configDir = path.join(tmpRoot, 'global-config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'opencode.jsonc'),
      `{\n  // 保留用户已有配置\n  "theme": "dark",\n  "plugins": ["other-plugin"]\n}\n`,
      'utf8'
    );

    const installed = await installPlugin({
      mode: 'global',
      configDir,
      role: 'DEV',
      sunsetUrl: 'http://127.0.0.1:3927/mcp',
    });
    assert.equal(installed.artifactKind, 'dist');
    assert.equal(fs.existsSync(path.join(installed.pluginDir, 'index.mjs')), true);
    assert.equal(fs.existsSync(path.join(installed.pluginDir, 'package.json')), true);

    const pkgManifest = JSON.parse(
      fs.readFileSync(path.join(installed.pluginDir, 'package.json'), 'utf8')
    );
    assert.equal(pkgManifest.main, './index.mjs');

    const cfgAfterFirst = JSON.parse(
      fs.readFileSync(path.join(configDir, 'opencode.jsonc'), 'utf8')
    );
    assert.equal(cfgAfterFirst.theme, 'dark');
    assert.equal(cfgAfterFirst.plugins.length, 2);
    assert.equal(cfgAfterFirst.plugins[0], 'other-plugin');
    assert.deepEqual(cfgAfterFirst.plugins[1], {
      package: './plugins/sunset-memory-compaction',
      options: { role: 'DEV', sunsetUrl: 'http://127.0.0.1:3927/mcp' },
    });

    // 幂等重复安装更新选项而不产生重复条目（支持写入 autoMemory / autoConsolidate 独立开关）
    await installPlugin({
      mode: 'global',
      configDir,
      role: 'ARCH',
      autoMemory: true,
      autoConsolidate: false,
    });
    const cfgAfterSecond = JSON.parse(
      fs.readFileSync(path.join(configDir, 'opencode.jsonc'), 'utf8')
    );
    assert.equal(cfgAfterSecond.plugins.length, 2);
    assert.equal(cfgAfterSecond.plugins[1].options.role, 'ARCH');
    assert.equal(cfgAfterSecond.plugins[1].options.autoMemory, true);
    assert.equal(cfgAfterSecond.plugins[1].options.autoConsolidate, false);
    assert.equal(
      cfgAfterSecond.plugins[1].options.sunsetUrl,
      'http://127.0.0.1:3927/mcp'
    );

    // 验证 --disable / --enable 开关切换而不卸载文件
    const disabledRes = setPluginEnabled({ mode: 'global', configDir, enabled: false });
    assert.equal(disabledRes.enabled, false);
    const cfgDisabled = JSON.parse(
      fs.readFileSync(path.join(configDir, 'opencode.jsonc'), 'utf8')
    );
    assert.equal(cfgDisabled.plugins[1].options.enabled, false);
    assert.equal(cfgDisabled.plugins[1].options.role, 'ARCH');

    const enabledRes = setPluginEnabled({ mode: 'global', configDir, enabled: true });
    assert.equal(enabledRes.enabled, true);
    const cfgEnabled = JSON.parse(
      fs.readFileSync(path.join(configDir, 'opencode.jsonc'), 'utf8')
    );
    assert.equal(cfgEnabled.plugins[1].options.enabled, true);

    const parsedDisable = parseArgs(['--disable']);
    assert.equal(parsedDisable.toggleAction, 'disable');
    assert.equal(parsedDisable.enabled, false);

    const uninstalled = uninstallPlugin({ mode: 'global', configDir });
    assert.equal(uninstalled.removedDir, true);
    assert.equal(uninstalled.removedFromConfig, true);
    assert.equal(fs.existsSync(installed.pluginDir), false);
    const cfgAfterUninstall = JSON.parse(
      fs.readFileSync(path.join(configDir, 'opencode.jsonc'), 'utf8')
    );
    assert.deepEqual(cfgAfterUninstall.plugins, ['other-plugin']);

    // 工程级安装检查
    const projectDir = path.join(tmpRoot, 'biz-repo');
    fs.mkdirSync(projectDir, { recursive: true });
    const projRes = await installPlugin({ mode: 'project', projectDir });
    assert.equal(projRes.packageRef, './.opencode/plugins/sunset-memory-compaction');
    assert.equal(fs.existsSync(path.join(projectDir, 'opencode.jsonc')), true);

    // 工程配置位于 .opencode/opencode.jsonc 时能直接复用而不重复生成根目录配置
    const nestedProj = path.join(tmpRoot, 'nested-repo');
    const nestedCfgDir = path.join(nestedProj, '.opencode');
    fs.mkdirSync(nestedCfgDir, { recursive: true });
    const nestedCfgPath = path.join(nestedCfgDir, 'opencode.jsonc');
    fs.writeFileSync(nestedCfgPath, '{\n  "plugins": []\n}\n', 'utf8');
    const nestedRes = await installPlugin({ mode: 'project', projectDir: nestedProj });
    assert.equal(nestedRes.configPath, nestedCfgPath);
    assert.equal(fs.existsSync(path.join(nestedProj, 'opencode.jsonc')), false);

    // 参数校验：非法 --url 和空 --pulse-interval 直接拦截
    assert.throws(() => parseArgs(['--url', 'ftp://bad.host']), /仅支持 http/);
    assert.throws(() => parseArgs(['--pulse-interval', '']), /非负整数/);

    // 零依赖 TS 兜底安装应动态复制所有非测试 .ts 模块并排除 *.test.ts
    const noDistPkgRoot = path.join(tmpRoot, 'offline-pkg');
    const noDistSrc = path.join(noDistPkgRoot, 'src');
    fs.mkdirSync(noDistSrc, { recursive: true });
    fs.copyFileSync(
      path.join(PLUGIN_ROOT, 'package.json'),
      path.join(noDistPkgRoot, 'package.json')
    );
    for (const file of fs.readdirSync(path.join(PLUGIN_ROOT, 'src'))) {
      if (file.endsWith('.ts')) {
        fs.copyFileSync(path.join(PLUGIN_ROOT, 'src', file), path.join(noDistSrc, file));
      }
    }
    const tsConfigDir = path.join(tmpRoot, 'ts-global-config');
    const tsInstalled = await installPlugin({
      mode: 'global',
      configDir: tsConfigDir,
      packageRoot: noDistPkgRoot,
    });
    assert.equal(tsInstalled.artifactKind, 'ts');
    const copiedSrcFiles = fs.readdirSync(path.join(tsInstalled.pluginDir, 'src')).sort();
    for (const expectedMod of [
      'ambient-recall.ts',
      'archive-types.ts',
      'archive.ts',
      'attachments.ts',
      'auto-memory.ts',
      'endpoint.ts',
      'host-adapter.ts',
      'index.ts',
      'inject.ts',
      'redact.ts',
    ]) {
      assert.ok(copiedSrcFiles.includes(expectedMod), `缺少模块 ${expectedMod}`);
    }
    assert.equal(
      copiedSrcFiles.some((name) => name.endsWith('.test.ts')),
      false,
      '不应将测试文件复制到目标插件目录'
    );

    // 二轮深挖回归：单数 plugin 键、tuple [pkg, opts] 保留、plugin/plugins 共存启停与全量卸载
    const singularDir = path.join(tmpRoot, 'singular-config');
    fs.mkdirSync(singularDir, { recursive: true });
    const singularCfgPath = path.join(singularDir, 'opencode.json');
    fs.writeFileSync(
      singularCfgPath,
      JSON.stringify(
        {
          plugins: [],
          plugin: [
            'other-plugin',
            ['./plugins/sunset-memory-compaction', { role: 'ARCH', customFlag: true }],
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const singularRes = await installPlugin({
      mode: 'global',
      configDir: singularDir,
      autoMemory: true,
    });
    assert.equal(singularRes.configPath, singularCfgPath);
    const afterSingularInstall = JSON.parse(fs.readFileSync(singularCfgPath, 'utf8'));
    assert.equal(afterSingularInstall.plugins.length, 0);
    assert.equal(afterSingularInstall.plugin.length, 2);
    assert.ok(Array.isArray(afterSingularInstall.plugin[1]));
    assert.equal(afterSingularInstall.plugin[1][1].role, 'ARCH');
    assert.equal(afterSingularInstall.plugin[1][1].customFlag, true);
    assert.equal(afterSingularInstall.plugin[1][1].autoMemory, true);

    const singularDisabledRes = setPluginEnabled({
      mode: 'global',
      configDir: singularDir,
      enabled: false,
    });
    assert.equal(singularDisabledRes.enabled, false);
    const afterSingularDisable = JSON.parse(fs.readFileSync(singularCfgPath, 'utf8'));
    assert.equal(afterSingularDisable.plugin[1][1].enabled, false);

    const uninstallSingular = uninstallPlugin({
      mode: 'global',
      configDir: singularDir,
    });
    assert.equal(uninstallSingular.removedFromConfig, true);
    const afterUninstallSingular = JSON.parse(fs.readFileSync(singularCfgPath, 'utf8'));
    assert.deepEqual(afterUninstallSingular.plugin, ['other-plugin']);
    assert.deepEqual(afterUninstallSingular.plugins, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('已编译插件端到端：Sunset 离线静默与会中突然关闭后立即停服（零白耗 LLM）', async () => {
  const { outFile } = await buildOpencodePlugin({ pluginRoot: PLUGIN_ROOT });
  const rawBundle = fs.readFileSync(outFile, 'utf8');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-plugin-e2e-'));

  const rpcLog = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let rpc;
      try {
        rpc = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const toolName = rpc?.params?.name;
      rpcLog.push(toolName);
      let payload = { ok: true };
      if (toolName === 'get_context_brief') {
        payload = {
          role: 'shared',
          constraints: [{ id: 'MEM-1', role: 'shared', title: '已有红线', content: '禁止主线程同步 IO' }],
          consolidation: { dirtyWrites: 9, threshold: 8, recommended: true },
        };
      } else if (toolName === 'search_memory') {
        payload = { entries: [{ id: 'MEM-1', title: '已有红线', score: 80 }] };
      } else if (toolName === 'save_memory') {
        payload = { saved: true, status: 'inserted', entry: { id: 'MEM-AUTO-1' } };
      } else if (toolName === 'archive_session') {
        payload = { totalLines: 2, writtenLines: 1 };
      } else if (toolName === 'read_source') {
        payload = { totalLines: 0, content: '' };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const liveUrl = `http://127.0.0.1:${addr.port}/mcp`;

  // 同时获取一个确保未监听的本机端口用于“启动即离线”场景
  const deadProbe = http.createServer();
  await new Promise((resolve) => deadProbe.listen(0, '127.0.0.1', resolve));
  const deadPort = deadProbe.address().port;
  await new Promise((resolve) => deadProbe.close(resolve));
  const deadUrl = `http://127.0.0.1:${deadPort}/mcp`;

  let teardownOffline = null;
  let teardownOnline = null;
  try {
    // 将 @opencode/plugin 替换为轻量测试桩，加载真实编译后的 dist/index.mjs
    const shimmedFile = path.join(tmpDir, 'plugin-shimmed.mjs');
    const shimmedCode = rawBundle.replace(
      /import\s*\{\s*Plugin\s*\}\s*from\s*["']@opencode\/plugin["'];?/,
      'const Plugin = { define: (def) => def };'
    );
    fs.writeFileSync(shimmedFile, shimmedCode, 'utf8');
    const mod = await import(`${pathToFileURL(shimmedFile).href}?t=${Date.now()}`);
    const pluginDef = mod.default;

    const createHarness = (sunsetUrl) => {
      const hooks = new Map();
      const eventWaiters = [];
      let streamClosed = false;
      let generateCalls = 0;
      let sessionContextCalls = 0;
      let currentSessionMessages = [];

      const eventStream = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (streamClosed) return Promise.resolve({ value: undefined, done: true });
              return new Promise((resolve) => eventWaiters.push(resolve));
            },
            return() {
              streamClosed = true;
              while (eventWaiters.length) {
                eventWaiters.shift()({ value: undefined, done: true });
              }
              return Promise.resolve({ value: undefined, done: true });
            },
          };
        },
      };

      const pushEvent = (ev) => {
        if (eventWaiters.length > 0) {
          eventWaiters.shift()({ value: ev, done: false });
        }
      };

      const ctx = {
        directory: tmpDir,
        options: {
          sunsetUrl,
          autoMemory: true,
          autoConsolidate: true,
          archiveSession: false,
          debug: false,
        },
        session: {
          hook: async (name, fn) => {
            hooks.set(name, fn);
          },
          context: async () => {
            sessionContextCalls += 1;
            return currentSessionMessages;
          },
        },
        event: {
          subscribe: async () => eventStream,
        },
        generate: {
          text: async () => {
            generateCalls += 1;
            return {
              text: JSON.stringify({
                memories: [
                  {
                    title: '支付对账任务并发上限规范',
                    type: 'constraint',
                    content: '支付对账任务每晚 02:00 执行，并发度上限为 2，单次超时 3000ms。',
                    tags: ['reconcile', 'batch'],
                  },
                ],
              }),
            };
          },
        },
      };

      return {
        ctx,
        hooks,
        pushEvent,
        setSessionMessages: (msgs) => {
          currentSessionMessages = msgs;
        },
        getGenerateCalls: () => generateCalls,
        getSessionContextCalls: () => sessionContextCalls,
      };
    };

    // 场景 1：Sunset 从一开始就没启动 -> context / compaction 完全静默不改消息，事件也不调 LLM
    const hOffline = createHarness(deadUrl);
    teardownOffline = await pluginDef.setup(hOffline.ctx);
    const offMsgs = [{ role: 'user', content: [{ type: 'text', text: '测试离线静默' }] }];
    const offBefore = JSON.stringify(offMsgs);
    await hOffline.hooks.get('context')({ sessionID: 'ses-off', directory: tmpDir, messages: offMsgs });
    await hOffline.hooks.get('compaction')({ sessionID: 'ses-off', directory: tmpDir, messages: offMsgs });
    assert.equal(JSON.stringify(offMsgs), offBefore);
    hOffline.pushEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses-off' } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(hOffline.getGenerateCalls(), 0);
    assert.equal(hOffline.getSessionContextCalls(), 0);

    // 场景 2：Sunset 启动在线 -> 会中突然关闭 Sunset -> 不再触发后台 LLM、下轮 context 零侵入静默
    const hOnline = createHarness(liveUrl);
    teardownOnline = await pluginDef.setup(hOnline.ctx);
    // 等待 setup 启动异步事件流订阅就绪
    await new Promise((r) => setTimeout(r, 50));

    const turn1Msgs = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '记录一条长期架构红线规范：支付对账任务每晚 02:00 定时调度，并发度严格固定为 2，单次失败重试上限 3 次，超时上限 3000ms。',
          },
        ],
      },
    ];
    await hOnline.hooks.get('context')({
      sessionID: 'ses-mid',
      directory: tmpDir,
      messages: turn1Msgs,
    });
    // Sunset 在线时正常注入 <agent_memory>
    assert.ok(JSON.stringify(turn1Msgs).includes('<agent_memory>'));

    // 模拟 Turn 1 正在回复期间，用户把 Sunset 关掉了！
    await new Promise((resolve) => server.close(resolve));

    hOnline.setSessionMessages([
      {
        type: 'user',
        text: '记录一条长期架构红线规范：支付对账任务每晚 02:00 定时调度，并发度严格固定为 2，单次失败重试上限 3 次，超时上限 3000ms。',
      },
      {
        type: 'assistant',
        content: [
          {
            type: 'text',
            text: '已确认并记下规范：支付对账任务每晚 02:00 执行，并发度固定 2，最多重试 3 次，超时严格不超过 3000ms，避免影响线上主库。',
          },
        ],
      },
    ]);
    // 推送 Turn 1 完成事件（此时 Sunset 已关）
    hOnline.pushEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses-mid' } });
    await new Promise((r) => setTimeout(r, 260));
    // 关键断言 1：search_memory 断连后直接短路返回 sunset_offline，绝不白耗一次 generateText！
    assert.equal(hOnline.getGenerateCalls(), 0);

    // 关键断言 2：端点已被标记为离线，后续 context 钩子完全静默不修改任何消息
    const turn2Msgs = [{ role: 'user', content: [{ type: 'text', text: '继续下一轮对话' }] }];
    const turn2Before = JSON.stringify(turn2Msgs);
    await hOnline.hooks.get('context')({
      sessionID: 'ses-mid',
      directory: tmpDir,
      messages: turn2Msgs,
    });
    assert.equal(JSON.stringify(turn2Msgs), turn2Before);

    // 关键断言 3：再次触发空闲事件时，scheduleSessionEventSync 入口直接被 !isEndpointHealthy 短路，连 ctx.session.context 都不再拉取
    const ctxCallsBefore = hOnline.getSessionContextCalls();
    hOnline.pushEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses-mid' } });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hOnline.getSessionContextCalls(), ctxCallsBefore);
    assert.equal(hOnline.getGenerateCalls(), 0);
  } finally {
    if (typeof teardownOffline === 'function') teardownOffline();
    if (typeof teardownOnline === 'function') teardownOnline();
    try {
      server.close();
    } catch {
      // ignore already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
