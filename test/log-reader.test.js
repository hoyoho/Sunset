const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  INDEX_STRIDE,
  readLogWindow,
  readLogLine,
  searchLogFile,
  invalidateLogIndex,
} = require('../src/main/storage/log-reader');

async function withTempWorkspace(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sunset-log-reader-'));
  try {
    await fn(root);
  } finally {
    invalidateLogIndex(root);
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('readLogWindow 处理空文件、纯 BOM、CRLF 与无末尾换行', async () => {
  await withTempWorkspace(async (root) => {
    const emptyPath = path.join(root, 'empty.jsonl');
    await fs.writeFile(emptyPath, '', 'utf8');
    const emptyRes = await readLogWindow(root, emptyPath, null);
    assert.equal(emptyRes.totalLines, 0);
    assert.deepEqual(emptyRes.lines, []);
    assert.equal(emptyRes.hasMoreBefore, false);
    assert.equal(emptyRes.hasMoreAfter, false);

    const bomOnlyPath = path.join(root, 'bom.jsonl');
    await fs.writeFile(bomOnlyPath, '\uFEFF', 'utf8');
    const bomRes = await readLogWindow(root, bomOnlyPath);
    assert.equal(bomRes.totalLines, 0);
    assert.deepEqual(bomRes.lines, []);

    const crlfPath = path.join(root, 'crlf.jsonl');
    await fs.writeFile(crlfPath, '\uFEFF{"n":1}\r\n{"n":2}\r\n{"n":3}', 'utf8');
    const crlfRes = await readLogWindow(root, crlfPath, { startLine: 1, limit: 10 });
    assert.equal(crlfRes.totalLines, 3);
    assert.deepEqual(
      crlfRes.lines.map((l) => [l.line, l.text]),
      [
        [1, '{"n":1}'],
        [2, '{"n":2}'],
        [3, '{"n":3}'],
      ]
    );
  });
});

test('readLogWindow 跨多个稀疏索引检查点（>400行）随机定位与 fromEnd 读取准确', async () => {
  await withTempWorkspace(async (root) => {
    const logPath = path.join(root, 'session.jsonl');
    const total = INDEX_STRIDE * 3 + 45; // 429 行
    const rows = [];
    for (let i = 1; i <= total; i += 1) {
      rows.push(JSON.stringify({ idx: i, text: `中文行内容-${i}-🚀` }));
    }
    await fs.writeFile(logPath, `${rows.join('\n')}\n`, 'utf8');

    // 首窗
    const first = await readLogWindow(root, logPath, { startLine: 1, limit: 50 });
    assert.equal(first.totalLines, total);
    assert.equal(first.startLine, 1);
    assert.equal(first.endLine, 50);
    assert.equal(first.hasMoreBefore, false);
    assert.equal(first.hasMoreAfter, true);
    assert.equal(first.lines[0].text, rows[0]);

    // 跨第 2 个检查点随机定位（命中索引缓存）
    const mid = await readLogWindow(root, logPath, { startLine: 260, limit: 40 });
    assert.equal(mid.startLine, 260);
    assert.equal(mid.endLine, 299);
    assert.equal(mid.hasMoreBefore, true);
    assert.equal(mid.hasMoreAfter, true);
    assert.equal(mid.lines[0].line, 260);
    assert.equal(mid.lines[0].text, rows[259]);
    assert.equal(mid.lines[39].line, 299);
    assert.equal(mid.lines[39].text, rows[298]);

    // fromEnd 末尾读取
    const tail = await readLogWindow(root, logPath, { fromEnd: true, limit: 30 });
    assert.equal(tail.startLine, total - 29);
    assert.equal(tail.endLine, total);
    assert.equal(tail.hasMoreBefore, true);
    assert.equal(tail.hasMoreAfter, false);
    assert.equal(tail.lines[tail.lines.length - 1].text, rows[total - 1]);

    // 追加新行后自动失效索引缓存并读到新末尾
    const extra = JSON.stringify({ idx: total + 1, text: '新增尾部事件' });
    await fs.appendFile(logPath, `${extra}\n`, 'utf8');
    const tailAfter = await readLogWindow(root, logPath, { fromEnd: true, limit: 5 });
    assert.equal(tailAfter.totalLines, total + 1);
    assert.equal(tailAfter.lines[tailAfter.lines.length - 1].text, extra);
  });
});

test('readLogWindow 与 readLogLine 正确折叠与展开超长单行（含中文与 Emoji 无乱码/断代理对）', async () => {
  await withTempWorkspace(async (root) => {
    const logPath = path.join(root, 'huge-line.jsonl');
    // 构造超过 80KB 的单行（包含多字节中文 + UTF-16 代理对 Emoji）
    const chunk = '你好世界🚀测试日志数据';
    const hugePayload = chunk.repeat(4000); // > 80KB UTF-8
    const line2 = JSON.stringify({ line: 2, payload: hugePayload, marker: 'END_MARKER_999' });
    await fs.writeFile(logPath, `{"line":1}\r\n${line2}\r\n{"line":3}\r\n`, 'utf8');

    const win = await readLogWindow(root, logPath, {
      startLine: 1,
      limit: 10,
      maxLineChars: 1024,
    });
    assert.equal(win.totalLines, 3);
    assert.equal(win.lines[0].truncated, false);
    assert.equal(win.lines[1].truncated, true);
    assert.equal(win.lines[1].fullBytes, Buffer.byteLength(line2, 'utf8'));
    assert.ok(!win.lines[1].text.includes('\uFFFD'), '不应产生 UTF-8 替换乱码符');
    assert.ok(win.lines[1].text.includes('END_MARKER_999'), '尾部预览应保留行尾关键标识');
    // 不应存在孤立 UTF-16 代理项
    for (let i = 0; i < win.lines[1].text.length; i += 1) {
      const code = win.lines[1].text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = win.lines[1].text.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, '不应切裂高代理对');
        i += 1;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), '不应出现孤立低代理项');
      }
    }

    // 按需精准展开第 2 行完整内容
    const full = await readLogLine(root, logPath, 2);
    assert.equal(full.line, 2);
    assert.equal(full.truncated, false);
    assert.equal(full.text, line2);

    // 越界行号应报错
    await assert.rejects(() => readLogLine(root, logPath, 4), /超出范围/);
    await assert.rejects(() => readLogLine(root, logPath, 0), /大于等于 1/);
  });
});

