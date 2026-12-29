'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { enqueueWrite } = require('./storage/write-queue');
const { pathKey: cacheRootKey } = require('./storage/paths');
const logger = require('./logger');

const MAX_EMBEDDING_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_EMBEDDING_BATCHES = 8;
const MAX_CLUSTER_CACHE_SIZE = 16;
const clusterCache = new Map();
const vectorMemoryCache = new Map(); // rootKey -> Map<provider, Map<entryId, record>>
const vectorLoadingPromises = new Map(); // `${rootKey}::${provider}` -> Promise<Map>
const vectorCacheGenerations = new Map(); // rootKey -> number
let globalCacheGeneration = 0;
let closeHookRegistered = false;

function ensureCloseHook(database) {
  if (closeHookRegistered || !database || typeof database.onDatabaseClose !== 'function') return;
  closeHookRegistered = true;
  database.onDatabaseClose((closedKey) => {
    if (closedKey === null) {
      globalCacheGeneration += 1;
      vectorMemoryCache.clear();
      vectorLoadingPromises.clear();
      vectorCacheGenerations.clear();
    } else {
      vectorCacheGenerations.set(
        closedKey,
        (vectorCacheGenerations.get(closedKey) || 0) + 1
      );
      vectorMemoryCache.delete(closedKey);
      for (const key of vectorLoadingPromises.keys()) {
        if (key.startsWith(`${closedKey}::`)) {
          vectorLoadingPromises.delete(key);
        }
      }
    }
  });
}

/**
 * 内置中英文软件/系统工程概念簇（用于零外部依赖的本地语义桥接）。
 * 允许用户在 `<rootDir>/.sunset/synonyms.json` 中补充自定义同义词组：
 * 格式：[["词A", "词B", "termC"], ...] 或 { "cluster_name": ["词A", "词B"] }
 */
const BUILTIN_CONCEPT_CLUSTERS = {
  display_vrr_fps: [
    'vrr', 'avr', 'fps', 'hz', 'vblank', 'refresh', 'framerate', 'tearing', 'stutter', 'jank', 'flicker', 'dsi', 'dpu', 'drm', 'mutter', 'display', 'screen', 'panel',
    '刷新率', '帧率', '掉帧', '卡顿', '闪烁', '闪屏', '花屏', '撕裂', '黑影', '竖线', '白屏', '黑屏', '显示', '屏幕', '画面', '动态刷新', '双屏',
  ],
  power_battery_pmic: [
    'power', 'battery', 'charge', 'charging', 'bypass', 'pmic', 'regulator', 'vreg', 'rail', 'voltage', 'current', 'watt', 'pd', 'sleep', 'suspend', 'wakeup', 'resume', 'idle', 'powersave',
    '功耗', '省电', '电量', '电池', '充电', '旁路充电', '电源', '电源轨', '供电', '电压', '电流', '休眠', '睡眠', '唤醒', '待机',
  ],
  usb_uefi_boot: [
    'usb', 'xhci', 'hub', 'type-c', 'typec', 'uefi', 'grub', 'efi', 'fastboot', 'boot', 'bootloader', 'slot', 'rescue', 'initramfs', 'mass', 'enum', 'usbbusdxe',
    '引导', '刷写', '刷机', '拓展坞', '扩展坞', '复合hub', 'u盘', '枚举', '救援',
  ],
  network_gateway_retry: [
    'http', 'https', 'tls', 'ssl', 'tcp', 'dns', 'proxy', 'gateway', 'timeout', 'retry', 'backoff', 'idempotency', 'idempotent', '502', '503', '504', 'latency', 'keepalive', 'pool', 'socket', 'connection', 'disconnect', 'sandbox',
    '网关', '超时', '重试', '退避', '幂等', '连接池', '长连接', '断连', '抖动', '延迟', '慢请求', '沙箱', '回调', '接口', '网络', '代理', '证书',
  ],
  payment_release_canary: [
    'payment', 'pay', 'order', 'billing', 'checkout', 'canary', 'smoke', 'rollout', 'rollback', 'release', 'deploy', 'deployment', 'prod', 'production', 'traffic', 'gray', 'grey',
    '支付', '下单', '结算', '账单', '灰度', '放量', '切流', '流量', '回滚', '暗号', '冒烟', '上线', '发布', '生产', '变更单',
  ],
  auth_security_token: [
    'auth', 'authentication', 'authorization', 'oauth', 'jwt', 'token', 'bearer', 'cookie', 'session', 'login', 'logout', 'signin', 'permission', 'acl', 'rbac', 'secret', 'key', '401', '403', 'cors', 'csrf', 'xss',
    '认证', '鉴权', '授权', '登录', '登出', '令牌', '权限', '密钥', '密码', '凭证', '越权', '安全', '拦截', '拒绝',
  ],
  database_sqlite_storage: [
    'db', 'database', 'sql', 'sqlite', 'wal', 'mysql', 'postgres', 'redis', 'index', 'fts', 'fts5', 'query', 'migration', 'schema', 'transaction', 'commit', 'rollback', 'busy', 'locked', 'deadlock', 'corrupt',
    '数据库', '建表', '索引', '事务', '迁移', '锁库', '死锁', '锁超时', '落盘', '持久化', '存储', '缓存', '查询慢',
  ],
  concurrency_race_lock: [
    'async', 'await', 'promise', 'race', 'concurrent', 'concurrency', 'mutex', 'lock', 'queue', 'serial', 'atomic', 'optimistic', 'expecthash', 'conflict', 'retry', 'thread', 'worker',
    '并发', '竞态', '竞争', '互斥', '加锁', '队列', '串行', '原子', '乐观锁', '冲突', '覆盖', '抢占',
  ],
  memory_perf_leak: [
    'memory', 'ram', 'oom', 'leak', 'gc', 'heap', 'cpu', 'profile', 'perf', 'performance', 'slow', 'bottleneck', 'cache', 'kv', 'token', 'budget', 'context', 'compact', 'compaction', 'prompt',
    '内存', '泄漏', '溢出', '性能', '瓶颈', '很慢', '极慢', '卡死', '上下文', '压缩', '摘要', '预算', '缓存命中',
  ],
  build_container_ci: [
    'build', 'compile', 'make', 'cmake', 'gcc', 'clang', 'rpm', 'spec', 'docker', 'podman', 'container', 'selinux', 'ci', 'cd', 'pipeline', 'bundle', 'esbuild', 'webpack', 'npm', 'bun', 'package', 'vendor', 'electron',
    '编译', '构建', '打包', '镜像', '容器', '挂载', '标签', '依赖', '安装包', '流水线', '签名',
  ],
  test_qa_bug: [
    'test', 'unit', 'integration', 'e2e', 'regression', 'assert', 'mock', 'fixture', 'qa', 'bug', 'defect', 'issue', 'crash', 'panic', 'oops', 'assert', 'repro', 'verify', 'verification',
    '测试', '单测', '联调', '回归', '验收', '用例', '缺陷', '故障', '崩溃', '复现', '排障', '定位', '根因', '验证',
  ],
  filesystem_path_git: [
    'file', 'dir', 'directory', 'folder', 'path', 'symlink', 'realpath', 'trash', 'delete', 'remove', 'rm', 'fs', 'watch', 'git', 'branch', 'merge', 'rebase', 'diff', 'patch', 'commit',
    '文件', '目录', '路径', '软链', '回收站', '删除', '监听', '分支', '合并', '差异', '补丁', '提交', '版本',
  ],
  ui_editor_markdown: [
    'ui', 'gui', 'frontend', 'css', 'html', 'dom', 'render', 'theme', 'dark', 'light', 'sidebar', 'modal', 'toast', 'editor', 'wysiwyg', 'markdown', 'table', 'prosemirror', 'codemirror', 'mermaid', 'katex',
    '界面', '前端', '样式', '主题', '侧栏', '弹窗', '编辑器', '所见即所得', '渲染', '表格', '公式', '大纲', '搜索',
  ],
  agent_mcp_memory: [
    'agent', 'mcp', 'tool', 'hook', 'plugin', 'skill', 'rule', 'checkpoint', 'brief', 'memory', 'role', 'handoff', 'audit', 'supersede', 'superseded', 'duplicate', 'stale',
    '智能体', '插件', '钩子', '工具', '记忆', '工作现场', '简报', '角色', '交接', '体检', '去重', '淘汰', '取代', '陈旧', '置顶',
  ],
  kernel_driver_linux: [
    'kernel', 'linux', 'driver', 'module', 'ko', 'dtb', 'dts', 'devicetree', 'gpio', 'i2c', 'spi', 'irq', 'pinctrl', 'clk', 'clock', 'dmesg', 'tainted', 'fedora', 'android', 'arm64', 'aarch64',
    '内核', '驱动', '模块', '设备树', '中断', '时钟', '引脚', '日志', '污染', '安卓', '平板', '固件',
  ],
};

