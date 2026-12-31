import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

import { EditorState } from 'prosemirror-state';
import { Marked } from 'marked';
import { createMarkedCjkTokenizer } from '../src/editor-bundle/cjk-emphasis.js';
import { createInputRulesPlugin } from '../src/editor-bundle/input-rules.js';
import {
  parseMarkdownToDoc,
  serializeDocToMarkdown,
} from '../src/editor-bundle/markdown.js';

const require = createRequire(import.meta.url);
const structuredEntries = require('../src/main/structured-entries.js');

function collectNodeTypes(doc) {
  const types = new Set();
  doc.descendants((node) => {
    types.add(node.type.name);
  });
  return types;
}

function collectTextNodes(doc) {
  const texts = [];
  doc.descendants((node) => {
    if (node.isText && node.text) texts.push(node.text);
  });
  return texts;
}

test('WYSIWYG 表格单元格 <br> 双向解析与序列化保持一致性', () => {
  const md = [
    '| 字段 | 内容 |',
    '| --- | --- |',
    '| 步骤 | 1. 输入<br>2. 点击<br/>3. 保存 |',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  const types = collectNodeTypes(doc);
  assert.ok(types.has('table'), '应解析出 table 节点');
  assert.ok(types.has('hard_break'), '表格内 <br> 应解析为 hard_break 节点');

  const texts = collectTextNodes(doc);
  assert.equal(
    texts.some((t) => /<br/i.test(t)),
    false,
    '不应把 <br> 当作字面纯文本节点'
  );

  const out = serializeDocToMarkdown(doc);
  assert.match(out, /1\. 输入<br>2\. 点击<br>3\. 保存/);

  const reparsed = parseMarkdownToDoc(out);
  assert.equal(doc.eq(reparsed), true, '二次解析的 ProseMirror 文档应完全等价');
});

test('WYSIWYG 表格单元格嵌套格式、管道符转义与行内公式往返不损坏', () => {
  const md = [
    '| 用例 | 期望 |',
    '| --- | --- |',
    '| **bold `code` bold** 与 ~~删除~~ | a \\| b 且 [链接](https://example.com) 与 $x^2$ |',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  const out = serializeDocToMarkdown(doc);

  assert.equal(out.includes('****'), false, '不应输出破损的 **** 标记');
  assert.ok(out.includes('a \\| b'), '管道符应保持转义');
  assert.ok(out.includes('~~删除~~'), '删除线应保留');
  assert.ok(out.includes('[链接](https://example.com)'), '链接应保留');
  assert.ok(out.includes('$x^2$'), '行内公式应保留');

  const reparsed = parseMarkdownToDoc(out);
  assert.equal(doc.eq(reparsed), true, '表格单元格复杂行内格式往返应完全等价');
});

test('WYSIWYG 常见 Markdown 块级与行内语法往返等价', () => {
  const md = [
    '# 一级标题',
    '',
    '## 二级标题',
    '',
    '> 引用内容',
    '',
    '- 无序项 1',
    '- 无序项 2',
    '',
    '1. 有序项 A',
    '2. 有序项 B',
    '',
    '- [x] 已完成任务',
    '- [ ] 待办任务',
    '',
    '```js',
    'const answer = 42;',
    '```',
    '',
    '行内公式 $a + b = c$ 与 **加粗** *斜体* ~~删除~~。',
    '',
    '$$',
    'E = mc^2',
    '$$',
    '',
    '---',
  ].join('\n');

  const doc1 = parseMarkdownToDoc(md);
  const types = collectNodeTypes(doc1);
  for (const expected of [
    'heading',
    'blockquote',
    'bullet_list',
    'ordered_list',
    'task_list',
    'task_item',
    'code_block',
    'math_inline',
    'math_block',
    'horizontal_rule',
  ]) {
    assert.ok(types.has(expected), `应包含 ${expected} 节点`);
  }

  const out = serializeDocToMarkdown(doc1);
  const doc2 = parseMarkdownToDoc(out);
  assert.equal(doc1.eq(doc2), true, '常见 Markdown 语法往返应产生等价文档');
});

test('breaks 选项控制单行软换行解析与序列化', () => {
  const md = '第一行\n第二行';

  const docNoBreaks = parseMarkdownToDoc(md, { breaks: false });
  assert.equal(collectNodeTypes(docNoBreaks).has('hard_break'), false);

  const docWithBreaks = parseMarkdownToDoc(md, { breaks: true });
  assert.equal(collectNodeTypes(docWithBreaks).has('hard_break'), true);

  const outWithBreaks = serializeDocToMarkdown(docWithBreaks, { breaks: true });
  assert.equal(outWithBreaks, '第一行\n第二行');
  assert.equal(
    docWithBreaks.eq(parseMarkdownToDoc(outWithBreaks, { breaks: true })),
    true
  );

  const outHardSlash = serializeDocToMarkdown(docWithBreaks, { breaks: false });
  assert.equal(outHardSlash, '第一行\\\n第二行');
});

test('结构化文档条目经 WYSIWYG 往返后仍与 structured-entries 解析一致', () => {
  const md = [
    '## 登录鉴权异常',
    '',
    '| 字段 | 内容 |',
    '| --- | --- |',
    '| ID | ISSUE-001 |',
    '| 现象 | 1. 打开页面<br>2. 点击登录 |',
    '',
    '附加排查说明：见 `auth.js`。',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  const roundTripped = serializeDocToMarkdown(doc);

  const origEntries = structuredEntries.parseEntries(md);
  const nextEntries = structuredEntries.parseEntries(roundTripped);

  assert.equal(nextEntries.length, origEntries.length);
  assert.equal(nextEntries[0].title, origEntries[0].title);
  assert.deepEqual(nextEntries[0].fieldMap, origEntries[0].fieldMap);
  assert.deepEqual(nextEntries[0].fields, origEntries[0].fields);
  assert.deepEqual(nextEntries[0].extraLines, origEntries[0].extraLines);
});

test('WYSIWYG 混排任务列表与含行内格式图片 alt 往返不丢数据', () => {
  const mixed = [
    '- [x] 已完成任务',
    '- 普通列表项',
    '- [ ] 待办任务',
  ].join('\n');
  const mixedDoc = parseMarkdownToDoc(mixed);
  const mixedOut = serializeDocToMarkdown(mixedDoc);
  assert.equal(mixedOut.includes('\\[x\\]'), false, '任务复选框不应被转义为字面文本');
  assert.match(mixedOut, /- \[x\] 已完成任务/);
  assert.match(mixedOut, /- 普通列表项/);
  assert.match(mixedOut, /- \[ \] 待办任务/);

  const imgMd = '![前缀 `code` 后缀](pic.png)';
  const imgDoc = parseMarkdownToDoc(imgMd);
  const imgOut = serializeDocToMarkdown(imgDoc);
  assert.ok(imgOut.includes('前缀 code 后缀'), `图片 alt 不应被截断: ${imgOut}`);
});

test('CJK-friendly 强调边界：中文标点紧邻汉字时预览（marked）与 WYSIWYG（markdown-it）均正常加粗且不误伤下划线', () => {
  const sample =
    '在 HiSparse 架构中，**主稀疏 KV（DSA / QSA）**与 **Indexer KV（`KVCacheGroupRole.HISPARSE_INDEXER`）**分别由两条路径管理：';
  const nestedPunct = '在**“重点”**后面补充 snake_case_ident 说明。';

  // 1. WYSIWYG (markdown-it + ProseMirror)
  const doc1 = parseMarkdownToDoc(sample);
  const strongTexts = [];
  doc1.descendants((node) => {
    if (node.isText && node.marks.some((m) => m.type.name === 'strong')) {
      strongTexts.push(node.text);
    }
  });
  const joinedStrong = strongTexts.join('|');
  assert.ok(joinedStrong.includes('主稀疏 KV（DSA / QSA）'), `WYSIWYG 未正确加粗第一段: ${joinedStrong}`);
  assert.ok(joinedStrong.includes('Indexer KV（'), `WYSIWYG 未正确加粗第二段: ${joinedStrong}`);
  assert.ok(joinedStrong.includes('KVCacheGroupRole.HISPARSE_INDEXER'), `WYSIWYG 内联代码加粗丢失: ${joinedStrong}`);

  const doc2 = parseMarkdownToDoc(nestedPunct);
  const strong2 = [];
  let emCount = 0;
  doc2.descendants((node) => {
    if (node.isText) {
      if (node.marks.some((m) => m.type.name === 'strong')) strong2.push(node.text);
      if (node.marks.some((m) => m.type.name === 'em')) emCount += 1;
    }
  });
  assert.equal(strong2.join(''), '“重点”');
  assert.equal(emCount, 0, '英文 snake_case_ident 下划线不应被误转为斜体');

  // 2. Preview (marked + createMarkedCjkTokenizer)
  const markedInst = new Marked({ gfm: true, breaks: false });
  markedInst.use({ tokenizer: createMarkedCjkTokenizer() });
  const html1 = markedInst.parse(sample);
  assert.match(html1, /<strong>主稀疏 KV（DSA \/ QSA）<\/strong>与/);
  assert.match(
    html1,
    /<strong>Indexer KV（<code>KVCacheGroupRole\.HISPARSE_INDEXER<\/code>）<\/strong>分别/
  );
  assert.equal(html1.includes('**'), false, `预览输出中不应残留字面 **: ${html1}`);

  const html2 = markedInst.parse(nestedPunct);
  assert.match(html2, /在<strong>“重点”<\/strong>后面/);
  assert.ok(html2.includes('snake_case_ident'));
});

test('Mermaid SVG 净化保留 foreignObject HTML 标签且 CSS 隔离防止文字纵向截断', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const markdownViewSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'markdown-view.js'),
    'utf8'
  );
  const nodeViewsSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'editor-bundle', 'node-views.js'),
    'utf8'
  );
  const stylesSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'styles.css'),
    'utf8'
  );

  for (const [name, src] of [
    ['markdown-view.js', markdownViewSrc],
    ['node-views.js', nodeViewsSrc],
  ]) {
    assert.equal(
      /flowchart:\s*\{[^}]*htmlLabels:\s*false/.test(src),
      false,
      `${name} 不应继续使用已废弃的 flowchart.htmlLabels: false`
    );
    assert.match(
      src,
      /USE_PROFILES:\s*\{[^}]*html:\s*true[^}]*svg:\s*true[^}]*svgFilters:\s*true/,
      `${name} DOMPurify 净化 Mermaid SVG 时必须启用 html: true profile`
    );
    assert.match(
      src,
      /HTML_INTEGRATION_POINTS:\s*\{\s*foreignobject:\s*true\s*\}/,
      `${name} DOMPurify 净化必须声明 foreignobject HTML integration point`
    );
  }

  assert.match(
    stylesSrc,
    /\.mermaid-block,\s*\.pm-mermaid-preview(?:,\s*\.media-viewer-svg-card)?\s*\{[^}]*line-height:\s*normal;/
  );
  assert.match(
    stylesSrc,
    /\.mermaid-block svg foreignObject,\s*\.pm-mermaid-preview svg foreignObject(?:,\s*\.media-viewer-svg-card svg foreignObject)?\s*\{[^}]*overflow:\s*visible;/
  );
  assert.match(
    stylesSrc,
    /\.mermaid-block svg p,\s*\.pm-mermaid-preview svg p(?:,\s*\.media-viewer-svg-card svg p)?\s*\{[^}]*margin:\s*0;/
  );

  const mermaidVendorSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'vendor', 'mermaid', 'mermaid.min.js'),
    'utf8'
  );
  assert.match(
    mermaidVendorSrc,
    /\.getBoundingClientRect\(\)\);return [A-Za-z_$][\w$]*\.width>=[A-Za-z_$][\w$]*-0\.5\?\([A-Za-z_$][\w$]*\.style\("display","table"\),[A-Za-z_$][\w$]*\.style\("white-space","break-spaces"\)/,
    'mermaid.min.js 应使用浮点容差阈值 (>= width - 0.5) 触发 break-spaces 自动换行，避免非整数缩放/DPI 下文字溢出重叠'
  );
  assert.equal(
    /\.getBoundingClientRect\(\)\);return [A-Za-z_$][\w$]*\.width===[A-Za-z_$][\w$]*\?\([A-Za-z_$][\w$]*\.style\("display","table"\),[A-Za-z_$][\w$]*\.style\("white-space","break-spaces"\)/.test(
      mermaidVendorSrc
    ),
    false,
    'mermaid.min.js 不应保留严格浮点相等 .width=== 检查'
  );
  assert.match(markdownViewSrc, /FORBID_TAGS/);
  assert.match(nodeViewsSrc, /FORBID_TAGS/);
  assert.doesNotMatch(markdownViewSrc, /if\s*\(!window\.DOMPurify\)\s*return\s+svg/);
  assert.doesNotMatch(nodeViewsSrc, /window\.DOMPurify[\s\S]*?:\s*svg\s*;/);

  const mvSandbox = {
    window: {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  vm.runInNewContext(markdownViewSrc, mvSandbox);
  assert.equal(
    mvSandbox.window.SunsetMarkdownView.sanitizeMermaidSvg('<svg><script>alert(1)</script></svg>'),
    '',
    'DOMPurify 缺失时 sanitizeMermaidSvg 必须 Fail-Closed 返回空串'
  );
});

