'use strict';

const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const rendererVendor = path.join(root, 'src', 'renderer', 'vendor');

function copyFile(from, to) {
  if (!fs.existsSync(from)) {
    throw new Error(`缺少依赖文件：${path.relative(root, from)}`);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  console.log(`copied ${path.relative(root, from)} -> ${path.relative(root, to)}`);
}

function copyDirectory(from, to) {
  if (!fs.existsSync(from)) {
    throw new Error(`缺少依赖目录：${path.relative(root, from)}`);
  }
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  console.log(`copied ${path.relative(root, from)} -> ${path.relative(root, to)}`);
}

const MERMAID_WRAP_EXACT_RE =
  /(\.getBoundingClientRect\(\)\);return )([A-Za-z_$][\w$]*)\.width===([A-Za-z_$][\w$]*)(\?\([A-Za-z_$][\w$]*\.style\("display","table"\),[A-Za-z_$][\w$]*\.style\("white-space","break-spaces"\))/;

function copyAndPatchMermaid(from, to) {
  if (!fs.existsSync(from)) {
    throw new Error(`缺少依赖文件：${path.relative(root, from)}`);
  }
  const source = fs.readFileSync(from, 'utf8');
  if (!MERMAID_WRAP_EXACT_RE.test(source)) {
    throw new Error(`Mermaid 自动换行浮点判断模式未匹配：${path.relative(root, from)}`);
  }
  const patched = source.replace(MERMAID_WRAP_EXACT_RE, '$1$2.width>=$3-0.5$4');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, patched, 'utf8');
  console.log(`patched ${path.relative(root, from)} -> ${path.relative(root, to)}`);
}

copyFile(
  path.join(root, 'node_modules', 'marked', 'lib', 'marked.umd.js'),
  path.join(rendererVendor, 'marked.umd.js')
);
copyFile(
  path.join(root, 'node_modules', 'dompurify', 'dist', 'purify.min.js'),
  path.join(rendererVendor, 'purify.min.js')
);
copyAndPatchMermaid(
  path.join(root, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js'),
  path.join(rendererVendor, 'mermaid', 'mermaid.min.js')
);
// 清理旧版分目录布局与 MathJax 遗留资源，避免打包多余文件
for (const legacy of ['marked', 'dompurify', 'mathjax']) {
  fs.rmSync(path.join(rendererVendor, legacy), { recursive: true, force: true });
}

// 复制 KaTeX 离线样式与 .woff2 字体（Electron Chromium 128 优先加载 .woff2，供预览与 WYSIWYG 共用）
copyFile(
  path.join(root, 'node_modules', 'katex', 'dist', 'katex.min.css'),
  path.join(rendererVendor, 'katex', 'katex.min.css')
);
const katexFontsSrc = path.join(root, 'node_modules', 'katex', 'dist', 'fonts');
const katexFontsOut = path.join(rendererVendor, 'katex', 'fonts');
if (!fs.existsSync(katexFontsSrc)) {
  throw new Error(`缺少依赖目录：${path.relative(root, katexFontsSrc)}`);
}
fs.rmSync(katexFontsOut, { recursive: true, force: true });
fs.mkdirSync(katexFontsOut, { recursive: true });
let woff2Count = 0;
for (const entry of fs.readdirSync(katexFontsSrc)) {
  if (!entry.endsWith('.woff2')) continue;
  fs.copyFileSync(path.join(katexFontsSrc, entry), path.join(katexFontsOut, entry));
  woff2Count += 1;
}
console.log(`copied ${woff2Count} woff2 font files -> ${path.relative(root, katexFontsOut)}`);

// 打包 ProseMirror + CodeMirror 6 编辑器内核到 vendor/sunset-editor.bundle.js
const editorEntry = path.join(root, 'src', 'editor-bundle', 'index.js');
const editorOut = path.join(rendererVendor, 'sunset-editor.bundle.js');
esbuild.buildSync({
  entryPoints: [editorEntry],
  outfile: editorOut,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome128',
  minify: true,
  sourcemap: false,
});
console.log(`bundled ${path.relative(root, editorEntry)} -> ${path.relative(root, editorOut)}`);

console.log('renderer vendor 资源准备完成');
