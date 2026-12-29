'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const files = require('../src/main/files');
const database = require('../src/main/database');
const { createWorkspaceService } = require('../src/main/workspace');
const { createMcpService } = require('../src/main/mcp');
const {
  tokenizeQuery,
  normalizeMemoryType,
  extractRoleFromCategory,
} = require('../src/main/memory-engine');

async function createContext() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-memv2-'));
  await files.initializeFolders(root);
  const workspace = createWorkspaceService(() => root);
  const service = createMcpService({ workspace });

  async function call(name, args = {}) {
    const response = await service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const rawText = response.result.content[0].text;
    assert.equal(response.result.isError, undefined, rawText);
    return { data: JSON.parse(rawText), rawText };
  }

  return {
    root,
    workspace,
    service,
    call,
    cleanup() {
      database.closeAllDatabases();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test('memory-engine 纯函数：中英文分词、大类归一化与角色路径解析', () => {
  const tokens = tokenizeQuery('SM8850P 双屏刷新率闪烁 usb_bus_dxe');
  assert.ok(tokens.includes('sm8850p'));
  assert.ok(tokens.includes('usb_bus_dxe'));
  assert.ok(tokens.includes('usb'));
  assert.ok(tokens.includes('刷新'));
  assert.ok(tokens.includes('闪烁'));

  assert.equal(normalizeMemoryType('红线'), 'constraint');
  assert.equal(normalizeMemoryType('踩坑'), 'pitfall');
  assert.equal(normalizeMemoryType('架构决策'), 'decision');
  assert.equal(normalizeMemoryType('环境'), 'fact');
  assert.equal(normalizeMemoryType('SOP'), 'workflow');

  assert.equal(extractRoleFromCategory('10_项目记忆'), 'shared');
  assert.equal(extractRoleFromCategory('10_项目记忆/共享'), 'shared');
  assert.equal(extractRoleFromCategory('10_项目记忆/DEV'), 'DEV');
  assert.equal(extractRoleFromCategory('10_项目记忆/ARCH/子目录'), 'ARCH');
});

test('初始化工程自动创建 10_项目记忆/共享 目录', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  const sharedDir = path.join(ctx.root, '10_项目记忆', '共享');
  assert.equal(fs.existsSync(sharedDir), true);
  assert.equal(fs.statSync(sharedDir).isDirectory(), true);
});

test('多角色大类自动建档、并发安全、跨文档更新与 supersedes 淘汰', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  // 1. 省略 role 传 constraint -> 自动创建 10_项目记忆/共享/红线与约束
  const { data: sharedConstraint, rawText } = await ctx.call('save_memory', {
    type: 'constraint',
    pinned: true,
    scope: 'global',
    title: '禁止破坏安卓内部文件系统',
    content: '所有高风险刷写和分区操作前必须征求用户确认，严禁改动 Android userdata/super。',
    tags: '安全,红线',
  });
  assert.equal(sharedConstraint.status, 'inserted');
  assert.equal(sharedConstraint.role, 'shared');
  assert.equal(sharedConstraint.category, '10_项目记忆/共享');
  assert.equal(sharedConstraint.document, '红线与约束');
  // 验证 MCP 输出为紧凑 JSON（无 pretty-print 缩进）
  assert.equal(rawText.includes('\n  '), false);

  // 2. 角色 DEV 并发写 pitfall -> 自动创建 10_项目记忆/DEV/踩坑与避雷，且不产生竞态错误
  const [devFirst, devSecond] = await Promise.all([
    ctx.call('save_memory', {
      role: 'DEV',
      type: '踩坑',
      scope: 'kernel/dsi',
      title: 'UsbStopController 导致双屏白屏',
      content: 'USB 与 DSI 共用 vreg_l1d_1p2 电源轨，切模式时不可调用 UsbStopController。',
      tags: 'usb,dsi,电源轨',
    }),
    ctx.call('save_memory', {
      role: 'DEV',
      type: 'pitfall',
      scope: 'kernel/dsi',
      title: 'UsbStopController 导致双屏白屏',
      content: 'USB 与 DSI 共用 vreg_l1d_1p2 电源轨，切模式时不可调用 UsbStopController。',
      tags: 'usb,dsi,电源轨',
    }),
  ]);
  const statuses = [devFirst.data.status, devSecond.data.status].sort();
  assert.deepEqual(statuses, ['inserted', 'similar_entries']);
  const devInserted = devFirst.data.status === 'inserted' ? devFirst.data : devSecond.data;
  assert.equal(devInserted.role, 'DEV');
  assert.equal(devInserted.category, '10_项目记忆/DEV');
  assert.equal(devInserted.document, '踩坑与避雷');

  // 3. 角色 ARCH 写决策 -> 自动归一化并创建 10_项目记忆/ARCH/关键决策
  const { data: archDecision } = await ctx.call('save_memory', {
    role: 'ARCH',
    type: '架构决策',
    scope: 'kernel/dsi',
    title: '采用标准 DRM VRR 协议',
    content: '硬件 DSI AVR 刷新率调节通过标准 DRM VRR_ENABLED 暴露给 Mutter。',
    tags: 'vrr,drm,刷新率',
  });
  assert.equal(archDecision.status, 'inserted');
  assert.equal(archDecision.role, 'ARCH');
  assert.equal(archDecision.document, '关键决策');

  // 4. 多文档场景下仅凭 entryId 自动跨文档定位更新
  const { data: updated } = await ctx.call('save_memory', {
    entryId: archDecision.entry.id,
    content: '硬件 DSI AVR 刷新率调节通过标准 DRM VRR_ENABLED 暴露给 GNOME Mutter 51。',
  });
  assert.equal(updated.status, 'updated');
  assert.equal(updated.document, '关键决策');

  // 5. 新结论通过 supersedes 自动淘汰旧条目
  const { data: oldFact } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'uefi/usb',
    title: 'UEFI 使用闭源 UsbBusDxe',
    content: '早期 v41 使用高通闭源 UsbBusDxe，外接 Hub 无法枚举子端口。',
    tags: 'uefi,usb',
  });
  const { data: newFact } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'uefi/usb',
    title: 'UEFI 改用开源 MU_BASECORE UsbBusDxe',
    content: 'v42 起切换为开源 UsbBusDxe + 同步端口扫描，兼容复合 Type-C Hub。',
    tags: 'uefi,usb,hub',
    supersedes: oldFact.entry.id,
  });
  assert.equal(newFact.status, 'inserted');
  assert.equal(newFact.superseded.length, 1);
  assert.equal(newFact.superseded[0].entryId, oldFact.entry.id);
  assert.equal(newFact.superseded[0].status, 'superseded');

  // 默认检索过滤掉 superseded，status='all' 可见
  const { data: activeSearch } = await ctx.call('search_memory', { query: 'UsbBusDxe' });
  assert.equal(activeSearch.total, 1);
  assert.equal(activeSearch.entries[0].id, newFact.entry.id);

  const { data: allSearch } = await ctx.call('search_memory', {
    query: 'UsbBusDxe',
    status: 'all',
  });
  assert.equal(allSearch.total, 2);
});