test('Mermaid 与普通图片支持右键菜单放大查看，并正确接入查看器模态与样式隔离', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const indexHtml = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'index.html'),
    'utf8'
  );
  const docInteractionsSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'doc-interactions.js'),
    'utf8'
  );
  const shellChromeSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'shell-chrome.js'),
    'utf8'
  );
  const mediaViewerSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'media-viewer.js'),
    'utf8'
  );
  const stylesSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'styles.css'),
    'utf8'
  );

  assert.match(indexHtml, /id="media-viewer-modal"/);
  assert.match(indexHtml, /<script src="media-viewer\.js"><\/script>/);
  assert.match(mediaViewerSrc, /window\.SunsetMediaViewer\s*=\s*\{/);
  assert.match(mediaViewerSrc, /openSvg/);
  assert.match(mediaViewerSrc, /openImage/);

  assert.match(
    docInteractionsSrc,
    /\.closest\('\.mermaid-block svg, \.pm-mermaid-preview svg'\)/
  );
  assert.match(docInteractionsSrc, /targetEl\?\.closest\('img'\)/);
  assert.match(docInteractionsSrc, /label:\s*'放大查看'/);
  assert.match(shellChromeSrc, /SunsetMediaViewer\?\.getElement\(\)/);
  assert.match(shellChromeSrc, /if \(window\.SunsetMediaViewer\?\.isOpen\(\)\) return;/);

  assert.match(
    stylesSrc,
    /\.mermaid-block,\s*\.pm-mermaid-preview,\s*\.media-viewer-svg-card\s*\{[^}]*line-height:\s*normal;/
  );
  assert.match(
    stylesSrc,
    /\.media-viewer-svg-card svg foreignObject\s*\{[^}]*overflow:\s*visible;/
  );
  assert.match(
    stylesSrc,
    /\.media-viewer-svg-card svg p\s*\{[^}]*margin:\s*0;/
  );
  assert.match(mediaViewerSrc, /rewriteClonedSvgIds/);
});

