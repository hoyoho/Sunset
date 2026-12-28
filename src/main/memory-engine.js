'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeName } = require('./storage/names');
const { isOutsideRoot } = require('./storage/paths');
const { computeRrfBonus } = require('./memory-semantic');
const {
  normalizeComparableTitle,
  stringBigrams,
  diceCoefficient,
  titleSimilarity,
} = require('./text-similarity');

const SHARED_ROLE_KEY = 'shared';
const SHARED_ROLE_DIR = '共享';
const SHARED_ROLE_ALIASES = new Set([
  '',
  'shared',
  'global',
  'common',
  'public',
  '共享',
  '公共',
  '全局',
]);

const DEFAULT_ROLE_DOCUMENT = '综合记忆';

const MEMORY_CATEGORIES = [
  {
    id: 'constraint',
    label: '红线与约束',
    document: '红线与约束',
    priority: 5,
    aliases: [
      'constraint',
      'constraints',
      'rule',
      'rules',
      'redline',
      'invariant',
      'policy',
      '红线',
      '约束',
      '红线与约束',
      '规范',
      '约定',
      '规则',
    ],
  },
  {
    id: 'pitfall',
    label: '踩坑与避雷',
    document: '踩坑与避雷',
    priority: 4,
    aliases: [
      'pitfall',
      'pitfalls',
      'trap',
      'gotcha',
      'anti-pattern',
      'antipattern',
      'lesson',
      'bug',
      '踩坑',
      '避雷',
      '踩坑与避雷',
      '踩坑记录',
      '坑',
      '教训',
      '禁区',
    ],
  },
  {
    id: 'decision',
    label: '关键决策',
    document: '关键决策',
    priority: 3,
    aliases: [
      'decision',
      'decisions',
      'adr',
      'architecture',
      'design',
      '决策',
      '关键决策',
      '架构决策',
      '设计决策',
      '选型',
    ],
  },
  {
    id: 'fact',
    label: '环境与事实',
    document: '环境与事实',
    priority: 2,
    aliases: [
      'fact',
      'facts',
      'env',
      'environment',
      'config',
      'contract',
      'context',
      '事实',
      '环境',
      '环境与事实',
      '配置',
      '参数',
      '接口',
    ],
  },
  {
    id: 'workflow',
    label: '流程与经验',
    document: '流程与经验',
    priority: 1,
    aliases: [
      'workflow',
      'workflows',
      'process',
      'sop',
      'playbook',
      'guide',
      'experience',
      'tip',
      '流程',
      '经验',
      '流程与经验',
      '习惯',
      '排障',
    ],
  },
];

const CATEGORY_BY_ID = new Map(
  MEMORY_CATEGORIES.map((item) => [item.id, item])
);
const CATEGORY_ALIAS_MAP = new Map();
for (const item of MEMORY_CATEGORIES) {
  for (const alias of item.aliases) {
    CATEGORY_ALIAS_MAP.set(alias.toLowerCase(), item);
  }
}

const MEMORY_STATUSES = new Set(['active', 'superseded', 'archived']);

function normalizeMemoryType(rawType) {
  const text = String(rawType ?? '').trim();
  if (!text) return '';
  const hit = CATEGORY_ALIAS_MAP.get(text.toLowerCase());
  return hit ? hit.id : text;
}

function getCategoryMeta(rawType) {
  const normalized = normalizeMemoryType(rawType);
  return CATEGORY_BY_ID.get(normalized) || null;
}

function categoryPriority(rawType) {
  const meta = getCategoryMeta(rawType);
  return meta ? meta.priority : 1;
}

function documentNameForType(rawType) {
  const meta = getCategoryMeta(rawType);
  return meta ? meta.document : DEFAULT_ROLE_DOCUMENT;
}

function normalizeMemoryStatus(rawStatus) {
  const text = String(rawStatus ?? '').trim().toLowerCase();
  if (!text || text === 'active' || text === '生效' || text === '有效') {
    return 'active';
  }
  if (text === 'superseded' || text === '已取代' || text === '已替代' || text === '过时') {
    return 'superseded';
  }
  if (text === 'archived' || text === '归档' || text === '已归档') {
    return 'archived';
  }
  return 'active';
}

function parseStrictStatus(rawStatus) {
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') {
    return undefined;
  }
  const text = String(rawStatus).trim().toLowerCase();
  if (text === '生效' || text === '有效') return 'active';
  if (text === '已取代' || text === '已替代' || text === '过时') return 'superseded';
  if (text === '归档' || text === '已归档') return 'archived';
  if (MEMORY_STATUSES.has(text)) return text;
  throw new Error('status 只能是 active、superseded 或 archived');
}

function normalizePinned(rawPinned) {
  if (typeof rawPinned === 'boolean') return rawPinned;
  const text = String(rawPinned ?? '').trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === '是';
}

function formatPinned(value) {
  return normalizePinned(value) ? 'true' : '';
}

function normalizeRole(rawRole) {
  if (rawRole === undefined || rawRole === null) {
    return { key: SHARED_ROLE_KEY, dirName: SHARED_ROLE_DIR, isShared: true };
  }
  const trimmed = String(rawRole).trim();
  if (SHARED_ROLE_ALIASES.has(trimmed.toLowerCase())) {
    return { key: SHARED_ROLE_KEY, dirName: SHARED_ROLE_DIR, isShared: true };
  }
  const safe = normalizeName(trimmed, { field: '角色名称' });
  return { key: safe, dirName: safe, isShared: false };
}

