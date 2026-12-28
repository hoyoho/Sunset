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

test('初始化工程生成 13 个分类与问题跟踪子目录', async () => {
  const ctx = createContext();
  try {
    const result = await files.initializeFolders(ctx.root);
    assert.equal(result.dir, path.resolve(ctx.root));
    assert.equal(result.created.length, 13);
    const entries = fs.readdirSync(ctx.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '.sunset');
    assert.equal(entries.length, 13);
    assert.ok(entries.some((entry) => entry.name === '13_会话历史'));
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
    assert.equal(view.tree.length, 13);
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
    await assert.rejects(
      service.writeMarkdown(ctx.root, created.filePath, '# GUI 评审保存\n'),
      { code: 'DOCUMENT_READ_ONLY' }
    );
    assert.equal(fs.readFileSync(created.filePath, 'utf8'), '# GUI 修改\n');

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

test('桌面端和 MCP 并发编辑保留双方独立改动，冲突时不覆盖未确认的版本', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const category = '04_架构设计';
    const name = '支付网关';
    const { filePath } = await service.createMarkdown(ctx.root, path.join(ctx.root, category), name);
    const base = '# 设计\n超时 3000ms\n\n记录失败日志\n';
    await workspace.writeSource(category, name, base);
    await workspace.patchSource(category, name, { oldString: '3000ms', newString: '5000ms' });
    const draft = base.replace('日志', '日志和请求编号');
    const merged = await service.writeMarkdown(ctx.root, filePath, draft, base);
    assert.equal(merged.merged, true);
    assert.equal(merged.content, draft.replace('3000ms', '5000ms'));
    assert.equal(fs.readFileSync(filePath, 'utf8'), merged.content);

    const local = base.replace('3000ms', '7000ms');
    const conflict = await service.writeMarkdown(ctx.root, filePath, local, base);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.diskContent, merged.content);
    assert.match(conflict.diff, /-超时 5000ms/);
    assert.match(conflict.diff, /\+超时 7000ms/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), merged.content);

    const newer = merged.content + '调用审计\n';
    await workspace.writeSource(category, name, newer);
    const retry = await service.writeMarkdown(ctx.root, filePath, local, conflict.diskContent, true);
    assert.equal(retry.conflict, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), newer);
    await service.writeMarkdown(ctx.root, filePath, local, retry.diskContent, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), local);
  } finally {
    ctx.cleanup();
  }
});