function buildClusterLookup(customPath) {
  let cacheTag = 'builtin';
  let stat = null;
  if (customPath) {
    try {
      stat = fs.statSync(customPath);
      cacheTag = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      stat = null;
    }
  }
  const cacheKey = customPath || '__builtin__';
  const cached = clusterCache.get(cacheKey);
  if (cached && cached.cacheTag === cacheTag) {
    return cached.value;
  }

  const clusters = new Map();
  for (const [id, terms] of Object.entries(BUILTIN_CONCEPT_CLUSTERS)) {
    clusters.set(id, new Set(terms.map((t) => String(t).toLowerCase())));
  }

  let customHash = 'builtin';
  if (customPath && stat) {
    try {
      const raw = fs.readFileSync(customPath, 'utf8');
      customHash = semanticContentHash(raw);
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach((group, idx) => {
          if (!Array.isArray(group) || group.length < 2) return;
          clusters.set(
            `custom_${idx}`,
            new Set(group.map((t) => String(t).trim().toLowerCase()).filter(Boolean))
          );
        });
      } else if (parsed && typeof parsed === 'object') {
        for (const [key, group] of Object.entries(parsed)) {
          if (!Array.isArray(group) || group.length < 2) continue;
          const existing = clusters.get(key) || new Set();
          for (const t of group) {
            const norm = String(t).trim().toLowerCase();
            if (norm) existing.add(norm);
          }
          clusters.set(key, existing);
        }
      }
    } catch (error) {
      logger.warn('memory-semantic', '解析自定义 synonyms.json 失败，已忽略', {
        customPath,
        error,
      });
    }
  }

  // Inverted map: term -> [clusterId]
  const termToClusters = new Map();
  for (const [clusterId, termSet] of clusters) {
    for (const term of termSet) {
      if (!termToClusters.has(term)) termToClusters.set(term, []);
      termToClusters.get(term).push(clusterId);
    }
  }

  const value = { clusters, termToClusters, customHash };
  if (clusterCache.size >= MAX_CLUSTER_CACHE_SIZE && !clusterCache.has(cacheKey)) {
    const oldestKey = clusterCache.keys().next().value;
    if (oldestKey !== undefined) clusterCache.delete(oldestKey);
  }
  clusterCache.set(cacheKey, { cacheTag, value });
  return value;
}