test('CJK 强调高阶边界（*** / 内置* / 嵌套 / emoji / ~~）与带空格图片往返保持一致', () => {
  const markedInst = new Marked({ gfm: true, breaks: false });
  markedInst.use({ tokenizer: createMarkedCjkTokenizer() });

  const checks = [
    ['在***“重点”***后面', /在<em><strong>“重点”<\/strong><\/em>后面/],
    ['中文**（2*3=6）**中文', /中文<strong>（2\*3=6）<\/strong>中文/],
    ['中文**（a*b*c）**中文', /中文<strong>（a<em>b<\/em>c）<\/strong>中文/],
    ['中文*（测试 **加粗**）*中文', /中文<em>（测试 <strong>加粗<\/strong>）<\/em>中文/],
    ['中文**（A **B** C）**中文', /中文<strong>（A <strong>B<\/strong> C）<\/strong>中文/],
    ['**未闭合 与 **（重点）**中文', /^\*\*未闭合 与 <strong>（重点）<\/strong>中文/],
    ['中文**测试😀**中文', /中文<strong>测试😀<\/strong>中文/],
    ['😀**（测试）**中文', /😀<strong>（测试）<\/strong>中文/],
    ['中文~~（删除）~~中文', /中文<del>（删除）<\/del>中文/],
    ['中文**（测试 \\** 结束）**中文', /中文<strong>（测试 \*\* 结束）<\/strong>中文/],
    ['中文*（重点）**', /^中文\*（重点）\*\*$/],
  ];

  for (const [input, pattern] of checks) {
    const html = markedInst.parseInline(input);
    assert.match(html, pattern, `预览 CJK 边界解析异常 (${input}): ${html}`);
  }

  // WYSIWYG 侧验证 emoji 代理对、删除线与含空格括号图片往返
  const emojiDoc = parseMarkdownToDoc('中文**测试😀**中文 与 中文~~（删除）~~中文');
  const emojiOut = serializeDocToMarkdown(emojiDoc);
  assert.match(emojiOut, /\*\*测试😀\*\*/);
  assert.match(emojiOut, /~~（删除）~~/);

  const imgDoc = parseMarkdownToDoc('![my screenshot](<./my screenshot (v2).png>)');
  const imgOut = serializeDocToMarkdown(imgDoc);
  const reHtml = markedInst.parseInline(imgOut);
  assert.match(reHtml, /<img[^>]+alt="my screenshot"/);

  // 运行时验证 markdown-view.js POSIX 路径、#fragment、#文件名 与全角空格解码
  const rootDir = path.resolve(import.meta.dirname, '..');
  const mvSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'markdown-view.js'),
    'utf8'
  );
  const sandbox = { window: {}, localStorage: { getItem: () => null, setItem: () => {} } };
  vm.runInNewContext(mvSrc, sandbox);
  const { resolveDocumentAssetDiskPath, resolveDocumentAssetUrl } =
    sandbox.window.SunsetMarkdownView;

  assert.equal(
    resolveDocumentAssetDiskPath(
      '/Users/me/proj',
      '/Users/me/proj/04/doc/_v0.1/doc_v0.1.md',
      './img (1).png'
    ),
    '/Users/me/proj/04/doc/_v0.1/img (1).png'
  );
  assert.equal(
    resolveDocumentAssetUrl(
      '/Users/me/proj',
      '/Users/me/proj/04/doc/_v0.1/doc_v0.1.md',
      './img (1).png'
    ),
    'file:///Users/me/proj/04/doc/_v0.1/img%20(1).png'
  );
  assert.equal(
    resolveDocumentAssetDiskPath(
      '/Users/me/proj',
      '/Users/me/proj/04/doc/_v0.1/doc_v0.1.md',
      './guide.pdf#section-1.2'
    ),
    '/Users/me/proj/04/doc/_v0.1/guide.pdf'
  );
  assert.equal(
    resolveDocumentAssetDiskPath(
      '/Users/me/proj',
      '/Users/me/proj/04/doc/_v0.1/doc_v0.1.md',
      './diagram#1.png'
    ),
    '/Users/me/proj/04/doc/_v0.1/diagram#1.png'
  );
  assert.equal(
    resolveDocumentAssetDiskPath(
      'D:/Work/Proj',
      'D:/Work/Proj/04/doc/_v0.1/doc_v0.1.md',
      './测试%E3%80%80图.png'
    ),
    'D:/Work/Proj/04/doc/_v0.1/测试\u3000图.png'
  );
});

