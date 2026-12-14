import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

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