function extractSemanticTerms(text) {
  const lower = String(text ?? '').trim().toLowerCase();
  if (!lower) return [];
  const terms = [];

  // ASCII identifiers & sub-parts
  const ascii = lower.match(/[a-z0-9][a-z0-9._/-]*/g) || [];
  for (const word of ascii) {
    if (word.length >= 2) terms.push(word);
    const parts = word.split(/[._/-]+/).filter((p) => p.length >= 2);
    if (parts.length > 1) terms.push(...parts);
  }

  // CJK segments + 2-grams + 3-grams
  const cjk = lower.match(/[\u4e00-\u9fff]+/g) || [];
  for (const seg of cjk) {
    terms.push(seg);
    if (seg.length >= 3) {
      for (let i = 0; i < seg.length - 1; i += 1) {
        terms.push(seg.slice(i, i + 2));
      }
    }
    if (seg.length >= 4) {
      for (let i = 0; i < seg.length - 2; i += 1) {
        terms.push(seg.slice(i, i + 3));
      }
    }
  }

  return terms;
}

/**
 * 构建语料级标签共现图：若多条记忆同时带有标签 A 和 B，则它们在语义空间中建立软桥接。
 */
function buildTagCooccurrenceMap(entries) {
  const co = new Map();
  for (const entry of entries || []) {
    const tags = Array.from(
      new Set(
        (entry.tags || [])
          .map((t) => String(t).trim().toLowerCase())
          .filter((t) => t.length >= 2)
      )
    );
    for (let i = 0; i < tags.length; i += 1) {
      for (let j = 0; j < tags.length; j += 1) {
        if (i === j) continue;
        if (!co.has(tags[i])) co.set(tags[i], new Map());
        const row = co.get(tags[i]);
        row.set(tags[j], (row.get(tags[j]) || 0) + 1);
      }
    }
  }
  return co;
}

function normalizeSparseVector(vec) {
  let sumSq = 0;
  for (const val of Object.values(vec)) {
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 0) return {};
  const out = {};
  for (const [k, val] of Object.entries(vec)) {
    out[k] = Number((val / norm).toFixed(5));
  }
  return out;
}

/**
 * 构建一条文本（记忆条目或查询语句）的双子空间归一化语义向量：
 * - `concepts`: 工程概念簇子空间（独立 L2 归一化，避免长正文稀释核心概念信号）
 * - `terms`: 词项 + 标签共现子空间（独立 L2 归一化）
 */
function buildLocalSemanticVector(text, lookup, tagCooccurrence, fieldBoosts = {}) {
  const termVec = Object.create(null);
  const conceptVec = Object.create(null);
  const addTerm = (key, weight) => {
    termVec[key] = (termVec[key] || 0) + weight;
  };
  const addConcept = (key, weight) => {
    conceptVec[key] = (conceptVec[key] || 0) + weight;
  };

  const lowerFull = String(text ?? '').toLowerCase();
  const terms = extractSemanticTerms(lowerFull);
  const uniqueTerms = new Set(terms);

  // 1. 词项频率（亚线性 TF）
  const tf = new Map();
  for (const term of terms) {
    tf.set(term, (tf.get(term) || 0) + 1);
  }
  for (const [term, count] of tf) {
    const w = (1 + Math.log(count)) * (fieldBoosts.term || 1.0);
    addTerm(`t:${term}`, w);
  }

  // 2. 概念簇映射（分词命中 + 完整短语子串命中）
  const hitClusters = new Map();
  for (const term of uniqueTerms) {
    const cids = lookup.termToClusters.get(term);
    if (!cids) continue;
    for (const cid of cids) {
      hitClusters.set(cid, (hitClusters.get(cid) || 0) + 1);
    }
  }
  for (const [term, cids] of lookup.termToClusters) {
    const isCjkOrPhrase = /[\u4e00-\u9fff]/.test(term) || (term.length >= 4 && /[\s/_-]/.test(term));
    if (isCjkOrPhrase && lowerFull.includes(term) && !uniqueTerms.has(term)) {
      for (const cid of cids) {
        hitClusters.set(cid, (hitClusters.get(cid) || 0) + 1);
      }
    }
  }
  for (const [cid, hits] of hitClusters) {
    const customBoost = cid.startsWith('custom_') ? 1.5 : 1.0;
    addConcept(cid, (1 + Math.log2(hits + 1)) * customBoost * (fieldBoosts.concept || 1.0));
  }

  // 3. 语料标签共现扩展
  if (tagCooccurrence && tagCooccurrence.size > 0) {
    for (const term of uniqueTerms) {
      const neighbors = tagCooccurrence.get(term);
      if (!neighbors) continue;
      for (const [neighbor, freq] of neighbors) {
        addTerm(`t:${neighbor}`, Math.min(0.35 + freq * 0.12, 0.7));
        const nClusters = lookup.termToClusters.get(neighbor);
        if (nClusters) {
          for (const cid of nClusters) {
            addConcept(cid, 0.4);
          }
        }
      }
    }
  }

  return {
    concepts: normalizeSparseVector(conceptVec),
    terms: normalizeSparseVector(termVec),
  };
}

function cosineSimilaritySparse(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  // 双子空间结构 { concepts, terms }
  if (
    vecA.concepts &&
    vecA.terms &&
    vecB.concepts &&
    vecB.terms
  ) {
    const cSim = dotSparse(vecA.concepts, vecB.concepts);
    const tSim = dotSparse(vecA.terms, vecB.terms);
    if (cSim > 0 && tSim > 0) return cSim * 0.65 + tSim * 0.35;
    if (cSim > 0) return cSim * 0.65;
    return tSim * 0.55;
  }
  return dotSparse(vecA, vecB);
}

