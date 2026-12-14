'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const files = require('../src/main/files');
const database = require('../src/main/database');
const { createWorkspaceService } = require('../src/main/workspace');
const { createDocumentService } = require('../src/main/document-service');

function createContext(options) {
  const opts = options || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-ws-'));
  const confirmDelete = opts.confirmDelete || opts.confirmHandler || null;
  return {
    root,
    async setup() {
      await files.initializeFolders(root);
      const workspace = createWorkspaceService(
        () => root,
        confirmDelete ? { confirmDelete } : {}
      );
      const service = createDocumentService(() => root);
      return { workspace, service };
    },
    cleanup() {
      database.closeAllDatabases();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

test('初始化工程生成 12 个分类与问题跟踪子目录', async () => {
  const ctx = createContext();
  try {
    const result = await files.initializeFolders(ctx.root);
    assert.equal(result.dir, path.resolve(ctx.root));
    assert.equal(result.created.length, 12);
    const entries = fs.readdirSync(ctx.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '.sunset');
    assert.equal(entries.length, 12);
    assert.ok(entries.every((entry) => /^\d{2}_/.test(entry.name)));
    const issue = entries.find((entry) => entry.name.endsWith('问题跟踪'));
    assert.ok(issue);
    const children = fs.readdirSync(path.join(ctx.root, issue.name), { withFileTypes: true });
    assert.equal(children.length, 3);
    for (const child of children) {
      assert.equal(child.isDirectory(), true);
      const names = fs.readdirSync(path.join(ctx.root, issue.name, child.name));
      assert.ok(names.includes(`${child.name}.md`));
    }
  } finally {
    ctx.cleanup();
  }
});

test('文件视图返回递归树，大纲按文档内容解析', async () => {
  const ctx = createContext();
  try {
    const { workspace } = await ctx.setup();
    const created = await files.createMarkdown(ctx.root, path.join(ctx.root, '12_综合目录'), '视图文档');
    fs.writeFileSync(created.filePath, '# 一级\n\n正文\n\n## 二级\n');

    const view = await workspace.getFileView();
    assert.equal(view.tree.length, 12);
    const category = view.tree.find((node) => node.name.endsWith('综合目录'));
    assert.ok(category);
    const doc = category.children.find((node) => node.name === '视图文档');
    assert.ok(doc);
    assert.equal(typeof doc.typeId, 'string');
    assert.equal(Array.isArray(doc.children), true);

    const outline = await workspace.getOutline('12_综合目录', '视图文档');
    assert.deepEqual(outline.items, [
      { level: 1, text: '一级', line: 1 },
      { level: 2, text: '二级', line: 5 }
    ]);
  } finally {
    ctx.cleanup();
  }
});

test('结构化条目新增、读取、更新与删除', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const created = await service.createMarkdown(ctx.root, path.join(ctx.root, '08_测试用例'), '登录用例');
    assert.equal(created.fileName, '登录用例_v0.1.md');
    assert.equal(fs.existsSync(created.filePath), true);

    const inserted = await workspace.patchEntry('08_测试用例', '登录用例', {
      operation: 'insert',
      fields: {
        title: '正确密码登录',
        source: 'SR-001',
        steps: '1. 输入账号密码\n2. 点击登录',
        expected: '进入首页'
      }
    });
    assert.equal(inserted.entry.id, 'TC-001');
    assert.equal(inserted.operation, 'insert');

    const list = await workspace.getEntries('08_测试用例', '登录用例', { includeContent: true });
    assert.equal(list.total, 1);
    assert.equal(list.entries[0].title, '正确密码登录');
    assert.equal(list.entries[0].fields.expected, '进入首页');
    assert.ok(list.entries[0].hash);

    await workspace.patchEntry('08_测试用例', '登录用例', {
      operation: 'update',
      entryId: 'TC-001',
      expectHash: list.entries[0].hash,
      fields: { expected: '进入工作台' }
    });
    const afterUpdate = await workspace.getEntries('08_测试用例', '登录用例', { includeContent: true });
    assert.equal(afterUpdate.entries[0].fields.expected, '进入工作台');

    await assert.rejects(
      workspace.patchEntry('08_测试用例', '登录用例', {
        operation: 'update',
        entryId: 'TC-001',
        expectHash: list.entries[0].hash,
        fields: { expected: '冲突写入' }
      }),
      /hash|修改/
    );

    await workspace.patchEntry('08_测试用例', '登录用例', {
      operation: 'delete',
      entryId: 'TC-001'
    });
    assert.equal((await workspace.getEntries('08_测试用例', '登录用例')).total, 0);
  } finally {
    ctx.cleanup();
  }
});

test('状态只进不退，迭代产生新版本并令旧版本陈旧', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const created = await service.createMarkdown(ctx.root, path.join(ctx.root, '08_测试用例'), '状态流转');
    const category = '08_测试用例';
    const document = '状态流转';
    fs.appendFileSync(created.filePath, '# 状态流转\n\n');

    assert.equal((await workspace.getStatus(category, document)).status, 'editable');
    await workspace.setStatus(category, document, 'review');
    assert.equal((await workspace.getStatus(category, document)).status, 'review');

    await assert.rejects(
      workspace.setStatus(category, document, 'editable'),
      /状态/
    );

    const added = await workspace.addComment(category, document, {
      line: 1,
      quote: '',
      text: '请补充异常分支',
      role: '用户'
    });
    assert.ok(added.comment.id);
    assert.equal(added.commentCount, 1);

    const iterated = await workspace.iterateDocument(category, document);
    assert.equal(iterated.version, '0.2');
    assert.equal(iterated.sourceVersion, '0.1');
    assert.equal((await workspace.getStatus(category, document)).status, 'editable');
    assert.equal((await workspace.getStatus(category, document, '0.1')).status, 'stale');

    await assert.rejects(
      workspace.addComment(category, document, { line: 1, text: '旧版本评论', version: '0.1' }),
      /状态/
    );
  } finally {
    ctx.cleanup();
  }
});