test('桌面渲染器将 .jsonl 与 session-archive 锁定为只读等宽源码视图', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const rendererSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'renderer.js'),
    'utf8'
  );
  const editorCtrlSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'editor-controller.js'),
    'utf8'
  );
  const stylesSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'styles.css'),
    'utf8'
  );

  assert.match(rendererSrc, /function isRawLogDocument\(\)/);
  assert.match(rendererSrc, /\\\.jsonl\$\/i\.test\(currentSnapshot\.filePath/);
  assert.match(rendererSrc, /currentCapabilities\?\.typeId === 'session-archive'/);
  assert.match(rendererSrc, /if \(!currentSnapshot \|\| isRawLogDocument\(\)\) return false;/);
  assert.match(rendererSrc, /const rawLog = isRawLogDocument\(\);\s*if \(showSource \|\| rawLog\)/);
  assert.match(rendererSrc, /markdownEl\.classList\.add\('is-source-view'\)/);
  assert.match(rendererSrc, /markdownEl\.classList\.add\('is-raw-log'\)/);
  assert.match(rendererSrc, /if \(currentSnapshot && source && !isRawLogDocument\(\)\)/);
  assert.match(
    rendererSrc,
    /window\.SunsetMarkdownView\.init\(\{[\s\S]*?isShowingSource:\s*\(\)\s*=>\s*showSource\s*\|\|\s*isRawLogDocument\(\)/
  );
  assert.match(editorCtrlSrc, /const rawLog = Boolean\(deps\.isRawLogDocument\?\.\(\)\);/);
  assert.match(editorCtrlSrc, /deps\.sourceToggleEl\.hidden = true;/);
  assert.match(editorCtrlSrc, /!rawLog\s*&&\s*showToolbar/);
  assert.match(
    editorCtrlSrc,
    /deps\.markdownEl\.classList\.remove\('has-message',\s*'is-source-view',\s*'is-raw-log'\)/
  );

  assert.match(
    stylesSrc,
    /\.markdown\.is-source-view:not\(\.wrap-code\)\s*\{[^}]*overflow-x:\s*auto;/
  );
  assert.doesNotMatch(
    stylesSrc,
    /\.markdown\.is-source-view:not\(\.wrap-code\)\s*\{[^}]*max-width:\s*none;/
  );
  assert.match(
    stylesSrc,
    /\.markdown\.is-source-view:not\(\.wrap-code\)\[data-content-width='full'\]\s*\{[^}]*max-width:\s*none;[^}]*width:\s*max-content;/
  );
  assert.match(
    stylesSrc,
    /\.markdown\.is-source-view:not\(\.wrap-code\)\s+\.md-block\s*\{[^}]*min-width:\s*max-content;/
  );
  assert.doesNotMatch(
    stylesSrc,
    /\.markdown\.is-raw-log[^{]*\{[^}]*max-width:\s*none;/
  );
  assert.match(
    stylesSrc,
    /\.md-block-body\.source-line\s*\{[^}]*white-space:\s*pre;/
  );
  assert.match(
    stylesSrc,
    /\.markdown\.wrap-code\s+\.md-block-body\.source-line\s*\{[^}]*white-space:\s*pre-wrap;/
  );
});

test('面板宽度设置支持 4 档预设持久化、非法值回退与菜单/样式联动', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const mvSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'markdown-view.js'),
    'utf8'
  );
  const htmlSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'index.html'),
    'utf8'
  );
  const shellChromeSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'shell-chrome.js'),
    'utf8'
  );
  const stylesSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'styles.css'),
    'utf8'
  );

  const storage = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      toggle(name, force) {
        if (force === undefined) {
          if (set.has(name)) set.delete(name);
          else set.add(name);
          return set.has(name);
        }
        if (force) set.add(name);
        else set.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return set.has(name);
      },
    };
  };

  const widthOptions = ['standard', 'wide', 'extra-wide', 'full'].map((w) => ({
    dataset: { width: w },
    classList: makeClassList(),
  }));
  const styleProps = new Map();
  const markdownEl = {
    classList: makeClassList(),
    dataset: {},
    style: {
      setProperty(k, v) {
        styleProps.set(k, v);
      },
    },
  };
  const menubarEl = {
    querySelectorAll(selector) {
      if (selector === '.width-option') return widthOptions;
      return [];
    },
  };

  const sandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
  };
  vm.runInNewContext(mvSrc, sandbox);
  const mv = sandbox.window.SunsetMarkdownView;
  mv.init({
    menubarEl,
    markdownEl,
    docScrollEl: { scrollTop: 0 },
    isShowingSource: () => false,
    isEditing: () => false,
    renderMarkdown: () => {},
  });

  assert.equal(mv.getSettings().contentWidth, 'standard');
  assert.equal(styleProps.get('--doc-max-width'), '860px');
  assert.equal(widthOptions[0].classList.contains('checked'), true);

  for (const [key, expectedCss, idx] of [
    ['wide', '1120px', 1],
    ['extra-wide', '1440px', 2],
    ['full', 'none', 3],
  ]) {
    mv.setContentWidth(key);
    assert.equal(mv.getSettings().contentWidth, key);
    assert.equal(styleProps.get('--doc-max-width'), expectedCss);
    assert.equal(markdownEl.dataset.contentWidth, key);
    assert.equal(
      JSON.parse(storage.get('sunset-render-settings')).contentWidth,
      key
    );
    widthOptions.forEach((opt, i) => {
      assert.equal(opt.classList.contains('checked'), i === idx);
    });
  }

  mv.setContentWidth('__proto__');
  assert.equal(mv.getSettings().contentWidth, 'standard');
  assert.equal(styleProps.get('--doc-max-width'), '860px');
  mv.setContentWidth('invalid');
  assert.equal(mv.getSettings().contentWidth, 'standard');

  assert.match(
    htmlSrc,
    /data-submenu="editor"[\s\S]*?data-submenu="content-width"[\s\S]*?data-width="standard"/
  );
  assert.doesNotMatch(
    htmlSrc,
    /data-submenu="content-width"[\s\S]*?class="menu-shortcut"/
  );
  assert.match(stylesSrc, /\.submenu-parent:hover\s*>\s*\.submenu/);
  for (const w of ['standard', 'wide', 'extra-wide', 'full']) {
    assert.match(htmlSrc, new RegExp(`data-width="${w}"`));
  }
  assert.match(
    shellChromeSrc,
    /else if \(item\.dataset\.width\)\s*\{\s*window\.SunsetMarkdownView\?\.setContentWidth\(item\.dataset\.width\);/
  );
  assert.match(stylesSrc, /\.width-option\.checked::before/);
  assert.match(
    stylesSrc,
    /\.markdown\s*\{[^}]*max-width:\s*var\(--doc-max-width,\s*860px\);/
  );
  assert.match(
    stylesSrc,
    /\.markdown\.is-wysiwyg\s*\{[^}]*max-width:\s*var\(--doc-max-width,\s*860px\);/
  );
});