test('多角色共享检索加权、Checkpoint 隔离与 get_context_brief 压缩恢复', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  await ctx.call('save_memory', {
    type: 'constraint',
    pinned: true,
    scope: 'global',
    title: '可复用工具放在 tools 目录',
    content: '不要把可复用脚本放 /tmp，统一放 tools 下并用 README 记录。',
    tags: '规范,tools',
  });
  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'pitfall',
    scope: 'kernel/dsi',
    title: '刷新率切换步长未对齐导致花屏',
    content: 'DSI AVR step 必须按 363 行量化对齐，否则 144Hz 切 48Hz 会出现黑影竖线。',
    tags: '刷新率,vrr,dsi',
  });
  await ctx.call('save_memory', {
    role: 'ARCH',
    type: 'decision',
    scope: 'kernel/dsi',
    title: '双屏刷新率架构方案',
    content: '双 DSI 主从接口同步配置 VRR 寄存器，由上游 DRM 属性触发。',
    tags: '刷新率,架构,dsi',
  });
  await ctx.call('save_memory', {
    role: 'TEST',
    type: 'workflow',
    scope: 'kernel/dsi',
    title: 'VRR 动态刷新率验收手法',
    content: '全屏打开原生 GTK4 窗口观测 VBLANK 周期并在滚动时检查阶梯拉升。',
    tags: '测试,vrr,刷新率',
  });

  // DEV 与 TEST 各自保存独立 checkpoint
  const { data: devCp } = await ctx.call('save_checkpoint', {
    role: 'DEV',
    taskKey: 'vrr-v2',
    goal: '合入 SM8850P DSI VRR 到正式内核',
    completed: '已验证 144->48Hz 和 90->30Hz 无闪烁',
    currentState: 'RPM 编译完成，待安装验证',
    nextSteps: '安装 7.3.0-10.ylp RPM 并确认 dmesg 无报错',
    openFiles: 'kernel_work/linux/drivers/gpu/drm/msm/disp/dpu1/dpu_encoder.c',
  });
  assert.equal(devCp.status, 'saved');
  assert.equal(devCp.checkpoint.role, 'DEV');

  await ctx.call('save_checkpoint', {
    role: 'TEST',
    taskKey: 'vrr-verify',
    goal: '执行全屏 VRR 与省电功耗回归',
    currentState: '等待 DEV 完成内核安装',
    blockers: '待新内核重启就绪',
  });

  // 跨角色检索：DEV 查「刷新率」，同时能搜到 ARCH 和 TEST，且 DEV 排在更靠前
  const { data: searchRes } = await ctx.call('search_memory', {
    query: '刷新率 dsi',
    role: 'DEV',
    scope: 'kernel/dsi',
  });
  assert.equal(searchRes.total, 3);
  assert.equal(searchRes.entries[0].role, 'DEV');
  const foundRoles = new Set(searchRes.entries.map((e) => e.role));
  assert.ok(foundRoles.has('ARCH'));
  assert.ok(foundRoles.has('TEST'));

  // 仅看本角色 + 共享
  const { data: scopedSearch } = await ctx.call('search_memory', {
    query: '刷新率',
    role: 'DEV',
    includeOtherRoles: false,
  });
  assert.equal(scopedSearch.total, 1);
  assert.equal(scopedSearch.entries[0].role, 'DEV');

  // 压缩恢复单次调用 get_context_brief
  const { data: brief } = await ctx.call('get_context_brief', {
    role: 'DEV',
    task: '完成 VRR 内核刷新率验证',
    scope: 'kernel/dsi',
    includePeerCheckpoints: true,
  });
  assert.equal(brief.role, 'DEV');
  assert.equal(brief.checkpoint.taskKey, 'vrr-v2');
  assert.equal(brief.peerCheckpoints.length, 1);
  assert.equal(brief.peerCheckpoints[0].role, 'TEST');
  assert.equal(brief.constraints.length, 1);
  assert.equal(brief.constraints[0].role, 'shared');
  assert.equal(brief.pitfalls.length, 1);
  assert.equal(brief.pitfalls[0].role, 'DEV');
  assert.ok(brief.relevant.some((item) => item.role === 'ARCH'));
  assert.ok(brief.rolesAvailable.includes('shared'));
  assert.ok(brief.rolesAvailable.includes('DEV'));
  assert.ok(brief.rolesAvailable.includes('ARCH'));
  assert.ok(brief.rolesAvailable.includes('TEST'));

  // 严控预算时触发 overflowIndex 折叠
  const { data: tightBrief } = await ctx.call('get_context_brief', {
    role: 'DEV',
    task: '刷新率',
    scope: 'kernel/dsi',
    budgetChars: 800,
  });
  assert.ok(tightBrief.stats.usedChars <= 1200);
  assert.ok(Array.isArray(tightBrief.overflowIndex) && tightBrief.overflowIndex.length >= 1);

  // get_checkpoint & clear
  const { data: gotCp } = await ctx.call('get_checkpoint', {
    role: 'DEV',
    includePeers: true,
  });
  assert.equal(gotCp.checkpoint.taskKey, 'vrr-v2');
  assert.equal(gotCp.peerCheckpoints.length, 1);

  const { data: cleared } = await ctx.call('save_checkpoint', {
    role: 'DEV',
    taskKey: 'vrr-v2',
    clear: true,
  });
  assert.equal(cleared.status, 'cleared');
  const { data: afterClear } = await ctx.call('get_checkpoint', { role: 'DEV' });
  assert.equal(afterClear.checkpoint, null);
});