function extractRoleFromCategory(category) {
  const segments = String(category ?? '')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length <= 1) return SHARED_ROLE_KEY;
  const roleSegment = segments[1];
  if (SHARED_ROLE_ALIASES.has(roleSegment.toLowerCase())) {
    return SHARED_ROLE_KEY;
  }
  return roleSegment;
}

function normalizeScope(rawScope) {
  return String(rawScope ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function scopeMatches(entryScope, queryScope) {
  const q = normalizeScope(queryScope).toLowerCase();
  if (!q) return { matched: false, exact: false, global: false };
  const e = normalizeScope(entryScope).toLowerCase();
  if (!e || e === 'global' || e === '全局' || e === '*') {
    return { matched: false, exact: false, global: true };
  }
  if (e === q) return { matched: true, exact: true, global: false };
  if (q.startsWith(`${e}/`) || e.startsWith(`${q}/`)) {
    return { matched: true, exact: false, global: false };
  }
  if (e.split('/').includes(q) || q.split('/').includes(e)) {
    return { matched: true, exact: false, global: false };
  }
  return { matched: false, exact: false, global: false };
}

function tokenizeQuery(query) {
  const text = String(query ?? '').trim().toLowerCase();
  if (!text) return [];
  const tokens = new Set();

  // ASCII words / identifiers (also split snake_case / kebab-case / slash paths)
  const asciiMatches = text.match(/[a-z0-9][a-z0-9._/-]*/g) || [];
  for (const word of asciiMatches) {
    if (word.length >= 2) tokens.add(word);
    for (const part of word.split(/[._/-]+/)) {
      if (part.length >= 2) tokens.add(part);
    }
  }

  // CJK segments: keep full segment + 2-char bigrams for phrases >= 3 chars
  const cjkMatches = text.match(/[\u4e00-\u9fff]+/g) || [];
  for (const seg of cjkMatches) {
    tokens.add(seg);
    if (seg.length >= 3) {
      for (let i = 0; i < seg.length - 1; i += 1) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }

  return Array.from(tokens);
}

function enrichMemoryEntry(rawEntry, target, statsMap) {
  const fields = rawEntry.fields || {};
  const role = extractRoleFromCategory(target.category);
  const typeRaw = String(fields.type ?? rawEntry.type ?? '').trim();
  const typeBucket = normalizeMemoryType(typeRaw);
  const scope = normalizeScope(fields.scope);
  const status = normalizeMemoryStatus(fields.status);
  const pinned = normalizePinned(fields.pinned);
  const content = String(fields.content ?? '');
  const tags = Array.isArray(rawEntry.tags) ? rawEntry.tags : [];
  const source = String(fields.source ?? '').trim();
  const supersededBy = String(fields.supersededBy ?? '').trim();
  const updatedAt = String(fields.updatedAt ?? '').trim();
  const stat = statsMap?.get(rawEntry.id) || { hitCount: 0, lastUsedAt: '' };

  return {
    category: target.category,
    document: target.document,
    role,
    id: rawEntry.id,
    title: rawEntry.title,
    line: rawEntry.line,
    endLine: rawEntry.endLine,
    chars: rawEntry.chars,
    hash: rawEntry.hash,
    type: typeBucket || typeRaw,
    typeRaw,
    scope,
    status,
    pinned,
    source,
    tags,
    content,
    preview: content.slice(0, 200),
    supersededBy,
    updatedAt,
    hitCount: stat.hitCount,
    lastUsedAt: stat.lastUsedAt,
  };
}

function scoreMemoryEntry(entry, options = {}) {
  const {
    query = '',
    tokens = [],
    roleKey = '',
    scope = '',
  } = options;

  const titleLower = entry.title.toLowerCase();
  const tagsLower = entry.tags.join(' ').toLowerCase();
  const scopeLower = entry.scope.toLowerCase();
  const contentLower = entry.content.toLowerCase();
  const docLower = entry.document.toLowerCase();

  let lexicalScore = 0;
  let matchedTokenCount = 0;
  const fullQuery = String(query ?? '').trim().toLowerCase();

  if (fullQuery) {
    if (titleLower.includes(fullQuery)) lexicalScore += 30;
    if (tagsLower.includes(fullQuery) || scopeLower.includes(fullQuery)) {
      lexicalScore += 20;
    }
    if (contentLower.includes(fullQuery)) lexicalScore += 14;
    if (docLower.includes(fullQuery)) lexicalScore += 8;

    for (const token of tokens) {
      let tokenHit = false;
      if (titleLower.includes(token)) {
        lexicalScore += 10;
        tokenHit = true;
      }
      if (tagsLower.includes(token) || scopeLower.includes(token)) {
        lexicalScore += 7;
        tokenHit = true;
      }
      if (contentLower.includes(token)) {
        lexicalScore += 4;
        tokenHit = true;
      }
      if (docLower.includes(token)) {
        lexicalScore += 3;
        tokenHit = true;
      }
      if (tokenHit) matchedTokenCount += 1;
    }

    if (lexicalScore === 0) {
      return { matched: false, score: 0, lexicalScore: 0 };
    }

    if (tokens.length > 0) {
      lexicalScore += (matchedTokenCount / tokens.length) * 15;
    }
  }

  let score = lexicalScore;

  // Role affinity: own role > shared > other roles (all shared-read!)
  if (roleKey) {
    if (entry.role === roleKey) score += 12;
    else if (entry.role === SHARED_ROLE_KEY) score += 8;
  } else if (entry.role === SHARED_ROLE_KEY) {
    score += 4;
  }

  // Scope affinity
  const scopeHit = scopeMatches(entry.scope, scope);
  if (scopeHit.exact) score += 16;
  else if (scopeHit.matched) score += 11;
  else if (scope && scopeHit.global) score += 4;

  // Type priority & pinned boost
  score += categoryPriority(entry.type) * 2;
  if (entry.pinned) score += 10;

  // Light usage familiarity boost
  if (entry.hitCount > 0) {
    score += Math.min(Math.log2(entry.hitCount + 1) * 2, 6);
  }

  return {
    matched: true,
    score: Number(score.toFixed(2)),
    lexicalScore: Number(lexicalScore.toFixed(2)),
    scopeMatched: scopeHit.matched,
  };
}

function searchMemoryEntries(entries, options = {}) {
  const {
    query = '',
    role,
    roles,
    includeOtherRoles = true,
    type,
    scope = '',
    status = 'active',
    pinnedOnly = false,
    limit = 20,
    semanticScores = null,
    semanticThreshold = 0.16,
  } = options;

  const roleKey = role !== undefined && String(role).trim()
    ? normalizeRole(role).key
    : '';
  const allowedRoles = Array.isArray(roles) && roles.length > 0
    ? new Set(roles.map((r) => normalizeRole(r).key))
    : null;
  const typeFilter = type !== undefined && String(type).trim()
    ? normalizeMemoryType(type).toLowerCase()
    : '';
  const rawStatus = String(status ?? '').trim().toLowerCase();
  const statusFilter =
    rawStatus === 'all' || rawStatus === '全部'
      ? 'all'
      : parseStrictStatus(rawStatus) || 'active';

  const tokens = tokenizeQuery(query);
  const hasQuery = Boolean(String(query ?? '').trim());
  const candidates = [];
  const lexicalScoreMap = new Map();

  for (const entry of entries) {
    if (statusFilter !== 'all' && entry.status !== statusFilter) continue;
    if (pinnedOnly && !entry.pinned) continue;

    if (allowedRoles) {
      if (!allowedRoles.has(entry.role)) continue;
    } else if (roleKey && !includeOtherRoles) {
      if (entry.role !== roleKey && entry.role !== SHARED_ROLE_KEY) continue;
    }

    if (typeFilter) {
      const entryTypeNorm = normalizeMemoryType(entry.typeRaw || entry.type).toLowerCase();
      if (entryTypeNorm !== typeFilter && entry.typeRaw.toLowerCase() !== typeFilter) {
        continue;
      }
    }

    const res = scoreMemoryEntry(entry, { query, tokens, roleKey, scope });
    const semanticSim = semanticScores ? Number(semanticScores.get(entry.id) || 0) : 0;
    const semanticHit = hasQuery && semanticSim >= semanticThreshold;

    if (!res.matched && !semanticHit) continue;

    const baseRes = res.matched
      ? res
      : scoreMemoryEntry(entry, { query: '', tokens: [], roleKey, scope });

    if (res.matched && res.lexicalScore > 0) {
      lexicalScoreMap.set(entry.id, res.lexicalScore);
    }

    candidates.push({
      entry,
      lexicalMatched: res.matched && res.lexicalScore > 0,
      semanticMatched: semanticHit,
      semanticSim,
      baseScore: res.matched ? res.score : baseRes.score,
    });
  }

  // 当已有精确词法命中（如精确标识符查询 UsbBusDxe）时，提高纯语义扩展阈值，避免弱相关同域条目干扰精度；
  // 当零字面命中（真正同义词查询）时，放宽至 semanticThreshold 保证高召回。
  const hasLexicalHits = lexicalScoreMap.size > 0;
  const pureSemanticCutoff = hasLexicalHits
    ? Math.max(semanticThreshold, 0.5)
    : Math.max(semanticThreshold, 0.25);
  const filteredCandidates = candidates.filter(
    (item) => !hasQuery || item.lexicalMatched || item.semanticSim >= pureSemanticCutoff
  );

  let filteredSemanticScores = null;
  if (hasQuery && semanticScores && semanticScores.size > 0) {
    filteredSemanticScores = new Map();
    for (const item of filteredCandidates) {
      const sim = semanticScores.get(item.entry.id);
      if (sim !== undefined) filteredSemanticScores.set(item.entry.id, sim);
    }
  }

  const rrfBonus =
    filteredSemanticScores && filteredSemanticScores.size > 0
      ? computeRrfBonus(lexicalScoreMap, filteredSemanticScores, 40, semanticThreshold)
      : new Map();

  const scored = filteredCandidates.map((item) => {
    const bonus = rrfBonus.get(item.entry.id) || 0;
    const semanticBoost = item.semanticMatched ? item.semanticSim * 28 : 0;
    const finalScore = Number((item.baseScore + bonus + semanticBoost).toFixed(2));
    const matchMode = !hasQuery
      ? 'list'
      : item.lexicalMatched && item.semanticMatched
        ? 'hybrid'
        : item.lexicalMatched
          ? 'lexical'
          : 'semantic';

    return {
      ...item.entry,
      score: finalScore,
      matchMode,
      ...(item.semanticSim > 0 ? { semanticScore: Number(item.semanticSim.toFixed(3)) } : {}),
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.pinned !== a.pinned) return Number(b.pinned) - Number(a.pinned);
    if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });

  const sliced = scored.slice(0, limit).map(({ content, typeRaw, ...item }) => item);
  return {
    total: scored.length,
    entries: sliced,
    hitIds: sliced.map((item) => item.id),
  };
}

function compactBriefItem(entry, maxContentChars = 600) {
  const truncated = entry.content.length > maxContentChars;
  const item = {
    id: entry.id,
    role: entry.role,
    type: entry.type || 'other',
    title: entry.title,
    content: truncated ? `${entry.content.slice(0, maxContentChars)}...` : entry.content,
    category: entry.category,
    document: entry.document,
    hash: entry.hash,
  };
  if (entry.scope) item.scope = entry.scope;
  if (entry.source) item.source = entry.source;
  if (entry.pinned) item.pinned = true;
  if (entry.status && entry.status !== 'active') item.status = entry.status;
  if (entry.supersededBy) item.supersededBy = entry.supersededBy;
  if (entry.tags.length > 0) item.tags = entry.tags;
  if (truncated) item.truncated = true;
  return item;
}

function itemCharCost(obj) {
  return JSON.stringify(obj).length;
}

function buildContextBrief(entries, checkpoints, options = {}) {
  const {
    role,
    roles,
    task = '',
    scope = '',
    includeOtherRoles = true,
    includePeerCheckpoints = false,
    includeSuperseded = false,
    budgetChars = 4000,
    semanticScores = null,
    semanticThreshold = 0.16,
  } = options;

  const normalizedBudget = Math.max(800, Math.min(Number(budgetChars) || 4000, 30000));
  const roleKey = role !== undefined && String(role).trim()
    ? normalizeRole(role).key
    : SHARED_ROLE_KEY;
  const allowedRoles = Array.isArray(roles) && roles.length > 0
    ? new Set(roles.map((r) => normalizeRole(r).key))
    : null;

  const rolesSet = new Set();
  for (const entry of entries) rolesSet.add(entry.role);
  for (const cp of checkpoints || []) rolesSet.add(cp.role);
  const rolesAvailable = Array.from(rolesSet).sort((a, b) => {
    if (a === SHARED_ROLE_KEY) return -1;
    if (b === SHARED_ROLE_KEY) return 1;
    return a.localeCompare(b);
  });

  // Select active checkpoint for requested role
  const allCheckpoints = Array.isArray(checkpoints) ? checkpoints : [];
  const checkpoint = allCheckpoints.find((cp) => cp.role === roleKey) || null;
  const peerCheckpoints = includePeerCheckpoints
    ? allCheckpoints
        .filter((cp) => cp.role !== roleKey)
        .slice(0, 8)
        .map((cp) => ({
          role: cp.role,
          taskKey: cp.taskKey,
          goal: cp.goal,
          currentState: cp.currentState,
          blockers: cp.blockers,
          updatedAt: cp.updatedAt,
        }))
    : [];

  // Filter candidate entries
  const eligible = entries.filter((entry) => {
    if (entry.status === 'archived') return false;
    if (!includeSuperseded && entry.status !== 'active') return false;
    if (allowedRoles) return allowedRoles.has(entry.role);
    if (!includeOtherRoles) {
      return entry.role === roleKey || entry.role === SHARED_ROLE_KEY;
    }
    return true;
  });

  const tokens = tokenizeQuery(task);
  const hasTask = Boolean(task.trim());
  const hasScope = Boolean(scope.trim());
  const hasSemanticIntent = Boolean(hasTask || hasScope);
  const scoredAll = eligible.map((entry) => {
    const res = scoreMemoryEntry(entry, { query: task, tokens, roleKey, scope });
    const semanticSim = semanticScores ? Number(semanticScores.get(entry.id) || 0) : 0;
    const semanticMatched = hasSemanticIntent && semanticSim >= semanticThreshold;
    const baseRes = res.matched
      ? res
      : scoreMemoryEntry(entry, { query: '', tokens: [], roleKey, scope });
    const score = Number(
      ((res.matched ? res.score : baseRes.score) + (semanticMatched ? semanticSim * 28 : 0)).toFixed(2)
    );
    return {
      entry,
      queryMatched: hasTask ? (res.matched || semanticMatched) : (hasScope && semanticMatched),
      scopeMatched: baseRes.scopeMatched,
      score,
    };
  });

  // Tier 1: Pinned & Constraints (shared + own role first; other roles only if query/scope matched)
  const constraintCandidates = scoredAll
    .filter(({ entry, queryMatched, scopeMatched }) => {
      const isConstraint = entry.pinned || entry.type === 'constraint';
      if (!isConstraint) return false;
      if (entry.role === roleKey || entry.role === SHARED_ROLE_KEY) return true;
      return queryMatched || scopeMatched;
    })
    .sort((a, b) => {
      const aOwnOrShared = a.entry.role === roleKey ? 2 : a.entry.role === SHARED_ROLE_KEY ? 1 : 0;
      const bOwnOrShared = b.entry.role === roleKey ? 2 : b.entry.role === SHARED_ROLE_KEY ? 1 : 0;
      if (b.entry.pinned !== a.entry.pinned) return Number(b.entry.pinned) - Number(a.entry.pinned);
      if (bOwnOrShared !== aOwnOrShared) return bOwnOrShared - aOwnOrShared;
      return b.score - a.score;
    });

  // Tier 2: Pitfalls (prioritize query/scope matched, then own/shared)
  const pitfallCandidates = scoredAll
    .filter(({ entry, queryMatched, scopeMatched }) => {
      if (entry.pinned || entry.type === 'constraint') return false;
      if (entry.type !== 'pitfall') return false;
      if (!task.trim() && !scope.trim()) return true;
      return queryMatched || scopeMatched || entry.role === roleKey || entry.role === SHARED_ROLE_KEY;
    })
    .sort((a, b) => {
      if (b.queryMatched !== a.queryMatched) return Number(b.queryMatched) - Number(a.queryMatched);
      if (b.scopeMatched !== a.scopeMatched) return Number(b.scopeMatched) - Number(a.scopeMatched);
      return b.score - a.score;
    });

  // Tier 3: Decisions / Facts / Workflows / Other
  const relevantCandidates = scoredAll
    .filter(({ entry, queryMatched, scopeMatched }) => {
      if (entry.pinned || entry.type === 'constraint' || entry.type === 'pitfall') {
        return false;
      }
      if (!task.trim() && !scope.trim()) return true;
      return queryMatched || scopeMatched;
    })
    .sort((a, b) => {
      if (b.queryMatched !== a.queryMatched) return Number(b.queryMatched) - Number(a.queryMatched);
      return b.score - a.score;
    });

  let usedChars = checkpoint ? itemCharCost(checkpoint) : 0;
  if (peerCheckpoints.length > 0) usedChars += itemCharCost(peerCheckpoints);

  const constraints = [];
  const pitfalls = [];
  const relevant = [];
  const overflowIndex = [];
  const includedIds = new Set();

  function tryPush(list, entry, maxContentChars, allowOverflow = true) {
    if (includedIds.has(entry.id)) return;
    const item = compactBriefItem(entry, maxContentChars);
    const cost = itemCharCost(item);
    if (usedChars + cost <= normalizedBudget || (list === constraints && constraints.length === 0)) {
      list.push(item);
      includedIds.add(entry.id);
      usedChars += cost;
    } else if (allowOverflow && overflowIndex.length < 12) {
      overflowIndex.push({
        id: entry.id,
        role: entry.role,
        type: entry.type || 'other',
        title: entry.title,
        category: entry.category,
        document: entry.document,
      });
    }
  }

  for (const { entry } of constraintCandidates) {
    tryPush(constraints, entry, 500, true);
  }
  for (const { entry } of pitfallCandidates) {
    tryPush(pitfalls, entry, 450, true);
  }
  for (const { entry } of relevantCandidates) {
    tryPush(relevant, entry, 400, true);
  }

  return {
    role: roleKey,
    rolesAvailable,
    checkpoint,
    ...(includePeerCheckpoints ? { peerCheckpoints } : {}),
    constraints,
    pitfalls,
    relevant,
    ...(overflowIndex.length > 0 ? { overflowIndex } : {}),
    stats: {
      totalEligible: eligible.length,
      includedCount: includedIds.size,
      overflowCount: overflowIndex.length,
      budgetChars: normalizedBudget,
      usedChars,
    },
    hitIds: Array.from(includedIds),
  };
}

function extractSourceFilePaths(sourceText) {
  const raw = String(sourceText ?? '').trim();
  if (!raw) return [];
  const parts = raw
    .split(/[,，;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const paths = [];
  for (const part of parts) {
    // 跳过 URL、commit/PR 引用、工程编号（SR-001/BUG-012/TC-001/AR-001/ISSUE-001）
    if (/^(https?:\/\/|commit:|pr#|#)/i.test(part)) continue;
    if (/^(SR|AR|TC|BUG|CHANGE|ISSUE|MEM)-\w+$/i.test(part)) continue;
    // 去掉 #L10-L20 或 :123 行号后缀
    const cleaned = part
      .replace(/#L?\d+(?:-L?\d+)?$/i, '')
      .replace(/:\d+(?::\d+)?$/, '')
      .trim();
    if (!cleaned || /\s/.test(cleaned)) continue;
    // 只把明确的绝对路径或带路径分隔符/常见源码后缀的视为文件证据
    const looksLikePath =
      cleaned.startsWith('/') ||
      cleaned.startsWith('./') ||
      cleaned.startsWith('../') ||
      /^[A-Za-z]:[\\/]/.test(cleaned) ||
      cleaned.includes('/') ||
      /\.(js|mjs|cjs|ts|tsx|jsx|c|h|cc|cpp|rs|go|py|sh|md|json|jsonc|yaml|yml|toml|sql|css|html|spec|dts|dtsi)$/i.test(cleaned);
    if (looksLikePath) {
      paths.push({ raw: part, cleaned });
    }
  }
  return paths;
}

const CORRECTION_TITLE_PREFIX_PATTERN =
  /^(?:[【\[]\s*(?:更正|修正|纠正|勘误|修订|更新|纠错|correction|corrected|fix|fixed|update|updated)\s*[】\]]\s*|(?:更正|修正|纠正|勘误|修订|更新|纠错|correction|corrected|fix|fixed|update|updated)\s*[:：\-—]+\s*|(?:更正|修正|纠正|勘误|修订|纠错)\s+)+/i;

function stripCorrectionPrefix(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const stripped = raw.replace(CORRECTION_TITLE_PREFIX_PATTERN, '').trim();
  return stripped || raw;
}

function isCorrectionTitle(text) {
  return CORRECTION_TITLE_PREFIX_PATTERN.test(String(text ?? '').trim());
}

function computeMemoryTitleScore(draftTitle, entryTitle) {
  let score = Math.max(
    titleSimilarity(draftTitle, entryTitle),
    titleSimilarity(stripCorrectionPrefix(draftTitle), stripCorrectionPrefix(entryTitle))
  );
  if (score < 0.65 && isCorrectionTitle(draftTitle)) {
    const a = normalizeComparableTitle(stripCorrectionPrefix(draftTitle));
    const b = normalizeComparableTitle(stripCorrectionPrefix(entryTitle));
    if (a && b) {
      const shorter = a.length <= b.length ? a : b;
      const longer = a.length <= b.length ? b : a;
      if (
        shorter.length >= 4 &&
        longer.includes(shorter) &&
        shorter.length / longer.length >= 0.35
      ) {
        score = Math.max(score, 0.65);
      }
    }
  }
  return score;
}

function parseDraftTags(rawTags) {
  const list = Array.isArray(rawTags)
    ? rawTags
    : String(rawTags ?? '').split(/[,，]/);
  return list.map((tag) => String(tag ?? '').trim().toLowerCase()).filter(Boolean);
}

// 调用方决定候选范围（全库或当前文档），两种范围共用相同的筛选与打分规则。
function findSimilarMemories(entries, draft = {}, options = {}) {
  const {
    excludeId = '',
    excludeIds = [],
    titleThreshold = 0.6,
    tokenThreshold = 0.58,
    limit = 3,
  } = options;

  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
  );
  if (excludeId) excludeSet.add(String(excludeId).trim());

  const draftTitle = String(draft.title ?? '').trim();
  const draftContent = String(draft.content ?? '').trim();
  if (!draftTitle) return [];

  const draftTokens = new Set(
    tokenizeQuery(`${stripCorrectionPrefix(draftTitle)} ${draftContent}`)
  );
  const matches = [];

  for (const entry of entries) {
    if (entry.status !== 'active') continue;
    if (excludeSet.has(entry.id)) continue;

    const tScore = computeMemoryTitleScore(draftTitle, entry.title);
    let score = tScore;

    if (score < titleThreshold && draftTokens.size >= 3) {
      const entryTokens = new Set(
        tokenizeQuery(`${stripCorrectionPrefix(entry.title)} ${entry.content}`)
      );
      if (entryTokens.size >= 3) {
        let overlap = 0;
        for (const tok of draftTokens) {
          if (entryTokens.has(tok)) overlap += 1;
        }
        const dice = (2 * overlap) / (draftTokens.size + entryTokens.size);
        if (dice >= tokenThreshold && tScore >= 0.3) {
          score = Math.max(score, dice);
        }
      }
    }

    if (score >= titleThreshold || (score >= tokenThreshold && tScore >= 0.3)) {
      matches.push({
        id: entry.id,
        role: entry.role,
        category: entry.category,
        document: entry.document,
        title: entry.title,
        score: Number(score.toFixed(2)),
        hash: entry.hash,
        preview: entry.preview,
      });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function findSupersedeCandidates(entries, draft = {}, options = {}) {
  const { excludeIds = [], limit = 3 } = options;
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
  );

  const draftTitle = String(draft.title ?? '').trim();
  const draftContent = String(draft.content ?? '').trim();
  if (!draftTitle && !draftContent) return [];

  const draftScope = normalizeScope(draft.scope);
  const draftTags = new Set(parseDraftTags(draft.tags));
  const draftTokens = new Set(
    tokenizeQuery(`${stripCorrectionPrefix(draftTitle)} ${draftContent}`)
  );
  const correctionDraft = isCorrectionTitle(draftTitle);
  const matches = [];

  for (const entry of entries) {
    if (entry.status !== 'active') continue;
    if (excludeSet.has(entry.id)) continue;

    const tScore = draftTitle ? computeMemoryTitleScore(draftTitle, entry.title) : 0;

    let sharedTokens = 0;
    let tokenDice = 0;
    if (draftTokens.size >= 2) {
      const entryTokens = new Set(
        tokenizeQuery(`${stripCorrectionPrefix(entry.title)} ${entry.content}`)
      );
      if (entryTokens.size >= 2) {
        for (const tok of draftTokens) {
          if (entryTokens.has(tok)) sharedTokens += 1;
        }
        tokenDice = (2 * sharedTokens) / (draftTokens.size + entryTokens.size);
      }
    }

    let sharedTags = 0;
    if (draftTags.size > 0 && Array.isArray(entry.tags)) {
      for (const tag of entry.tags) {
        if (draftTags.has(String(tag).trim().toLowerCase())) sharedTags += 1;
      }
    }

    const scopeMatched = draftScope
      ? scopeMatches(entry.scope, draftScope).matched === true
      : false;

    let reason = '';
    if (tScore >= 0.38) {
      reason = 'similar_title';
    } else if (correctionDraft && tScore >= 0.25 && sharedTokens >= 2) {
      reason = 'correction_match';
    } else if (
      scopeMatched &&
      (sharedTags >= 1 || (tokenDice >= 0.28 && sharedTokens >= 2))
    ) {
      reason = 'same_scope_and_topic';
    } else if (tokenDice >= 0.4 && sharedTokens >= 3) {
      reason = 'similar_content';
    }

    if (!reason) continue;

    const score = Math.min(
      1,
      Math.max(
        tScore,
        tokenDice,
        scopeMatched ? 0.35 + sharedTags * 0.12 + tokenDice * 0.5 : 0
      )
    );
    matches.push({
      id: entry.id,
      role: entry.role,
      category: entry.category,
      document: entry.document,
      title: entry.title,
      score: Number(score.toFixed(2)),
      reason,
      hash: entry.hash,
      preview: entry.preview,
    });
  }

  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function evaluateWriteWarnings(draft = {}) {
  const warnings = [];
  const title = String(draft.title ?? '').trim();
  const content = String(draft.content ?? '').trim();
  const tags = String(draft.tags ?? '').trim();

  if (
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(title) ||
    /(今日进度|当前进度|本轮进度|临时记录|尝试记录)/.test(title)
  ) {
    warnings.push('标题像临时任务进度：一次性进度建议改用 save_checkpoint，长期记忆请用可检索的主题命名。');
  }
  if (content.length > 1500) {
    warnings.push(`正文较长（${content.length} 字符）：建议提炼为「适用条件 + 可执行结论 + 原因」，避免粘贴整段日志。`);
  }
  if (!tags) {
    warnings.push('建议补充 2-5 个同义词或症状标签（tags），以提升零字面重叠时的召回率。');
  }
  return warnings;
}

function auditMemoryEntries(entries, options = {}) {
  const {
    role,
    staleDays = 30,
    duplicateThreshold = 0.65,
    rootDir = '',
    codeRoot = '',
  } = options;

  const roleFilter = role !== undefined && String(role).trim()
    ? normalizeRole(role).key
    : '';
  const filtered = roleFilter
    ? entries.filter((entry) => entry.role === roleFilter)
    : entries;

  const byRoleMap = Object.create(null);
  const byTypeMap = Object.create(null);
  const byStatus = { active: 0, superseded: 0, archived: 0 };
  let pinnedCount = 0;

  const entryById = new Map(entries.map((entry) => [entry.id, entry]));

  for (const entry of filtered) {
    byRoleMap[entry.role] = (byRoleMap[entry.role] || 0) + 1;
    const typeKey = entry.type || 'other';
    byTypeMap[typeKey] = (byTypeMap[typeKey] || 0) + 1;
    byStatus[entry.status] = (byStatus[entry.status] || 0) + 1;
    if (entry.pinned) pinnedCount += 1;
  }
  const byRole = { ...byRoleMap };
  const byType = { ...byTypeMap };

  const activeEntries = filtered.filter((entry) => entry.status === 'active');

  // 1. Possible duplicate active entries (precompute normalized titles & bigrams in O(N))
  const precomputedTitles = activeEntries.map((entry) => {
    const norm = normalizeComparableTitle(entry.title);
    return {
      norm,
      grams: norm.length >= 2 ? stringBigrams(norm) : null,
    };
  });
  const possibleDuplicates = [];
  for (let i = 0; i < activeEntries.length; i += 1) {
    const left = precomputedTitles[i];
    if (!left.norm) continue;
    for (let j = i + 1; j < activeEntries.length; j += 1) {
      const right = precomputedTitles[j];
      if (!right.norm) continue;
      const score =
        left.norm === right.norm ? 1 : diceCoefficient(left.grams, right.grams);
      if (score >= duplicateThreshold) {
        const a = activeEntries[i];
        const b = activeEntries[j];
        possibleDuplicates.push({
          score: Number(score.toFixed(2)),
          sameRole: a.role === b.role,
          a: {
            id: a.id,
            role: a.role,
            title: a.title,
            category: a.category,
            document: a.document,
          },
          b: {
            id: b.id,
            role: b.role,
            title: b.title,
            category: b.category,
            document: b.document,
          },
        });
      }
    }
  }
  possibleDuplicates.sort((a, b) => b.score - a.score);

  // 2. Stale entries (active, not pinned, older than staleDays and unused or stale)
  const parsedStaleDays = Number(staleDays);
  const effectiveStaleDays = Number.isFinite(parsedStaleDays) && parsedStaleDays >= 0 ? parsedStaleDays : 30;
  const cutoffMs = effectiveStaleDays === 0 ? Date.now() + 1 : Date.now() - effectiveStaleDays * 86400 * 1000;
  const staleEntries = [];
  for (const entry of activeEntries) {
    if (entry.pinned) continue;
    const lastUsedMs = entry.lastUsedAt
      ? Date.parse(entry.lastUsedAt.replace(' ', 'T'))
      : NaN;
    const updatedMs = entry.updatedAt
      ? Date.parse(entry.updatedAt.replace(' ', 'T'))
      : NaN;
    const isNeverUsed = entry.hitCount === 0;
    const latestActivityMs = Math.max(
      Number.isFinite(lastUsedMs) ? lastUsedMs : 0,
      Number.isFinite(updatedMs) ? updatedMs : 0
    );
    const isNeverUsedStale =
      isNeverUsed && (effectiveStaleDays === 0 || !Number.isFinite(updatedMs) || updatedMs < cutoffMs);
    const isOld = !isNeverUsed && effectiveStaleDays > 0 && latestActivityMs > 0 && latestActivityMs < cutoffMs;
    if (isNeverUsedStale || isOld) {
      staleEntries.push({
        id: entry.id,
        role: entry.role,
        type: entry.type || 'other',
        title: entry.title,
        category: entry.category,
        document: entry.document,
        hitCount: entry.hitCount,
        lastUsedAt: entry.lastUsedAt,
        reason: isNeverUsed ? 'never_used' : 'stale_usage',
      });
    }
  }

  // 3. Incomplete metadata (missing type, scope, or tags)
  const incompleteMetadata = [];
  for (const entry of activeEntries) {
    const missing = [];
    if (!entry.typeRaw) missing.push('type');
    if (!entry.scope) missing.push('scope');
    if (!entry.tags.length) missing.push('tags');
    if (missing.length > 0) {
      incompleteMetadata.push({
        id: entry.id,
        role: entry.role,
        title: entry.title,
        category: entry.category,
        document: entry.document,
        missing,
      });
    }
  }

  // 4. Code/doc evidence source staleness check
  const sourceMissing = [];
  const normalizedRoot = String(rootDir || '').trim() && !/^(\\\\|\/\/)/.test(String(rootDir || '').trim())
    ? path.resolve(String(rootDir).trim())
    : '';
  const rawCodeRoot = String(codeRoot || '').trim();
  let ignoredCodeRoot = '';
  const safeCodeRoot =
    rawCodeRoot && !/^(\\\\|\/\/)/.test(rawCodeRoot)
      ? (() => {
          const resolved = path.isAbsolute(rawCodeRoot)
            ? path.resolve(rawCodeRoot)
            : path.resolve(normalizedRoot || process.cwd(), rawCodeRoot);
          if (normalizedRoot && isOutsideRoot(path.relative(normalizedRoot, resolved))) {
            ignoredCodeRoot = rawCodeRoot;
            return '';
          }
          return resolved;
        })()
      : (() => {
          if (rawCodeRoot) ignoredCodeRoot = rawCodeRoot;
          return '';
        })();
  const checkRoots = Array.from(new Set([safeCodeRoot, normalizedRoot].filter(Boolean)));
  const isInsideAnyRoot = (candidate) =>
    checkRoots.some((base) => !isOutsideRoot(path.relative(base, candidate)));
  for (const entry of activeEntries) {
    if (!entry.source) continue;
    const refs = extractSourceFilePaths(entry.source);
    if (refs.length === 0) continue;
    const missingPaths = [];
    for (const ref of refs) {
      if (/^(\\\\|\/\/)/.test(ref.cleaned)) {
        missingPaths.push(ref.raw);
        continue;
      }
      if (path.isAbsolute(ref.cleaned)) {
        const resolved = path.resolve(ref.cleaned);
        if (checkRoots.length > 0 && !isInsideAnyRoot(resolved)) {
          missingPaths.push(ref.raw);
          continue;
        }
        if (checkRoots.length > 0 && !fs.existsSync(resolved)) {
          missingPaths.push(ref.raw);
        }
      } else if (checkRoots.length > 0) {
        const existsAnywhere = checkRoots.some((base) => {
          const candidate = path.resolve(base, ref.cleaned);
          return !isOutsideRoot(path.relative(base, candidate)) && fs.existsSync(candidate);
        });
        if (!existsAnywhere) missingPaths.push(ref.raw);
      }
    }
    if (missingPaths.length > 0) {
      sourceMissing.push({
        id: entry.id,
        role: entry.role,
        type: entry.type || 'other',
        title: entry.title,
        category: entry.category,
        document: entry.document,
        missingPaths,
      });
    }
  }

  // 5. Superseded entries check
  const supersededEntries = filtered
    .filter((entry) => entry.status === 'superseded')
    .map((entry) => ({
      id: entry.id,
      role: entry.role,
      title: entry.title,
      category: entry.category,
      document: entry.document,
      supersededBy: entry.supersededBy,
      replacementExists: entry.supersededBy ? entryById.has(entry.supersededBy) : false,
    }));

  return {
    summary: {
      total: filtered.length,
      pinned: pinnedCount,
      byRole,
      byType,
      byStatus,
      duplicatePairCount: possibleDuplicates.length,
      staleCount: staleEntries.length,
      incompleteCount: incompleteMetadata.length,
      sourceMissingCount: sourceMissing.length,
    },
    possibleDuplicates: possibleDuplicates.slice(0, 30),
    staleEntries: staleEntries.slice(0, 30),
    incompleteMetadata: incompleteMetadata.slice(0, 30),
    sourceMissing: sourceMissing.slice(0, 30),
    supersededEntries: supersededEntries.slice(0, 30),
    ...(ignoredCodeRoot
      ? {
          ignoredCodeRoot,
          warnings: [
            `codeRoot "${ignoredCodeRoot}" 不在当前工程目录内，出于安全策略已忽略，仅按工程目录校验 source 路径`,
          ],
        }
      : {}),
  };
}

module.exports = {
  SHARED_ROLE_KEY,
  SHARED_ROLE_DIR,
  DEFAULT_ROLE_DOCUMENT,
  MEMORY_CATEGORIES,
  normalizeMemoryType,
  getCategoryMeta,
  categoryPriority,
  documentNameForType,
  normalizeMemoryStatus,
  parseStrictStatus,
  normalizePinned,
  formatPinned,
  normalizeRole,
  extractRoleFromCategory,
  normalizeScope,
  tokenizeQuery,
  enrichMemoryEntry,
  searchMemoryEntries,
  buildContextBrief,
  stripCorrectionPrefix,
  findSimilarMemories,
  findSupersedeCandidates,
  evaluateWriteWarnings,
  extractSourceFilePaths,
  auditMemoryEntries,
};
