'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const versionUtils = require('../src/main/version-utils');
const markdown = require('../src/main/markdown-utils');
const markdownEdit = require('../src/main/markdown-edit');
const { normalizeName, isWindowsReservedName } = require('../src/main/storage/names');
const {
  META_DIR_NAME,
  isMetaPath,
  isOutsideRoot,
  resolveWithinRoot,
  assertRealPathWithinRoot,
  resolveMarkdownPath
} = require('../src/main/storage/paths');
const { stamp } = require('../src/main/time');
const { parseOutline } = require('../src/main/memory');
const { normalizeLines, readSourceView, searchSourceView } = require('../src/main/source-view');
const { isLoopbackIp, verifyBearerToken } = require('../src/main/mcp');
const { diffLines } = require('../src/main/diff');
const { analyzeTraceability } = require('../src/main/traceability');
const zoom = require('../src/renderer/zoom');
const search = require('../src/renderer/search');

test('版本号比较与迭代', () => {
  assert.equal(versionUtils.compareVersions('0.10', '0.9'), 1);
  assert.equal(versionUtils.compareVersions('1.0', '1.0.0'), 0);
  assert.equal(versionUtils.compareVersions('0.1', '0.2'), -1);
  assert.equal(versionUtils.nextVersion('0.1'), '0.2');
  assert.equal(versionUtils.nextVersion('0.9'), '1.0');
  assert.equal(versionUtils.nextVersion('1.2.3'), '1.2.4');
});

test('Markdown 表格工具', () => {
  assert.equal(markdown.isTableLine('| a | b |'), true);
  assert.equal(markdown.isTableLine('普通文本'), false);
  assert.equal(markdown.markdownCell(' a|b\nc '), 'a\\|b<br>c');
  assert.deepEqual(markdown.splitCells('| a | b \\| c |'), ['a', 'b | c']);
});

test('Markdown 精确替换与计数', () => {
  assert.equal(markdownEdit.countOccurrences('a a a', 'a'), 3);
  assert.deepEqual(markdownEdit.replaceExact('a b a', 'b', 'c', false), { content: 'a c a', replaced: 1 });
  assert.throws(() => markdownEdit.replaceExact('a a a', 'a', 'b', false), /匹配 3 处/);
  assert.deepEqual(markdownEdit.replaceExact('a a a', 'a', 'b', true), { content: 'b b b', replaced: 3 });
  assert.throws(() => markdownEdit.replaceExact('abc', 'x', 'y'), /未找到/);
});

