import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  ]);
  assert.equal(opts.mode, 'project');
  assert.equal(opts.projectDir, './my-app');
  assert.equal(opts.role, 'DEV');
  assert.equal(opts.sunsetUrl, 'http://127.0.0.1:4000/mcp');
  assert.equal(opts.pulseInterval, 20);
  assert.equal(opts.coldStart, false);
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

    // 幂等重复安装更新选项而不产生重复条目
    await installPlugin({
      mode: 'global',
      configDir,
      role: 'ARCH',
    });
    const cfgAfterSecond = JSON.parse(
      fs.readFileSync(path.join(configDir, 'opencode.jsonc'), 'utf8')
    );
    assert.equal(cfgAfterSecond.plugins.length, 2);
    assert.equal(cfgAfterSecond.plugins[1].options.role, 'ARCH');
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
      'archive-types.ts',
      'archive.ts',
      'attachments.ts',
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
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
