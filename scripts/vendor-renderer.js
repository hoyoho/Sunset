'use strict';

const fs = require('node:fs');
const path = require('node:path');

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

copyFile(
  path.join(root, 'node_modules', 'marked', 'lib', 'marked.umd.js'),
  path.join(rendererVendor, 'marked.umd.js')
);
copyFile(
  path.join(root, 'node_modules', 'dompurify', 'dist', 'purify.min.js'),
  path.join(rendererVendor, 'purify.min.js')
);
copyFile(
  path.join(root, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js'),
  path.join(rendererVendor, 'mermaid', 'mermaid.min.js')
);
copyFile(
  path.join(root, 'node_modules', 'mathjax', 'es5', 'tex-svg.js'),
  path.join(rendererVendor, 'mathjax', 'tex-svg.js')
);

// 清理旧版分目录布局，避免与 index.html 的同目录引用重复
for (const legacy of ['marked', 'dompurify']) {
  fs.rmSync(path.join(rendererVendor, legacy), { recursive: true, force: true });
}

const fontSource = path.join(root, 'node_modules', 'mathjax', 'es5', 'output', 'chtml', 'fonts', 'woff-v2');
if (fs.existsSync(fontSource)) {
  copyDirectory(fontSource, path.join(rendererVendor, 'mathjax', 'fonts', 'woff-v2'));
} else {
  console.warn('mathjax 字体目录不存在，跳过字体复制');
}

console.log('renderer vendor 资源准备完成');