test('名称校验与路径安全', async () => {
  assert.equal(normalizeName('支付模块'), '支付模块');
  assert.equal(normalizeName('需求.md', { stripMarkdown: true }), '需求');
  assert.equal(isWindowsReservedName('CON'), true);
  assert.equal(isWindowsReservedName('con.txt'), true);
  assert.equal(isWindowsReservedName('contract'), false);
  assert.throws(() => normalizeName(''), /缺少/);
  assert.throws(() => normalizeName('a/b'), /非法字符/);
  assert.throws(() => normalizeName('CON'), /保留名/);
  assert.throws(() => normalizeName(META_DIR_NAME), /元数据/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-paths-'));
  try {
    fs.mkdirSync(path.join(root, 'inside'));
    fs.writeFileSync(path.join(root, 'inside', 'a.md'), 'x');
    const insideFile = path.join(root, 'inside', 'a.md');
    assert.equal(isOutsideRoot(path.relative(root, insideFile)), false);
    assert.equal(isOutsideRoot(path.relative(root, path.join(root, '..', 'x'))), true);
    assert.equal(isMetaPath(root, path.join(root, '.sunset', 'x')), true);
    assert.equal(isMetaPath(root, path.join(root, 'inside')), false);
    assert.ok(resolveWithinRoot(root, insideFile));
    assert.throws(() => resolveWithinRoot(root, '../x'), /路径不在当前目录内/);
    assert.ok(resolveMarkdownPath(root, insideFile));
    assert.throws(() => resolveMarkdownPath(root, path.join(root, 'inside', 'a.txt')), /Markdown/);
    await assert.doesNotReject(assertRealPathWithinRoot(root, insideFile));

    let linked = false;
    try {
      fs.symlinkSync(os.tmpdir(), path.join(root, 'escape'), 'junction');
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      await assert.rejects(assertRealPathWithinRoot(root, path.join(root, 'escape', 'x.md')), /路径/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('时间戳、大纲与源码视图', () => {
  assert.match(stamp(new Date(2026, 0, 2, 3, 4, 5)), /^2026-01-02 03:04:05$/);
  assert.deepEqual(parseOutline('# 一\n\n## 二\n```\n# 三\n```\n**结论**\n------\n'), [
    { level: 1, text: '一', line: 1 },
    { level: 2, text: '二', line: 3 },
    { level: 2, text: '结论', line: 7 }
  ]);
  assert.deepEqual(normalizeLines('a\r\nb\r\n'), ['a', 'b', '']);

  const content = '第一行\n第二行\n第三行\n';
  const first = readSourceView(content, { offset: 1, limit: 2 });
  assert.equal(first.startLine, 1);
  assert.equal(first.endLine, 2);
  assert.deepEqual(first.content.split('\n'), ['第一行', '第二行']);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 3);

  const numbered = readSourceView(content, { offset: 2, limit: 1, numbered: true });
  assert.equal(numbered.numbered, '2: 第二行');
  assert.equal(numbered.nextOffset, 3);

  const found = searchSourceView(content, '第三', { context: 1 });
  assert.equal(found.total, 1);
  assert.equal(found.matches[0].line, 3);
  assert.equal(found.matches[0].before[0].text, '第二行');
});

test('缩放纯函数', () => {
  assert.equal(zoom.clampLevel(10), 6);
  assert.equal(zoom.clampLevel(-9), -4);
  assert.equal(zoom.clampLevel(2.5), 2.5);
  assert.equal(zoom.clampLevel('nope'), 0);
  assert.equal(zoom.currentLevel(), 0);
  assert.equal(zoom.setLevel(2.5), 2.5);
  assert.equal(zoom.stepLevel(1), 0.5);
  assert.equal(zoom.stepLevel(-1), -0.5);
});

test('查找工具纯正则 API', () => {
  assert.deepEqual(search.findRanges('😀', /(?:)/gu, 4), []);
  assert.deepEqual(
    search.findRanges('a😀b😀', /😀/gu, 2).map((range) => range.start),
    [1, 4]
  );
  assert.deepEqual(search.findRanges('abc', /a/g, 0), []);
  const literal = search.buildRegExp('hello', { caseSensitive: false });
  assert.equal(literal.flags.includes('g'), true);
  assert.deepEqual(
    search.findRanges('hello\nHello world', literal).map((r) => r.text),
    ['hello', 'Hello']
  );
  const word = search.buildRegExp('hello', { wholeWord: true });
  assert.equal(search.findRanges('hello shello hello', word).length, 2);
  assert.equal(search.replaceAll('a a', search.buildRegExp('(a)', { regex: true }), '[$1]'), '[a] [a]');
  assert.equal(search.replaceAll('a', search.buildRegExp('a'), '$1', { literal: true }), '$1');
  assert.equal(search.buildRegExp('', {}), null);
  assert.throws(() => search.buildRegExp('(', { regex: true }), SyntaxError);
});

test('MCP 环回地址判定与 Bearer Token 校验', () => {
  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('127.0.1.1'), true);
  assert.equal(isLoopbackIp('localhost'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackIp('0.0.0.0'), false);
  assert.equal(isLoopbackIp('192.168.1.10'), false);
  assert.equal(isLoopbackIp(''), false);

  assert.equal(verifyBearerToken('Bearer secret-123', 'secret-123'), true);
  assert.equal(verifyBearerToken('bearer   secret-123 ', 'secret-123'), true);
  assert.equal(verifyBearerToken('Basic secret-123', 'secret-123'), false);
  assert.equal(verifyBearerToken('Bearer wrong', 'secret-123'), false);
  assert.equal(verifyBearerToken('Bearer secret-124', 'secret-123'), false);
  assert.equal(verifyBearerToken(undefined, 'secret-123'), false);
  assert.equal(verifyBearerToken('Bearer any', ''), false);
});

test('行级 Diff 引擎：无差异、增删改与多 hunk 切分', () => {
  const same = diffLines('a\r\nb\nc', 'a\nb\nc');
  assert.deepEqual(same.stats, { added: 0, removed: 0, unchanged: 3 });
  assert.deepEqual(same.hunks, []);
  assert.equal(same.unified, '');

  const oldText = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join('\n');
  const newLines = Array.from({ length: 12 }, (_, i) => `L${i + 1}`);
  newLines[1] = 'L2-edited';
  newLines.splice(10, 0, 'L10.5');
  const changed = diffLines(oldText, newLines.join('\n'), { context: 1 });

  assert.equal(changed.stats.added, 2);
  assert.equal(changed.stats.removed, 1);
  assert.equal(changed.hunks.length, 2);
  assert.match(changed.unified, /^@@ -1,3 \+1,3 @@/m);
  assert.match(changed.unified, /-L2\n\+L2-edited/);
  assert.match(changed.unified, /\+L10\.5/);
});

test('追溯分析：覆盖率、孤儿需求、断链与环引用防护', () => {
  const records = [
    {
      id: 'SR-001',
      typeId: 'system-requirement',
      category: '03_系统需求',
      document: '鉴权',
      version: '0.1',
      title: '登录校验',
      line: 1,
      fields: { source: 'IR-001', trace: 'AR-001' },
    },
    {
      id: 'SR-002',
      typeId: 'system-requirement',
      category: '03_系统需求',
      document: '鉴权',
      version: '0.1',
      title: '审计导出',
      line: 20,
      fields: { source: 'RR-002' },
    },
    {
      id: 'AR-001',
      typeId: 'allocated-requirement',
      category: '05_分配需求',
      document: '后端',
      version: '0.1',
      title: 'Token 签发',
      line: 1,
      fields: { parentSr: 'SR-001', dependency: 'AR-002' },
    },
    {
      id: 'AR-002',
      typeId: 'allocated-requirement',
      category: '05_分配需求',
      document: '后端',
      version: '0.1',
      title: '密钥轮换',
      line: 15,
      fields: { parentSr: 'SR-001', dependency: 'AR-001, SR-999' },
    },
    {
      id: 'TC-001',
      typeId: 'test-case',
      category: '08_测试用例',
      document: '鉴权用例',
      version: '0.1',
      title: 'Token 验证',
      line: 1,
      fields: { source: 'AR-001' },
    },
  ];

  const report = analyzeTraceability(records);
  assert.equal(report.summary.srTotal, 2);
  assert.equal(report.summary.srWithAr, 1);
  assert.equal(report.summary.srWithTc, 1);
  assert.deepEqual(report.orphans.srWithoutAr.map((x) => x.id), ['SR-002']);
  assert.deepEqual(report.orphans.srWithoutTc.map((x) => x.id), ['SR-002']);
  assert.equal(report.brokenReferences.length, 1);
  assert.equal(report.brokenReferences[0].targetId, 'SR-999');

  const impact = analyzeTraceability(records, { entryId: 'sr-001' });
  assert.equal(impact.entry.id, 'SR-001');
  assert.deepEqual(impact.upstream.map((x) => x.id), ['IR-001', 'AR-001']);
  assert.deepEqual(
    impact.downstream.map((x) => x.id).sort(),
    ['AR-001', 'AR-002', 'TC-001']
  );
  assert.throws(() => analyzeTraceability(records, { entryId: 'SR-404' }), /不存在/);
});