test('GUI 源码保存与 MCP 写入遵守状态、评论与最大版本约束', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const category = '04_架构设计';
    const document = '冲突检测';
    const created = await service.createMarkdown(ctx.root, path.join(ctx.root, category), document);
    fs.writeFileSync(created.filePath, '# 初始\n');

    const snapshot = await service.readMarkdown(ctx.root, created.filePath);
    assert.equal(snapshot.content, '# 初始\n');
    assert.deepEqual(snapshot.comments, []);

    await service.writeMarkdown(ctx.root, created.filePath, '# GUI 修改\n');
    assert.equal(fs.readFileSync(created.filePath, 'utf8'), '# GUI 修改\n');

    await workspace.setStatus(category, document, 'review');
    await assert.rejects(
      workspace.writeSource(category, document, '# MCP 评审写入\n', '0.1'),
      /状态|编辑/
    );
    // GUI 源码模式允许在评审状态保存（无评论时）。
    await service.writeMarkdown(ctx.root, created.filePath, '# GUI 评审保存\n');
    assert.equal(fs.readFileSync(created.filePath, 'utf8'), '# GUI 评审保存\n');

    await workspace.addComment(category, document, { line: 1, text: '评审评论' });
    await assert.rejects(
      service.writeMarkdown(ctx.root, created.filePath, '# 带评论保存\n'),
      /评论/
    );

    const iterated = await workspace.iterateDocument(category, document);
    assert.equal(iterated.version, '0.2');
    await assert.rejects(
      workspace.writeSource(category, document, '# 旧版本写入\n', '0.1'),
      /最大版本|评论/
    );
  } finally {
    ctx.cleanup();
  }
});