function dotSparse(vecA, vecB) {
  const keysA = Object.keys(vecA);
  const keysB = Object.keys(vecB);
  const [smaller, larger] =
    keysA.length <= keysB.length ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [k, v] of Object.entries(smaller)) {
    if (!Object.hasOwn(larger, k)) continue;
    const other = larger[k];
    if (typeof other === 'number') dot += v * other;
  }
  return dot;
}

function cosineSimilarityDense(arrA, arrB) {
  if (!Array.isArray(arrA) || !Array.isArray(arrB) || arrA.length !== arrB.length || arrA.length === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < arrA.length; i += 1) {
    const a = Number(arrA[i]);
    const b = Number(arrB[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return Number.isFinite(denom) && denom > 0 && Number.isFinite(dot) ? dot / denom : 0;
}

function entrySemanticText(entry) {
  return [
    entry.title,
    entry.title,
    entry.tags ? entry.tags.join(' ') : '',
    entry.scope || '',
    entry.type || '',
    entry.content || '',
  ]
    .filter(Boolean)
    .join('\n');
}

function semanticContentHash(text) {
  return crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 12);
}

function getEnvEmbeddingConfig() {
  const url = String(process.env.SUNSET_EMBEDDING_URL ?? '').trim();
  const model = String(process.env.SUNSET_EMBEDDING_MODEL ?? '').trim() || 'bge-m3';
  const apiKey = String(process.env.SUNSET_EMBEDDING_API_KEY ?? '').trim();
  if (!url) {
    return {
      enabled: false,
      provider: 'local-hybrid',
      url: '',
      endpoint: 'http://127.0.0.1:11434/v1/embeddings',
      model,
      apiKey: '',
      timeoutMs: 4000,
      source: 'default',
    };
  }
  return {
    enabled: true,
    provider: `embedding:${model}`,
    url,
    endpoint: url,
    model,
    apiKey,
    timeoutMs: 4000,
    source: 'env',
  };
}

async function resolveEmbeddingConfig(rootDir, database) {
  if (database && rootDir && typeof database.getEmbeddingSettings === 'function') {
    const saved = await database.getEmbeddingSettings(rootDir);
    if (saved) {
      const enabled = saved.enabled === true && Boolean(saved.endpoint);
      const model = saved.model || 'bge-m3';
      return {
        enabled,
        provider: enabled ? `embedding:${model}` : 'local-hybrid',
        url: enabled ? saved.endpoint : '',
        endpoint: saved.endpoint,
        model,
        apiKey: saved.apiKey || '',
        timeoutMs: saved.timeoutMs || 4000,
        source: 'database',
      };
    }
  }
  return getEnvEmbeddingConfig();
}

function stripBrackets(hostname) {
  const lower = String(hostname ?? '').trim().toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

function parseIpv4ToUint32(ip) {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isBlockedIpv4Uint32(ipNum) {
  const firstOctet = (ipNum >>> 24) & 0xff;
  const firstTwo = (ipNum >>> 16) & 0xffff;
  // 0.0.0.0/8 (this network / unspecified)
  if (firstOctet === 0) return true;
  // 169.254.0.0/16 (link-local / cloud IMDS)
  if (firstTwo === 0xa9fe) return true;
  // 100.100.100.200 (Alibaba Cloud IMDS)
  if (ipNum === 0x646464c8) return true;
  // 192.0.0.192 (Oracle Cloud IMDS)
  if (ipNum === 0xc00000c0) return true;
  // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast (255.255.255.255)
  if (firstOctet >= 224) return true;
  return false;
}

function parseIpv6ToBigInt(rawIp) {
  const ip = String(rawIp || '').split('%')[0].trim().toLowerCase();
  if (!ip || net.isIPv6(ip) === false) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const expandHalf = (half) => {
    if (!half) return [];
    const tokens = half.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4ToUint32(tok);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = expandHalf(halves[0]);
  const right = halves.length === 2 ? expandHalf(halves[1]) : [];
  if (left === null || right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  const full = [...left, ...new Array(missing).fill(0), ...right];
  if (full.length !== 8) return null;

  let value = 0n;
  for (const group of full) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function isBlockedEmbeddingHost(rawHost) {
  const host = stripBrackets(rawHost).split('%')[0];
  if (!host) return true;

  const v4 = parseIpv4ToUint32(host);
  if (v4 !== null) {
    return isBlockedIpv4Uint32(v4);
  }

  const v6 = parseIpv6ToBigInt(host);
  if (v6 !== null) {
    // ::/128 unspecified
    if (v6 === 0n) return true;
    // fe80::/10 link-local
    if ((v6 >> 118n) === 0x3fan) return true;
    // ff00::/8 multicast
    if ((v6 >> 120n) === 0xffn) return true;
    // 2002::/16 6to4 & 2001:0000::/32 Teredo (embedded IPv4 tunneling)
    if ((v6 >> 112n) === 0x2002n) return true;
    if ((v6 >> 96n) === 0x20010000n) return true;
    // AWS IPv6 IMDS fd00:ec2::254
    if (v6 === 0xfd000ec2000000000000000000000254n) return true;
    // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
    if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) return true;
    if ((v6 >> 80n) === 0x0064ff9b0001n) return true;
    // IPv4-mapped ::ffff:0:0/96
    if ((v6 >> 32n) === 0xffffn) {
      return isBlockedIpv4Uint32(Number(v6 & 0xffffffffn));
    }
    // IPv4-translated ::ffff:0:0:0/96 (groups: 0:0:0:0:ffff:0:xxxx:xxxx -> >>32 == 0xffff0000n)
    if ((v6 >> 32n) === 0xffff0000n) {
      return isBlockedIpv4Uint32(Number(v6 & 0xffffffffn));
    }
    // IPv4-compatible ::/96 (excluding ::1 loopback)
    if ((v6 >> 32n) === 0n && v6 !== 1n) {
      return isBlockedIpv4Uint32(Number(v6 & 0xffffffffn));
    }
    return false;
  }

  return false;
}

function validateEmbeddingEndpoint(endpoint) {
  let parsed;
  try {
    parsed = new URL(String(endpoint ?? '').trim());
  } catch {
    throw new Error('接口地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('接口地址需以 http:// 或 https:// 开头');
  }
  if (parsed.username || parsed.password) {
    throw new Error('接口地址不允许包含内嵌认证信息，请改用 API Key 字段');
  }
  const host = stripBrackets(parsed.hostname);
  if (isBlockedEmbeddingHost(host)) {
    throw new Error('禁止访问该接口主机地址');
  }
  return parsed.toString();
}

function createSafeEmbeddingLookup() {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : (options || {});
    const cleanHost = stripBrackets(hostname);
    if (isBlockedEmbeddingHost(cleanHost)) {
      cb(new Error('禁止访问该接口主机地址'));
      return;
    }
    if (net.isIP(cleanHost)) {
      const family = net.isIPv6(cleanHost) ? 6 : 4;
      if (opts.all) {
        cb(null, [{ address: cleanHost, family }]);
      } else {
        cb(null, cleanHost, family);
      }
      return;
    }
    dns.lookup(cleanHost, { all: true, verbatim: opts.verbatim !== false }, (err, records) => {
      if (err) {
        cb(err);
        return;
      }
      if (!Array.isArray(records) || records.length === 0) {
        cb(new Error('接口域名解析失败'));
        return;
      }
      for (const rec of records) {
        if (isBlockedEmbeddingHost(rec.address)) {
          cb(new Error('接口域名解析到了受限地址'));
          return;
        }
      }
      if (opts.all) {
        cb(null, records);
      } else {
        const preferred =
          opts.family === 4 || opts.family === 6
            ? records.find((r) => r.family === opts.family) || records[0]
            : records[0];
        cb(null, preferred.address, preferred.family);
      }
    });
  };
}

function postJsonWithSafeLookup(endpoint, payload, { headers, timeoutMs, signal, maxBytes = MAX_EMBEDDING_RESPONSE_BYTES }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(endpoint);
    const transport = parsed.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    let timer = null;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(data);
    };

    const reqHost = stripBrackets(parsed.hostname);
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: reqHost,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(bodyBuf.length),
        },
        lookup: createSafeEmbeddingLookup(),
        ...(parsed.protocol === 'https:' && !net.isIP(reqHost) ? { servername: reqHost } : {}),
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          req.destroy();
          finish(new Error(`HTTP ${statusCode}（禁止重定向）`));
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          req.destroy();
          finish(new Error(`HTTP ${statusCode}`));
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.resume();
          req.destroy();
          finish(new Error('Embedding 响应体超过大小限制'));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            finish(new Error('Embedding 响应体超过大小限制'));
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          try {
            const parsedJson = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(null, parsedJson);
          } catch (error) {
            finish(error);
          }
        });
        res.on('close', () => {
          if (!res.complete) {
            finish(new Error('Embedding 响应连接中断'));
          }
        });
        res.on('aborted', () => finish(new Error('Embedding 响应连接中断')));
        res.on('error', (error) => finish(error));
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Embedding 请求已取消'));
      finish(new Error('Embedding 请求已取消'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      req.destroy(new Error('Embedding 请求超时'));
      finish(new Error('Embedding 请求超时'));
    }, Math.max(500, Number(timeoutMs) || 4000));
    timer.unref?.();

    req.on('error', (error) => finish(error));
    req.end(bodyBuf);
  });
}

