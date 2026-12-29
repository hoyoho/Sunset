'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const versionUtils = require('../src/main/version-utils');
const markdown = require('../src/main/markdown-utils');
const markdownEdit = require('../src/main/markdown-edit');
const structuredEntries = require('../src/main/structured-entries');
const { getEntryConfig } = require('../src/main/entry-configs');
const { getDocumentType } = require('../src/main/document-types');
const { normalizeName, isWindowsReservedName } = require('../src/main/storage/names');
const {
  META_DIR_NAME,
  isMetaPath,
  isOutsideRoot,
  resolveWithinRoot,
  assertRealPathWithinRoot,
  resolveMarkdownPath,
  pathKey,
  samePath,
} = require('../src/main/storage/paths');
const textSimilarity = require('../src/main/text-similarity');
const logger = require('../src/main/logger');
const { stamp } = require('../src/main/time');
const { parseOutline } = require('../src/main/outline');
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
  assert.equal(versionUtils.nextVersion('1.10'), '1.11');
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
  assert.equal(markdownEdit.countOccurrences('abc', ''), 0);
  assert.deepEqual(
    markdownEdit.replaceExact('第一行\r\n第二行\r\n', '第一行\n第二行', '新内容'),
    { content: '新内容\r\n', replaced: 1 }
  );
  assert.throws(() => markdownEdit.replaceExact('abc', 'x', 'y'), /未找到/);

  assert.deepEqual(
    markdownEdit.applyEditsBatch('alpha beta gamma alpha', [
      { oldString: 'alpha', newString: 'ALPHA', replaceAll: true },
      { oldString: 'gamma', newString: 'GAMMA' },
    ]),
    { content: 'ALPHA beta GAMMA ALPHA', replaced: 3, editCount: 2 }
  );
  assert.deepEqual(
    markdownEdit.applyEditsBatch('第一行\r\n第二行\r\n第三行\r\n', [
      { oldString: '第一行\n第二行', newString: 'A\nB' },
      { oldString: '第三行', newString: 'C' },
    ]),
    { content: 'A\r\nB\r\nC\r\n', replaced: 2, editCount: 2 }
  );
  assert.throws(
    () =>
      markdownEdit.applyEditsBatch('hello world', [
        { oldString: 'hello', newString: 'hi' },
        { oldString: 'missing', newString: 'x' },
      ]),
    (err) => err.code === 'TEXT_NOT_FOUND' && err.recovery?.tool === 'read_source'
  );
  assert.throws(
    () =>
      markdownEdit.applyEditsBatch('abcdef', [
        { oldString: 'abcd', newString: 'X' },
        { oldString: 'cdef', newString: 'Y' },
      ]),
    (err) => err.code === 'TEXT_OVERLAP'
  );
  assert.throws(
    () =>
      markdownEdit.applyEditsBatch('0123456789abcdefghij', [
        { oldString: '0123456789abcdefghij', newString: 'FULL' },
        { oldString: '234', newString: 'A' },
        { oldString: '89a', newString: 'B' },
      ]),
    (err) => err.code === 'TEXT_OVERLAP' && Array.isArray(err.failures) && err.failures.length === 2
  );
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
  assert.throws(() => normalizeName('.sunset.'), /非法字符/);
  assert.throws(() => normalizeName('foo.'), /非法字符/);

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

    assert.equal(isMetaPath(root, path.join(root, '.sunset.', 'x')), true);
    let dangling = false;
    try {
      fs.symlinkSync(path.join(os.tmpdir(), 'sunset-nonexistent-target-xyz'), path.join(root, 'dangling'));
      dangling = true;
    } catch {
      dangling = false;
    }
    if (dangling) {
      await assert.rejects(assertRealPathWithinRoot(root, path.join(root, 'dangling')), /路径/);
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
  assert.deepEqual(impact.upstream.map((x) => x.id), ['IR-001']);
  assert.deepEqual(
    impact.downstream.map((x) => x.id).sort(),
    ['AR-001', 'AR-002', 'TC-001']
  );
  assert.throws(() => analyzeTraceability(records, { entryId: 'SR-404' }), /不存在/);

  const brokenTraceReport = analyzeTraceability([
    {
      id: 'SR-010',
      typeId: 'system-requirement',
      category: '03_系统需求',
      document: '鉴权',
      version: '0.1',
      title: '断链校验',
      line: 1,
      fields: { source: 'IR-010', trace: 'AR-404' },
    },
  ]);
  assert.equal(brokenTraceReport.summary.brokenReferenceCount, 1);
  assert.deepEqual(
    brokenTraceReport.brokenReferences.map((x) => [x.sourceId, x.targetId]),
    [['SR-010', 'AR-404']]
  );

  const linearRecords = [
    {
      id: 'SR-001',
      typeId: 'system-requirement',
      category: '03_系统需求',
      document: '需求',
      version: '0.1',
      title: '父需求',
      line: 1,
      fields: { source: 'IR-001', trace: 'AR-001' },
    },
    {
      id: 'AR-001',
      typeId: 'allocated-requirement',
      category: '05_分配需求',
      document: '设计',
      version: '0.1',
      title: '子分配一',
      line: 1,
      fields: { parentSr: 'SR-001' },
    },
    {
      id: 'AR-002',
      typeId: 'allocated-requirement',
      category: '05_分配需求',
      document: '设计',
      version: '0.1',
      title: '子分配二',
      line: 10,
      fields: { parentSr: 'SR-001' },
    },
    {
      id: 'TC-001',
      typeId: 'test-case',
      category: '08_测试用例',
      document: '用例',
      version: '0.1',
      title: '用例一',
      line: 1,
      fields: { source: 'AR-001' },
    },
  ];
  const arImpact = analyzeTraceability(linearRecords, { entryId: 'AR-001' });
  assert.deepEqual(arImpact.downstream.map((x) => x.id), ['TC-001']);
});