test('桌面状态操作仅显示下一步，基线不可写且旧快照不能推进新版本状态', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const category = '04_架构设计';
    const name = '基线保护';
    const { filePath, folderPath } = await service.createMarkdown(ctx.root, path.join(ctx.root, category), name);
    const next = (status) => service.getCapabilities(ctx.root, folderPath, status).state.nextStatus;
    assert.equal(next('editable'), 'review');
    assert.equal(next('review'), 'baseline');
    assert.equal(next('baseline'), null);
    assert.equal(next('stale'), null);
    await assert.rejects(service.setDocumentState(ctx.root, folderPath, 'baseline'), /评审/);
    await service.setDocumentState(ctx.root, folderPath, 'review', filePath);
    await service.setDocumentState(ctx.root, folderPath, 'baseline', filePath);
    const base = fs.readFileSync(filePath, 'utf8');
    await assert.rejects(service.writeMarkdown(ctx.root, filePath, '修改', base, true), { code: 'DOCUMENT_READ_ONLY' });
    await assert.rejects(workspace.writeSource(category, name, '修改'), { code: 'DOCUMENT_READ_ONLY' });
    assert.equal(fs.readFileSync(filePath, 'utf8'), base);
    await workspace.iterateDocument(category, name);
    await assert.rejects(service.setDocumentState(ctx.root, folderPath, 'review', filePath), /最新快照/);
    assert.equal((await workspace.getStatus(category, name)).status, 'editable');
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
    assert.match(added.id, /^mem-[0-9a-f]{12}$/);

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

test('workspace.archiveSession 写入 13_会话历史并隔离记忆检索，checkpoint 支持 archiveRef 与旧库迁移', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const ctx = createContext();
  try {
    // 在调用 ensureDatabase 前先建一个不带 archive_ref 列的旧版库，验证自动迁移
    const metaDir = path.join(ctx.root, '.sunset');
    fs.mkdirSync(metaDir, { recursive: true });
    const legacyDb = new DatabaseSync(path.join(metaDir, 'sunset.db'));
    legacyDb.exec(`
      CREATE TABLE document_states (folder_path TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE comments (comment_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, line INTEGER NOT NULL, quote TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'agent', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE delete_tasks (task_id TEXT PRIMARY KEY, target_path TEXT NOT NULL, trash_path TEXT NOT NULL, phase TEXT NOT NULL, error_code TEXT NOT NULL DEFAULT '', error_message TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE mcp_settings (id INTEGER PRIMARY KEY, ip TEXT NOT NULL, port INTEGER NOT NULL, enabled INTEGER NOT NULL, auth_token TEXT NOT NULL DEFAULT '');
      CREATE TABLE memory_checkpoints (
        role TEXT NOT NULL, task_key TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '', completed TEXT NOT NULL DEFAULT '',
        current_state TEXT NOT NULL DEFAULT '', next_steps TEXT NOT NULL DEFAULT '',
        blockers TEXT NOT NULL DEFAULT '', open_files TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL, PRIMARY KEY (role, task_key)
      );
    `);
    legacyDb.close();

    const { workspace } = await ctx.setup();
    // 初始化应包含 13_会话历史；同时验证手工删掉后 archiveSession 仍能懒创建恢复
    assert.equal(fs.existsSync(path.join(ctx.root, '13_会话历史')), true);
    fs.rmSync(path.join(ctx.root, '13_会话历史'), { recursive: true, force: true });

    const first = await workspace.archiveSession({
      sessionId: 'sess/alpha:01',
      document: 'transcript',
      content: '## [001] User\n\n排查构建报错\n\n## [002] Assistant\n\nERROR_TOKEN_99',
    });
    assert.equal(first.status, 'created');
    assert.equal(first.fileName, 'transcript.jsonl');
    assert.equal(first.archiveRef, '13_会话历史/sess_alpha_01/transcript');
    assert.equal(first.startLine, 1);

    const second = await workspace.archiveSession({
      sessionId: 'sess/alpha:01',
      document: 'transcript',
      mode: 'append',
      content: '## [003] Tool\n\nALL_GREEN',
    });
    assert.equal(second.status, 'appended');
    assert.equal(second.startLine, first.totalLines + 1);
    assert.ok(second.endLine > second.startLine);

    const hit = await workspace.searchSource(first.category, 'transcript', {
      query: 'ERROR_TOKEN_99',
    });
    assert.equal(hit.total, 1);

    // 确认不会污染 10_项目记忆检索
    const memHit = await workspace.searchMemory({ query: 'ERROR_TOKEN_99' });
    assert.equal(memHit.total, 0);

    // 验证 checkpoint archiveRef 存储与简报透出
    await workspace.saveCheckpoint({
      role: 'DEV',
      taskKey: 'auto-compaction',
      goal: '验证归档关联',
      archiveRef: first.archiveRef,
    });
    const brief = await workspace.getContextBrief({ role: 'DEV' });
    assert.equal(brief.checkpoint?.archiveRef, '13_会话历史/sess_alpha_01/transcript');

    // 验证 format: 'jsonl' 严格 1:1 行号对齐（不加 # 标题、单换行追加）
    const j1 = await workspace.archiveSession({
      sessionId: 'sess/jsonl:01',
      document: 'transcript',
      mode: 'append',
      format: 'jsonl',
      content: JSON.stringify({ step_index: 0, role: 'user', content: 'line-0' }),
    });
    const j2 = await workspace.archiveSession({
      sessionId: 'sess/jsonl:01',
      document: 'transcript',
      mode: 'append',
      format: 'jsonl',
      content: JSON.stringify({ step_index: 1, role: 'assistant', content: 'line-1' }),
    });
    assert.equal(j1.startLine, 1);
    assert.equal(j1.totalLines, 1);
    assert.equal(j1.fileName, 'transcript.jsonl');
    assert.equal(j2.startLine, 2);
    assert.equal(j2.totalLines, 2);
    assert.equal(
      fs.existsSync(path.join(ctx.root, '13_会话历史', 'sess_jsonl_01', 'transcript', 'transcript.jsonl')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(ctx.root, '13_会话历史', 'sess_jsonl_01', 'transcript', 'transcript.md')),
      false
    );
    const jRead = await workspace.readSource(j1.category, 'transcript', { offset: 2, limit: 1 });
    assert.equal(JSON.parse(jRead.content).step_index, 1);

    const jReplace = await workspace.archiveSession({
      sessionId: 'sess/jsonl:01',
      document: 'transcript',
      mode: 'replace',
      format: 'jsonl',
      content: JSON.stringify({ step_index: 0, role: 'user', content: 'rewound-0' }),
    });
    assert.equal(jReplace.totalLines, 1);
    const jReadAfter = await workspace.readSource(j1.category, 'transcript', { offset: 1, limit: 1 });
    assert.equal(JSON.parse(jReadAfter.content).content, 'rewound-0');

    // 验证 13_会话历史 仅识别 .jsonl，不再兼容 .md，且 listAssets 不列出 .jsonl 主文件
    const mdIgnoredFolder = path.join(ctx.root, '13_会话历史', 'sess_only_md', 'transcript');
    fs.mkdirSync(mdIgnoredFolder, { recursive: true });
    fs.writeFileSync(path.join(mdIgnoredFolder, 'transcript.md'), '{"ignored":true}\n', 'utf8');
    await assert.rejects(
      () => workspace.readSource('13_会话历史/sess_only_md', 'transcript'),
      (err) => err.code === 'NO_DOCUMENT_VERSION'
    );
    const jsonlAssets = await workspace.listAssets('13_会话历史/sess_jsonl_01', 'transcript');
    assert.deepEqual(jsonlAssets.assets, []);
  } finally {
    ctx.cleanup();
  }
});

