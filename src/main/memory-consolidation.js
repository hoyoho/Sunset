'use strict';

const { stamp } = require('./time');
const {
  normalizeRole,
  normalizeMemoryType,
  normalizePinned,
  formatPinned,
  normalizeScope,
} = require('./memory-engine');
const { resetMemoryDirty } = require('./fts-index');

const MAX_CONSOLIDATION_OPS = 50;
const MASS_ARCHIVE_RATIO_LIMIT = 0.5;
const RESERVED_BOUNDARY_TAG_PATTERN =
  /<\/?(?:agent_memory|relevant_memories|memory_instructions|memory_session_notice|context_summary|system_message|user_request|user_rules|guidelines)\b[^>]*>/i;

function entryByteSize(entry) {
  return Buffer.byteLength(
    `${entry?.title || ''}\n${entry?.content || ''}`,
    'utf8'
  );
}
const ALLOWED_ACTIONS = new Set(['archive', 'supersede', 'update', 'merge']);
const ALLOWED_UPDATE_FIELDS = new Set([
  'title',
  'content',
  'type',
  'scope',
  'source',
  'tags',
  'pinned',
]);

function normalizeTagsField(rawTags) {
  if (typeof rawTags === 'string') return rawTags;
  if (Array.isArray(rawTags)) {
    const items = [];
    for (const item of rawTags) {
      if (typeof item !== 'string') {
        throw new Error('tags 数组元素必须是字符串');
      }
      const trimmed = item.trim();
      if (trimmed) items.push(trimmed);
    }
    return items.join(', ');
  }
  throw new Error('tags 必须是字符串或字符串数组');
}

function buildSanitizedUpdateFields(rawFields = {}) {
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) {
    throw new Error('update 操作缺少 fields 对象');
  }
  const fields = {};
  for (const [key, val] of Object.entries(rawFields)) {
    if (val === undefined) continue;
    if (!ALLOWED_UPDATE_FIELDS.has(key)) {
      throw new Error(`consolidate_memory update 不支持字段：${key}`);
    }
    if (key === 'type') {
      if (typeof val !== 'string') throw new Error('type 必须是字符串');
      fields.type = normalizeMemoryType(val);
    } else if (key === 'scope') {
      if (typeof val !== 'string') throw new Error('scope 必须是字符串');
      fields.scope = normalizeScope(val);
    } else if (key === 'tags') {
      fields.tags = normalizeTagsField(val);
    } else if (key === 'pinned') {
      fields.pinned = formatPinned(val);
    } else {
      if (typeof val !== 'string') throw new Error(`${key} 必须是字符串`);
      fields[key] = val;
    }
  }
  if (Object.keys(fields).length === 0) {
    throw new Error('update 操作的 fields 不能为空');
  }
  fields.updatedAt = stamp();
  return fields;
}

function resolveMergedMetadata(targetEntries, merged = {}) {
  const firstEntry = targetEntries[0];
  const role = merged.role
    ? normalizeRole(merged.role).key
    : firstEntry?.role || 'shared';
  const type = merged.type
    ? normalizeMemoryType(merged.type)
    : firstEntry?.type || 'fact';
  return { role, type };
}

/**
 * 确定性校验记忆整理计划（含防抹空/防误删护栏）：
 * 1. 禁止单批将全库活跃记忆清空至 0（当原有 >= 2 条时）；
 * 2. 禁止在无替代条目的情况下将任一活跃角色的记忆清空至 0（当该角色原有 >= 2 条时）；
 * 3. 禁止清空全部 constraint/decision 活跃条目（含 update 降级类型）；
 * 4. 禁止移除或取消置顶 pinned=true 条目（除非 allowPinned=true 或 merge 产物保留 pinned=true）；
 * 5. 禁止单批无替代地归档/作废超过 50% 的活跃记忆（当原有 >= 4 条且未传 force=true 时）。
 */