test('评论按状态权限保存，GUI 保存会替换评论列表', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const category = '04_架构设计';
    const document = '评论并发';
    const created = await service.createMarkdown(ctx.root, path.join(ctx.root, category), document);
    fs.writeFileSync(created.filePath, '# 评审内容\n');
    const guiComment = { id: 'gui-comment', line: 1, text: 'GUI 评论' };

    await assert.rejects(
      service.saveComments(ctx.root, created.filePath, [guiComment]),
      /评论/
    );

    await workspace.setStatus(category, document, 'review');
    const added = await workspace.addComment(category, document, { line: 1, text: 'MCP 评论' });
    assert.equal(added.commentCount, 1);

    const fresh = await service.readMarkdown(ctx.root, created.filePath);
    assert.deepEqual(fresh.comments.map((item) => item.text), ['MCP 评论']);

    const saved = await service.saveComments(
      ctx.root,
      created.filePath,
      [...fresh.comments, guiComment]
    );
    assert.equal(saved.comments.length, 2);
    assert.deepEqual(
      saved.comments.map((item) => item.text).sort(),
      ['GUI 评论', 'MCP 评论']
    );
    assert.deepEqual(
      (await service.readMarkdown(ctx.root, created.filePath)).comments.map((item) => item.text).sort(),
      ['GUI 评论', 'MCP 评论']
    );
  } finally {
    ctx.cleanup();
  }
});

test('项目记忆增删改查需要删除确认', async () => {
  let confirmCalls = 0;
  const ctx = createContext({
    confirmDelete: async () => {
      confirmCalls += 1;
      return true;
    }
  });
  try {
    const { workspace, service } = await ctx.setup();
    const memory = await files.createMarkdown(ctx.root, path.join(ctx.root, '10_项目记忆'), '项目约定');
    const category = '10_项目记忆';
    const document = '项目约定';

    const added = await service.addMemoryEntryByFile(ctx.root, memory.filePath, {
      title: '包管理器',
      type: '约定',
      tags: 'tooling,node',
      content: '统一使用 pnpm。'
    });
    assert.ok(added.id.startsWith('mem-'));
    assert.equal(added.id.length, 12);

    const list = await service.listMemoryEntriesByFile(ctx.root, memory.filePath);
    assert.equal(list.entries.length, 1);
    assert.equal(list.entries[0].fields.content, '统一使用 pnpm。');
    assert.deepEqual(list.entries[0].tags, ['tooling', 'node']);

    await service.updateMemoryEntryByFile(ctx.root, memory.filePath, added.id, {
      content: '统一使用 pnpm，禁止提交 lockfile 以外的包管理器文件。'
    });
    const updated = await service.listMemoryEntriesByFile(ctx.root, memory.filePath);
    assert.match(updated.entries[0].fields.content, /禁止提交/);

    await workspace.patchEntry(category, document, {
      operation: 'delete',
      entryId: added.id
    });
    assert.equal(confirmCalls, 1);
    assert.equal((await workspace.getEntries(category, document)).total, 0);
  } finally {
    ctx.cleanup();
  }
});

test('删除记忆时拒绝确认会保留条目', async () => {
  const ctx = createContext({ confirmDelete: async () => false });
  try {
    const { workspace } = await ctx.setup();
    await files.createMarkdown(ctx.root, path.join(ctx.root, '10_项目记忆'), '确认测试');
    const category = '10_项目记忆';
    const document = '确认测试';
    const added = await workspace.patchEntry(category, document, {
      operation: 'insert',
      fields: {
        title: '保留项',
        type: '约定',
        tags: '',
        content: '不要删我'
      }
    });
    await assert.rejects(
      workspace.patchEntry(category, document, {
        operation: 'delete',
        entryId: added.entry.id
      }),
      /取消/
    );
    assert.equal((await workspace.getEntries(category, document)).total, 1);
  } finally {
    ctx.cleanup();
  }
});

