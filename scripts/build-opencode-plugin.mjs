import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function buildOpencodePlugin(options = {}) {
  const repoRoot = path.resolve(__dirname, '..');
  const pluginRoot = options.pluginRoot
    ? path.resolve(options.pluginRoot)
    : path.join(repoRoot, 'integrations', 'opencode');
  const entry = path.join(pluginRoot, 'src', 'index.ts');
  const outFile = path.join(pluginRoot, 'dist', 'index.mjs');

  if (!fs.existsSync(entry)) {
    throw new Error(`未找到 OpenCode 插件入口：${entry}`);
  }

  const esbuild = require('esbuild');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  await esbuild.build({
    entryPoints: [entry],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    external: ['@opencode/plugin'],
    minify: false,
    sourcemap: false,
  });

  return { entry, outFile };
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  buildOpencodePlugin()
    .then(({ entry, outFile }) => {
      const repoRoot = path.resolve(__dirname, '..');
      console.log(
        `built ${path.relative(repoRoot, entry)} -> ${path.relative(repoRoot, outFile)}`
      );
    })
    .catch((error) => {
      console.error(error?.message || error);
      process.exitCode = 1;
    });
}