test('audit_memory 确定性记忆体检：重复、陈旧与缺元数据检测', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'pitfall',
    scope: 'build',
    title: 'Podman 挂载加 Z 选项极慢',
    content: 'Fedora 下大型内核树挂载不要用 :Z，应使用 --security-opt label=disable。',
    tags: 'podman,编译',
  });
  // 跨角色近似重复条目（且缺 scope 与 tags；显式 allowSimilar=true 模拟历史遗留重复）
  await ctx.call('save_memory', {
    role: 'TEST',
    type: 'pitfall',
    title: 'Podman 挂载加 Z 选项非常慢',
    content: '容器内构建不要加 :Z，会导致 SELinux 长时间重打标签。',
    allowSimilar: true,
  });

  // 触发一次 DEV 条目的检索命中，使其不再是 never_used
  await ctx.call('search_memory', { query: 'label=disable' });

  const { data: audit } = await ctx.call('audit_memory', {});
  assert.equal(audit.summary.total, 2);
  assert.equal(audit.summary.byRole.DEV, 1);
  assert.equal(audit.summary.byRole.TEST, 1);
  assert.equal(audit.possibleDuplicates.length, 1);
  assert.equal(audit.possibleDuplicates[0].sameRole, false);
  // 新建条目在默认 staleDays=30 内不应被误标为陈旧；缺 scope/tags 进 incompleteMetadata
  assert.equal(audit.staleEntries.length, 0);
  assert.equal(audit.incompleteMetadata.length, 1);
  assert.deepEqual(audit.incompleteMetadata[0].missing, ['scope', 'tags']);

  // staleDays=0 时未命中过的 TEST 条目进入 staleEntries
  const { data: auditZero } = await ctx.call('audit_memory', { staleDays: 0 });
  assert.equal(auditZero.staleEntries.length, 1);
  assert.equal(auditZero.staleEntries[0].role, 'TEST');
});


test('save_memory 自动路由和文档内查重对纠错标题、相似正文判定一致', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  const route = { role: 'DEV', type: 'constraint' };
  const original = { title: '支付网关超时阈值', content: '支付网关调用超时不得超过三秒。' };
  const { data: first } = await ctx.call('save_memory', { ...route, ...original });
  const target = { category: first.category, document: first.document };
  const correction = {
    title: '更正：支付网关超时阈值（实际 5000ms）',
    content: '根据新约定将超时值修改为五秒。',
  };

  for (const draft of [correction, { title: '网关超时配置', content: original.content }]) {
    const { data: global } = await ctx.call('save_memory', { ...route, ...draft });
    assert.equal(global.status, 'similar_entries');
    assert.equal(global.similar[0].id, first.entry.id);
    // 显式指定目标和省略目标（仅有一篇记忆文档）均走文档内查重。
    for (const destination of [target, {}]) {
      const { data: local } = await ctx.call('save_memory', { ...destination, ...draft });
      assert.equal(local.status, 'similar_entries', draft.title);
      assert.equal(local.saved, false);
      assert.deepEqual(local.similar, global.similar);
    }
  }
  const entries = await ctx.workspace.getEntries(target.category, target.document);
  assert.equal(entries.total, 1);
  assert.equal(entries.entries[0].hash, first.entry.hash);

  const { data: replacement } = await ctx.call('save_memory', {
    ...target,
    ...correction,
    supersedes: first.entry.id,
  });
  assert.equal(replacement.status, 'inserted');
  assert.equal(replacement.superseded[0].status, 'superseded');

  // 强制写入仍应提示相似项，已被取代的原条目不再参与匹配。
  const { data: forced } = await ctx.call('save_memory', {
    ...target,
    ...correction,
    allowSimilar: true,
  });
  assert.equal(forced.saved, true);
  assert.deepEqual(forced.similar.map((item) => item.id), [replacement.entry.id]);
});