test('版本目录 _vX.Y 物理隔离、文档叶子终止递归与老版平铺目录兼容迭代', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();
    const category = '04_架构设计';

    // 1. 新建版本化文档自动落盘到 _v0.1/ 子目录，且在文档叶子节点终止目录树递归
    const created = await service.createMarkdown(
      ctx.root,
      path.join(ctx.root, category),
      '系统架构'
    );
    assert.equal(path.basename(path.dirname(created.filePath)), '_v0.1');
    assert.equal(created.fileName, '系统架构_v0.1.md');

    const imgDir = path.join(path.dirname(created.filePath), 'images');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(path.dirname(created.filePath), 'aaa.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]));
    fs.writeFileSync(path.join(imgDir, 'sub.svg'), '<svg></svg>', 'utf8');

    const view = await workspace.getFileView();
    const archNode = view.tree.find((n) => n.name === category);
    const docNode = archNode.children.find((n) => n.name === '系统架构');
    assert.ok(docNode);
    assert.deepEqual(docNode.children, []);

    // 2. 迭代产生 _v0.2/ 并独立继承附件；覆盖 v0.2 图片不影响 v0.1 基线原图
    await service.writeMarkdown(ctx.root, created.filePath, '# 架构\n![图](./aaa.png)\n');
    await workspace.setStatus(category, '系统架构', 'review');
    const v2 = await workspace.iterateDocument(category, '系统架构');
    assert.equal(v2.version, '0.2');
    const v2Dir = path.join(ctx.root, category, '系统架构', '_v0.2');
    assert.equal(fs.existsSync(path.join(v2Dir, '系统架构_v0.2.md')), true);
    assert.equal(fs.existsSync(path.join(v2Dir, 'images', 'sub.svg')), true);

    fs.writeFileSync(path.join(v2Dir, 'aaa.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]));
    const v1Bytes = fs.readFileSync(path.join(path.dirname(created.filePath), 'aaa.png'));
    const v2Bytes = fs.readFileSync(path.join(v2Dir, 'aaa.png'));
    assert.notEqual(v1Bytes[8], v2Bytes[8]);

    // 3. 禁止新建 _v0.1 等保留名目录或文件
    await assert.rejects(
      workspace.createFile(category, '_v0.1'),
      /版本保留名/
    );
    await assert.rejects(
      workspace.createDirectory('12_综合目录', '_v1.0'),
      /版本保留名/
    );

    // 4. 老版平铺 doc_v0.1.md 兼容扫描/读取，迭代自动升级至 _v0.2/ 并继承同级附件
    const legacyDir = path.join(ctx.root, category, '历史文档');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, '历史文档_v0.1.md'), '# 历史\n![legacy](./aaa.png)\n', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'aaa.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]));
    const legacyV2 = await workspace.iterateDocument(category, '历史文档');
    assert.equal(legacyV2.version, '0.2');
    assert.equal(
      fs.existsSync(path.join(legacyDir, '_v0.2', '历史文档_v0.2.md')),
      true
    );
    assert.equal(fs.existsSync(path.join(legacyDir, '_v0.2', 'aaa.png')), true);
  } finally {
    ctx.cleanup();
  }
});

