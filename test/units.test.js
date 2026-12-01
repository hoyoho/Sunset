'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const versionUtils = require('../src/main/version-utils');
const markdown = require('../src/main/markdown-utils');
const { validateName, stripMarkdownExtension, ensureInside } = require('../src/main/storage/paths');
const { stripNumericPrefix, categoryDirectoryName, parseVersionedFileName } = require('../src/main/storage/names');
const theme = require('../src/renderer/theme');
const zoom = require('../src/renderer/zoom');
const search = require('../src/renderer/search');

test('版本号解析、比较与迭代', () => {
  assert.equal(versionUtils.isValidVersion('0.1'), true);
  assert.equal(versionUtils.isValidVersion('v0.1'), false);
  assert.equal(versionUtils.compareVersions('0.10', '0.9'), 1);
  assert.equal(versionUtils.compareVersions('1.0', '1.0.0'), 0);
  assert.deepEqual(versionUtils.sortVersionsDesc(['0.1', '0.10', '0.2']), ['0.10', '0.2', '0.1']);
  assert.equal(versionUtils.nextVersion('0.1'), '0.2');
  assert.equal(versionUtils.nextVersion('0.9'), '1.0');
  assert.equal(versionUtils.nextVersion('1.2.3'), '1.2.4');
  assert.equal(versionUtils.nextVersion('bad'), null);
});

test('Markdown 表格工具处理转义与拆分', () => {
  assert.deepEqual(markdown.parseTableRow('| a | b \\| c |'), ['a', 'b | c']);
  assert.equal(markdown.escapeCell('a|b\nc'), 'a\\|b<br>c');
  assert.equal(markdown.unescapeCell('a\\|b<br>c'), 'a|b\nc');
  assert.equal(markdown.isTableRow('| a | b |'), true);
  assert.equal(markdown.isSeparatorRow(['---', ':--:']), true);
  assert.equal(markdown.isSeparatorRow(['---', 'x']), false);
  assert.deepEqual(markdown.parseTableRow('| a | b |'), ['a', 'b']);
});

test('名称校验阻止非法路径与 Windows 保留名', () => {
  assert.equal(validateName('支付模块'), '支付模块');
  assert.equal(validateName('需求.md', { stripExtension: true }), '需求');
  assert.throws(() => validateName('a/b'), /非法/);
  assert.throws(() => validateName('..'), /名称不能/);
  assert.throws(() => validateName('.sunset'), /非法|保留|不能为/);
  assert.throws(() => validateName('CON'), /保留/);
  assert.throws(() => validateName('a.'), /非法|结尾/);
  assert.equal(stripMarkdownExtension('a.md'), 'a');
});

test('版本文件名解析与分类命名', () => {
  assert.deepEqual(parseVersionedFileName('支付_v0.1.md'), {
    version: '0.1',
    base: '支付',
    fileName: '支付_v0.1.md'
  });
  assert.equal(parseVersionedFileName('支付.md'), null);
  assert.equal(stripNumericPrefix('01_原始需求'), '原始需求');
  assert.equal(categoryDirectoryName(0, '原始需求'), '01_原始需求');
});

test('ensureInside 防止越界与符号链接逃逸', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-paths-'));
  try {
    fs.mkdirSync(path.join(root, 'inside'));
    fs.writeFileSync(path.join(root, 'inside', 'a.md'), 'x');
    assert.ok(ensureInside(root, path.join(root, 'inside', 'a.md')));
    assert.throws(() => ensureInside(root, path.join(root, '..', 'outside.md')), /越界|outside|工程/);
    let linked = false;
    try {
      fs.symlinkSync(os.tmpdir(), path.join(root, 'escape'));
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      assert.throws(() => ensureInside(root, path.join(root, 'escape', 'x.md')), /符号|越界|工程/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('主题、缩放与查找纯函数', () => {
  assert.equal(theme.normalizeTheme('light'), 'light');
  assert.equal(theme.normalizeTheme('eye'), 'eye');
  assert.equal(theme.normalizeTheme('warm'), 'warm');
  assert.equal(theme.normalizeTheme('nope'), 'dark');

  assert.equal(zoom.clampZoom(2), 1.5);
  assert.equal(zoom.clampZoom(0.6), 0.75);
  assert.equal(zoom.increaseZoom(1.5), 1.5);
  assert.equal(zoom.decreaseZoom(0.75), 0.75);
  assert.equal(zoom.formatZoom(1.1), '110%');
  assert.equal(zoom.levelToZoom(zoom.zoomToLevel(1.25)), 1.25);
  assert.equal(zoom.clampLevel(10), 6);
  assert.equal(zoom.clampLevel(-9), -4);
  assert.equal(zoom.increaseLevel(5.5), 6);
  assert.equal(zoom.decreaseLevel(-3.5), -4);
  assert.equal(zoom.increaseLevel(0), 0.5);

  const matcher = search.buildMatcher('hello', { caseSensitive: false });
  const matches = search.findMatches('hello\nHello world', matcher);
  assert.equal(matches.length, 2);
  assert.equal(matches[0].line, 1);
  assert.equal(matches[1].line, 2);
  assert.equal(search.replaceFirst('a a a', search.buildMatcher('a', {}), 'b'), 'b a a');
  assert.equal(search.replaceAll('a a a', search.buildMatcher('a', {}), 'b'), 'b b b');
  assert.equal(search.replaceFirst('a', search.buildMatcher('a', {}), '$1'), '$1');
  assert.equal(search.replaceAll('a a', search.buildMatcher('(a)', { regex: true }), '[$1]'), '[a] [a]');
  assert.throws(() => search.buildMatcher('(', { regex: true }), /正则/);
});