test('删除文档移入回收站', async () => {
  const ctx = createContext();
  try {
    const { service } = await ctx.setup();
    const created = await service.createMarkdown(ctx.root, path.join(ctx.root, '03_系统需求'), '待删除需求');
    assert.equal(fs.existsSync(created.folderPath), true);
    const result = await service.deleteDirectory(ctx.root, created.folderPath);
    assert.equal(result.deleted, true);
    assert.equal(fs.existsSync(created.folderPath), false);
    assert.deepEqual(await database.listDeleteTasks(ctx.root), []);
  } finally {
    ctx.cleanup();
  }
});

test('写队列超时与源文件读取视图', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const created = await service.createMarkdown(ctx.root, path.join(ctx.root, '12_综合目录'), '问题记录');
    const category = '12_综合目录';
    const document = '问题记录';
    fs.writeFileSync(created.filePath, '第一行\n第二行\n第三行\n');

    const firstPage = await workspace.readSource(category, document, { offset: 1, limit: 2 });
    assert.equal(firstPage.startLine, 1);
    assert.equal(firstPage.endLine, 2);
    assert.deepEqual(firstPage.content.split('\n'), ['第一行', '第二行']);
    assert.equal(firstPage.hasMore, true);
    assert.equal(firstPage.nextOffset, 3);

    const secondPage = await workspace.readSource(category, document, { offset: 2, limit: 2 });
    assert.equal(secondPage.startLine, 2);
    assert.equal(secondPage.endLine, 3);
    assert.deepEqual(secondPage.content.split('\n'), ['第二行', '第三行']);
    assert.equal(secondPage.hasMore, true);
    assert.equal(secondPage.nextOffset, 4);

    const lastPage = await workspace.readSource(category, document, { offset: 4, limit: 2 });
    assert.equal(lastPage.hasMore, false);
    assert.equal(lastPage.nextOffset, null);

    const found = await workspace.searchSource(category, document, { query: '第三' });
    assert.equal(found.matches.length, 1);
    assert.equal(found.matches[0].line, 3);
  } finally {
    ctx.cleanup();
  }
});

test('结构化条目更新与追加保留表格外的正文、子标题与代码块', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const created = await service.createMarkdown(
      ctx.root,
      path.join(ctx.root, '10_项目记忆'),
      '保留附加块'
    );
    const category = '10_项目记忆';
    const document = '保留附加块';

    const added = await workspace.patchEntry(category, document, {
      operation: 'insert',
      title: '架构约定',
      fields: {
        type: '架构',
        content: '初始结论',
        tags: 'arch',
      },
    });

    const extraSection = [
      '',
      '### 补充说明',
      '',
      '这里有一段人工补充的背景。',
      '',
      '```mermaid',
      'flowchart LR',
      '## 假标题',
      '  A --> B',
      '```',
      '',
    ].join('\n');
    fs.appendFileSync(created.filePath, extraSection, 'utf8');

    await workspace.patchEntry(category, document, {
      operation: 'update',
      entryId: added.entry.id,
      fields: { tags: 'arch,core' },
    });
    await workspace.patchEntry(category, document, {
      operation: 'append',
      entryId: added.entry.id,
      text: '追加结论',
    });

    const raw = fs.readFileSync(created.filePath, 'utf8');
    assert.match(raw, /### 补充说明/);
    assert.match(raw, /这里有一段人工补充的背景。/);
    assert.match(raw, /```mermaid\nflowchart LR\n## 假标题\n  A --> B\n```/);

    const list = await workspace.getEntries(category, document, {
      includeContent: true,
    });
    assert.equal(list.total, 1);
    assert.equal(list.entries[0].fields.content, '初始结论\n追加结论');
    assert.deepEqual(list.entries[0].tags, ['arch', 'core']);
  } finally {
    ctx.cleanup();
  }
});