test('回归校验：原型属性防护、章节分页连续性、结构化条目边界', () => {
  assert.equal(getDocumentType('constructor').id, 'default');
  assert.equal(getEntryConfig('toString'), null);

  const sectioned = [
    '# 序言',
    'intro',
    '## 目标章节',
    'line A',
    'line B',
    'line C',
    'line D',
    '## 下一章节',
    'tail',
  ].join('\n');
  const p1 = readSourceView(sectioned, { headingPath: ['目标章节'], offset: 1, limit: 2 });
  assert.deepEqual(p1.content.split('\n'), ['## 目标章节', 'line A']);
  const p2 = readSourceView(sectioned, { headingPath: ['目标章节'], offset: p1.nextOffset, limit: 2 });
  assert.deepEqual(p2.content.split('\n'), ['line B', 'line C']);

  const alignedDoc = [
    '## 示例',
    '',
    '| 字段 | 内容 |',
    '| :--- | :--- |',
    '| ID | SR-001 |',
    '| 来源 IR/场景/UC | IR-001 |',
    '| SR 描述 | 初始描述 |',
    '| 验收标准 | 通过 |',
  ].join('\n');
  const srConfig = getEntryConfig('system-requirement');
  const updated = structuredEntries.updateEntry(
    alignedDoc,
    'SR-001',
    { title: '跨行标题\n## 伪造条目', description: '新描述' },
    srConfig
  );
  assert.equal(updated.content.includes('| :--- |'), false);
  assert.equal(updated.content.includes('\n## 伪造条目'), false);
  assert.match(updated.content, /^## 跨行标题 ## 伪造条目/m);

  assert.equal(structuredEntries.nextId('参考 CAR-999 与 UTC-8 与 AR-002', 'AR'), 'AR-003');

  const commitConfig = getEntryConfig('commit-record');
  const commitDoc = [
    '## 旧提交标题',
    '',
    '| 字段 | 内容 |',
    '| --- | --- |',
    '| Commit ID | abc1234 |',
    '| 标题 | 旧提交标题 |',
    '| 工单/变更 ID | T-1 |',
    '| 分支 | main |',
    '| Commit message | fix |',
    '| 关联 SR/AC | SR-001 |',
    '| 变更文件/范围 | a.js |',
    '| 构建/类型检查 | pass |',
    '| 单元测试 | pass |',
    '| 追溯 | SR-001 |',
  ].join('\n');
  const commitUpdated = structuredEntries.updateEntry(
    commitDoc,
    'abc1234',
    { title: '新提交标题' },
    commitConfig
  );
  assert.match(commitUpdated.content, /\| 标题 \| 新提交标题 \|/);
});

test('Markdown 三方合并覆盖增删、相邻行、空文件、重复修改与换行符', () => {
  const { mergeMarkdown } = require('../src/main/diff');
  const base = 'a\nb\nc\n';
  assert.equal(mergeMarkdown(base, 'a\nc\n', 'a\nb\nC\n'), 'a\nC\n');
  assert.equal(mergeMarkdown(base, 'A\nb\nc\n', 'a\nB\nc\n'), 'A\nB\nc\n');
  assert.equal(mergeMarkdown(base, 'x\n' + base, base + 'y\n'), 'x\n' + base + 'y\n');
  assert.equal(mergeMarkdown(base, 'a\nc\n', 'a\nB\nc\n'), null);
  assert.equal(mergeMarkdown(base, 'a\nx\nb\nc\n', 'a\ny\nb\nc\n'), null);
  // 边界插入 [1,1) + 替换/删除 [1,2) 必须判定为冲突
  assert.equal(mergeMarkdown(base, 'a\nx\nb\nc\n', 'a\nc\n'), null);
  assert.equal(mergeMarkdown(base, 'a\nx\nb\nc\n', 'a\nB\nc\n'), null);
  assert.equal(mergeMarkdown('', '本地', '磁盘'), null);
  assert.equal(mergeMarkdown(base, 'A\nb\nc\n', 'A\nb\nC\n'), 'A\nb\nC\n');
  assert.equal(mergeMarkdown(base, 'A\nb\nc\n', 'a\r\nb\r\nC\r\n'), 'A\r\nb\r\nC\r\n');
});

test('Markdown 三方合并优先使用磁盘换行符，磁盘无换行时沿用原文格式', () => {
  const { mergeMarkdown } = require('../src/main/diff');
  const base = 'a\r\nb';
  const local = 'x\r\na\r\nb';
  assert.equal(mergeMarkdown(base, local, 'a'), 'x\r\na');
  assert.equal(mergeMarkdown(base, local, 'a\n'), 'x\na\n');
  assert.equal(mergeMarkdown('a\nb', local, 'a'), 'x\na');
});

test('text-similarity 标题归一化与相似度计算', () => {
  assert.equal(textSimilarity.normalizeComparableTitle(' Auth-Flow: v2! '), 'authflowv2');
  assert.equal(textSimilarity.titleSimilarity('Auth Flow!', 'auth-flow'), 1);
  assert.equal(textSimilarity.titleSimilarity('', 'abc'), 0);
  assert.equal(textSimilarity.titleSimilarity('a', 'ab'), 0);
  assert.equal(textSimilarity.titleSimilarity('a', 'a'), 1);
  assert.equal(textSimilarity.titleSimilarity('完全无关标题', 'xyzuvw'), 0);

  const similar = textSimilarity.titleSimilarity('用户登录鉴权流程', '用户登录授权流程设计');
  assert.ok(similar > 0.4 && similar < 1);
  assert.equal(textSimilarity.diceCoefficient(null, new Map()), 0);
  assert.equal(textSimilarity.stringBigrams('a').size, 0);
  assert.equal(textSimilarity.stringBigrams('abc').size, 2);
});

test('paths.pathKey 与 samePath 跨平台归一化', () => {
  const base = path.join(os.tmpdir(), 'sunset-path-test', 'sub');
  const withTrailing = `${base}${path.sep}`;
  const withDot = path.join(base, '.', 'file.md', '..');

  assert.equal(samePath(base, withTrailing), true);
  assert.equal(samePath(base, withDot), true);
  assert.equal(pathKey(base), pathKey(withDot));

  if (process.platform === 'win32') {
    assert.equal(samePath(base.toUpperCase(), base.toLowerCase()), true);
  }
});

test('logger 初始化、结构化 JSON 写入与安全降级', async () => {
  const prevPath = logger.getLogPath();
  logger.init(null);
  assert.equal(logger.getLogPath(), null);
  logger.info('test', 'uninitialized noop');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-logger-'));
  try {
    logger.init(tmpDir);
    const expectedPath = path.join(path.resolve(tmpDir), 'sunset.log');
    assert.equal(logger.getLogPath(), expectedPath);

    const err = new Error('boom');
    err.code = 'ENOENT';
    logger.info('unit', 'started', { count: 2 });
    logger.warn('unit', 'missing file', err);

    const circular = {};
    circular.self = circular;
    logger.error('unit', 'circular meta must not throw', circular);

    await logger.flush();

    const raw = fs.readFileSync(expectedPath, 'utf8').trim();
    const lines = raw.split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].level, 'info');
    assert.equal(lines[0].scope, 'unit');
    assert.equal(lines[0].message, 'started');
    assert.equal(lines[0].count, 2);
    assert.equal(lines[1].level, 'warn');
    assert.equal(lines[1].errorMessage, 'boom');
    assert.equal(lines[1].errorCode, 'ENOENT');
  } finally {
    await logger.flush();
    logger.init(prevPath ? path.dirname(prevPath) : null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('安全检视回归：Embedding SSRF IPv6/映射地址拦截与中文 source 路径提取', () => {
  const { validateEmbeddingEndpoint } = require('../src/main/memory-semantic');
  const { extractSourceFilePaths } = require('../src/main/memory-engine');

  assert.throws(() => validateEmbeddingEndpoint('http://[fe80::1]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[::ffff:169.254.169.254]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[::ffff:0:169.254.169.254]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[::ffff:0.1.2.3]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[64:ff9b::a9fe:a9fe]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://192.0.0.192/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://224.0.0.1/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[2002::1]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[2001::1]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[ff02::1]/v1/embeddings'), /禁止访问/);
  assert.throws(() => validateEmbeddingEndpoint('http://[::]/v1/embeddings'), /禁止访问/);
  assert.equal(
    validateEmbeddingEndpoint('http://127.0.0.1:11434/v1/embeddings'),
    'http://127.0.0.1:11434/v1/embeddings'
  );

  const refs = extractSourceFilePaths('04_架构设计/支付网关/支付网关_v0.1.md#L10-L20, src/main/index.js:42');
  assert.equal(refs.length, 2);
  assert.equal(refs[0].cleaned, '04_架构设计/支付网关/支付网关_v0.1.md');
  assert.equal(refs[1].cleaned, 'src/main/index.js');
});

test('深度检视回归：结构化条目保留第二张表格与空白 ID 兜底、零宽正则替换与 MCP 环回绑定隔离', () => {
  const search = require('../src/renderer/search');
  const { isLocalOrigin, isLoopbackIp } = require('../src/main/mcp');

  // 1. P0 #12: 条目字段表空行后的第二张多列表格不得被吞入 fields，更新条目后完整保留
  const srConfig = getEntryConfig('system-requirement');
  const seeded = structuredEntries.insertEntry('', { title: '性能需求', source: 'IR-001', description: '延迟约束', acceptance: 'P99<50ms' }, srConfig);
  const mdWithTwoTables = [
    seeded.content.trimEnd(),
    '',
    '| 指标 | P50 | P99 |',
    '| --- | --- | --- |',
    '| 延迟 | 10ms | 50ms |',
    '',
  ].join('\n');
  const parsed = structuredEntries.parseEntries(mdWithTwoTables);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].fields.some((f) => f.label === '指标' || f.label === '延迟'), false);
  const updated = structuredEntries.updateEntry(mdWithTwoTables, seeded.entry.id, { title: '性能需求V2' }, srConfig);
  assert.match(updated.content, /\| 指标 \| P50 \| P99 \|/);
  assert.match(updated.content, /\| 延迟 \| 10ms \| 50ms \|/);

  // 2. P0 #12: 空白 ID 应走自动编号而非生成幽灵空 ID
  const inserted = structuredEntries.insertEntry('', { [srConfig.idKey]: '   ', title: '自动编号条目', source: 'IR-001', description: '说明', acceptance: 'OK' }, srConfig);
  assert.match(inserted.entry.id, /^SR-\d+$/);

  // 3. M7: 零宽匹配正则 replaceAll 只替换非空命中
  const re = search.buildRegExp('a*', { regex: true });
  assert.equal(search.replaceAll('bab', re, 'X', { literal: true }), 'bXb');

  // 4. P0 #9 & P1 #10: 严格 IPv4 环回校验与特定绑定 IP 隔离
  assert.equal(isLoopbackIp('127.999.999.999'), false);
  assert.equal(isLocalOrigin('http://[::1]:3927', [], 3927, '127.0.0.1'), false);
  assert.equal(isLocalOrigin('http://127.0.0.2:3927', [], 3927, '127.0.0.1'), false);
  assert.equal(isLocalOrigin('http://127.0.0.1:3927', [], 3927, '127.0.0.1'), true);
  assert.equal(isLocalOrigin('http://192.168.1.50:3927', [], 3927, '192.168.1.50'), true);
  assert.equal(isLocalOrigin('http://localhost:3927', [], 3927, '192.168.1.50'), false);

  // 5. P0 #5: markdownCell 归一化孤立 \r、insertEntry 拒绝换行 ID、mergeMarkdown 结束边界冲突检测
  const { markdownCell } = require('../src/main/markdown-utils');
  assert.equal(markdownCell('第一行\r第二行'), '第一行<br>第二行');
  assert.throws(
    () =>
      structuredEntries.insertEntry(
        '',
        { [srConfig.idKey]: 'SR-1\nSR-2', title: '非法ID', source: 'IR-1', description: 'd', acceptance: 'a' },
        srConfig
      ),
    /换行符/
  );
  const { mergeMarkdown } = require('../src/main/diff');
  assert.equal(mergeMarkdown('A\nB\nC', 'A\nB1\nC', 'A\nB\nX\nC'), null);

  // 6. H5 / H6 / M2 / M6 回归：4 空格缩进不触发代码围栏、重复条目 ID 报错、隐藏名拦截、Embedding URL 拒绝对内嵌凭据
  assert.throws(() => normalizeName('.drafts'), /不能以 \. 开头/);
  const { validateEmbeddingEndpoint } = require('../src/main/memory-semantic');
  assert.throws(
    () => validateEmbeddingEndpoint('http://user:pass@127.0.0.1:11434/v1/embeddings'),
    /内嵌认证/
  );
  const indentedFenceMd = [
    '## 条目一',
    '| 字段 | 内容 |',
    '| --- | --- |',
    `| ${srConfig.idLabel} | SR-001 |`,
    '| 来源 | IR-001 |',
    '',
    '    ```',
    '',
    '## 条目二',
    '| 字段 | 内容 |',
    '| --- | --- |',
    `| ${srConfig.idLabel} | SR-002 |`,
    '| 来源 | IR-002 |',
  ].join('\n');
  assert.equal(structuredEntries.parseEntries(indentedFenceMd).length, 2);

  const dupIdMd = [
    '## 条目A',
    '| 字段 | 内容 |',
    '| --- | --- |',
    `| ${srConfig.idLabel} | SR-001 |`,
    '| 来源 | IR-001 |',
    '',
    '## 条目B',
    '| 字段 | 内容 |',
    '| --- | --- |',
    `| ${srConfig.idLabel} | SR-001 |`,
    '| 来源 | IR-002 |',
  ].join('\n');
  assert.throws(
    () => structuredEntries.updateEntry(dupIdMd, 'SR-001', { title: '更新' }, srConfig),
    (err) => err.code === 'DUPLICATE_ENTRY_ID'
  );
});

test('二轮深挖回归：NTFS ADS 元路径拦截、win32 冒号段校验与大附件 diff 字节比对', async () => {
  const { isMetaPath, resolveWithinRoot } = require('../src/main/storage/paths');
  const fakeRoot = path.resolve(os.tmpdir(), 'sunset-meta-root');
  assert.equal(isMetaPath(fakeRoot, '.sunset'), true);
  assert.equal(isMetaPath(fakeRoot, '.sunset::$INDEX_ALLOCATION'), true);
  assert.equal(isMetaPath(fakeRoot, 'sub/.sunset:stream/db'), true);
  assert.equal(isMetaPath(fakeRoot, '04_架构设计/normal.md'), false);

  if (process.platform === 'win32') {
    assert.throws(
      () => resolveWithinRoot('D:\\Work\\Proj', '04_架构设计/doc.md:hidden'),
      /非法字符/
    );
  }

  const { diffAssetDirs } = require('../src/main/storage/assets');
  const diffRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-diff-root-'));
  const prevDir = path.join(diffRoot, 'v1');
  const nextDir = path.join(diffRoot, 'v2');
  fs.mkdirSync(prevDir, { recursive: true });
  fs.mkdirSync(nextDir, { recursive: true });
  try {
    // 构造同名不同大小的文件，验证 bytes 变化时一定识别为 modified
    fs.writeFileSync(path.join(prevDir, 'chart.png'), Buffer.from('89504e470d0a1a0a1111', 'hex'));
    fs.writeFileSync(path.join(nextDir, 'chart.png'), Buffer.from('89504e470d0a1a0a22223333', 'hex'));
    const changes = await diffAssetDirs(diffRoot, prevDir, nextDir);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].name, 'chart.png');
    assert.equal(changes[0].change, 'modified');
  } finally {
    fs.rmSync(diffRoot, { recursive: true, force: true });
  }
});

