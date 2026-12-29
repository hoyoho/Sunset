#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR_NAME = 'sunset-memory-compaction';
const PLUGIN_PKG_NAME = 'opencode-sunset-memory-compaction';

export function stripJsonc(input) {
  const text = String(input ?? '');
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  // Remove trailing commas outside strings
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }

  return cleaned;
}

export function parseJsonc(text) {
  const trimmed = stripJsonc(text).trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('opencode 配置文件根节点必须是 JSON 对象');
  }
  return parsed;
}

export function parseArgs(argv) {
  const args = {
    mode: 'global',
    projectDir: '',
    configDir: '',
    role: '',
    sunsetUrl: '',
    authToken: '',
    pulseInterval: undefined,
    autoCheckpoint: undefined,
    coldStart: undefined,
    autoMemory: undefined,
    autoConsolidate: undefined,
    enabled: undefined,
    toggleAction: null,
    writeConfig: true,
    dryRun: false,
    uninstall: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${token} 缺少值`);
      }
      i += 1;
      return argv[i];
    };

    if (token === '--global' || token === '-g') {
      args.mode = 'global';
    } else if (token === '--project' || token === '-p') {
      args.mode = 'project';
      args.projectDir = nextValue();
    } else if (token === '--config-dir') {
      args.configDir = nextValue();
    } else if (token === '--role') {
      args.role = nextValue();
    } else if (token === '--url') {
      const rawUrl = nextValue().trim();
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw new Error('--url 必须是合法的 http:// 或 https:// 地址');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('--url 仅支持 http:// 或 https:// 协议');
      }
      args.sunsetUrl = rawUrl;
    } else if (token === '--token') {
      args.authToken = nextValue();
    } else if (token === '--pulse-interval') {
      const rawText = nextValue().trim();
      if (!rawText) {
        throw new Error('--pulse-interval 必须是非负整数');
      }
      const raw = Number(rawText);
      if (!Number.isInteger(raw) || raw < 0) {
        throw new Error('--pulse-interval 必须是非负整数');
      }
      args.pulseInterval = raw;
    } else if (token === '--no-auto-checkpoint') {
      args.autoCheckpoint = false;
    } else if (token === '--no-cold-start') {
      args.coldStart = false;
    } else if (token === '--auto-memory') {
      args.autoMemory = true;
    } else if (token === '--no-auto-memory') {
      args.autoMemory = false;
    } else if (token === '--auto-consolidate') {
      args.autoConsolidate = true;
    } else if (token === '--no-auto-consolidate') {
      args.autoConsolidate = false;
    } else if (token === '--enable') {
      args.enabled = true;
      args.toggleAction = 'enable';
    } else if (token === '--disable') {
      args.enabled = false;
      args.toggleAction = 'disable';
    } else if (token === '--no-config') {
      args.writeConfig = false;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--uninstall') {
      args.uninstall = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  return args;
}

function defaultGlobalConfigDir(env = process.env) {
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) {
    return path.join(path.resolve(env.XDG_CONFIG_HOME.trim()), 'opencode');
  }
  return path.join(os.homedir(), '.config', 'opencode');
}

function resolveTarget(opts) {
  if (opts.mode === 'project') {
    if (!opts.projectDir || !opts.projectDir.trim()) {
      throw new Error('--project 需要指定目标工程目录');
    }
    const baseDir = path.resolve(opts.projectDir.trim());
    return {
      mode: 'project',
      baseDir,
      pluginDir: path.join(baseDir, '.opencode', 'plugins', PLUGIN_DIR_NAME),
      packageRef: `./.opencode/plugins/${PLUGIN_DIR_NAME}`,
    };
  }

  const baseDir = opts.configDir && opts.configDir.trim()
    ? path.resolve(opts.configDir.trim())
    : defaultGlobalConfigDir();
  return {
    mode: 'global',
    baseDir,
    pluginDir: path.join(baseDir, 'plugins', PLUGIN_DIR_NAME),
    packageRef: `./plugins/${PLUGIN_DIR_NAME}`,
  };
}

function findConfigFile(baseDir, mode = 'global') {
  const candidates =
    mode === 'project'
      ? [
          path.join(baseDir, 'opencode.jsonc'),
          path.join(baseDir, 'opencode.json'),
          path.join(baseDir, '.opencode', 'opencode.jsonc'),
          path.join(baseDir, '.opencode', 'opencode.json'),
        ]
      : [
          path.join(baseDir, 'opencode.jsonc'),
          path.join(baseDir, 'opencode.json'),
        ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function isSunsetPluginEntry(entry) {
  if (typeof entry === 'string') {
    return (
      entry.includes(PLUGIN_DIR_NAME) ||
      entry.includes(PLUGIN_PKG_NAME) ||
      entry.endsWith('integrations/opencode') ||
      entry.endsWith('integrations\\opencode')
    );
  }
  if (Array.isArray(entry) && typeof entry[0] === 'string') {
    return isSunsetPluginEntry(entry[0]);
  }
  if (entry && typeof entry === 'object' && typeof entry.package === 'string') {
    return (
      entry.package.includes(PLUGIN_DIR_NAME) ||
      entry.package.includes(PLUGIN_PKG_NAME) ||
      entry.package.endsWith('integrations/opencode') ||
      entry.package.endsWith('integrations\\opencode')
    );
  }
  return false;
}

function buildOptionsPatch(opts) {
  const patch = {};
  if (typeof opts.enabled === 'boolean') patch.enabled = opts.enabled;
  if (opts.role && opts.role.trim()) patch.role = opts.role.trim();
  if (opts.sunsetUrl && opts.sunsetUrl.trim()) patch.sunsetUrl = opts.sunsetUrl.trim();
  if (opts.authToken && opts.authToken.trim()) patch.authToken = opts.authToken.trim();
  if (opts.pulseInterval !== undefined) patch.pulseInterval = opts.pulseInterval;
  if (opts.autoCheckpoint === false) patch.autoCheckpoint = false;
  if (opts.coldStart === false) patch.coldStart = false;
  if (typeof opts.autoMemory === 'boolean') patch.autoMemory = opts.autoMemory;
  if (typeof opts.autoConsolidate === 'boolean') patch.autoConsolidate = opts.autoConsolidate;
  return patch;
}

function listPluginSourceFiles(packageRoot) {
  const srcDir = path.join(packageRoot, 'src');
  if (!fs.existsSync(srcDir)) return [];
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.test.ts')
    )
    .map((entry) => path.join(srcDir, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

async function resolveArtifactSource(packageRoot, dryRun) {
  const distFile = path.join(packageRoot, 'dist', 'index.mjs');
  const srcIndex = path.join(packageRoot, 'src', 'index.ts');
  const srcFiles = listPluginSourceFiles(packageRoot);

  const hasDist = fs.existsSync(distFile);
  let distStale = false;
  if (hasDist) {
    const distMtime = fs.statSync(distFile).mtimeMs;
    distStale = srcFiles.some(
      (file) => fs.existsSync(file) && fs.statSync(file).mtimeMs > distMtime
    );
    if (!distStale) {
      return { kind: 'dist', distFile };
    }
  }

  const repoBuildScript = path.resolve(
    packageRoot,
    '..',
    '..',
    'scripts',
    'build-opencode-plugin.mjs'
  );
  if (!dryRun && fs.existsSync(repoBuildScript)) {
    try {
      const mod = await import(pathToFileURL(repoBuildScript).href);
      if (typeof mod.buildOpencodePlugin === 'function') {
        await mod.buildOpencodePlugin({ pluginRoot: packageRoot });
        if (fs.existsSync(distFile)) {
          return { kind: 'dist', distFile };
        }
      }
    } catch {
      // Fallback to copying TypeScript sources or existing dist if esbuild is unavailable
    }
  }

  if (fs.existsSync(srcIndex) && srcFiles.length > 0) {
    return {
      kind: 'ts',
      srcFiles,
    };
  }

  if (hasDist) {
    return { kind: 'dist', distFile };
  }

  throw new Error('未找到可用的插件产物（dist/index.mjs 或完整 src/*.ts）');
}

function resolvePluginsKey(config) {
  if (Array.isArray(config.plugins) && config.plugins.some(isSunsetPluginEntry)) {
    return 'plugins';
  }
  if (Array.isArray(config.plugin) && config.plugin.some(isSunsetPluginEntry)) {
    return 'plugin';
  }
  if (Array.isArray(config.plugins)) return 'plugins';
  if (Array.isArray(config.plugin)) return 'plugin';
  return 'plugins';
}

function extractEntryOptions(entry) {
  if (Array.isArray(entry) && entry[1] && typeof entry[1] === 'object' && !Array.isArray(entry[1])) {
    return entry[1];
  }
  if (entry && typeof entry === 'object' && entry.options && typeof entry.options === 'object' && !Array.isArray(entry.options)) {
    return entry.options;
  }
  return {};
}

function entryHasAuthToken(entry) {
  const entryOpts = extractEntryOptions(entry);
  return typeof entryOpts.authToken === 'string' && entryOpts.authToken.trim().length > 0;
}

export async function installPlugin(rawOptions = {}) {
  const opts = {
    mode: 'global',
    writeConfig: true,
    dryRun: false,
    ...rawOptions,
  };
  const packageRoot = opts.packageRoot ? path.resolve(opts.packageRoot) : PACKAGE_ROOT;
  const target = resolveTarget(opts);
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
  );
  const artifact = await resolveArtifactSource(packageRoot, opts.dryRun);

  const entryPath = artifact.kind === 'dist' ? './index.mjs' : './src/index.ts';
  const manifest = {
    name: PLUGIN_PKG_NAME,
    version: rootPkg.version || '1.0.0',
    private: true,
    type: 'module',
    description: rootPkg.description || '',
    main: entryPath,
    exports: { '.': entryPath },
    peerDependencies: rootPkg.peerDependencies || { '@opencode/plugin': '>=0.1.0' },
  };

  if (!opts.dryRun) {
    fs.mkdirSync(target.pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(target.pluginDir, 'package.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8'
    );
    if (artifact.kind === 'dist') {
      fs.copyFileSync(artifact.distFile, path.join(target.pluginDir, 'index.mjs'));
      fs.rmSync(path.join(target.pluginDir, 'src'), { recursive: true, force: true });
    } else {
      fs.rmSync(path.join(target.pluginDir, 'index.mjs'), { force: true });
      const srcOut = path.join(target.pluginDir, 'src');
      fs.rmSync(srcOut, { recursive: true, force: true });
      fs.mkdirSync(srcOut, { recursive: true });
      for (const srcFile of artifact.srcFiles) {
        fs.copyFileSync(srcFile, path.join(srcOut, path.basename(srcFile)));
      }
    }
  }

  let configPath = null;
  let configUpdated = false;
  if (opts.writeConfig) {
    configPath = findConfigFile(target.baseDir, target.mode);
    const relPluginRef = path
      .relative(path.dirname(configPath), target.pluginDir)
      .split(path.sep)
      .join('/');
    const resolvedPackageRef =
      relPluginRef.startsWith('./') || relPluginRef.startsWith('../')
        ? relPluginRef
        : `./${relPluginRef}`;
    const config = fs.existsSync(configPath)
      ? parseJsonc(fs.readFileSync(configPath, 'utf8'))
      : {};
    const pluginsKey = resolvePluginsKey(config);
    const otherKey = pluginsKey === 'plugins' ? 'plugin' : 'plugins';
    const list = Array.isArray(config[pluginsKey]) ? [...config[pluginsKey]] : [];
    const optionsPatch = buildOptionsPatch(opts);
    const existingIdx = list.findIndex(isSunsetPluginEntry);

    if (existingIdx >= 0) {
      const prev = list[existingIdx];
      const prevOpts = extractEntryOptions(prev);
      const mergedOpts = { ...prevOpts, ...optionsPatch };
      if (
        optionsPatch.sunsetUrl &&
        prevOpts.sunsetUrl &&
        optionsPatch.sunsetUrl !== prevOpts.sunsetUrl &&
        !Object.hasOwn(optionsPatch, 'authToken')
      ) {
        delete mergedOpts.authToken;
      }
      if (Array.isArray(prev)) {
        list[existingIdx] =
          Object.keys(mergedOpts).length > 0
            ? [resolvedPackageRef, mergedOpts]
            : resolvedPackageRef;
      } else {
        list[existingIdx] =
          Object.keys(mergedOpts).length > 0
            ? { package: resolvedPackageRef, options: mergedOpts }
            : { package: resolvedPackageRef };
      }
      // Deduplicate any extra historical entries
      for (let i = list.length - 1; i > existingIdx; i -= 1) {
        if (isSunsetPluginEntry(list[i])) list.splice(i, 1);
      }
    } else {
      list.push(
        Object.keys(optionsPatch).length > 0
          ? { package: resolvedPackageRef, options: optionsPatch }
          : { package: resolvedPackageRef }
      );
    }

    config[pluginsKey] = list;
    if (Array.isArray(config[otherKey])) {
      config[otherKey] = config[otherKey].filter((item) => !isSunsetPluginEntry(item));
    }
    configUpdated = true;
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const allEntries = [
        ...list,
        ...(Array.isArray(config[otherKey]) ? config[otherKey] : []),
      ];
      const hasToken = allEntries.some(entryHasAuthToken);
      fs.writeFileSync(
        configPath,
        `${JSON.stringify(config, null, 2)}\n`,
        hasToken ? { encoding: 'utf8', mode: 0o600 } : 'utf8'
      );
      if (hasToken) {
        try {
          fs.chmodSync(configPath, 0o600);
        } catch {
          // Windows 等不支持 POSIX chmod 时忽略
        }
      }
    }
  }

  return {
    mode: target.mode,
    pluginDir: target.pluginDir,
    packageRef: configPath
      ? (() => {
          const rel = path
            .relative(path.dirname(configPath), target.pluginDir)
            .split(path.sep)
            .join('/');
          return rel.startsWith('./') || rel.startsWith('../') ? rel : `./${rel}`;
        })()
      : target.packageRef,
    artifactKind: artifact.kind,
    configPath,
    configUpdated,
    dryRun: Boolean(opts.dryRun),
  };
}

export function setPluginEnabled(rawOptions = {}) {
  const opts = {
    mode: 'global',
    dryRun: false,
    ...rawOptions,
  };
  const enabled = Boolean(opts.enabled);
  const target = resolveTarget(opts);
  const configPath = findConfigFile(target.baseDir, target.mode);

  if (!fs.existsSync(configPath)) {
    throw new Error(`未找到配置文件：${configPath}`);
  }

  const config = parseJsonc(fs.readFileSync(configPath, 'utf8'));
  const pluginsKey = resolvePluginsKey(config);
  const list = Array.isArray(config[pluginsKey]) ? [...config[pluginsKey]] : [];
  const idx = list.findIndex(isSunsetPluginEntry);
  if (idx < 0) {
    throw new Error('配置文件中尚未安装 sunset-memory-compaction 插件');
  }

  const prev = list[idx];
  const prevOpts = extractEntryOptions(prev);
  const fallbackPkgRef =
    target.mode === 'project'
      ? (() => {
          const rel = path.relative(path.dirname(configPath), target.pluginDir).replace(/\\/g, '/');
          return rel.startsWith('./') || rel.startsWith('../') ? rel : `./${rel}`;
        })()
      : target.packageRef;
  const pkgRef =
    typeof prev === 'string'
      ? prev
      : Array.isArray(prev) && typeof prev[0] === 'string'
        ? prev[0]
        : prev && typeof prev === 'object' && typeof prev.package === 'string'
          ? prev.package
          : fallbackPkgRef;

  list[idx] = Array.isArray(prev)
    ? [pkgRef, { ...prevOpts, enabled }]
    : {
        package: pkgRef,
        options: { ...prevOpts, enabled },
      };
  config[pluginsKey] = list;

  if (!opts.dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }

  return {
    mode: target.mode,
    configPath,
    packageRef: pkgRef,
    enabled,
    dryRun: Boolean(opts.dryRun),
  };
}

export function uninstallPlugin(rawOptions = {}) {
  const opts = {
    mode: 'global',
    writeConfig: true,
    dryRun: false,
    ...rawOptions,
  };
  const target = resolveTarget(opts);
  const removedDir = fs.existsSync(target.pluginDir);

  if (!opts.dryRun && removedDir) {
    fs.rmSync(target.pluginDir, { recursive: true, force: true });
  }

  let configPath = null;
  let removedFromConfig = false;
  if (opts.writeConfig) {
    configPath = findConfigFile(target.baseDir, target.mode);
    if (fs.existsSync(configPath)) {
      const config = parseJsonc(fs.readFileSync(configPath, 'utf8'));
      for (const key of ['plugins', 'plugin']) {
        if (Array.isArray(config[key])) {
          const filtered = config[key].filter((item) => !isSunsetPluginEntry(item));
          if (filtered.length !== config[key].length) {
            removedFromConfig = true;
            config[key] = filtered;
          }
        }
      }
      if (removedFromConfig && !opts.dryRun) {
        fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      }
    }
  }

  return {
    mode: target.mode,
    pluginDir: target.pluginDir,
    removedDir,
    configPath,
    removedFromConfig,
    dryRun: Boolean(opts.dryRun),
  };
}

function printHelp() {
  console.log(`Sunset OpenCode V2 插件安装器

用法：
  sunset-opencode-plugin [--global | --project <dir>] [选项]

安装位置：
  --global, -g              安装到 OpenCode 全局目录（默认：~/.config/opencode）
  --project, -p <dir>       安装到指定工程的 <dir>/.opencode 目录
  --config-dir <dir>        自定义全局 OpenCode 配置目录（覆盖 ~/.config/opencode）

插件选项：
  --role <name>             写入默认角色（如 DEV / ARCH / TEST）
  --url <sunsetUrl>         写入 Sunset MCP 地址（默认 http://127.0.0.1:3927/mcp）
  --token <authToken>       写入 Sunset MCP Bearer Token
  --pulse-interval <n>      设置写入脉冲步数阈值（0 表示关闭）
  --no-auto-checkpoint      关闭压缩自动镜像 checkpoint
  --no-cold-start           关闭首轮冷启动提示
  --auto-memory             开启后台被动提炼长期记忆（默认关闭，与 agy 一致）
  --no-auto-memory          显式关闭后台被动提炼长期记忆
  --auto-consolidate        开启脏写达阈值时后台自动整理记忆（默认开启）
  --no-auto-consolidate     关闭后台自动整理记忆

其它参数：
  --enable                  启用插件（写入 options.enabled = true，免删文件）
  --disable                 停用插件（写入 options.enabled = false，免删文件）
  --no-config               仅复制插件文件，不修改 opencode.jsonc
  --uninstall               卸载插件并从 opencode.jsonc 移除配置项
  --dry-run                 仅打印将要执行的操作，不写入文件
  --help, -h                显示帮助`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.toggleAction) {
    const res = setPluginEnabled(args);
    const prefix = res.dryRun ? '[dry-run] ' : '';
    console.log(
      `${prefix}已${res.enabled ? '启用' : '停用'}插件：${res.configPath}（enabled: ${res.enabled}）`
    );
    console.log('下一步：执行 opencode reload 使配置生效。');
    return;
  }

  if (args.uninstall) {
    const res = uninstallPlugin(args);
    const prefix = res.dryRun ? '[dry-run] ' : '';
    console.log(`${prefix}插件目录：${res.pluginDir}（${res.removedDir ? '已清理' : '不存在'}）`);
    if (res.configPath) {
      console.log(
        `${prefix}配置文件：${res.configPath}（${res.removedFromConfig ? '已移除配置项' : '未包含插件配置'}）`
      );
    }
    return;
  }

  const res = await installPlugin(args);
  const prefix = res.dryRun ? '[dry-run] ' : '';
  console.log(`${prefix}已安装 Sunset OpenCode 插件（${res.artifactKind === 'dist' ? '已编译单文件' : '源码回退'}）：`);
  console.log(`  插件目录：${res.pluginDir}`);
  if (res.configUpdated && res.configPath) {
    console.log(`  配置已更新：${res.configPath}（"package": "${res.packageRef}"）`);
  }
  console.log('下一步：执行 opencode reload 并用 opencode plugin list 确认加载。');
}

let resolvedEntryHref = '';
if (process.argv[1]) {
  try {
    resolvedEntryHref = pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    resolvedEntryHref = pathToFileURL(path.resolve(process.argv[1])).href;
  }
}
const isMain = Boolean(resolvedEntryHref && resolvedEntryHref === import.meta.url);

if (isMain) {
  main().catch((error) => {
    console.error(`安装失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