function isNumericEmbedding(vec) {
  return (
    Array.isArray(vec) &&
    vec.length > 0 &&
    vec.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

async function fetchDenseEmbeddings(texts, config, options = {}) {
  const rawEndpoint = config?.url || config?.endpoint;
  if (!rawEndpoint || !Array.isArray(texts) || texts.length === 0) return null;
  const endpoint = validateEmbeddingEndpoint(rawEndpoint);
  const headers = { 'Content-Type': 'application/json' };
  if (config.apiKey) {
    const rawKey = String(config.apiKey);
    if (/[\r\n]/.test(rawKey)) {
      throw new Error('API Key 不能包含换行符');
    }
    headers.Authorization = `Bearer ${rawKey}`;
  }

  const timeoutMs = Math.max(
    500,
    Number(options.timeoutMs ?? config.timeoutMs) || 4000
  );
  const json = await postJsonWithSafeLookup(
    endpoint,
    {
      model: config.model || 'bge-m3',
      input: texts,
    },
    {
      headers,
      timeoutMs,
      signal: options.signal,
    }
  );
  if (!Array.isArray(json?.data) || json.data.length !== texts.length) {
    throw new Error('接口返回格式无效：缺少 data[].embedding');
  }
  const items = json.data.every((item) => typeof item?.index === 'number')
    ? (() => {
        const sorted = [...json.data].sort((a, b) => a.index - b.index);
        for (let i = 0; i < sorted.length; i += 1) {
          if (sorted[i].index !== i) {
            throw new Error('接口返回格式无效：data[].index 索引不连续');
          }
        }
        return sorted;
      })()
    : json.data;
  const vectors = items.map((item) => item?.embedding);
  if (!vectors.every(isNumericEmbedding)) {
    throw new Error('接口返回格式无效：embedding 必须为非空数值数组');
  }
  return vectors;
}

async function testEmbeddingConnection(settings = {}) {
  const endpoint = String(settings.endpoint ?? '').trim();
  const model = String(settings.model ?? '').trim();
  if (!endpoint) throw new Error('请填写 Embedding 接口地址');
  if (!model) throw new Error('请填写模型名称');
  validateEmbeddingEndpoint(endpoint);

  const startedAt = Date.now();
  const vectors = await fetchDenseEmbeddings(['Sunset embedding health check'], {
    endpoint,
    model,
    apiKey: String(settings.apiKey ?? ''),
    timeoutMs: Math.max(500, Math.min(Number(settings.timeoutMs) || 4000, 30000)),
  });
  const first = vectors?.[0];
  if (!Array.isArray(first) || first.length === 0) {
    throw new Error('接口未返回有效向量数组');
  }
  return {
    ok: true,
    model,
    endpoint,
    dims: first.length,
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * 计算查询语句与全部候选记忆的语义相似度 Map<entryId, similarity(0..1)>。
 * 自动读写 SQLite `memory_vectors` 缓存；若配置了外部本地 Embedding API 则优先融合，离线/超时自动降级回 local-hybrid。
 */
function tagCooccurrenceFingerprint(tagCo) {
  if (!tagCo || tagCo.size === 0) return 'notagco';
  const rows = [];
  for (const tag of Array.from(tagCo.keys()).sort()) {
    const neighbors = tagCo.get(tag);
    const pairs = Array.from(neighbors.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}:${v}`)
      .join(',');
    rows.push(`${tag}=${pairs}`);
  }
  return semanticContentHash(rows.join('|'));
}

async function loadProviderVectors(rootDir, database, provider) {
  if (!database || !rootDir) return new Map();
  ensureCloseHook(database);
  const rKey = cacheRootKey(rootDir);
  let byProvider = vectorMemoryCache.get(rKey);
  if (byProvider?.has(provider)) {
    return byProvider.get(provider);
  }
  const loadKey = `${rKey}::${provider}`;
  let inflight = vectorLoadingPromises.get(loadKey);
  if (!inflight) {
    const startGlobalGen = globalCacheGeneration;
    const startRootGen = vectorCacheGenerations.get(rKey) || 0;
    inflight = Promise.resolve()
      .then(() => database.getMemoryVectors(rootDir, provider))
      .then((loaded) => {
        if (
          globalCacheGeneration === startGlobalGen &&
          (vectorCacheGenerations.get(rKey) || 0) === startRootGen
        ) {
          let mapByProvider = vectorMemoryCache.get(rKey);
          if (!mapByProvider) {
            mapByProvider = new Map();
            vectorMemoryCache.set(rKey, mapByProvider);
            if (vectorMemoryCache.size > 8) {
              const oldestKey = vectorMemoryCache.keys().next().value;
              if (oldestKey !== undefined && oldestKey !== rKey) {
                vectorMemoryCache.delete(oldestKey);
              }
            }
          }
          mapByProvider.set(provider, loaded);
        }
        return loaded;
      })
      .finally(() => {
        if (vectorLoadingPromises.get(loadKey) === inflight) {
          vectorLoadingPromises.delete(loadKey);
        }
      });
    vectorLoadingPromises.set(loadKey, inflight);
  }
  return inflight;
}

async function persistProviderVectors(
  rootDir,
  database,
  provider,
  upserts,
  validIds,
  deleteIds = null,
  expectedGen = null,
  isActive = null
) {
  if (!database || !rootDir) return;
  if (isActive && !isActive()) return;
  ensureCloseHook(database);
  const rKey = cacheRootKey(rootDir);
  if (expectedGen) {
    const currentLocalGen = vectorCacheGenerations.get(rKey) || 0;
    if (
      globalCacheGeneration !== expectedGen.globalGen ||
      currentLocalGen !== expectedGen.localGen
    ) {
      return;
    }
  }
  const byProvider = vectorMemoryCache.get(rKey);
  const cached = byProvider?.get(provider);
  let hasStale = false;
  if (cached) {
    for (const item of upserts || []) {
      cached.set(String(item.entryId), {
        contentHash: item.contentHash,
        dims: item.dims,
        vector: item.vector,
      });
    }
    if (Array.isArray(validIds)) {
      const validSet = new Set(validIds.map((id) => String(id)));
      for (const id of cached.keys()) {
        if (!validSet.has(id)) {
          cached.delete(id);
          hasStale = true;
        }
      }
    }
    if (Array.isArray(deleteIds)) {
      for (const id of deleteIds) {
        if (cached.delete(String(id))) hasStale = true;
      }
    }
  } else if (Array.isArray(validIds)) {
    hasStale = true;
  }
  const hasUpserts = Array.isArray(upserts) && upserts.length > 0;
  const hasDeletes = Array.isArray(deleteIds) && deleteIds.length > 0;
  if (!hasUpserts && !hasDeletes && !hasStale) return;

  await enqueueWrite(rootDir, async () => {
    if (isActive && !isActive()) return;
    if (expectedGen) {
      const currentLocalGen = vectorCacheGenerations.get(rKey) || 0;
      if (
        globalCacheGeneration !== expectedGen.globalGen ||
        currentLocalGen !== expectedGen.localGen
      ) {
        return;
      }
    }
    if (hasUpserts) {
      await database.upsertMemoryVectors(rootDir, provider, upserts);
    }
    if (Array.isArray(validIds) && hasStale) {
      await database.pruneMemoryVectors(rootDir, provider, validIds);
    }
    if (hasDeletes && typeof database.deleteMemoryVectors === 'function') {
      await database.deleteMemoryVectors(rootDir, provider, deleteIds);
    }
  }).catch((error) => {
    logger.warn('memory-semantic', '持久化语义向量缓存失败', { provider, error });
  });
}

async function computeSemanticSimilarities({
  rootDir,
  database,
  entries,
  query,
  scope = '',
  signal,
  isActive = null,
}) {
  const queryText = [query, scope].filter(Boolean).join(' ').trim();
  if (!queryText || !Array.isArray(entries) || entries.length === 0) {
    return { provider: 'local-hybrid', scores: new Map() };
  }

  ensureCloseHook(database);
  const rKeyMain = rootDir ? cacheRootKey(rootDir) : '';
  const initialGen = {
    globalGen: globalCacheGeneration,
    localGen: rKeyMain ? vectorCacheGenerations.get(rKeyMain) || 0 : 0,
  };
  const isStillActive = () =>
    globalCacheGeneration === initialGen.globalGen &&
    (rKeyMain ? (vectorCacheGenerations.get(rKeyMain) || 0) === initialGen.localGen : true) &&
    (!isActive || isActive());

  if (!isStillActive()) {
    return { provider: 'local-hybrid', scores: new Map() };
  }

  const customPath = rootDir ? path.join(rootDir, '.sunset', 'synonyms.json') : '';
  const lookup = buildClusterLookup(customPath);
  const tagCo = buildTagCooccurrenceMap(entries);
  const tagCoHash = tagCooccurrenceFingerprint(tagCo);
  const config = await resolveEmbeddingConfig(rootDir, database);
  if (!isStillActive()) {
    return { provider: 'local-hybrid', scores: new Map() };
  }
  const customHash = lookup.customHash || 'builtin';

  // 1. 始终可用的 local-hybrid 向量层（同步计算 + SQLite/内存缓存）
  const localProvider = 'local-hybrid';
  const cachedLocal = await loadProviderVectors(rootDir, database, localProvider);
  const toUpsertLocal = [];
  const localVectors = new Map();
  const validEntryIds = entries.map((e) => e.id);

  for (const entry of entries) {
    const text = entrySemanticText(entry);
    const hash = semanticContentHash(`${customHash}:${tagCoHash}:${text}`);
    const cached = cachedLocal.get(entry.id);
    if (
      cached &&
      cached.contentHash === hash &&
      cached.vector &&
      cached.vector.concepts &&
      cached.vector.terms
    ) {
      localVectors.set(entry.id, cached.vector);
    } else {
      const vec = buildLocalSemanticVector(text, lookup, tagCo);
      localVectors.set(entry.id, vec);
      toUpsertLocal.push({
        entryId: entry.id,
        contentHash: hash,
        dims: Object.keys(vec.concepts).length + Object.keys(vec.terms).length,
        vector: vec,
      });
    }
  }

  if (isStillActive()) {
    await persistProviderVectors(
      rootDir,
      database,
      localProvider,
      toUpsertLocal,
      validEntryIds,
      null,
      initialGen,
      isActive
    );
  }

  const queryVec = buildLocalSemanticVector(queryText, lookup, tagCo);
  const localScores = new Map();
  for (const entry of entries) {
    const sim = cosineSimilaritySparse(queryVec, localVectors.get(entry.id));
    if (sim > 0) localScores.set(entry.id, Number(sim.toFixed(4)));
  }

  // 2. 若配置了外部 Embedding 端点（如本地 Ollama / OpenAI-compatible），叠加稠密向量相似度
  if (config.url && isStillActive()) {
    try {
      const cachedDense = await loadProviderVectors(rootDir, database, config.provider);
      if (!isStillActive()) {
        return { provider: 'local-hybrid', scores: localScores };
      }
      const validIdSet = new Set(validEntryIds.map((id) => String(id)));
      const staleDenseIds = Array.from(cachedDense.keys()).filter(
        (id) => !validIdSet.has(String(id))
      );
      const missingEntries = [];
      const cachedCandidates = [];
      const denseVectors = new Map();

      for (const entry of entries) {
        const text = entrySemanticText(entry);
        const hash = semanticContentHash(`${config.url}:${text}`);
        const cached = cachedDense.get(entry.id);
        if (cached && cached.contentHash === hash && isNumericEmbedding(cached.vector)) {
          denseVectors.set(entry.id, cached.vector);
          cachedCandidates.push({ entry, text, hash, dims: cached.vector.length });
        } else {
          missingEntries.push({ entry, text, hash });
        }
      }

      const perReqTimeout = Math.max(500, Number(config.timeoutMs) || 4000);
      const totalBudgetMs = Math.min(20000, Math.max(8000, perReqTimeout * 3));
      const deadline = Date.now() + totalBudgetMs;
      const remainingTimeout = () => Math.max(500, Math.min(perReqTimeout, deadline - Date.now()));

      let queryDense = null;
      if (missingEntries.length <= 31) {
        const batchInputs = [queryText, ...missingEntries.map((item) => item.text)];
        const embeddings = await fetchDenseEmbeddings(batchInputs, config, {
          timeoutMs: remainingTimeout(),
          signal,
        });
        if (embeddings && embeddings.length === batchInputs.length) {
          queryDense = embeddings[0];
          const toUpsertDense = [];
          for (let i = 0; i < missingEntries.length; i += 1) {
            const item = missingEntries[i];
            const vec = embeddings[i + 1];
            denseVectors.set(item.entry.id, vec);
            toUpsertDense.push({
              entryId: item.entry.id,
              contentHash: item.hash,
              dims: Array.isArray(vec) ? vec.length : 0,
              vector: vec,
            });
          }
          if (isStillActive()) {
            await persistProviderVectors(rootDir, database, config.provider, toUpsertDense, null, null, initialGen, isActive);
          }
        }
      } else {
        const queryEmbeddings = await fetchDenseEmbeddings([queryText], config, {
          timeoutMs: remainingTimeout(),
          signal,
        });
        queryDense = queryEmbeddings?.[0] || null;
        const CHUNK_SIZE = 32;
        const maxToEmbed = Math.min(missingEntries.length, CHUNK_SIZE * MAX_EMBEDDING_BATCHES);
        for (let start = 0; start < maxToEmbed; start += CHUNK_SIZE) {
          if (Date.now() >= deadline || !isStillActive() || signal?.aborted) break;
          const chunk = missingEntries.slice(start, Math.min(start + CHUNK_SIZE, maxToEmbed));
          const chunkVectors = await fetchDenseEmbeddings(
            chunk.map((item) => item.text),
            config,
            { timeoutMs: remainingTimeout(), signal }
          );
          if (!chunkVectors || chunkVectors.length !== chunk.length) {
            throw new Error('分批向量化返回长度不匹配');
          }
          const toUpsertChunk = [];
          for (let i = 0; i < chunk.length; i += 1) {
            const item = chunk[i];
            const vec = chunkVectors[i];
            denseVectors.set(item.entry.id, vec);
            toUpsertChunk.push({
              entryId: item.entry.id,
              contentHash: item.hash,
              dims: Array.isArray(vec) ? vec.length : 0,
              vector: vec,
            });
          }
          if (isStillActive()) {
            await persistProviderVectors(rootDir, database, config.provider, toUpsertChunk, null, null, initialGen, isActive);
          }
        }
      }

      // 模型升级导致维度变化时，丢弃不匹配维度的旧缓存并补算（受预算约束）
      if (queryDense && isStillActive()) {
        const dimMismatched = cachedCandidates.filter((c) => c.dims !== queryDense.length);
        if (dimMismatched.length > 0 && Date.now() < deadline) {
          const toRefresh = dimMismatched.slice(0, 32);
          try {
            const refreshed = await fetchDenseEmbeddings(
              toRefresh.map((item) => item.text),
              config,
              { timeoutMs: remainingTimeout(), signal }
            );
            if (refreshed && refreshed.length === toRefresh.length) {
              const toUpsertRefreshed = [];
              for (let i = 0; i < toRefresh.length; i += 1) {
                const item = toRefresh[i];
                const vec = refreshed[i];
                denseVectors.set(item.entry.id, vec);
                toUpsertRefreshed.push({
                  entryId: item.entry.id,
                  contentHash: item.hash,
                  dims: vec.length,
                  vector: vec,
                });
              }
              if (isStillActive()) {
                await persistProviderVectors(rootDir, database, config.provider, toUpsertRefreshed, null, null, initialGen, isActive);
              }
            }
          } catch {
            // 维度刷新失败时忽略，旧维度项相似度回退为 0
          }
        }
      }

      if (staleDenseIds.length > 0 && isStillActive()) {
        await persistProviderVectors(
          rootDir,
          database,
          config.provider,
          [],
          null,
          staleDenseIds,
          initialGen,
          isActive
        );
      }

      if (queryDense) {
        const blendedScores = new Map();
        for (const entry of entries) {
          const denseVec = denseVectors.get(entry.id);
          const localSim = localScores.get(entry.id) || 0;
          const combined =
            denseVec && denseVec.length === queryDense.length
              ? Math.max(0, cosineSimilarityDense(queryDense, denseVec)) * 0.7 + localSim * 0.3
              : localSim;
          if (combined > 0) blendedScores.set(entry.id, Number(combined.toFixed(4)));
        }
        return { provider: config.provider, scores: blendedScores };
      }
    } catch (error) {
      logger.warn('memory-semantic', '外部 Embedding 调用失败，已降级回 local-hybrid', {
        provider: config.provider,
        error,
      });
    }
  }

  return { provider: localProvider, scores: localScores };
}

/**
 * 倒数排名融合（RRF）：把词法分与语义相似度稳定融合成综合加分。
 */
function computeRrfBonus(lexicalMap, semanticMap, k = 40, minSim = 0.16) {
  const lexicalRank = new Map();
  Array.from(lexicalMap.entries())
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .forEach(([id], idx) => lexicalRank.set(id, idx + 1));

  const semanticRank = new Map();
  Array.from(semanticMap.entries())
    .filter(([, sim]) => sim >= minSim)
    .sort((a, b) => b[1] - a[1])
    .forEach(([id], idx) => semanticRank.set(id, idx + 1));

  const bonus = new Map();
  const allIds = new Set([...lexicalRank.keys(), ...semanticRank.keys()]);
  for (const id of allIds) {
    const rLex = lexicalRank.get(id);
    const rSem = semanticRank.get(id);
    const rrf =
      (rLex ? 1 / (k + rLex) : 0) +
      (rSem ? 1 / (k + rSem) : 0);
    // 归一化到直观加分区间（0 ~ 50）
    bonus.set(id, Number((rrf * 1000).toFixed(2)));
  }
  return bonus;
}

module.exports = {
  BUILTIN_CONCEPT_CLUSTERS,
  buildClusterLookup,
  buildTagCooccurrenceMap,
  buildLocalSemanticVector,
  cosineSimilaritySparse,
  cosineSimilarityDense,
  computeSemanticSimilarities,
  computeRrfBonus,
  getEnvEmbeddingConfig,
  resolveEmbeddingConfig,
  validateEmbeddingEndpoint,
  testEmbeddingConnection,
};