test('系统检视回归：listFolders 杂项 .md 不遮蔽子树、createMarkdown 不遮蔽平铺旧版、saveAssetByFile 与符号链接护栏', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();

    // 1. 顶层分类与中间子目录放置 README.md 时，不能剪掉下层子文档
    const memCategoryDir = path.join(ctx.root, '10_项目记忆');
    const sharedDir = path.join(memCategoryDir, '共享');
    fs.writeFileSync(path.join(memCategoryDir, 'README.md'), '# 分类说明\n', 'utf8');
    fs.writeFileSync(path.join(sharedDir, 'README.md'), '# 共享目录说明\n', 'utf8');
    await service.createMarkdown(ctx.root, sharedDir, '架构约定');

    const treeView = await workspace.getFileView();
    const memNode = treeView.tree.find((n) => n.name === '10_项目记忆');
    const sharedNode = memNode.children.find((n) => n.name === '共享');
    assert.ok(sharedNode, '顶层 README.md 不应导致 共享 子目录丢失');
    const docNode = sharedNode.children.find((n) => n.name === '架构约定');
    assert.ok(docNode, '中间目录 README.md 不应导致 架构约定 子文档丢失');

    // 2. 老版平铺 doc_v0.1.md 已存在时，createMarkdown 不得在 _v0.1/ 下新建空文件遮蔽原文
    const legacyDir = path.join(ctx.root, '04_架构设计', '历史平铺');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, '历史平铺_v0.1.md'), '# 重要正文\n', 'utf8');
    await assert.rejects(
      service.createMarkdown(ctx.root, path.join(ctx.root, '04_架构设计'), '历史平铺'),
      /同名文件已存在/
    );

    // 3. saveAssetByFile 禁止 sourcePath 与已冻结版本写入；diffMarkdown 返回 assetChanges
    const doc1 = await service.createMarkdown(
      ctx.root,
      path.join(ctx.root, '04_架构设计'),
      '附件护栏'
    );
    const png1 = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('V1'),
    ]);
    await assert.rejects(
      service.saveAssetByFile(ctx.root, doc1.filePath, {
        name: 'hack.txt',
        sourcePath: path.join(ctx.root, '10_项目记忆', 'README.md'),
      }),
      /sourcePath|禁止/
    );
    const savedV1 = await service.saveAssetByFile(ctx.root, doc1.filePath, {
      name: 'sub/pic.png',
      dataBase64: png1.toString('base64'),
    });
    assert.equal(savedV1.name, 'sub/pic.png');

    await workspace.setStatus('04_架构设计', '附件护栏', 'review');
    await assert.rejects(
      service.saveAssetByFile(ctx.root, doc1.filePath, {
        name: 'sub/pic2.png',
        dataBase64: png1.toString('base64'),
      }),
      /当前状态不可编辑/
    );

    const v2 = await service.iterateFolder(
      ctx.root,
      path.join(ctx.root, '04_架构设计', '附件护栏')
    );
    const png2 = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('V2_UPDATED'),
    ]);
    await service.saveAssetByFile(ctx.root, v2.filePath, {
      name: 'sub/pic.png',
      dataBase64: png2.toString('base64'),
      overwrite: true,
    });
    const guiDiff = await service.diffMarkdown(ctx.root, doc1.filePath, v2.filePath);
    assert.equal(guiDiff.assetChanges.length, 1);
    assert.equal(guiDiff.assetChanges[0].change, 'modified');

    // delete_asset 删除嵌套文件后自动清理空子目录
    await workspace.deleteAsset('04_架构设计', '附件护栏', { name: 'sub/pic.png' });
    assert.equal(
      fs.existsSync(path.join(path.dirname(v2.filePath), 'sub')),
      false
    );

    // 4. 拦截版本目录内部通过 symlink/junction 逃逸到上一版本的路径
    const escapeLink = path.join(path.dirname(v2.filePath), 'escape_v1');
    let symlinkSupported = true;
    try {
      fs.symlinkSync(
        path.dirname(doc1.filePath),
        escapeLink,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        symlinkSupported = false;
      } else {
        throw err;
      }
    }
    if (symlinkSupported) {
      await assert.rejects(
        workspace.readAsset('04_架构设计', '附件护栏', {
          name: 'escape_v1/sub/pic.png',
        }),
        /不在当前目录内/
      );

      // 5. 父目录符号链接指向 .sunset 时，sourcePath 也必须被 realpath 拦截
      const metaLinkDir = path.join(ctx.root, 'link_to_meta');
      fs.mkdirSync(path.join(ctx.root, '.sunset'), { recursive: true });
      fs.writeFileSync(path.join(ctx.root, '.sunset', 'secret.json'), '{"k":1}', 'utf8');
      fs.symlinkSync(
        path.join(ctx.root, '.sunset'),
        metaLinkDir,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      await assert.rejects(
        workspace.saveAsset('04_架构设计', '附件护栏', {
          name: 'leak.json',
          sourcePath: path.join(metaLinkDir, 'secret.json'),
        }),
        /元数据目录/
      );
    }

    // 6. 中文全角空格 \u3000 文件名应正确 UTF-8 编码并返回 encodedRelativePath
    const spaceSaved = await workspace.saveAsset('04_架构设计', '附件护栏', {
      name: '测试\u3000图.png',
      dataBase64: png2.toString('base64'),
    });
    assert.equal(spaceSaved.encodedRelativePath, './测试%E3%80%80图.png');
    assert.equal(spaceSaved.markdown, '![测试\u3000图](./测试%E3%80%80图.png)');
  } finally {
    ctx.cleanup();
  }
});

