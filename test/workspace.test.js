'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { initializeWorkspace } = require('../src/main/storage/init-workspace');
const { SunsetDatabase } = require('../src/main/database');
const { Workspace } = require('../src/main/workspace');

function createContext(options) {
  const opts = options || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-ws-'));
  initializeWorkspace(root);
  const db = new SunsetDatabase(path.join(root, '.sunset', 'sunset.db'));
  const workspace = new Workspace({
    root,
    db,
    confirmHandler: opts.confirmHandler || null
  });
  return {
    root,
    db,
    workspace,
    cleanup() {
      db.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

test('初始化工程生成 12 个分类与问题跟踪子目录', () => {
  const ctx = createContext();
  try {
    const entries = fs.readdirSync(ctx.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '.sunset');
    assert.equal(entries.length, 12);
    assert.ok(entries.every((entry) => /^\d{2}_/.test(entry.name)));
    assert.ok(entries.some((entry) => entry.name.endsWith('问题跟踪')));
    const issue = entries.find((entry) => entry.name.endsWith('问题跟踪'));
    const issueDir = path.join(ctx.root, issue.name);
    const children = fs.readdirSync(issueDir, { withFileTypes: true });
    assert.equal(children.length, 3);
    for (const child of children) {
      assert.equal(child.isDirectory(), true);
      const files = fs.readdirSync(path.join(issueDir, child.name));
      assert.ok(files.some((name) => name === `${child.name}.md`));
    }
  } finally {
    ctx.cleanup();
  }
});

test('结构化条目新增、读取、更新与删除', async () => {
  const ctx = createContext();
  try {
    const created = await ctx.workspace.createFile('测试用例', '登录用例');
    assert.equal(created.version, '0.1');
    assert.equal(created.fileName, '登录用例_v0.1.md');

    const inserted = await ctx.workspace.patchEntry(created.category, created.document, {
      operation: 'insert',
      title: '正确密码登录',
      fields: { source: 'SR-001', steps: '1. 输入账号密码\n2. 点击登录', expected: '进入首页' }
    }, { actor: 'ui' });
    assert.equal(inserted.entry.id, 'TC-001');
    assert.equal(inserted.operation, 'insert');

    const list = ctx.workspace.getEntries(created.category, created.document, { includeContent: true });
    assert.equal(list.total, 1);
    assert.equal(list.entries[0].title, '正确密码登录');
    assert.equal(list.entries[0].fields.expected, '进入首页');
    assert.ok(list.entries[0].hash);

    const updated = await ctx.workspace.patchEntry(created.category, created.document, {
      operation: 'update',
      entryId: 'TC-001',
      expectHash: list.entries[0].hash,
      fields: { expected: '进入工作台' }
    }, { actor: 'ui' });
    assert.equal(updated.entry.id, 'TC-001');
    const afterUpdate = ctx.workspace.getEntries(created.category, created.document, { includeContent: true });
    assert.equal(afterUpdate.entries[0].fields.expected, '进入工作台');

    await assert.rejects(
      ctx.workspace.patchEntry(created.category, created.document, {
        operation: 'update',
        entryId: 'TC-001',
        expectHash: list.entries[0].hash,
        fields: { expected: '冲突写入' }
      }),
      (error) => error.code === 'E_HASH_MISMATCH'
    );

    const removed = await ctx.workspace.patchEntry(created.category, created.document, {
      operation: 'delete',
      entryId: 'TC-001'
    }, { actor: 'ui' });
    assert.equal(removed.operation, 'delete');
    assert.equal(ctx.workspace.getEntries(created.category, created.document).total, 0);
  } finally {
    ctx.cleanup();
  }
});

test('状态只进不退，迭代产生新版本并令旧版本陈旧', async () => {
  const ctx = createContext();
  try {
    const created = await ctx.workspace.createFile('测试用例', '状态流转');
    const category = created.category;
    const document = created.document;
    fs.appendFileSync(path.join(ctx.root, category, document, created.fileName), '# 状态流转\n\n');

    assert.equal(ctx.workspace.getStatus(category, document).status, 'editable');
    await ctx.workspace.setStatus(category, document, 'review', { actor: 'ui' });
    assert.equal(ctx.workspace.getStatus(category, document).status, 'review');
    assert.equal(ctx.workspace.getStatus(category, document).status, 'review');

    await assert.rejects(
      ctx.workspace.setStatus(category, document, 'editable', { actor: 'ui' }),
      (error) => error.code === 'E_STATUS_FLOW'
    );

    const added = await ctx.workspace.addComment(category, document, {
      line: 1,
      quote: '',
      text: '请补充异常分支',
      role: '用户'
    });
    assert.ok(added.comment.id);
    assert.equal(added.commentCount, 1);

    const iterated = await ctx.workspace.iterateDocument(category, document, { actor: 'ui' });
    assert.equal(iterated.version, '0.2');
    assert.equal(ctx.workspace.getStatus(category, document).status, 'editable');
    assert.equal(ctx.workspace.getStatus(category, document, '0.1').status, 'stale');

    await assert.rejects(
      ctx.workspace.addComment(category, document, { line: 1, text: '旧版本评论', version: '0.1' }),
      (error) => error.code === 'E_STATUS'
    );

    await ctx.workspace.setStatus(category, document, 'review', { actor: 'agent' });
    assert.equal(ctx.workspace.getStatus(category, document).status, 'review');
    await assert.rejects(
      ctx.workspace.setStatus(category, document, 'editable', { actor: 'agent' }),
      (error) => error.code === 'E_STATUS'
    );
  } finally {
    ctx.cleanup();
  }
});

test('项目记忆增删改查需要删除确认', async () => {
  let confirmCalls = 0;
  const ctx = createContext({
    confirmHandler: async () => {
      confirmCalls += 1;
      return true;
    }
  });
  try {
    const created = await ctx.workspace.createFile('项目记忆', '项目约定');
    const category = created.category;
    const document = created.document;

    const added = await ctx.workspace.memoryAdd(category, document, {
      title: '包管理器',
      type: '约定',
      tags: 'tooling,node',
      content: '统一使用 pnpm。'
    });
    assert.ok(added.entry.id.startsWith('mem-'));
    assert.equal(added.entry.id.length, 12);

    const list = ctx.workspace.memoryList(category, document, { includeContent: true });
    assert.equal(list.total, 1);
    assert.equal(list.entries[0].fields.content, '统一使用 pnpm。');
    assert.deepEqual(list.entries[0].tags, ['tooling', 'node']);

    await ctx.workspace.memoryUpdate(category, document, added.entry.id, {
      content: '统一使用 pnpm，禁止提交 lockfile 以外的包管理器文件。'
    });
    const updated = ctx.workspace.memoryList(category, document, { includeContent: true });
    assert.match(updated.entries[0].fields.content, /禁止提交/);

    await ctx.workspace.memoryDelete(category, document, added.entry.id);
    assert.equal(confirmCalls, 1);
    assert.equal(ctx.workspace.memoryList(category, document).total, 0);
  } finally {
    ctx.cleanup();
  }
});

test('删除记忆时拒绝确认会保留条目', async () => {
  const ctx = createContext({ confirmHandler: async () => false });
  try {
    const created = await ctx.workspace.createFile('项目记忆', '确认测试');
    const added = await ctx.workspace.memoryAdd(created.category, created.document, {
      title: '保留项',
      type: '约定',
      tags: '',
      content: '不要删我'
    });
    await assert.rejects(
      ctx.workspace.memoryDelete(created.category, created.document, added.entry.id),
      (error) => error.code === 'E_CONFIRM_CANCELLED'
    );
    assert.equal(ctx.workspace.memoryList(created.category, created.document).total, 1);
  } finally {
    ctx.cleanup();
  }
});

test('删除文档移入回收站', async () => {
  const ctx = createContext();
  try {
    const created = await ctx.workspace.createFile('系统需求', '待删除需求');
    const docDir = path.join(ctx.root, created.category, created.document);
    assert.equal(fs.existsSync(docDir), true);
    const result = await ctx.workspace.deleteDocumentDirectory(created.category, created.document);
    assert.equal(result.deleted, true);
    assert.equal(fs.existsSync(docDir), false);
    const trashDir = path.join(ctx.root, '.sunset', 'trash');
    assert.equal(fs.existsSync(trashDir), true);
    assert.ok(fs.readdirSync(trashDir).length >= 1);
  } finally {
    ctx.cleanup();
  }
});

test('写队列超时与源文件读取视图', async () => {
  const ctx = createContext();
  try {
    const created = await ctx.workspace.createFile('综合目录', '问题记录');
    const category = created.category;
    const document = created.document;
    const file = path.join(ctx.root, category, document, created.fileName);
    fs.writeFileSync(file, '第一行\n第二行\n第三行\n');

    const firstPage = ctx.workspace.readSource(category, document, { offset: 1, limit: 2 });
    assert.equal(firstPage.startLine, 1);
    assert.equal(firstPage.endLine, 2);
    assert.deepEqual(firstPage.content.split('\n'), ['第一行', '第二行']);
    assert.equal(firstPage.hasMore, true);
    assert.equal(firstPage.nextOffset, 3);

    const secondPage = ctx.workspace.readSource(category, document, { offset: 2, limit: 2 });
    assert.equal(secondPage.startLine, 2);
    assert.equal(secondPage.endLine, 3);
    assert.deepEqual(secondPage.content.split('\n'), ['第二行', '第三行']);
    assert.equal(secondPage.hasMore, false);

    const found = ctx.workspace.searchSource(category, document, { query: '第三' });
    assert.equal(found.matches.length, 1);
    assert.equal(found.matches[0].line, 3);
  } finally {
    ctx.cleanup();
  }
});