function validateConsolidationPlan(entries, operations, options = {}) {
  const { force = false, allowPinned = false } = options;

  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      ok: false,
      violations: [
        { code: 'EMPTY_PLAN', message: 'operations 必须是非空数组' },
      ],
      summary: null,
    };
  }
  if (operations.length > MAX_CONSOLIDATION_OPS) {
    return {
      ok: false,
      violations: [
        {
          code: 'TOO_MANY_OPERATIONS',
          message: `单次整理最多支持 ${MAX_CONSOLIDATION_OPS} 个操作`,
        },
      ],
      summary: null,
    };
  }

  const entryMap = new Map();
  const activeBefore = new Map();
  for (const entry of entries || []) {
    entryMap.set(entry.id, entry);
    if (entry.status === 'active') {
      activeBefore.set(entry.id, entry);
    }
  }

  const violations = [];
  const removedActiveIds = new Set();
  const addedVirtualEntries = [];
  const touchedForRemoval = new Set();
  const touchedForUpdate = new Set();
  const updatedOverrides = new Map();

  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i];
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      violations.push({
        code: 'INVALID_OPERATION',
        index: i,
        message: `operations[${i}] 必须是对象`,
      });
      continue;
    }
    const action = String(op.action || '').trim();
    if (!ALLOWED_ACTIONS.has(action)) {
      violations.push({
        code: 'INVALID_ACTION',
        index: i,
        message: `operations[${i}] 不支持的 action：${action}`,
      });
      continue;
    }

    if (action === 'archive' || action === 'supersede') {
      const entryId = String(op.entryId || '').trim();
      if (!entryId) {
        violations.push({
          code: 'MISSING_ENTRY_ID',
          index: i,
          message: `operations[${i}] 缺少 entryId`,
        });
        continue;
      }
      const target = entryMap.get(entryId);
      if (!target) {
        violations.push({
          code: 'ENTRY_NOT_FOUND',
          index: i,
          entryId,
          message: `条目不存在：${entryId}`,
        });
        continue;
      }
      if (op.expectHash && String(op.expectHash).trim() !== target.hash) {
        violations.push({
          code: 'HASH_MISMATCH',
          index: i,
          entryId,
          message: `条目 ${entryId} 的 expectHash 不匹配，请重新读取后再整理`,
        });
        continue;
      }
      if (touchedForRemoval.has(entryId) || touchedForUpdate.has(entryId)) {
        violations.push({
          code: 'DUPLICATE_TARGET',
          index: i,
          entryId,
          message: `条目 ${entryId} 在同一批整理中被重复操作`,
        });
        continue;
      }

      if (action === 'supersede') {
        const replacementId = String(op.supersededBy || '').trim();
        if (!replacementId || replacementId === entryId) {
          violations.push({
            code: 'INVALID_SUPERSEDED_BY',
            index: i,
            entryId,
            message: `operations[${i}] 缺少合法的 supersededBy`,
          });
          continue;
        }
        const replacement = entryMap.get(replacementId);
        if (!replacement || replacement.status !== 'active') {
          violations.push({
            code: 'REPLACEMENT_NOT_ACTIVE',
            index: i,
            entryId,
            message: `替代条目不存在或未处于 active 状态：${replacementId}`,
          });
          continue;
        }
        if (target.pinned && !allowPinned && !replacement.pinned) {
          violations.push({
            code: 'PINNED_PROTECTED',
            index: i,
            entryId,
            message: `置顶条目 ${entryId} 受防误删护栏保护（替代条目未置顶；如需操作请传 allowPinned=true）`,
          });
        }
      } else if (target.pinned && !allowPinned) {
        violations.push({
          code: 'PINNED_PROTECTED',
          index: i,
          entryId,
          message: `置顶条目 ${entryId} 受防误删护栏保护（如需归档请显式传 allowPinned=true）`,
        });
      }

      touchedForRemoval.add(entryId);
      if (activeBefore.has(entryId)) {
        removedActiveIds.add(entryId);
      }
    } else if (action === 'update') {
      const entryId = String(op.entryId || '').trim();
      const target = entryMap.get(entryId);
      if (!entryId || !target) {
        violations.push({
          code: 'ENTRY_NOT_FOUND',
          index: i,
          entryId,
          message: `update 目标条目不存在：${entryId || '(empty)'}`,
        });
        continue;
      }
      if (touchedForRemoval.has(entryId) || touchedForUpdate.has(entryId)) {
        violations.push({
          code: 'DUPLICATE_TARGET',
          index: i,
          entryId,
          message: `条目 ${entryId} 在同一批整理中被重复操作`,
        });
        continue;
      }
      if (op.expectHash && String(op.expectHash).trim() !== target.hash) {
        violations.push({
          code: 'HASH_MISMATCH',
          index: i,
          entryId,
          message: `条目 ${entryId} 的 expectHash 不匹配`,
        });
        continue;
      }
      let sanitized;
      try {
        sanitized = buildSanitizedUpdateFields(op.fields);
      } catch (error) {
        violations.push({
          code: 'INVALID_FIELDS',
          index: i,
          entryId,
          message: error.message,
        });
        continue;
      }
      if (
        (sanitized.title !== undefined &&
          RESERVED_BOUNDARY_TAG_PATTERN.test(sanitized.title)) ||
        (sanitized.content !== undefined &&
          RESERVED_BOUNDARY_TAG_PATTERN.test(sanitized.content))
      ) {
        violations.push({
          code: 'FORBIDDEN_BOUNDARY_TAG',
          index: i,
          entryId,
          message: `条目 ${entryId} 的更新内容包含受保护的上下文边界标签，禁止写入`,
        });
      }
      const nextPinned =
        sanitized.pinned !== undefined
          ? sanitized.pinned === 'true'
          : Boolean(target.pinned);
      if (target.pinned && !nextPinned && !allowPinned) {
        violations.push({
          code: 'PINNED_PROTECTED',
          index: i,
          entryId,
          message: `置顶条目 ${entryId} 受护栏保护，禁止直接取消置顶（如需取消请显式传 allowPinned=true）`,
        });
      }
      touchedForUpdate.add(entryId);
      updatedOverrides.set(entryId, {
        type: sanitized.type !== undefined ? sanitized.type : target.type,
        pinned: nextPinned,
        title: sanitized.title !== undefined ? sanitized.title : target.title,
        content:
          sanitized.content !== undefined ? sanitized.content : target.content,
      });
    } else if (action === 'merge') {
      const rawTargets = Array.isArray(op.targetIds) ? op.targetIds : [];
      const targetIds = Array.from(
        new Set(rawTargets.map((id) => String(id || '').trim()).filter(Boolean))
      );
      if (targetIds.length < 2) {
        violations.push({
          code: 'MERGE_NEEDS_MULTIPLE_TARGETS',
          index: i,
          message: 'merge 操作至少需要 2 个不同的 targetIds',
        });
        continue;
      }
      const merged = op.merged;
      if (
        !merged ||
        typeof merged !== 'object' ||
        !String(merged.title || '').trim() ||
        !String(merged.content || '').trim()
      ) {
        violations.push({
          code: 'INVALID_MERGED_ENTRY',
          index: i,
          message: 'merge 操作必须提供包含非空 title 与 content 的 merged 对象',
        });
        continue;
      }

      let anyPinned = false;
      const targetEntries = [];
      for (const tid of targetIds) {
        const target = entryMap.get(tid);
        if (!target) {
          violations.push({
            code: 'ENTRY_NOT_FOUND',
            index: i,
            entryId: tid,
            message: `merge 目标条目不存在：${tid}`,
          });
          continue;
        }
        if (target.status !== 'active') {
          violations.push({
            code: 'TARGET_NOT_ACTIVE',
            index: i,
            entryId: tid,
            message: `merge 目标条目 ${tid} 未处于 active 状态（当前：${target.status}），禁止合并非活跃条目`,
          });
          continue;
        }
        if (touchedForRemoval.has(tid) || touchedForUpdate.has(tid)) {
          violations.push({
            code: 'DUPLICATE_TARGET',
            index: i,
            entryId: tid,
            message: `条目 ${tid} 在同一批整理中被重复操作`,
          });
          continue;
        }
        if (target.pinned) anyPinned = true;
        targetEntries.push(target);
        touchedForRemoval.add(tid);
        if (activeBefore.has(tid)) removedActiveIds.add(tid);
      }

      const mergedPinned = normalizePinned(merged.pinned);
      if (anyPinned && !mergedPinned && !allowPinned) {
        violations.push({
          code: 'PINNED_PROTECTED',
          index: i,
          message: 'merge 目标包含置顶条目，合并后的新条目需保留 pinned=true（或显式传 allowPinned=true）',
        });
      }

      if (
        RESERVED_BOUNDARY_TAG_PATTERN.test(String(merged.title || '')) ||
        RESERVED_BOUNDARY_TAG_PATTERN.test(String(merged.content || ''))
      ) {
        violations.push({
          code: 'FORBIDDEN_BOUNDARY_TAG',
          index: i,
          message: 'merge 合并结果包含受保护的上下文边界标签，禁止写入',
        });
      }

      const { role: mergedRole, type: mergedType } = resolveMergedMetadata(
        targetEntries,
        merged
      );
      addedVirtualEntries.push({
        role: mergedRole,
        type: mergedType,
        pinned: mergedPinned,
        title: String(merged.title || ''),
        content: String(merged.content || ''),
      });
    }
  }

  // Ensure supersede targets aren't simultaneously removed in the same batch
  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i];
    if (op?.action === 'supersede') {
      const repId = String(op.supersededBy || '').trim();
      if (repId && removedActiveIds.has(repId)) {
        violations.push({
          code: 'REPLACEMENT_ALSO_REMOVED',
          index: i,
          entryId: repId,
          message: `替代条目 ${repId} 不能在同一批整理中被同时移除`,
        });
      }
    }
  }

  // Projected active state for anti-wipeout guardrails (reflecting update overrides too!)
  const remainingActive = [];
  for (const [id, entry] of activeBefore.entries()) {
    if (!removedActiveIds.has(id)) {
      const override = updatedOverrides.get(id);
      remainingActive.push(override ? { ...entry, ...override } : entry);
    }
  }
  const projectedActiveCount = remainingActive.length + addedVirtualEntries.length;
  const activeBeforeCount = activeBefore.size;

  // Guardrail 1: Total wipeout protection
  if (activeBeforeCount >= 2 && projectedActiveCount === 0) {
    violations.push({
      code: 'ANTI_WIPEOUT_ALL',
      message: `防抹空护栏拦截：禁止单次整理清空全部 ${activeBeforeCount} 条活跃记忆`,
    });
  }

  // Guardrail 2: Per-role wipeout protection
  const roleCountBefore = new Map();
  const roleCountAfter = new Map();
  for (const entry of activeBefore.values()) {
    roleCountBefore.set(entry.role, (roleCountBefore.get(entry.role) || 0) + 1);
  }
  for (const entry of remainingActive) {
    roleCountAfter.set(entry.role, (roleCountAfter.get(entry.role) || 0) + 1);
  }
  for (const added of addedVirtualEntries) {
    roleCountAfter.set(added.role, (roleCountAfter.get(added.role) || 0) + 1);
  }
  if (!force) {
    for (const [role, beforeCnt] of roleCountBefore.entries()) {
      const afterCnt = roleCountAfter.get(role) || 0;
      if (beforeCnt >= 2 && afterCnt === 0) {
        violations.push({
          code: 'ANTI_WIPEOUT_ROLE',
          role,
          message: `防抹空护栏拦截：禁止单次整理将角色「${role}」的全部 ${beforeCnt} 条活跃记忆清空（如确需清空请传 force=true）`,
        });
      }
    }
  }

  // Guardrail 3: Protect constraints & decisions from total wipeout
  const criticalTypes = new Set(['constraint', 'decision']);
  const criticalBefore = Array.from(activeBefore.values()).filter((e) =>
    criticalTypes.has(e.type)
  ).length;
  const criticalAfter =
    remainingActive.filter((e) => criticalTypes.has(e.type)).length +
    addedVirtualEntries.filter((e) => criticalTypes.has(e.type)).length;
  if (criticalBefore >= 1 && criticalAfter === 0 && !force) {
    violations.push({
      code: 'ANTI_WIPEOUT_CRITICAL',
      message: `防抹空护栏拦截：禁止清空全部 ${criticalBefore} 条核心约束/决策记忆（constraint/decision）`,
    });
  }

  // Guardrail 4: Mass removal ratio cap (net reduction > 50% when activeBefore >= 4)
  const netRemoved = Math.max(0, activeBeforeCount - projectedActiveCount);
  const removalRatio = activeBeforeCount > 0 ? netRemoved / activeBeforeCount : 0;
  if (
    !force &&
    activeBeforeCount >= 4 &&
    removalRatio > MASS_ARCHIVE_RATIO_LIMIT
  ) {
    violations.push({
      code: 'ANTI_WIPEOUT_MASS_REDUCTION',
      message: `防抹空护栏拦截：本次整理将净减少 ${netRemoved}/${activeBeforeCount}（${Math.round(removalRatio * 100)}%）活跃记忆，超过单批 50% 上限（请分批整理，或确认无误后传 force=true）`,
    });
  }

  // Guardrail 5: Byte-reduction anti-wipeout (aligned with agy v1.6.4 two-tier thresholds)
  let oldBytes = 0;
  for (const entry of activeBefore.values()) {
    oldBytes += entryByteSize(entry);
  }
  let projectedBytes = 0;
  for (const entry of remainingActive) {
    projectedBytes += entryByteSize(entry);
  }
  for (const added of addedVirtualEntries) {
    projectedBytes += entryByteSize(added);
  }
  const byteRetentionRatio = oldBytes > 0 ? projectedBytes / oldBytes : 1;
  if (!force && oldBytes > 0) {
    if (activeBeforeCount >= 6 && projectedBytes < oldBytes * 0.6) {
      violations.push({
        code: 'ANTI_WIPEOUT_BYTES_REDUCTION',
        message: `防抹空护栏拦截：本次整理将活跃记忆总字节从 ${oldBytes}B 缩减至 ${projectedBytes}B（保留 ${Math.round(byteRetentionRatio * 100)}%，低于 60% 下限；请分批整理或传 force=true）`,
      });
    } else if (
      activeBeforeCount < 6 &&
      oldBytes >= 4096 &&
      projectedBytes < oldBytes * 0.55
    ) {
      violations.push({
        code: 'ANTI_WIPEOUT_BYTES_REDUCTION',
        message: `防抹空护栏拦截：本次整理将活跃记忆总字节从 ${oldBytes}B 缩减至 ${projectedBytes}B（保留 ${Math.round(byteRetentionRatio * 100)}%，低于 55% 下限；请分批整理或传 force=true）`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    summary: {
      activeBefore: activeBeforeCount,
      removedActive: removedActiveIds.size,
      createdActive: addedVirtualEntries.length,
      projectedActive: projectedActiveCount,
      removalRatio: Number(removalRatio.toFixed(3)),
      oldBytes,
      projectedBytes,
      byteRetentionRatio: Number(byteRetentionRatio.toFixed(3)),
    },
  };
}

async function executeConsolidationPlan(params) {
  const {
    rootDir,
    database,
    entries,
    operations,
    role = '',
    dryRun = false,
    force = false,
    allowPinned = false,
    assertNotTimedOut,
    patchEntry,
    saveMemory,
    findMemoryEntryTarget,
  } = params;

  const check = validateConsolidationPlan(entries, operations, {
    force,
    allowPinned,
  });

  if (!check.ok) {
    return {
      consolidated: false,
      status: 'blocked_by_guardrail',
      dryRun: Boolean(dryRun),
      violations: check.violations,
      summary: check.summary,
    };
  }

  if (dryRun) {
    return {
      consolidated: false,
      status: 'dry_run_ok',
      dryRun: true,
      summary: check.summary,
      plannedOperations: operations.length,
    };
  }

  const entryMap = new Map((entries || []).map((e) => [e.id, e]));
  const results = [];
  const errors = [];
  let succeeded = 0;

  for (let i = 0; i < operations.length; i += 1) {
    if (typeof assertNotTimedOut === 'function') assertNotTimedOut();
    const op = operations[i];
    const action = String(op.action || '').trim();

    try {
      if (action === 'archive') {
        const entryId = String(op.entryId).trim();
        const target = entryMap.get(entryId) || (await findMemoryEntryTarget(entryId));
        await patchEntry(
          target.category,
          target.document,
          {
            operation: 'update',
            entryId,
            expectHash: op.expectHash,
            fields: {
              status: 'archived',
              updatedAt: stamp(),
            },
          },
          { skipDirtyBump: true }
        );
        results.push({ index: i, action, entryId, status: 'archived' });
        succeeded += 1;
      } else if (action === 'supersede') {
        const entryId = String(op.entryId).trim();
        const supersededBy = String(op.supersededBy).trim();
        const target = entryMap.get(entryId) || (await findMemoryEntryTarget(entryId));
        await patchEntry(
          target.category,
          target.document,
          {
            operation: 'update',
            entryId,
            expectHash: op.expectHash,
            fields: {
              status: 'superseded',
              supersededBy,
              updatedAt: stamp(),
            },
          },
          { skipDirtyBump: true }
        );
        results.push({
          index: i,
          action,
          entryId,
          supersededBy,
          status: 'superseded',
        });
        succeeded += 1;
      } else if (action === 'update') {
        const entryId = String(op.entryId).trim();
        const target = entryMap.get(entryId) || (await findMemoryEntryTarget(entryId));
        const fields = buildSanitizedUpdateFields(op.fields);
        const res = await patchEntry(
          target.category,
          target.document,
          {
            operation: 'update',
            entryId,
            expectHash: op.expectHash,
            fields,
          },
          { skipDirtyBump: true }
        );
        results.push({
          index: i,
          action,
          entryId,
          status: 'updated',
          hash: res?.entry?.hash,
        });
        succeeded += 1;
      } else if (action === 'merge') {
        const targetIds = Array.from(
          new Set(op.targetIds.map((id) => String(id).trim()).filter(Boolean))
        );
        const targetEntries = targetIds.map((id) => entryMap.get(id)).filter(Boolean);
        const firstEntry = targetEntries[0];
        const merged = op.merged;
        const { role: mergedRole, type: mergedType } = resolveMergedMetadata(
          targetEntries,
          merged
        );
        const saveRes = await saveMemory({
          role: mergedRole,
          type: mergedType,
          title: merged.title,
          content: merged.content,
          scope: merged.scope !== undefined ? merged.scope : firstEntry?.scope,
          source: merged.source !== undefined ? merged.source : firstEntry?.source,
          tags: merged.tags,
          pinned: merged.pinned,
          supersedes: targetIds,
          allowSimilar: true,
          autoCreate: true,
          skipDirtyBump: true,
        });
        results.push({
          index: i,
          action,
          createdEntryId: saveRes?.entry?.id || null,
          supersededIds: targetIds,
          status: saveRes?.saved ? 'merged' : saveRes?.status || 'failed',
        });
        if (saveRes?.saved) {
          succeeded += 1;
        } else {
          errors.push({
            index: i,
            action,
            message: saveRes?.hint || `merge 未完成（status=${saveRes?.status || 'failed'}）`,
          });
        }
      }
    } catch (error) {
      if (error?.code === 'WRITE_TIMEOUT') throw error;
      const msg = error?.message || String(error);
      results.push({ index: i, action, status: 'failed', error: msg });
      errors.push({ index: i, action, message: msg });
    }
  }

  const normalizedRole =
    role && String(role).trim() ? normalizeRole(role).key : '';
  if (errors.length === 0 && succeeded > 0) {
    await resetMemoryDirty(rootDir, database, normalizedRole);
  }

  return {
    consolidated: errors.length === 0 && succeeded === operations.length,
    status:
      errors.length === 0
        ? 'completed'
        : succeeded > 0
          ? 'partial_failure'
          : 'failed',
    dryRun: false,
    succeeded,
    totalOperations: operations.length,
    summary: check.summary,
    results,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

module.exports = {
  MAX_CONSOLIDATION_OPS,
  MASS_ARCHIVE_RATIO_LIMIT,
  validateConsolidationPlan,
  executeConsolidationPlan,
};