test('安全检视回归：非空子目录禁止删除、sourcePath 越界拦截与 saveComments 权限校验', async () => {
  const ctx = createContext();
  try {
    const { workspace, service } = await ctx.setup();

    // 1. 创建二级子目录并在其下放置文档，禁止通过 deleteDirectory 绕过非空校验递归删除
    await workspace.createDirectory('12_综合目录', '子模块');
    await workspace.createFile('12_综合目录/子模块', '子文档');

    await assert.rejects(
      workspace.deleteDirectory('12_综合目录', '子模块'),
      /非空/
    );
    await assert.rejects(
      service.deleteDirectory(ctx.root, path.join(ctx.root, '12_综合目录', '子模块')),
      /非空/
    );

    // 2. sourcePath 不允许读取工作区外的宿主机文件
    await workspace.createFile('04_架构设计', '附件边界');
    const outsideFile = path.join(os.tmpdir(), `sunset-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'host secret', 'utf8');
    try {
      await assert.rejects(
        workspace.saveAsset('04_架构设计', '附件边界', {
          name: 'leak.txt',
          sourcePath: outsideFile,
        }),
        /工程目录内/
      );
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }

    // 3. archiveSession(format="markdown") 沿用 13_会话历史 统一的 .jsonl 后缀并可被 readSource 正常回读
    const mdArchived = await workspace.archiveSession({
      sessionId: 'ses-md-check',
      document: 'summary',
      format: 'markdown',
      mode: 'replace',
      content: '## 摘要\n测试 Markdown 归档回读',
    });
    assert.equal(mdArchived.fileName, 'summary.jsonl');
    const mdRead = await workspace.readSource('13_会话历史/ses-md-check', 'summary');
    assert.match(mdRead.content, /测试 Markdown 归档回读/);

    // 4. 非版本化目录中以 _v<数字> 命名的文档（如 API_v2）必须可被正常扫描与读取
    await workspace.createFile('12_综合目录', 'API_v2');
    const v2Info = await workspace.getInfo('12_综合目录', 'API_v2');
    assert.equal(v2Info.document, 'API_v2');
    assert.equal(v2Info.latestVersion, '0.1');

    // 5. 自检高危回归：工作区从 A 切到 B 时，A 队列中待执行的写操作必须中止，绝不跨工程写入 B
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-switch-b-'));
    try {
      await files.initializeFolders(rootB);
      let activeRoot = ctx.root;
      const switchable = createWorkspaceService(() => activeRoot);
      const { enqueueWrite } = require('../src/main/storage/write-queue');
      let releaseFirst;
      let markStarted;
      const firstStarted = new Promise((resolve) => { markStarted = resolve; });
      const firstHolding = enqueueWrite(
        ctx.root,
        () => new Promise((resolve) => {
          releaseFirst = resolve;
          markStarted();
        })
      );
      await firstStarted;
      const queuedWriteA = switchable.createFile('12_综合目录', '仅属A的文档');
      activeRoot = rootB;
      releaseFirst();
      await firstHolding;
      await assert.rejects(queuedWriteA, /工作区已切换/);
      const existsInB = fs.existsSync(path.join(rootB, '12_综合目录', '仅属A的文档'));
      assert.equal(existsInB, false, '切工作区后 A 的排队写入绝不可落入 B');
    } finally {
      database.closeDatabase(rootB);
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  } finally {
    ctx.cleanup();
  }
});