test('request-guard 并发请求令牌正确失效旧请求并支持显式 invalidate', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const guardSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'renderer', 'request-guard.js'),
    'utf8'
  );
  const sandbox = { window: {} };
  vm.runInNewContext(guardSrc, sandbox);
  const guard = sandbox.window.SunsetRequestGuard.create();

  assert.equal(guard.current(), 0);
  const isFirst = guard.next();
  assert.equal(isFirst(), true);
  assert.equal(guard.current(), 1);

  const isSecond = guard.next();
  assert.equal(isFirst(), false);
  assert.equal(isSecond(), true);
  assert.equal(guard.current(), 2);

  guard.invalidate();
  assert.equal(isSecond(), false);
  assert.equal(guard.current(), 3);
});

test('WYSIWYG 混排列表内嵌套任务列表与标题内换行往返不损坏', () => {
  const nestedMixed = [
    '- 普通项',
    '  - [x] 子任务完成',
    '  - [ ] 子任务待办',
    '- [x] 顶层任务',
    '',
  ].join('\n');
  const doc = parseMarkdownToDoc(nestedMixed);
  const out = serializeDocToMarkdown(doc);
  assert.doesNotMatch(out, /\\\[/);
  assert.match(out, /\[x\] 子任务完成/);
  assert.match(out, /\[ \] 子任务待办/);

  const headingBr = '## 第一行<br>第二行\n';
  const headingDoc = parseMarkdownToDoc(headingBr);
  const headingOut = serializeDocToMarkdown(headingDoc);
  assert.equal(headingOut.trim(), '## 第一行<br>第二行');

  // P1 #14: - > [x] quoted 不得被误转为任务项；0. 起始有序列表保留 order=0
  const quotedList = '- > [x] quoted item\n';
  const quotedDoc = parseMarkdownToDoc(quotedList);
  assert.equal(quotedDoc.firstChild.type.name, 'bullet_list');
  const zeroList = parseMarkdownToDoc('0. 第零项\n1. 第一项\n');
  assert.equal(zeroList.firstChild.attrs.order, 0);

  // P0 #1: Mermaid 净化不得开启 SANITIZE_NAMED_PROPS（会破坏 marker-end/style 的 #id 引用）
  const rootDir = path.resolve(import.meta.dirname, '..');
  const mvSrc = fs.readFileSync(path.join(rootDir, 'src', 'renderer', 'markdown-view.js'), 'utf8');
  const nvSrc = fs.readFileSync(path.join(rootDir, 'src', 'editor-bundle', 'node-views.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(rootDir, 'src', 'renderer', 'index.html'), 'utf8');
  assert.doesNotMatch(mvSrc, /MERMAID_DOMPURIFY_CONFIG\s*=\s*\{[\s\S]*?SANITIZE_NAMED_PROPS/);
  assert.doesNotMatch(nvSrc, /SANITIZE_NAMED_PROPS/);

  // 自检高危回归：Mermaid secure 必须锁定 dompurifyConfig/maxTextSize/maxEdges/suppressErrorRendering，禁止 feImage 与 xlink:href，且 CSP 禁止 frame-src
  for (const src of [mvSrc, nvSrc]) {
    assert.match(src, /dompurifyConfig:\s*\{/);
    assert.match(src, /'dompurifyConfig'/);
    assert.match(src, /'maxTextSize'/);
    assert.match(src, /'maxEdges'/);
    assert.match(src, /'suppressErrorRendering'/);
    assert.match(src, /'feImage'/);
    assert.match(src, /FORBID_ATTR:\s*\[[^\]]*'xlink:href'/);
  }
  assert.match(mvSrc, /removeAttributeNS\s*\(/);
  assert.match(htmlSrc, /frame-src 'none'/);
  assert.match(htmlSrc, /child-src 'none'/);
  const mainIndexSrc = fs.readFileSync(path.join(rootDir, 'src', 'main', 'index.js'), 'utf8');
  assert.match(mainIndexSrc, /installFileRequestGuard\s*\(\)/);
  assert.match(mainIndexSrc, /webRequest\.onBeforeRequest/);
  assert.match(mainIndexSrc, /OUTLINE_SCRIPT_PATH/);

  // 自检高危回归：多段落普通列表项第 2 段输入 [ ] 不得删除第 1 段
  const multiParaBullet = parseMarkdownToDoc('- 第一段\n\n  [ ]\n');
  const rulesPlugin = createInputRulesPlugin();
  const state = EditorState.create({ doc: multiParaBullet, plugins: [rulesPlugin] });
  let secondParaTo = -1;
  multiParaBullet.descendants((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === '[ ]') {
      secondParaTo = pos + 1 + node.content.size;
    }
  });
  assert.ok(secondParaTo > 0);
  let dispatched = false;
  const mockView = {
    state,
    dispatch: () => {
      dispatched = true;
    },
  };
  rulesPlugin.props.handleTextInput(mockView, secondParaTo, secondParaTo, ' ');
  assert.equal(dispatched, false, '非首段输入 [ ] 不得触发单列表项整表替换');

  // 自检高危回归：--- / $$ 段落存在尾部文本时不得误删整段
  for (const raw of ['---important text\n', '$$E = mc^2\n']) {
    const trailingDoc = parseMarkdownToDoc(raw);
    const trailingState = EditorState.create({ doc: trailingDoc, plugins: [rulesPlugin] });
    const triggerLen = raw.startsWith('---') ? 3 : 2;
    let fired = false;
    rulesPlugin.props.handleTextInput(
      { state: trailingState, dispatch: () => { fired = true; } },
      1 + triggerLen,
      1 + triggerLen,
      ' '
    );
    assert.equal(fired, false, `含尾部文本的段落不应触发整段替换: ${raw.trim()}`);
  }
});

test('二轮深挖回归：CJK 强调不注入伪空格、字面 $ 与 <br> 转义、代码块尾空行、表格管道与链接往返', () => {
  // 1. CJK + ** + 中文引号往返不得注入多余 ASCII 空格
  const cjkInput = '这是**「重要」**内容，以及~~「旧版」~~文本。\n';
  const cjkOut = serializeDocToMarkdown(parseMarkdownToDoc(cjkInput));
  assert.equal(cjkOut.trim(), '这是**「重要」**内容，以及~~「旧版」~~文本。');

  // 2. 字面量 \$x + y\$ 与 \<br\> 往返后仍为纯文本节点（不变成公式或硬换行）
  const literalInput = '价格是 \\$100 和 \\$200，以及字面量 \\<br\\> 标签。\n';
  const literalDoc1 = parseMarkdownToDoc(literalInput);
  const literalOut = serializeDocToMarkdown(literalDoc1);
  const literalDoc2 = parseMarkdownToDoc(literalOut);
  assert.equal(literalDoc2.textContent, literalDoc1.textContent);
  let hasMathOrBreak = false;
  literalDoc2.descendants((node) => {
    if (node.type.name === 'math_inline' || node.type.name === 'hard_break') {
      hasMathOrBreak = true;
    }
  });
  assert.equal(hasMathOrBreak, false);

  // 3. code_block 与 math_block 保留尾部空行
  const codeWithTrailingBlank = '```js\nconst a = 1;\n\n```\n';
  const codeDoc1 = parseMarkdownToDoc(codeWithTrailingBlank);
  const codeOut = serializeDocToMarkdown(codeDoc1);
  const codeDoc2 = parseMarkdownToDoc(codeOut);
  assert.equal(codeDoc2.firstChild.textContent, codeDoc1.firstChild.textContent);
  assert.equal(codeDoc2.firstChild.textContent.endsWith('\n'), true);

  // 4. 表格单元格内公式与代码中的管道符往返不拆列
  const tablePipeInput = [
    '| 表达式 | 代码 |',
    '| --- | --- |',
    '| $\\|x\\|$ | `a\\|b` |',
    '',
  ].join('\n');
  const tblDoc1 = parseMarkdownToDoc(tablePipeInput);
  const tblOut = serializeDocToMarkdown(tblDoc1);
  const tblDoc2 = parseMarkdownToDoc(tblOut);
  assert.equal(tblDoc2.firstChild.type.name, 'table');
  const rowCells = tblDoc2.firstChild.child(1);
  assert.equal(rowCells.childCount, 2);
  assert.match(rowCells.child(1).textContent, /a\|b/);

  // 5. 含空格与括号的链接 href 以及含引号的 title 往返完整
  const linkInput = '[文档](<https://example.com/a b(1).md> "带\\"引号\\"标题")\n';
  const linkDoc1 = parseMarkdownToDoc(linkInput);
  const linkOut = serializeDocToMarkdown(linkDoc1);
  const linkDoc2 = parseMarkdownToDoc(linkOut);
  let linkMark = null;
  linkDoc2.descendants((node) => {
    for (const m of node.marks) {
      if (m.type.name === 'link') linkMark = m;
    }
  });
  assert.ok(linkMark);
  assert.equal(linkMark.attrs.href, 'https://example.com/a%20b(1).md');
  assert.equal(linkMark.attrs.title, '带"引号"标题');

  // 6. 行首 Markdown 标记转义（\# / \- / \+ / 1\. / \>）往返必须保持为段落，不得退化为标题/列表/引用
  for (const escapedBlockStart of [
    '\\# not a heading\n',
    '\\- not a list\n',
    '\\+ not a list\n',
    '1\\. not ordered\n',
    '\\> not quote\n',
  ]) {
    const d1 = parseMarkdownToDoc(escapedBlockStart);
    const out = serializeDocToMarkdown(d1);
    const d2 = parseMarkdownToDoc(out);
    assert.equal(d2.firstChild.type.name, 'paragraph', `行首转义回归: ${escapedBlockStart.trim()} -> ${out.trim()}`);
    assert.equal(d2.firstChild.textContent, d1.firstChild.textContent);
  }
});

test('源码模式与代码块启用 drawSelection 闪烁光标、主题色、setSelection 与顺滑编辑优化', () => {
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const highlightSrc = fs.readFileSync(path.join(rootDir, 'src', 'editor-bundle', 'highlight.js'), 'utf8');
  const sourceEditorSrc = fs.readFileSync(path.join(rootDir, 'src', 'editor-bundle', 'source-editor.js'), 'utf8');
  const nodeViewsSrc = fs.readFileSync(path.join(rootDir, 'src', 'editor-bundle', 'node-views.js'), 'utf8');
  const wysiwygSrc = fs.readFileSync(path.join(rootDir, 'src', 'editor-bundle', 'wysiwyg.js'), 'utf8');
  const inputRulesSrc = fs.readFileSync(path.join(rootDir, 'src', 'editor-bundle', 'input-rules.js'), 'utf8');

  assert.match(highlightSrc, /export const sunsetCodeMirrorTheme = EditorView\.theme/);
  assert.match(highlightSrc, /caretColor:\s*'var\(--accent\)'/);
  assert.match(highlightSrc, /borderLeftColor:\s*'var\(--accent\)'/);

  assert.match(sourceEditorSrc, /drawSelection\(\)/);
  assert.match(sourceEditorSrc, /highlightActiveLine\(\)/);
  assert.match(sourceEditorSrc, /highlightActiveLineGutter\(\)/);
  assert.match(sourceEditorSrc, /sunsetCodeMirrorTheme/);
  assert.match(sourceEditorSrc, /markClean\(\)/);
  assert.match(sourceEditorSrc, /setCleanValue\(text\)/);

  assert.match(nodeViewsSrc, /drawSelection\(\)/);
  assert.match(nodeViewsSrc, /highlightActiveLine\(\)/);
  assert.match(nodeViewsSrc, /sunsetCodeMirrorTheme/);
  assert.match(nodeViewsSrc, /forwardSelection\(\)/);
  assert.match(nodeViewsSrc, /setSelection\(anchor,\s*head\)/);
  assert.match(nodeViewsSrc, /key:\s*'Shift-Mod-k'/);

  assert.match(wysiwygSrc, /getOutline\(\)/);
  assert.match(wysiwygSrc, /scrollToPos\(pos/);
  assert.match(wysiwygSrc, /if \(hadMatches \|\| hasMatches\)/);
  assert.match(wysiwygSrc, /setCleanValue\(markdown\)/);
  assert.match(inputRulesSrc, /'Mod-1':\s*toggleHeadingCommand\(1\)/);
  assert.match(inputRulesSrc, /'Mod-Shift-k':\s*toggleCodeBlockCommand/);
  assert.match(inputRulesSrc, /'Mod-Shift-\.':\s*toggleBlockquoteCommand/);
  assert.match(inputRulesSrc, /ArrowDown:\s*arrowIntoCodeBlock\('down'\)/);
});