test('跨角色全局查重与写入质量护栏（warnings）', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  // 共享层写入一条红线
  const { data: shared } = await ctx.call('save_memory', {
    type: 'constraint',
    pinned: true,
    scope: 'payment/gateway',
    title: '支付网关超时阈值不得高于3000ms',
    content: '所有支付网关调用超时必须 <= 3000ms，严禁调大。',
    tags: '支付,超时,红线',
  });
  assert.equal(shared.status, 'inserted');
  assert.equal(shared.saved, true);
  assert.equal(shared.warnings, undefined);

  // DEV 尝试跨角色写入高度相似条目 -> 被全局查重拦截（不再放行重复）
  const { data: dupAttempt } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'pitfall',
    scope: 'payment/gateway',
    title: '支付网关超时阈值不能高于3000ms',
    content: '支付网关调用超时必须控制在 3000ms 以内。',
    tags: '支付,超时',
  });
  assert.equal(dupAttempt.status, 'similar_entries');
  assert.equal(dupAttempt.saved, false);
  assert.match(dupAttempt.hint, /尚未写入/);
  assert.equal(dupAttempt.similar[0].id, shared.entry.id);
  assert.equal(dupAttempt.similar[0].role, 'shared');

  // 验证带“更正：”前缀的纠错尝试也能命中全局查重并返回 similar 数组
  const { data: prefixedDup } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'constraint',
    scope: 'payment/gateway',
    title: '更正：支付网关超时阈值（实际 5000ms）',
    content: '更正旧结论，网关超时应放宽至 5000ms。',
    tags: '支付,超时',
  });
  assert.equal(prefixedDup.status, 'similar_entries');
  assert.equal(prefixedDup.saved, false);
  assert.equal(prefixedDup.similar[0].id, shared.entry.id);
  assert.match(prefixedDup.hint, /similar 字段/);

  // 写入带日期/进度标题且缺 tags -> 仍写入但返回质量护栏 warnings
  const { data: noisy } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'workflow',
    title: '2026-12-13 今日进度记录',
    content: '调试了接口。',
  });
  assert.equal(noisy.status, 'inserted');
  assert.equal(noisy.saved, true);
  assert.ok(Array.isArray(noisy.warnings) && noisy.warnings.length >= 2);

  // 验证单独作废错误记忆：即使原样回传 type，changed 只包含实际变化的字段（不包含未变的 type）
  const { data: voided } = await ctx.call('save_memory', {
    entryId: noisy.entry.id,
    type: 'workflow',
    status: 'archived',
  });
  assert.equal(voided.saved, true);
  assert.equal(voided.status, 'updated');
  assert.equal(voided.entry.title, '2026-12-13 今日进度记录');
  assert.ok(voided.changed.includes('status'));
  assert.equal(voided.changed.includes('type'), false);
  const archivedDetail = await ctx.workspace.getEntries(
    voided.category,
    voided.document,
    { entryId: noisy.entry.id }
  );
  assert.equal(archivedDetail.entry.fields.status, 'archived');
  assert.equal(archivedDetail.entry.fields.content, '调试了接口。');
  const afterVoidSearch = await ctx.workspace.searchMemory({
    query: '调试了接口',
    recordHits: false,
  });
  assert.equal(
    afterVoidSearch.entries.some((item) => item.id === noisy.entry.id),
    false
  );

  // 写入同 scope + 重叠 tags 但不同标题的新结论 -> 成功写入并自动提示 possibleSupersedes；随后可通过 entryId + supersedes 补标淘汰旧条目
  const { data: relatedNew } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'payment/gateway',
    title: '调整默认超时退避重试策略为指数退避',
    content: '为避免支付渠道瞬时抖动导致误判失败，默认采用指数退避策略。',
    tags: '支付,超时',
  });
  assert.equal(relatedNew.saved, true);
  assert.equal(relatedNew.status, 'inserted');
  assert.ok(Array.isArray(relatedNew.possibleSupersedes));
  assert.ok(relatedNew.possibleSupersedes.some((item) => item.id === shared.entry.id));
  assert.match(relatedNew.hint, /possibleSupersedes/);

  const { data: retroSupersede } = await ctx.call('save_memory', {
    entryId: relatedNew.entry.id,
    supersedes: [shared.entry.id],
  });
  assert.equal(retroSupersede.saved, true);
  assert.equal(retroSupersede.status, 'updated');
  assert.equal(retroSupersede.superseded.length, 1);
  assert.equal(retroSupersede.superseded[0].entryId, shared.entry.id);
  assert.equal(retroSupersede.superseded[0].status, 'superseded');

  const oldDetail = await ctx.workspace.getEntries(
    shared.category,
    shared.document,
    { entryId: shared.entry.id }
  );
  assert.equal(oldDetail.entry.fields.status, 'superseded');
  assert.equal(oldDetail.entry.fields.supersededBy, relatedNew.entry.id);

  const afterSupersedeSearch = await ctx.workspace.searchMemory({
    query: '支付网关超时阈值',
    recordHits: false,
  });
  assert.equal(
    afterSupersedeSearch.entries.some((item) => item.id === shared.entry.id),
    false
  );
});

test('证据来源 source 锚定与 audit_memory 失效路径检测', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  const realFile = path.join(ctx.root, 'src-demo.js');
  fs.writeFileSync(realFile, 'module.exports = 1;\n', 'utf8');
  const goneFile = path.join(ctx.root, 'deleted-driver.c');

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'demo',
    source: `${realFile}#L1-L5, BUG-012`,
    title: '有效证据文件记忆',
    content: '指向存在的源码文件与 BUG 编号。',
    tags: '证据,demo',
  });

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'pitfall',
    scope: 'demo',
    source: `${goneFile}:42`,
    title: '已删除源码文件的过期踩坑',
    content: '旧驱动文件已被重构移除。',
    tags: '驱动,过期',
  });

  const { data: audit } = await ctx.call('audit_memory', {});
  assert.equal(audit.summary.sourceMissingCount, 1);
  assert.equal(audit.sourceMissing.length, 1);
  assert.equal(audit.sourceMissing[0].title, '已删除源码文件的过期踩坑');
  assert.ok(audit.sourceMissing[0].missingPaths[0].includes('deleted-driver.c'));
});