test('closeDatabase 释放单个工作区句柄', async () => {
  const root1 = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-db-1-'));
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-db-2-'));
  try {
    await files.initializeFolders(root1);
    await files.initializeFolders(root2);
    await database.setDocumentStatus(root1, path.join(root1, '01_原始需求', 'A'), 'editable');
    await database.setDocumentStatus(root2, path.join(root2, '01_原始需求', 'B'), 'review');

    database.closeDatabase(root1);
    fs.rmSync(root1, { recursive: true, force: true });
    assert.equal(fs.existsSync(root1), false);

    assert.equal(
      await database.getDocumentStatus(root2, path.join(root2, '01_原始需求', 'B')),
      'review'
    );
  } finally {
    database.closeAllDatabases();
    fs.rmSync(root1, { recursive: true, force: true });
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test('documentService.diffMarkdown 返回版本间行级差异', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const category = '04_架构设计';
    const document = '对比测试';
    const v1 = await service.createMarkdown(
      ctx.root,
      path.join(ctx.root, category),
      document
    );
    await service.writeMarkdown(ctx.root, v1.filePath, '# 标题\n旧行\n');
    await workspace.setStatus(category, document, 'review');
    const v2 = await service.iterateFolder(ctx.root, path.dirname(v1.filePath));
    await service.writeMarkdown(ctx.root, v2.filePath, '# 标题\n新行\n');

    const diff = await service.diffMarkdown(ctx.root, v1.filePath, v2.filePath);
    assert.deepEqual(diff.stats, { added: 1, removed: 1, unchanged: 2 });
    assert.match(diff.unified, /-旧行\n\+新行/);
  } finally {
    ctx.cleanup();
  }
});

test('删除保护拒绝越界 trash_path 且不自动误删 failed 任务的正常目录', async () => {
  const deleteProtection = require('../src/main/storage/delete-protection');
  const ctx = createContext();
  try {
    await ctx.setup();
    const keepDir = path.join(ctx.root, '12_综合目录', '保留目录');
    fs.mkdirSync(keepDir, { recursive: true });
    fs.writeFileSync(path.join(keepDir, 'note.md'), '重要正文', 'utf8');

    await database.createDeleteTask(ctx.root, {
      taskId: 'del-evil-root',
      targetPath: '12_综合目录/保留目录',
      trashPath: '.',
      phase: 'moved',
    });
    await assert.rejects(
      deleteProtection.retryDelete(ctx.root, 'del-evil-root'),
      /路径不安全/
    );
    assert.equal(fs.existsSync(ctx.root), true);
    assert.equal(fs.existsSync(keepDir), true);

    await database.removeDeleteTask(ctx.root, 'del-evil-root');
    await database.createDeleteTask(ctx.root, {
      taskId: 'del-failed-keep',
      targetPath: '12_综合目录/保留目录',
      trashPath: '.sunset/trash/del-failed-keep/保留目录',
      phase: 'failed',
      errorCode: 'EBUSY',
    });

    await deleteProtection.cleanupTrash(ctx.root);
    assert.equal(fs.existsSync(keepDir), true);
    assert.equal(fs.readFileSync(path.join(keepDir, 'note.md'), 'utf8'), '重要正文');
  } finally {
    ctx.cleanup();
  }
});

test('workspace.getInfo 返回文件时间戳且 deleteDirectory 可安全删除空二级目录', async () => {
  const ctx = createContext({ confirmDelete: async () => true });
  try {
    const { workspace, service } = await ctx.setup();
    const category = '12_综合目录/待清理子目录';
    await service.createDirectory(ctx.root, path.join(ctx.root, '12_综合目录'), '待清理子目录');
    const created = await service.createMarkdown(
      ctx.root,
      path.join(ctx.root, '04_架构设计'),
      '时间戳验证'
    );
    const info = await workspace.getInfo('04_架构设计', '时间戳验证', { verbose: true });
    assert.match(info.createdAt, /^\d{4}-\d{2}-\d{2}/);
    assert.match(info.updatedAt, /^\d{4}-\d{2}-\d{2}/);
    assert.equal(typeof created.filePath, 'string');

    const res = await workspace.deleteDirectory(category);
    assert.equal(res.deleted, true);
    assert.equal(fs.existsSync(path.join(ctx.root, category)), false);
  } finally {
    ctx.cleanup();
  }
});