test('outline.findMemoryEntryLine 按编号/标题/行号回退精确定位记忆条目且忽略代码块内伪标题', () => {
  const { findMemoryEntryLine } = require('../src/main/outline');
  const md = [
    '# 红线与约束',
    '',
    '## 使用 `save_memory` 沉淀',
    '',
    '| 字段 | 内容 |',
    '| --- | --- |',
    '| 编号 | MEM-001 |',
    '| 类型 | constraint |',
    '',
    '```markdown',
    '## 伪标题',
    '| 编号 | MEM-002 |',
    '```',
    '',
    '## 同名标题',
    '',
    '| 字段 | 内容 |',
    '| --- | --- |',
    '| 编号 | MEM-002 |',
    '',
    '## 同名标题',
    '',
    '| 字段 | 内容 |',
    '| --- | --- |',
    '| 编号 | MEM-003 |',
    '',
  ].join('\r\n');

  // 1. 按编号精确定位，不受代码块内伪标题与同名标题干扰
  assert.equal(findMemoryEntryLine(md, { id: 'MEM-002', title: '同名标题' }), 15);
  assert.equal(findMemoryEntryLine(md, { id: 'MEM-003', title: '同名标题' }), 21);
  // 2. 仅传纯文本标题也能匹配含反引号的标题行
  assert.equal(findMemoryEntryLine(md, { title: '使用 save_memory 沉淀' }), 3);
  // 3. 编号与标题均未命中时回退到有效 line
  assert.equal(findMemoryEntryLine(md, { id: 'MEM-999', title: '不存在', line: 15 }), 15);
  assert.equal(findMemoryEntryLine(md, { id: 'MEM-999', title: '不存在', line: 999 }), null);
});