test('audit_memory 如实校验本地绝对路径与独立 codeRoot 相对路径（在就在，不在才报缺失）', async (t) => {
  const ctx = await createContext();
  const externalRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-ext-code-'));
  const otherDriveLike = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-other-notes-'));
  t.after(() => {
    ctx.cleanup();
    fs.rmSync(externalRepo, { recursive: true, force: true });
    fs.rmSync(otherDriveLike, { recursive: true, force: true });
  });

  const cjkCpp = path.join(externalRepo, '外部资料', 'cann', 'reduce_sum_apt.cpp');
  const cjkSvg = path.join(externalRepo, '总结文档', '调优', 'Profile读图', 'figures', 'profile-time-fields.svg');
  const otherNote = path.join(otherDriveLike, '自有资料', '笔记', 'Profile使用笔记.md');
  const missingAbs = path.join(externalRepo, '总结文档', '已删除.md');
  fs.mkdirSync(path.dirname(cjkCpp), { recursive: true });
  fs.mkdirSync(path.dirname(cjkSvg), { recursive: true });
  fs.mkdirSync(path.dirname(otherNote), { recursive: true });
  fs.writeFileSync(cjkCpp, '// ok\n', 'utf8');
  fs.writeFileSync(cjkSvg, '<svg></svg>', 'utf8');
  fs.writeFileSync(otherNote, '# note\n', 'utf8');

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'ascend',
    source: `\`${cjkCpp}\`, ${cjkSvg}, ${otherNote}`,
    title: '中文外部资料与跨库笔记证据',
    content: '存在即通过，无论是否在 Sunset 文档库内。',
    tags: 'ascend,profile',
  });

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'ascend',
    source: '外部资料/cann/reduce_sum_apt.cpp',
    title: '相对 codeRoot 的源码证据',
    content: '传入 codeRoot 后应正确解析相对路径。',
    tags: 'ascend,rel',
  });

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'pitfall',
    scope: 'ascend',
    source: missingAbs,
    title: '真实缺失的文件',
    content: '磁盘不存在时应如实报入 sourceMissing。',
    tags: 'ascend,missing',
  });

  // 不传 codeRoot：存在的绝对路径全部通过；仅真实缺失文件与未提供 codeRoot 的相对路径报缺失
  const { data: withoutCodeRoot } = await ctx.call('audit_memory', {});
  assert.equal(withoutCodeRoot.workspaceRoot, path.resolve(ctx.root));
  assert.equal(withoutCodeRoot.summary.sourceMissingCount, 2);
  assert.equal(
    withoutCodeRoot.sourceMissing.some((item) => item.title === '中文外部资料与跨库笔记证据'),
    false
  );

  // 传入独立 codeRoot：相对路径也解析通过，仅剩下真正不存在的 已删除.md
  const { data: withCodeRoot } = await ctx.call('audit_memory', {
    codeRoot: externalRepo,
  });
  assert.equal(withCodeRoot.ignoredCodeRoot, undefined);
  assert.ok(withCodeRoot.checkedRoots.includes(path.resolve(externalRepo)));
  assert.equal(withCodeRoot.summary.sourceMissingCount, 1);
  assert.equal(withCodeRoot.sourceMissing[0].title, '真实缺失的文件');

  // 拒绝磁盘根目录、盘符相对路径、UNC 与非目录路径作为 codeRoot
  const fsRoot = path.parse(externalRepo).root;
  for (const invalidRoot of [fsRoot, 'C:', '\\\\server\\share', cjkCpp]) {
    const { data: badCodeRoot } = await ctx.call('audit_memory', {
      codeRoot: invalidRoot,
    });
    assert.equal(badCodeRoot.ignoredCodeRoot, invalidRoot);
    assert.ok(Array.isArray(badCodeRoot.warnings) && badCodeRoot.warnings.length > 0);
  }

  // extractSourceFilePaths 边界回归：Markdown 链接（含括号）、:10-20、句尾句号、中文分隔符、Makefile 与非路径过滤
  const { extractSourceFilePaths } = require('../src/main/memory-engine');
  const parsedRefs = extractSourceFilePaths(
    '[文档](src/main/index.js)、`src/a.js`:10-20；[sdk](C:\\Program Files (x86)\\foo.md)。, `docs/My Notes/spec.md`, Makefile, 2026/12/29, CPU/GPU/NPU, 前端/后端, http/https, read/write, file:///D:/tmp.md'
  );
  assert.deepEqual(
    parsedRefs.map((r) => r.cleaned),
    ['src/main/index.js', 'src/a.js', 'C:\\Program Files (x86)\\foo.md', 'docs/My Notes/spec.md', 'Makefile']
  );

  // consolidate_memory 护栏回归：merged.pinned 传字符串 "false" 不得绕过 PINNED_PROTECTED
  const { data: pinnedSaved } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'guard',
    title: '核心置顶规范 A',
    content: '不可取消置顶的关键架构约束 A。',
    tags: 'guard,pin',
    pinned: true,
  });
  const { data: normalSaved } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'guard',
    title: '普通规范 B',
    content: '配套普通约束 B。',
    tags: 'guard,normal',
  });
  const { data: blockedMerge } = await ctx.call('consolidate_memory', {
    operations: [
      {
        action: 'merge',
        targetIds: [pinnedSaved.entry.id, normalSaved.entry.id],
        merged: {
          title: '合并后规范',
          content: '试图用字符串 false 绕过置顶保护。',
          pinned: 'false',
        },
      },
    ],
    dryRun: true,
    allowPinned: false,
  });
  assert.equal(blockedMerge.status, 'blocked_by_guardrail');
  assert.ok(blockedMerge.violations.some((v) => v.code === 'PINNED_PROTECTED'));
});

test('本地语义概念向量 + RRF 混合检索：零字面重叠同义词召回与自定义词表', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'pitfall',
    scope: 'kernel/dsi',
    title: 'SM8850P 硬件 DSI AVR VRR 刷新率步长对齐',
    content: '双屏 DPU 13.x 必须按 363 行对齐 AVR 寄存器，否则出现黑影竖线。',
    tags: 'vrr,dsi,dpu',
  });
  await ctx.call('save_memory', {
    role: 'ARCH',
    type: 'decision',
    scope: 'storage/db',
    title: 'SQLite WAL 并发锁超时配置',
    content: '开启 journal_mode=WAL 并设置 busy_timeout=5000 防止多进程写冲突。',
    tags: 'sqlite,wal,锁超时',
  });

  // 1. 零字面重叠查询：「画面卡顿掉帧」vs 记忆里只有「DSI AVR VRR 刷新率」
  const { data: semSearch } = await ctx.call('search_memory', {
    query: '画面卡顿掉帧',
    role: 'DEV',
  });
  assert.equal(semSearch.retrievalMode, 'local-hybrid');
  assert.ok(semSearch.total >= 1);
  assert.ok(semSearch.entries[0].title.includes('VRR 刷新率'));
  assert.equal(semSearch.entries[0].matchMode, 'semantic');

  // 2. get_context_brief 同样具备零字面重叠语义召回能力
  const { data: semBrief } = await ctx.call('get_context_brief', {
    role: 'DEV',
    task: '屏幕画面卡顿掉帧怎么排查',
  });
  assert.equal(semBrief.retrievalMode, 'local-hybrid');
  assert.ok(semBrief.pitfalls.some((item) => item.title.includes('VRR 刷新率')));

  // 3. 验证向量已缓存进 SQLite memory_vectors 表
  const cachedVectors = await database.getMemoryVectors(ctx.root, 'local-hybrid');
  assert.equal(cachedVectors.size, 2);

  // 4. 验证自定义项目同义词表 .sunset/synonyms.json 生效
  fs.writeFileSync(
    path.join(ctx.root, '.sunset', 'synonyms.json'),
    JSON.stringify([['凤凰模块', 'phoenix_engine', '热启动加速器']]),
    'utf8'
  );
  await ctx.call('save_memory', {
    role: 'ARCH',
    type: 'fact',
    scope: 'core',
    title: 'phoenix_engine 内存占用上限为 64MB',
    content: '启动期常驻缓冲区禁止超过 64MB。',
    tags: 'phoenix_engine',
  });
  const { data: customSem } = await ctx.call('search_memory', {
    query: '凤凰模块',
  });
  assert.ok(customSem.total >= 1);
  assert.ok(customSem.entries[0].title.includes('phoenix_engine'));
});