test('searchLogFile 跨 64KB 缓冲流式全量搜索、大小写/全词/正则与精确上限判定', async () => {
  await withTempWorkspace(async (root) => {
    const logPath = path.join(root, 'search.jsonl');
    const lines = [];
    for (let i = 1; i <= 500; i += 1) {
      // 每行约 300 字节，500 行 ~150KB，跨多个 64KB 缓冲边界
      const pad = '中文填充文本'.repeat(20);
      const tag = i === 10 || i === 250 || i === 499 ? 'NEEDLE_TOKEN' : 'other_token';
      lines.push(JSON.stringify({ line: i, tag, pad }));
    }
    await fs.writeFile(logPath, `\uFEFF${lines.join('\n')}\n`, 'utf8');

    // 普通忽略大小写搜索
    const res = await searchLogFile(root, logPath, { query: 'needle_token' });
    assert.equal(res.totalMatches, 3);
    assert.equal(res.truncated, false);
    assert.deepEqual(
      res.matches.map((m) => m.line),
      [10, 250, 499]
    );
    // 验证返回的列偏移与原文 1:1 匹配
    for (const m of res.matches) {
      const rawLine = lines[m.line - 1];
      assert.equal(rawLine.slice(m.start, m.end), 'NEEDLE_TOKEN');
    }

    // 大小写敏感
    const sensitive = await searchLogFile(root, logPath, {
      query: 'needle_token',
      caseSensitive: true,
    });
    assert.equal(sensitive.totalMatches, 0);

    // 正则搜索
    const regexRes = await searchLogFile(root, logPath, {
      query: '"line":(10|499)\\b',
      regex: true,
    });
    assert.equal(regexRes.totalMatches, 2);
    assert.deepEqual(
      regexRes.matches.map((m) => m.line),
      [10, 499]
    );

    // 命中数恰好等于 maxMatches 时不应误报 truncated: true
    const exactCap = await searchLogFile(root, logPath, {
      query: 'NEEDLE_TOKEN',
      maxMatches: 3,
    });
    assert.equal(exactCap.totalMatches, 3);
    assert.equal(exactCap.truncated, false);

    // 存在第 maxMatches + 1 处命中时正确报告 truncated: true
    const overCap = await searchLogFile(root, logPath, {
      query: 'NEEDLE_TOKEN',
      maxMatches: 2,
    });
    assert.equal(overCap.totalMatches, 2);
    assert.equal(overCap.truncated, true);

    // 非法正则与 ReDoS 嵌套量词/分支拒绝
    await assert.rejects(
      () => searchLogFile(root, logPath, { query: '[unclosed', regex: true }),
      /正则无效/
    );
    for (const redos of ['(a+)+$', '(a|a)+$', '(a?a?)+$']) {
      await assert.rejects(
        () => searchLogFile(root, logPath, { query: redos, regex: true }),
        /正则复杂度过高/
      );
    }

    // 常见有界正则（IPv4、时间戳、JSON 花括号）不应被误杀
    const ipv4Res = await searchLogFile(root, logPath, {
      query: '(\\d{1,3}\\.){3}\\d{1,3}',
      regex: true,
    });
    assert.equal(ipv4Res.aborted, false);
    const jsonBraceRes = await searchLogFile(root, logPath, {
      query: '({"line":10,)+',
      regex: true,
    });
    assert.equal(jsonBraceRes.totalMatches, 1);

    // 多窗口 scopeId 隔离：不同窗口并发搜索同一文件互不中断
    const [winA, winB] = await Promise.all([
      searchLogFile(root, logPath, { query: 'NEEDLE_TOKEN', scopeId: 'win-1', searchSeq: 1 }),
      searchLogFile(root, logPath, { query: 'NEEDLE_TOKEN', scopeId: 'win-2', searchSeq: 1 }),
    ]);
    assert.equal(winA.aborted, false);
    assert.equal(winB.aborted, false);
    assert.equal(winA.totalMatches, 3);
    assert.equal(winB.totalMatches, 3);
  });
});

test('log-reader 安全边界：拒绝越界路径、.sunset 元目录与非文档扩展名', async () => {
  await withTempWorkspace(async (root) => {
    const metaDir = path.join(root, '.sunset');
    await fs.mkdir(metaDir, { recursive: true });
    const metaFile = path.join(metaDir, 'leak.jsonl');
    await fs.writeFile(metaFile, '{"secret":1}\n', 'utf8');

    const jsonFile = path.join(root, 'config.json');
    await fs.writeFile(jsonFile, '{"a":1}\n', 'utf8');

    await assert.rejects(() => readLogWindow(root, metaFile));
    await assert.rejects(() => searchLogFile(root, metaFile, { query: 'secret' }));
    await assert.rejects(() => readLogWindow(root, jsonFile));
    await assert.rejects(() => readLogLine(root, path.join(root, '..', 'outside.jsonl'), 1));
  });
});