test('Embedding 设置持久化、Mock HTTP 稠密向量缓存与离线自动降级', async (t) => {
  const http = require('node:http');
  const { testEmbeddingConnection } = require('../src/main/memory-semantic');
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'alpha',
    title: '量子引擎冷却泵参数',
    content: '特殊内部代号 Q-PUMP-99 需保持 24V 供电。',
    tags: 'qpump',
  });
  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'beta',
    title: '普通日志轮转策略',
    content: '按天切分日志并保留 7 天。',
    tags: 'log',
  });

  // 启动本地 Mock OpenAI-compatible /v1/embeddings 服务
  const receivedBatches = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
      receivedBatches.push(inputs);
      const data = inputs.map((text, index) => {
        const str = String(text);
        // 让「极低温散热故障」与「量子引擎冷却泵」在稠密向量空间强对齐，完全零字面重叠
        const isQuantum = str.includes('量子引擎') || str.includes('极低温散热故障');
        return {
          object: 'embedding',
          index,
          embedding: isQuantum ? [0.99, 0.1, 0.05] : [0.05, 0.99, 0.1],
        };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/v1/embeddings`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 1. 测试连接探针
  const ping = await testEmbeddingConnection({
    endpoint,
    model: 'mock-bge',
    timeoutMs: 2000,
  });
  assert.equal(ping.ok, true);
  assert.equal(ping.dims, 3);

  // 2. 写入 SQLite embedding_settings 并验证读取
  await database.setEmbeddingSettings(ctx.root, {
    enabled: true,
    endpoint,
    model: 'mock-bge',
    apiKey: 'secret-test',
    timeoutMs: 2000,
  });
  const savedSettings = await database.getEmbeddingSettings(ctx.root);
  assert.equal(savedSettings.enabled, true);
  assert.equal(savedSettings.model, 'mock-bge');
  assert.equal(savedSettings.endpoint, endpoint);

  // 3. 首次混合检索：1 query + 2 entries = 3 条文本送入 Embedding，并缓存进 memory_vectors
  receivedBatches.length = 0;
  const { data: firstSearch } = await ctx.call('search_memory', {
    query: '极低温散热故障',
  });
  assert.equal(firstSearch.retrievalMode, 'embedding:mock-bge');
  assert.ok(firstSearch.total >= 1);
  assert.equal(firstSearch.entries[0].title, '量子引擎冷却泵参数');
  assert.equal(receivedBatches.length, 1);
  assert.equal(receivedBatches[0].length, 3);

  const denseCached = await database.getMemoryVectors(ctx.root, 'embedding:mock-bge');
  assert.equal(denseCached.size, 2);

  // 4. 第二次检索命中缓存：只需向 Embedding 服务发送 1 条 query（不重复计算记忆条目）
  receivedBatches.length = 0;
  const { data: secondSearch } = await ctx.call('search_memory', {
    query: '极低温散热故障',
  });
  assert.equal(secondSearch.retrievalMode, 'embedding:mock-bge');
  assert.equal(receivedBatches.length, 1);
  assert.equal(receivedBatches[0].length, 1);

  // 5. 关闭 Mock 服务模拟离线 -> 自动无感降级回 local-hybrid，不报错
  await new Promise((resolve) => server.close(resolve));
  const { data: fallbackSearch } = await ctx.call('search_memory', {
    query: '日志轮转',
  });
  assert.equal(fallbackSearch.retrievalMode, 'local-hybrid');
  assert.equal(fallbackSearch.total, 1);
  assert.equal(fallbackSearch.entries[0].title, '普通日志轮转策略');
});

test('本地语义概念匹配不误召回短子串且 audit_memory 拦截越界路径探测', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'power',
    title: 'battery pmic charge rail',
    content: 'Check pmic voltage rail during fast charge.',
    tags: 'battery,pmic',
  });

  // "confirm update" 包含子串 rm / pd，但不应误触发 filesystem / power 概念簇
  const { data: noFalseHit } = await ctx.call('search_memory', {
    query: 'confirm update',
  });
  assert.equal(noFalseHit.total, 0);

  // source 中的越界相对路径 ../../ 等不得作为合法存在路径放行
  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'fact',
    scope: 'security',
    source: '../../package.json',
    title: '越界路径证据校验',
    content: 'audit_memory 应拒绝检查工作区外路径。',
    tags: 'audit,security',
  });

  const { data: audit } = await ctx.call('audit_memory', {});
  assert.ok(
    audit.sourceMissing.some((item) => item.title === '越界路径证据校验')
  );
});

test('审阅回归：checkpoint 参数校验、save_memory tags 数组与 supersedes 不自阻、brief scoped/archived 语义', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  async function callExpectError(name, args = {}) {
    const response = await ctx.service.dispatch({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(response.result.isError, true);
    return JSON.parse(response.result.content[0].text);
  }

  // 1. save_checkpoint 拒绝未知参数（如 progress/notes）与全空新建
  const unknownCp = await callExpectError('save_checkpoint', {
    role: 'DEV',
    progress: 'done',
    notes: 'none',
  });
  assert.match(unknownCp.message, /未知参数/);

  const emptyCp = await callExpectError('save_checkpoint', { role: 'DEV' });
  assert.match(emptyCp.message, /至少需要提供一个内容字段/);

  const blankNewCp = await callExpectError('save_checkpoint', { role: 'DEV', goal: '   ' });
  assert.match(blankNewCp.message, /不能全部为空/);

  // 正常写入后，允许通过 blockers: "" 清空单个旧字段
  await ctx.call('save_checkpoint', {
    role: 'DEV',
    taskKey: 't1',
    goal: '修复编译失败',
    blockers: '等待 CI 凭据',
  });
  const { data: updatedCp } = await ctx.call('save_checkpoint', {
    role: 'DEV',
    taskKey: 't1',
    blockers: '',
  });
  assert.equal(updatedCp.checkpoint.goal, '修复编译失败');
  assert.equal(updatedCp.checkpoint.blockers, '');

  // 2. save_memory 支持 tags 数组，且 supersedes 相同标题不自阻（含跨文档及同文档）
  const { data: firstMem } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'src/main/mcp',
    title: 'MCP 鉴权令牌生成时机',
    content: '旧结论：仅保存后生成令牌。',
    tags: ['mcp', 'authToken', 'mcp'],
  });
  assert.equal(firstMem.status, 'inserted');

  const { data: replacementMem } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'src/main/mcp',
    title: 'MCP 鉴权令牌生成时机',
    content: '新结论：切换到非本机 IP 时即预览生成令牌，保存即落库。',
    tags: ['mcp', 'preview-token'],
    supersedes: firstMem.entry.id,
  });
  assert.equal(replacementMem.status, 'inserted');
  assert.equal(replacementMem.superseded[0].status, 'superseded');

  // 插入已被 supersede 的相似标题不再误报相似阻断
  const { data: archivedMem } = await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'src/main/mcp',
    title: '已归档约束样本',
    content: '仅用于测试 archived 过滤。',
    status: 'archived',
  });
  assert.equal(archivedMem.status, 'inserted');

  await ctx.call('save_memory', {
    role: 'ARCH',
    type: 'constraint',
    scope: 'other/module',
    title: '无关模块约束',
    content: '属于 other/module。',
  });
  await ctx.call('save_memory', {
    role: 'DEV',
    type: 'decision',
    scope: 'other/module',
    title: '无关模块决策',
    content: '属于 other/module。',
  });

  // 3. get_context_brief: includeSuperseded=true 仍排除 archived，且带出 status/supersededBy；
  //    仅传 scope 不传 task 时有效按 scope 过滤（不放行其他角色红线与无关模块决策）
  const { data: brief } = await ctx.call('get_context_brief', {
    role: 'DEV',
    scope: 'src/main/mcp',
    includeSuperseded: true,
  });
  assert.equal(brief.retrievalMode, 'local-hybrid');
  const allReturned = [...brief.constraints, ...brief.pitfalls, ...brief.relevant];
  assert.ok(allReturned.every((item) => item.status !== 'archived'));
  const oldReturned = allReturned.find((item) => item.id === firstMem.entry.id);
  assert.ok(oldReturned);
  assert.equal(oldReturned.status, 'superseded');
  assert.equal(oldReturned.supersededBy, replacementMem.entry.id);
  assert.equal(
    allReturned.some((item) => item.title === '无关模块约束' || item.title === '无关模块决策'),
    false
  );

  // 空 task/scope 时 retrievalMode 准确报 lexical-only
  const { data: bareBrief } = await ctx.call('get_context_brief', { role: 'DEV' });
  assert.equal(bareBrief.retrievalMode, 'lexical-only');

  // 4. searchMemory recordHits: false 不增加 hitCount；默认 recordHits: true 则会记录命中
  const firstNoHit = await ctx.workspace.searchMemory({
    query: '预览生成令牌',
    recordHits: false,
  });
  const baselineHits = firstNoHit.entries.find(
    (entry) => entry.id === replacementMem.entry.id
  )?.hitCount;
  const secondNoHit = await ctx.workspace.searchMemory({
    query: '预览生成令牌',
    recordHits: false,
  });
  const hitTarget = secondNoHit.entries.find(
    (entry) => entry.id === replacementMem.entry.id
  );
  assert.ok(firstNoHit.total >= 1 && hitTarget);
  assert.equal(hitTarget.hitCount, baselineHits);

  await ctx.call('search_memory', { query: '预览生成令牌' });
  const afterRecorded = await ctx.workspace.searchMemory({
    query: '预览生成令牌',
    recordHits: false,
  });
  const afterTarget = afterRecorded.entries.find(
    (entry) => entry.id === replacementMem.entry.id
  );
  assert.equal(afterTarget.hitCount, baselineHits + 1);
});

test('会话级文件化 Checkpoint：落盘至 13_会话历史/<sessionId>/checkpoint/checkpoint.md 并按会话严格隔离', async (t) => {
  const ctx = await createContext();
  t.after(() => ctx.cleanup());

  // 1. 先归档两条会话 transcript，并分别写入各自同名 taskKey 的 checkpoint
  await ctx.workspace.archiveSession({
    sessionId: 'sess-alpha',
    document: 'transcript',
    mode: 'replace',
    format: 'jsonl',
    content: JSON.stringify({ step_index: 0, role: 'user', content: 'alpha task' }),
  });
  await ctx.workspace.archiveSession({
    sessionId: 'sess-alpha',
    document: 'transcript_full',
    mode: 'replace',
    format: 'jsonl',
    content: JSON.stringify({ step_index: 0, role: 'user', content: 'alpha task' }),
  });

  const { data: savedA } = await ctx.call('save_checkpoint', {
    sessionId: 'sess-alpha',
    role: 'DEV',
    taskKey: 'auto-compaction',
    goal: '修复登录鉴权超时',
    completed: '- 已定位刷新锁竞争\n- 已补充单测',
    currentState: '等待回归测试',
    nextSteps: '1. 运行 E2E\n2. 合并提交',
    openFiles: 'src/auth/token.ts',
    archiveRef: '13_会话历史/sess-alpha/transcript',
  });
  assert.equal(savedA.status, 'saved');
  assert.equal(savedA.sessionId, 'sess-alpha');
  assert.equal(savedA.category, '13_会话历史/sess-alpha');
  assert.equal(savedA.document, 'checkpoint');

  const { data: savedB } = await ctx.call('save_checkpoint', {
    sessionId: 'sess-beta',
    role: 'DEV',
    taskKey: 'auto-compaction',
    goal: '重构压测脚本',
    currentState: '已拆分并发参数',
  });
  assert.equal(savedB.status, 'saved');
  assert.equal(savedB.sessionId, 'sess-beta');

  // 2. 验证物理文件与 transcript / transcript_full 并列，且可通过 read_source 与文件树读取
  const cpFileA = path.join(ctx.root, '13_会话历史', 'sess-alpha', 'checkpoint', 'checkpoint.md');
  const cpFileB = path.join(ctx.root, '13_会话历史', 'sess-beta', 'checkpoint', 'checkpoint.md');
  assert.equal(fs.existsSync(cpFileA), true);
  assert.equal(fs.existsSync(cpFileB), true);

  const view = await ctx.workspace.getFileView();
  const historyNode = view.tree.find((n) => n.name === '13_会话历史');
  const alphaNode = historyNode.children.find((n) => n.name === 'sess-alpha');
  assert.deepEqual(
    alphaNode.children.map((c) => c.name).sort(),
    ['checkpoint', 'transcript', 'transcript_full']
  );

  const readCp = await ctx.workspace.readSource('13_会话历史/sess-alpha', 'checkpoint');
  assert.match(readCp.content, /修复登录鉴权超时/);
  assert.match(readCp.content, /### 已完成/);
  assert.match(readCp.content, /已定位刷新锁竞争/);

  // 3. 验证按 sessionId 严格隔离：同 role + taskKey 互不覆盖，get_checkpoint / get_context_brief 互不串台
  const { data: gotA } = await ctx.call('get_checkpoint', {
    sessionId: 'sess-alpha',
    role: 'DEV',
  });
  const { data: gotB } = await ctx.call('get_checkpoint', {
    sessionId: 'sess-beta',
    role: 'DEV',
  });
  assert.equal(gotA.checkpoint.goal, '修复登录鉴权超时');
  assert.equal(gotA.checkpoint.completed, '- 已定位刷新锁竞争\n- 已补充单测');
  assert.equal(gotB.checkpoint.goal, '重构压测脚本');

  const { data: briefA } = await ctx.call('get_context_brief', {
    role: 'DEV',
    sessionId: 'sess-alpha',
  });
  assert.equal(briefA.checkpoint.goal, '修复登录鉴权超时');

  const { data: briefFresh } = await ctx.call('get_context_brief', {
    role: 'DEV',
    sessionId: 'sess-brand-new',
  });
  assert.equal(briefFresh.checkpoint, null);

  const { data: briefNoCp } = await ctx.call('get_context_brief', {
    role: 'DEV',
    includeCheckpoint: false,
  });
  assert.equal(briefNoCp.checkpoint, null);

  // 4. clear=true 仅清除指定会话并自动回收空 checkpoint 目录，不影响同会话 transcript 与其他会话 checkpoint
  const { data: clearedA } = await ctx.call('save_checkpoint', {
    sessionId: 'sess-alpha',
    role: 'DEV',
    taskKey: 'auto-compaction',
    clear: true,
  });
  assert.equal(clearedA.status, 'cleared');
  assert.equal(fs.existsSync(cpFileA), false);
  assert.equal(
    fs.existsSync(path.join(ctx.root, '13_会话历史', 'sess-alpha', 'transcript', 'transcript.jsonl')),
    true
  );
  assert.equal(fs.existsSync(cpFileB), true);

  // 5. 复审回归：正文含 # / ## / ### 目标 / 未闭合代码围栏、taskKey 含换行、Windows 保留名、同秒排序与 clear+archiveRef 精准删除
  await ctx.call('save_checkpoint', {
    sessionId: 'sess-roundtrip',
    role: 'DEV',
    taskKey: 't1\nextra',
    goal: '# 主目标\n说明',
    completed: '## 阶段一\n- done\n```js\nconst unclosed = 1;',
    currentState: '### 目标\n不是新章节',
    nextSteps: '继续执行',
    archiveRef: '13_会话历史/sess-roundtrip/transcript',
  });
  const { data: rtList } = await ctx.call('get_checkpoint', {
    sessionId: 'sess-roundtrip',
    all: true,
  });
  assert.equal(rtList.total, 1);
  assert.equal(rtList.checkpoints[0].taskKey, 't1 extra');
  assert.equal(rtList.checkpoints[0].goal, '# 主目标\n说明');
  assert.equal(rtList.checkpoints[0].currentState, '### 目标\n不是新章节');
  assert.equal(rtList.checkpoints[0].nextSteps, '继续执行');
  assert.equal(rtList.checkpoints[0].archiveRef, '13_会话历史/sess-roundtrip/transcript');

  // 同秒内连写 t1、t2，最新写入的 t2 必须排第一
  await ctx.call('save_checkpoint', {
    sessionId: 'sess-tie',
    role: 'DEV',
    taskKey: 'first',
    goal: 'G1',
  });
  await ctx.call('save_checkpoint', {
    sessionId: 'sess-tie',
    role: 'DEV',
    taskKey: 'second',
    goal: 'G2',
  });
  const { data: tieLatest } = await ctx.call('get_checkpoint', {
    sessionId: 'sess-tie',
    role: 'DEV',
  });
  assert.equal(tieLatest.checkpoint.taskKey, 'second');

  // Windows 保留名 sessionId 被拒绝；非字符串 sessionId 被拒绝
  const badReserved = await ctx.service.dispatch({
    id: 2,
    method: 'tools/call',
    params: { name: 'save_checkpoint', arguments: { sessionId: 'CON', goal: 'x' } },
  });
  assert.equal(badReserved.result.isError, true);

  const badTypeGet = await ctx.service.dispatch({
    id: 3,
    method: 'tools/call',
    params: { name: 'get_checkpoint', arguments: { sessionId: 123 } },
  });
  assert.equal(badTypeGet.result.isError, true);

  // clear=true 仅传 archiveRef 时必须只删除该会话，不得误删其他会话
  await ctx.call('save_checkpoint', {
    sessionId: 'sess-keep',
    role: 'DEV',
    taskKey: 'shared-task',
    goal: '保留我',
  });
  await ctx.call('save_checkpoint', {
    role: 'DEV',
    taskKey: 'shared-task',
    archiveRef: '13_会话历史/sess-drop/transcript',
    goal: '删除我',
  });
  await ctx.call('save_checkpoint', {
    role: 'DEV',
    taskKey: 'shared-task',
    archiveRef: '13_会话历史/sess-drop/transcript',
    clear: true,
  });
  const { data: keepAfter } = await ctx.call('get_checkpoint', {
    sessionId: 'sess-keep',
    role: 'DEV',
    taskKey: 'shared-task',
  });
  const { data: dropAfter } = await ctx.call('get_checkpoint', {
    sessionId: 'sess-drop',
    role: 'DEV',
    taskKey: 'shared-task',
  });
  assert.equal(keepAfter.checkpoint.goal, '保留我');
  assert.equal(dropAfter.checkpoint, null);
});
