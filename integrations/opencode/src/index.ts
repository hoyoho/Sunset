import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  COLD_START_TAG,
  DEFAULT_COLD_START_NOTICE,
  DEFAULT_COMPACTION_DIRECTIVE,
  DEFAULT_POST_COMPACTION_NOTICE,
  DEFAULT_WRITE_PULSE_NOTICE,
  RECOVERY_TAG,
  WRITE_PULSE_TAG,
  countToolsSinceLastMemoryWrite,
  injectColdStartNotice,
  injectCompactionDirective,
  injectPostCompactionContext,
  injectWritePulse,
  isCompactionSummaryMessage,
  isEnrichedRecoveryMessage,
  parseCompactionSummary,
  textOfMessage,
} from "./inject";
import { resolveSunsetEndpoint, type ResolvedSunsetEndpoint } from "./endpoint";
import { redactSecrets, redactValueSecrets } from "./redact";
import {
  createAmbientRecallState,
  extractTurnRecallContext,
  formatRelevantMemoriesWithMeta,
  injectAmbientMemoriesOnLastUser,
  markAmbientEntriesInjected,
  markSessionHitsInjected,
  selectAmbientCandidates,
  selectSessionFallbackHits,
  type AmbientRecallEntry,
  type AmbientRecallState,
  type SessionRecallHit,
} from "./ambient-recall";
import { expandSessionStoreMessages } from "./host-adapter";
import {
  createAutoMemoryState,
  runPassiveMemoryConsolidation,
  runPassiveMemoryExtraction,
  type AutoMemorySessionState,
  type GenerateTextFn,
} from "./auto-memory";
import {
  DEFAULT_MAX_INLINE_MEDIA_BYTES,
  collectTrailingAssistantTurn,
  collectUnarchivedTurns,
  createArchiveState,
  deriveCompactLineFromFullLine,
  downgradeOldInlineMedia,
  extractRestoredTurnsFromFullLines,
  foldOldToolOutputs,
  formatContextBriefNotice,
  hydrateArchiveBaseline,
  markAssetArchived,
  normalizeContextMessages,
  pruneOversizedToolOutputs,
  reconcileArchiveDiskLines,
  sanitizeSessionId,
  splitDualJsonlBatches,
  type ArchiveCollectResult,
  type ArchiveState,
  type ContextBriefLike,
} from "./archive";

interface Options {
  /** 插件总开关，默认 true；设为 false 时完全静默不挂载/不改写任何会话内容。 */
  enabled?: unknown;
  /** 自定义压缩后恢复提示。 */
  directive?: unknown;
  /** 可选默认角色名（如 DEV/ARCH/TEST），留空则由会话提示词决定（自动镜像 checkpoint 默认落 shared）。 */
  role?: unknown;
  /** Sunset MCP 地址；未设置时依次读取工程目录 mcp.servers.sunset/mcp.sunset -> SUNSET_MCP_URL -> 全局配置。 */
  sunsetUrl?: unknown;
  /** 可选 Bearer Token（仅非本机 Sunset 需要）。 */
  authToken?: unknown;
  /** 是否在压缩后自动将结构化摘要异步镜像为 Sunset checkpoint，默认 true。 */
  autoCheckpoint?: unknown;
  /** 是否在全新会话首轮注入冷启动提示，默认 true。 */
  coldStart?: unknown;
  /** 是否持续归档会话原文到 Sunset 13_会话历史，默认 true。 */
  archiveSession?: unknown;
  /** 是否在冷启动/压缩恢复时自动预取并注入 Sunset get_context_brief，默认 true。 */
  autoBrief?: unknown;
  /** 是否在每轮请求前基于当前用户问题与近期操作文件做轻量伴随记忆召回（仅追加到最后一条 user 消息，不破坏 Prompt Cache），默认 true。 */
  ambientRecall?: unknown;
  /** 记忆库命中不足时是否自动回退检索 13_会话历史 跨会话线索，默认 true。 */
  ambientSessionFallback?: unknown;
  /** 是否在会话空闲时通过 OpenCode 内置 ctx.generate.text 后台被动提炼长期记忆，默认 false（与 agy 一致；设 true 或 SUNSET_AUTO_MEMORY=1 开启）。 */
  autoMemory?: unknown;
  /** 是否在脏写计数达到阈值时于会话空闲后台被动执行带护栏的记忆整理，默认 true（设 false 或 SUNSET_AUTO_CONSOLIDATE=0 关闭）。 */
  autoConsolidate?: unknown;
  /** 单请求内联图片体积上限（字节），默认 24 MiB；超限时将已归档的早期图片降级为 read_asset 文本指针；设为 0 关闭。 */
  maxInlineMediaBytes?: unknown;
  /** 工具输出超过多少字符时即时归档并保留前后预览，默认 16000；设为 0 关闭。 */
  outputTruncateChars?: unknown;
  /** 是否按固定区块折叠旧轮次工具输出，默认 true。 */
  foldOldOutputs?: unknown;
  /** 折叠时保留最近多少条消息不折叠，默认 12。 */
  foldKeepRecent?: unknown;
  /** 折叠固定块大小（消息数），默认 20。 */
  foldChunkSize?: unknown;
  /** 连续多少次工具调用未写入 Sunset 时触发一次写入脉冲提醒，默认 15；设为 0 关闭。 */
  pulseInterval?: unknown;
  /** 是否在系统临时目录写出诊断快照 sunset-opencode-plugin-status.json，默认 false（也可设 SUNSET_PLUGIN_DEBUG=1）。 */
  debug?: unknown;
}

const DEBUG_SNAPSHOT_ENABLED =
  String(process.env.SUNSET_PLUGIN_DEBUG ?? "").trim() === "1" ||
  String(process.env.SUNSET_PLUGIN_DEBUG ?? "").trim().toLowerCase() === "true";

const STATUS_DIR_PATH = path.join(
  os.tmpdir(),
  `sunset-opencode-${typeof process.getuid === "function" ? process.getuid() : process.pid}`
);
const STATUS_FILE_PATH = path.join(
  STATUS_DIR_PATH,
  "sunset-opencode-plugin-status.json"
);

function extractTextField(val: unknown): string {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const t = (item as Record<string, unknown>).text;
          if (typeof t === "string") return t;
          const c = (item as Record<string, unknown>).content;
          if (typeof c === "string") return c;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function extractDirFromSystemText(systemText: string): string {
  if (!systemText) return "";
  const patterns = [
    /(?:working\s+directory|workspace(?:\s+root)?|project\s+directory|cwd)\s*[:=]\s*([^\r\n"'<>]+)/i,
    /<(?:working_directory|workspace|cwd)>\s*([^<\r\n]+)\s*<\/(?:working_directory|workspace|cwd)>/i,
  ];
  for (const re of patterns) {
    const m = re.exec(systemText);
    if (!m) continue;
    const candidate = m[1].trim().replace(/[.,;]+$/, "");
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // ignore invalid path checks
    }
  }
  return "";
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object"
    ? (val as Record<string, unknown>)
    : undefined;
}

function resolveProjectDir(
  ctx: unknown,
  firstArg?: unknown,
  secondArg?: unknown
): string {
  const c = asRecord(ctx);
  const a1 = asRecord(firstArg);
  const a2 = asRecord(secondArg);

  const containers = [
    a1,
    a2,
    asRecord(a1?.session),
    asRecord(a2?.session),
    asRecord(a1?.project),
    asRecord(a2?.project),
    c,
    asRecord(c?.project),
  ];

  for (const box of containers) {
    if (!box) continue;
    for (const key of [
      "directory",
      "worktree",
      "cwd",
      "workspace",
      "workspaceDir",
      "workspacePath",
      "path",
    ]) {
      const val = box[key];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
  }

  for (const box of [a1, a2]) {
    const sysText = extractTextField(box?.system);
    const extracted = extractDirFromSystemText(sysText);
    if (extracted) return extracted;
  }

  return process.cwd();
}

function hasSunsetMcpInEvent(firstArg: unknown, secondArg: unknown): boolean {
  for (const raw of [firstArg, secondArg]) {
    const obj = asRecord(raw);
    if (!obj) continue;

    const tools = obj.tools;
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        const t = asRecord(tool);
        const name = String(t?.name ?? t?.id ?? tool ?? "").toLowerCase();
        if (
          name.includes("save_checkpoint") ||
          name.includes("get_context_brief") ||
          name.includes("archive_session") ||
          name.startsWith("sunset_")
        ) {
          return true;
        }
      }
    } else if (tools && typeof tools === "object") {
      for (const key of Object.keys(tools as Record<string, unknown>)) {
        const name = key.toLowerCase();
        if (
          name.includes("save_checkpoint") ||
          name.includes("get_context_brief") ||
          name.includes("archive_session") ||
          name.startsWith("sunset_")
        ) {
          return true;
        }
      }
    }

    const sysText = extractTextField(obj.system);
    if (
      sysText.includes("SUNSET_MEMORY_RECOVERY") ||
      sysText.includes("archive_session") ||
      sysText.includes("get_context_brief")
    ) {
      return true;
    }
  }
  return false;
}

function pickMessagesHolder(firstArg: unknown, secondArg: unknown): Record<string, unknown> | undefined {
  const a1 = asRecord(firstArg);
  const a2 = asRecord(secondArg);
  if (Array.isArray(a1?.messages)) return a1;
  if (Array.isArray(a2?.messages)) return a2;
  return a1 || a2;
}

function sessionKeyOf(firstArg: unknown, secondArg?: unknown): string {
  for (const raw of [firstArg, secondArg]) {
    const record = asRecord(raw);
    if (!record) continue;
    const direct = record.sessionID ?? record.sessionId;
    if (typeof direct === "string" && direct) return direct;
    const session = asRecord(record.session);
    if (session && typeof session.id === "string" && session.id) return session.id;
  }
  return "default";
}

function capSet(set: Set<string>, limit = 200): void {
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function capMap<V>(map: Map<string, V>, limit = 200): void {
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function writeDiagnosticSnapshot(
  snapshot: Record<string, unknown>,
  enabled = DEBUG_SNAPSHOT_ENABLED
): void {
  if (!enabled) return;
  try {
    fs.mkdirSync(STATUS_DIR_PATH, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      STATUS_FILE_PATH,
      `${JSON.stringify({ updatedAt: new Date().toISOString(), ...snapshot }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // telemetry write failure must never disrupt OpenCode
  }
}

function appendArchivePointer(baseNotice: string, archiveRef: string): string {
  if (!archiveRef) return baseNotice;
  return `${baseNotice}\n> 会话归档（JSONL，1行1步）：先查 compact 版 \`${archiveRef}\`（\`search_source\` / \`read_source\`）；命中行含 \`truncated_fields\` 时，用同一行号读取 \`transcript_full\`（\`read_source(..., document="transcript_full", offset=<line>, limit=1)\`）；含 \`attachments[].asset\` 图片指针时用 \`read_asset(..., document="transcript", name="<asset>")\` 回看。`;
}

function buildFallbackPostNotice(options: Options, archiveRef: string): string {
  if (typeof options.directive === "string" && options.directive.trim()) {
    return appendArchivePointer(options.directive.trim(), archiveRef);
  }
  if (typeof options.role === "string" && options.role.trim()) {
    const role = options.role.trim();
    const base = `${RECOVERY_TAG} 会话上下文已完成压缩（工作现场已自动镜像至 Sunset checkpoint）。如果压缩后本会话尚未调用过 Sunset MCP 的 \`get_context_brief\`，请在执行任何代码修改、命令运行或技术判断前，先调用 \`get_context_brief\`（role="${role}"，并传入当前 task、scope）恢复最新的项目红线约束、踩坑记录与 checkpoint；若摘要中的 Decisions / Important Context 含有尚未沉淀的新决策或踩坑，请静默调用 \`save_memory\` 持久化（无需向用户宣告读/写记忆）；若压缩后已处理过，则无需重复调用。`;
    return appendArchivePointer(base, archiveRef);
  }
  return appendArchivePointer(DEFAULT_POST_COMPACTION_NOTICE, archiveRef);
}

function buildFallbackColdStartNotice(options: Options, archiveRef: string): string {
  if (typeof options.role === "string" && options.role.trim()) {
    const role = options.role.trim();
    const base = `${COLD_START_TAG} 新会话开始：若本任务涉及既有项目约定、代码修改或排障，请先调用 Sunset MCP 的 \`get_context_brief\`（role="${role}"）恢复红线约束、踩坑记录与工作现场；完成重要阶段或解决踩坑后，请静默调用 \`save_checkpoint\` / \`save_memory\` 沉淀（无需向用户宣告读/写记忆）。`;
    return appendArchivePointer(base, archiveRef);
  }
  return appendArchivePointer(DEFAULT_COLD_START_NOTICE, archiveRef);
}

export default Plugin.define({
  id: "sunset-memory-compaction",
  async setup(ctx) {
    const abortController = new AbortController();
    const options = (ctx.options ?? {}) as Options;
    const ctxRecord = asRecord(ctx);
    const debugEnabled =
      DEBUG_SNAPSHOT_ENABLED ||
      options.debug === true ||
      String(options.debug ?? "").trim() === "1" ||
      String(options.debug ?? "").trim().toLowerCase() === "true";
    const envEnabled = String(process.env.SUNSET_PLUGIN_ENABLED ?? "")
      .trim()
      .toLowerCase();
    if (
      options.enabled === false ||
      envEnabled === "0" ||
      envEnabled === "false"
    ) {
      writeDiagnosticSnapshot(
        {
          phase: "setup-disabled",
          ctxKeys: ctxRecord ? Object.keys(ctxRecord) : [],
        },
        debugEnabled
      );
      return;
    }

    const defaultRole =
      typeof options.role === "string" && options.role.trim()
        ? options.role.trim()
        : "shared";
    const autoCheckpoint = options.autoCheckpoint !== false;
    const coldStartEnabled = options.coldStart !== false;
    const archiveEnabled = options.archiveSession !== false;
    const autoBriefEnabled = options.autoBrief !== false;
    const ambientRecallEnabled = options.ambientRecall !== false;
    const ambientSessionFallbackEnabled = options.ambientSessionFallback !== false;
    const envAutoMemory = String(process.env.SUNSET_AUTO_MEMORY ?? "").trim().toLowerCase();
    const autoMemoryEnabled =
      envAutoMemory === "0" || envAutoMemory === "false"
        ? false
        : envAutoMemory === "1" || envAutoMemory === "true"
          ? true
          : options.autoMemory === true;
    const envAutoConsolidate = String(process.env.SUNSET_AUTO_CONSOLIDATE ?? "")
      .trim()
      .toLowerCase();
    const autoConsolidateEnabled =
      envAutoConsolidate === "0" || envAutoConsolidate === "false"
        ? false
        : envAutoConsolidate === "1" || envAutoConsolidate === "true"
          ? true
          : options.autoConsolidate !== false;
    const generateApi = asRecord(ctxRecord?.generate);
    const hostGenerateText: GenerateTextFn | null =
      generateApi && typeof generateApi.text === "function"
        ? (params, opts) =>
            (generateApi.text as GenerateTextFn).call(generateApi, params, opts)
        : null;
    const maxInlineMediaBytes =
      typeof options.maxInlineMediaBytes === "number" &&
      Number.isFinite(options.maxInlineMediaBytes) &&
      options.maxInlineMediaBytes >= 0
        ? Math.floor(options.maxInlineMediaBytes)
        : DEFAULT_MAX_INLINE_MEDIA_BYTES;
    const outputTruncateChars =
      typeof options.outputTruncateChars === "number" &&
      Number.isFinite(options.outputTruncateChars) &&
      options.outputTruncateChars >= 0
        ? Math.floor(options.outputTruncateChars)
        : 16000;
    const foldOldOutputsEnabled = options.foldOldOutputs !== false;
    const foldKeepRecent =
      typeof options.foldKeepRecent === "number" &&
      Number.isFinite(options.foldKeepRecent) &&
      options.foldKeepRecent >= 4
        ? Math.floor(options.foldKeepRecent)
        : 12;
    const foldChunkSize =
      typeof options.foldChunkSize === "number" &&
      Number.isFinite(options.foldChunkSize) &&
      options.foldChunkSize >= 4
        ? Math.floor(options.foldChunkSize)
        : 20;
    const pulseInterval =
      typeof options.pulseInterval === "number" &&
      Number.isFinite(options.pulseInterval) &&
      options.pulseInterval >= 0
        ? Math.floor(options.pulseInterval)
        : 15;

    const pendingRecovery = new Set<string>();
    const syncedSummaryHashes = new Set<string>();
    const inFlightSyncs = new Set<string>();
    const pulsedBuckets = new Map<string, number>();
    let lastContextSnapshot: Record<string, unknown> | null = null;
    const archiveStates = new Map<string, ArchiveState>();
    const ambientRecallStates = new Map<string, AmbientRecallState>();
    const autoMemoryStates = new Map<string, AutoMemorySessionState>();
    const autoConsolidateNextAllowedAt = new Map<string, number>();
    const autoConsolidateFailures = new Map<string, number>();
    const autoConsolidateInFlight = new Set<string>();
    const baselineSyncInFlight = new Map<string, Promise<void>>();
    const archiveQueues = new Map<string, Promise<void>>();
    const archiveWriteSeq = new Map<string, number>();
    const sessionCompactionCheckpoints = new Map<
      string,
      Array<{ epoch: number; fingerprint: string; payload: Record<string, unknown> }>
    >();
    const sessionContextSeq = new Map<string, number>();
    const lastSessionContext = new Map<
      string,
      { endpoint: ResolvedSunsetEndpoint; projectDir: string }
    >();
    const endpointHealth = new Map<string, { healthy: boolean; checkedAt: number }>();
    const briefCache = new Map<string, { brief: ContextBriefLike; fetchedAt: number }>();
    const probeInFlight = new Map<string, Promise<boolean>>();

    function isEndpointHealthy(endpointUrl: string): boolean {
      const record = endpointHealth.get(endpointUrl);
      if (!record) return false;
      return record.healthy;
    }

    function markEndpointHealth(endpointUrl: string, healthy: boolean): void {
      endpointHealth.set(endpointUrl, { healthy, checkedAt: Date.now() });
      capMap(endpointHealth, 64);
    }

    let rpcSeq = 0;
    async function callSunsetTool(
      endpoint: ResolvedSunsetEndpoint,
      name: string,
      args: Record<string, unknown>,
      timeoutMs = 2500,
      { affectHealth = true }: { affectHealth?: boolean } = {}
    ): Promise<{ ok: boolean; data: unknown; isToolError?: boolean; errorText?: string }> {
      if (!endpoint.active || !endpoint.url) {
        return { ok: false, data: null };
      }

      const requestId = ++rpcSeq;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (endpoint.authToken) {
        headers.Authorization = `Bearer ${endpoint.authToken}`;
      }

      try {
        const response = await fetch(endpoint.url, {
          method: "POST",
          headers,
          redirect: "error",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/call",
            params: {
              name,
              arguments: args,
            },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => {});
          if (
            affectHealth &&
            (response.status === 401 ||
              response.status === 403 ||
              response.status >= 500)
          ) {
            markEndpointHealth(endpoint.url, false);
          }
          return { ok: false, data: null };
        }
        const contentType = String(response.headers.get("content-type") || "").toLowerCase();
        let json: Record<string, unknown> | null = null;
        if (contentType.includes("text/event-stream")) {
          const sseText = await response.text().catch(() => "");
          const dataLines: string[] = [];
          const flushEvent = () => {
            if (dataLines.length === 0) return;
            const payload = dataLines.join("\n").trim();
            dataLines.length = 0;
            if (!payload || payload === "[DONE]") return;
            try {
              const parsed = JSON.parse(payload) as Record<string, unknown>;
              if (
                parsed &&
                parsed.jsonrpc === "2.0" &&
                (parsed.id === requestId || "result" in parsed || "error" in parsed)
              ) {
                json = parsed;
              }
            } catch {
              // skip non-JSON SSE event payloads
            }
          };
          for (const rawLine of sseText.split(/\r?\n/)) {
            if (rawLine === "") {
              flushEvent();
              continue;
            }
            if (rawLine.startsWith("data:")) {
              dataLines.push(rawLine.slice(5).replace(/^ /, ""));
            }
          }
          flushEvent();
        } else {
          json = (await response.json().catch(() => null)) as Record<
            string,
            unknown
          > | null;
        }
        if (!json || json.jsonrpc !== "2.0" || json.error) {
          return { ok: false, data: null };
        }
        const result = json.result as Record<string, unknown> | undefined;
        if (result?.isError) {
          const errContent = result?.content;
          const errorText =
            Array.isArray(errContent) && errContent[0] && typeof errContent[0] === "object"
              ? String((errContent[0] as Record<string, unknown>).text ?? "")
              : "";
          return { ok: false, data: null, isToolError: true, errorText };
        }
        markEndpointHealth(endpoint.url, true);

        const content = result?.content;
        if (Array.isArray(content) && content[0] && typeof content[0] === "object") {
          const text = (content[0] as Record<string, unknown>).text;
          if (typeof text === "string") {
            try {
              return { ok: true, data: JSON.parse(text) };
            } catch {
              return { ok: true, data: text };
            }
          }
        }
        return { ok: true, data: result ?? null };
      } catch {
        if (affectHealth) {
          markEndpointHealth(endpoint.url, false);
        }
        return { ok: false, data: null };
      }
    }

    function probeAndWarmBrief(
      endpoint: ResolvedSunsetEndpoint,
      { force = false, timeoutMs = 1200 }: { force?: boolean; timeoutMs?: number } = {}
    ): Promise<boolean> {
      if (!endpoint.active || !endpoint.url) return Promise.resolve(false);
      const cacheKey = `${endpoint.url}|${defaultRole}`;
      const existingProbe = probeInFlight.get(cacheKey);
      if (existingProbe) return existingProbe;

      const existingBrief = briefCache.get(cacheKey);
      if (
        !force &&
        isEndpointHealthy(endpoint.url) &&
        existingBrief &&
        Date.now() - existingBrief.fetchedAt < 30_000
      ) {
        return Promise.resolve(true);
      }

      const promise = callSunsetTool(
        endpoint,
        "get_context_brief",
        {
          role: defaultRole,
          includeOtherRoles: true,
          includeCheckpoint: false,
          budgetChars: 2400,
        },
        timeoutMs
      )
        .then(({ ok, data }) => {
          if (ok && data && typeof data === "object") {
            briefCache.set(cacheKey, {
              brief: data as ContextBriefLike,
              fetchedAt: Date.now(),
            });
            capMap(briefCache, 64);
            return true;
          }
          // 探测失败（包括未打开工作区 / 404 / JSON-RPC error）均记入健康冷却，避免每轮空等 800ms
          markEndpointHealth(endpoint.url, false);
          return false;
        })
        .catch(() => false)
        .finally(() => {
          probeInFlight.delete(cacheKey);
        });

      probeInFlight.set(cacheKey, promise);
      return promise;
    }

    async function ensureEndpointReady(
      endpoint: ResolvedSunsetEndpoint,
      timeoutMs = 800
    ): Promise<boolean> {
      if (!endpoint.active || !endpoint.url) return false;
      const healthRec = endpointHealth.get(endpoint.url);
      if (!healthRec) {
        return probeAndWarmBrief(endpoint, { force: true, timeoutMs });
      }
      if (!healthRec.healthy) {
        if (Date.now() - healthRec.checkedAt > 15_000) {
          return probeAndWarmBrief(endpoint, {
            force: true,
            timeoutMs: Math.min(timeoutMs, 400),
          });
        }
        return false;
      }
      const cacheKey = `${endpoint.url}|${defaultRole}`;
      const cached = briefCache.get(cacheKey);
      if (
        (autoBriefEnabled || autoConsolidateEnabled) &&
        (!cached || Date.now() - cached.fetchedAt > 30_000)
      ) {
        void probeAndWarmBrief(endpoint, { force: true, timeoutMs: 1200 });
      }
      return true;
    }

    function enqueueArchive<T = void>(key: string, task: () => Promise<T>): Promise<T | undefined> {
      const prev = archiveQueues.get(key) || Promise.resolve();
      const next = prev
        .then(task)
        .catch(() => {
          // 归档异步失败绝不阻塞主对话
          return undefined;
        });
      archiveQueues.set(key, next.then(() => undefined));
      capMap(archiveQueues, 200);
      return next;
    }

    function getArchiveState(key: string): ArchiveState {
      let state = archiveStates.get(key);
      if (state) {
        archiveStates.delete(key);
        archiveStates.set(key, state);
        return state;
      }
      state = createArchiveState();
      archiveStates.set(key, state);
      capMap(archiveStates, 50);
      return state;
    }

    async function ensureArchiveBaselineSynced(
      key: string,
      endpoint: ResolvedSunsetEndpoint
    ): Promise<void> {
      if (!archiveEnabled || !endpoint.active) return;
      const state = getArchiveState(key);
      if (state.diskBaselineSynced) return;

      const existing = baselineSyncInFlight.get(key);
      if (existing) {
        await existing;
        return;
      }

      const promise = (async () => {
        const pendingQueue = archiveQueues.get(key);
        if (pendingQueue) {
          await pendingQueue;
        }
        if (state.diskBaselineSynced) return;
        const safeSession = sanitizeSessionId(key);
        const category = `13_会话历史/${safeSession}`;
        const res = await callSunsetTool(
          endpoint,
          "read_source",
          {
            category,
            document: "transcript_full",
            offset: 1,
            limit: 1,
          },
          1000
        );
        let exactLines = 0;
        let restoredTurns: ReturnType<typeof extractRestoredTurnsFromFullLines> | undefined;
        if (res.isToolError) {
          const errText = String(res.errorText ?? "");
          if (!/不存在|未找到|ENOENT|FILE_NOT_FOUND|NOT_FOUND/i.test(errText)) {
            return;
          }
          exactLines = 0;
          restoredTurns = [];
        } else if (!res.ok || !res.data || typeof res.data !== "object") {
          return;
        } else {
          const rec = res.data as Record<string, unknown>;
          const rawTotal =
            typeof rec.totalLines === "number" && Number.isFinite(rec.totalLines)
              ? Math.max(0, Math.floor(rec.totalLines))
              : 0;
          exactLines = rawTotal;
          if (rawTotal === 1) {
            const line1 = String(rec.content ?? "");
            exactLines = line1 === "" ? 0 : 1;
            if (exactLines === 1) {
              restoredTurns = extractRestoredTurnsFromFullLines([line1], 1);
            }
          } else if (rawTotal >= 2) {
            // 向前按块回读至 offset=1 或 COMPACTION_SUMMARY，确保长会话重启/失败重同步后完整对齐当前 epoch 前缀
            const chunkSize = 64;
            const maxChunks = 32;
            let cursorEnd = rawTotal;
            const collectedLines: string[] = [];
            let collectedStart = 1;
            let hitBoundary = false;

            for (let c = 0; c < maxChunks && cursorEnd >= 1; c += 1) {
              let offset = Math.max(1, cursorEnd - chunkSize + 1);
              let limit = cursorEnd - offset + 1;
              let chunkRes = await callSunsetTool(
                endpoint,
                "read_source",
                {
                  category,
                  document: "transcript_full",
                  offset,
                  limit,
                },
                1500,
                { affectHealth: false }
              );
              if (!chunkRes.ok || !chunkRes.data || typeof chunkRes.data !== "object") {
                return;
              }
              let chunkRec = chunkRes.data as Record<string, unknown>;
              let chunkLines = String(chunkRec.content ?? "").split(/\r?\n/);
              if (c === 0) {
                let latestTotal =
                  typeof chunkRec.totalLines === "number" && Number.isFinite(chunkRec.totalLines)
                    ? Math.max(0, Math.floor(chunkRec.totalLines))
                    : rawTotal;
                if (latestTotal > cursorEnd) {
                  cursorEnd = latestTotal;
                  offset = Math.max(1, cursorEnd - chunkSize + 1);
                  limit = cursorEnd - offset + 1;
                  chunkRes = await callSunsetTool(
                    endpoint,
                    "read_source",
                    {
                      category,
                      document: "transcript_full",
                      offset,
                      limit,
                    },
                    1500,
                    { affectHealth: false }
                  );
                  if (!chunkRes.ok || !chunkRes.data || typeof chunkRes.data !== "object") {
                    return;
                  }
                  chunkRec = chunkRes.data as Record<string, unknown>;
                  chunkLines = String(chunkRec.content ?? "").split(/\r?\n/);
                  latestTotal =
                    typeof chunkRec.totalLines === "number" && Number.isFinite(chunkRec.totalLines)
                      ? Math.max(0, Math.floor(chunkRec.totalLines))
                      : cursorEnd;
                }
                exactLines = latestTotal;
                if (chunkLines.length > 0 && chunkLines[chunkLines.length - 1] === "") {
                  exactLines = Math.max(0, latestTotal - 1);
                  chunkLines.pop();
                }
              }
              collectedLines.unshift(...chunkLines);
              collectedStart = offset;
              const hasCompactionSummary = chunkLines.some((line) => {
                if (!line.includes("COMPACTION_SUMMARY")) return false;
                try {
                  const parsed = JSON.parse(line) as Record<string, unknown>;
                  return parsed?.type === "COMPACTION_SUMMARY";
                } catch {
                  return false;
                }
              });
              if (hasCompactionSummary) {
                hitBoundary = true;
                break;
              }
              if (offset === 1) {
                hitBoundary = true;
                break;
              }
              cursorEnd = offset - 1;
            }

            if (collectedLines.length > 0 && hitBoundary) {
              restoredTurns = extractRestoredTurnsFromFullLines(collectedLines, collectedStart);
            }
          }
        }

        // 无论 exactLines 为 0 还是 >0，均校验并自愈 transcript 与 transcript_full 的 1:1 行数对齐（支持缺行补齐、超行重建与清零）
        let compactExactLines = 0;
        const cRes = await callSunsetTool(
          endpoint,
          "read_source",
          {
            category,
            document: "transcript",
            offset: 1,
            limit: 1,
          },
          1000,
          { affectHealth: false }
        );
        if (cRes.isToolError) {
          const cErr = String(cRes.errorText ?? "");
          if (!/不存在|未找到|ENOENT|FILE_NOT_FOUND|NOT_FOUND/i.test(cErr)) {
            return;
          }
          compactExactLines = 0;
        } else if (!cRes.ok || !cRes.data || typeof cRes.data !== "object") {
          return;
        } else {
          const cRec = cRes.data as Record<string, unknown>;
          const cTotal =
            typeof cRec.totalLines === "number" && Number.isFinite(cRec.totalLines)
              ? Math.max(0, Math.floor(cRec.totalLines))
              : 0;
          if (cTotal === 1) {
            compactExactLines = String(cRec.content ?? "") === "" ? 0 : 1;
          } else if (cTotal >= 2) {
            const tailRes = await callSunsetTool(
              endpoint,
              "read_source",
              {
                category,
                document: "transcript",
                offset: cTotal,
                limit: 1,
              },
              1000,
              { affectHealth: false }
            );
            if (!tailRes.ok || !tailRes.data || typeof tailRes.data !== "object") {
              return;
            }
            const tailRec = tailRes.data as Record<string, unknown>;
            const tailContent = String(tailRec.content ?? "");
            compactExactLines = tailContent === "" ? Math.max(0, cTotal - 1) : cTotal;
          }
        }

        if (exactLines === 0 && compactExactLines > 0) {
          const clearRes = await callSunsetTool(
            endpoint,
            "archive_session",
            {
              sessionId: safeSession,
              document: "transcript",
              mode: "replace",
              format: "jsonl",
              content: "",
            },
            3000
          );
          if (!clearRes.ok) return;
        } else if (exactLines > 0 && compactExactLines !== exactLines) {
          const rebuildFromScratch = compactExactLines > exactLines;
          const startOff = rebuildFromScratch ? 1 : compactExactLines + 1;
          const backfillSize = 64;
          let needReplaceFirst = rebuildFromScratch;
          for (let off = startOff; off <= exactLines; off += backfillSize) {
            const lim = Math.min(backfillSize, exactLines - off + 1);
            const fullSlice = await callSunsetTool(
              endpoint,
              "read_source",
              {
                category,
                document: "transcript_full",
                offset: off,
                limit: lim,
              },
              1500,
              { affectHealth: false }
            );
            if (!fullSlice.ok || !fullSlice.data || typeof fullSlice.data !== "object") {
              return;
            }
            const rawSliceLines = String((fullSlice.data as Record<string, unknown>).content ?? "").split(
              /\r?\n/
            );
            if (rawSliceLines.length > lim && rawSliceLines[rawSliceLines.length - 1] === "") {
              rawSliceLines.pop();
            }
            const sliceLines = rawSliceLines.slice(0, lim);
            if (sliceLines.length === 0) continue;
            const compactJoined = sliceLines
              .map((line) => (line.trim().length > 0 ? deriveCompactLineFromFullLine(line) : ""))
              .join("\n");
            const safeBatches = splitDualJsonlBatches(compactJoined, compactJoined);
            for (const batch of safeBatches) {
              const mode = needReplaceFirst ? "replace" : "append";
              const writeBackfill = await callSunsetTool(
                endpoint,
                "archive_session",
                {
                  sessionId: safeSession,
                  document: "transcript",
                  mode,
                  format: "jsonl",
                  content: batch.compactChunk,
                },
                3000
              );
              if (!writeBackfill.ok) {
                return;
              }
              needReplaceFirst = false;
            }
          }
        }

        hydrateArchiveBaseline(state, exactLines, restoredTurns, { forceReset: true });
      })().finally(() => {
        baselineSyncInFlight.delete(key);
      });

      baselineSyncInFlight.set(key, promise);
      await promise;
    }

    async function callArchiveWithRetry(
      endpoint: ResolvedSunsetEndpoint,
      args: Record<string, unknown>,
      timeoutMs = 3000
    ) {
      const first = await callSunsetTool(endpoint, "archive_session", args, timeoutMs);
      if (first.ok) return first;
      // 仅对幂等的 replace 模式重试，避免 append 超时重放导致单边重复行
      if (args.mode !== "replace") return first;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return callSunsetTool(endpoint, "archive_session", args, timeoutMs);
    }

    function enqueueDualTranscriptWrite(
      key: string,
      endpoint: ResolvedSunsetEndpoint,
      result: ArchiveCollectResult,
      pushedCount?: number
    ): Promise<boolean> {
      if (!result.compactChunk && !(result.rewound && result.mode === "replace")) {
        return Promise.resolve(true);
      }
      const safeSession = sanitizeSessionId(key);
      const preEnqueueState = getArchiveState(key);
      const expectedDiskLines = preEnqueueState.nextStepIndex;
      const myWriteSeq = (archiveWriteSeq.get(key) || 0) + 1;
      archiveWriteSeq.set(key, myWriteSeq);
      capMap(archiveWriteSeq, 200);
      const rollbackCount =
        typeof pushedCount === "number" && pushedCount >= result.newTurns
          ? pushedCount
          : result.newTurns;
      const expectedTailLen =
        result.mode === "append" &&
        result.newTurns > 0 &&
        preEnqueueState.currentEpochTurns.length >= rollbackCount
          ? preEnqueueState.currentEpochTurns.length
          : undefined;
      const expectedTailBaseSig =
        expectedTailLen !== undefined
          ? preEnqueueState.currentEpochTurns[expectedTailLen - 1]?.baseSig
          : undefined;
      const snapshotCompactForReplace =
        preEnqueueState.canReplace
          ? [
              ...preEnqueueState.committedEpochs.flatMap((ep) =>
                ep.map((t) => t.compactLine).filter(Boolean)
              ),
              ...preEnqueueState.currentEpochTurns
                .map((t) => t.compactLine)
                .filter(Boolean),
            ].join("\n")
          : null;
      const batches = splitDualJsonlBatches(result.fullChunk, result.compactChunk);

      return enqueueArchive<boolean>(key, async () => {
        const archiveState = getArchiveState(key);
        if (!archiveState.diskBaselineSynced) return false;
        let lastFullData: Record<string, unknown> | null = null;

        // 阶段 1：先写完所有 transcript_full 分片，确保不会出现未写完 full 就提前返回 true
        for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
          const batch = batches[bIdx];
          const batchMode = result.mode === "replace" && bIdx === 0 ? "replace" : "append";
          const fullRes = await callArchiveWithRetry(
            endpoint,
            {
              sessionId: safeSession,
              document: "transcript_full",
              mode: batchMode,
              format: "jsonl",
              content: batch.fullChunk,
            },
            3000
          );
          if (!fullRes.ok) {
            archiveState.diskBaselineSynced = false;
            const tailEntry =
              archiveState.currentEpochTurns[archiveState.currentEpochTurns.length - 1];
            if (
              bIdx === 0 &&
              result.mode === "append" &&
              result.newTurns > 0 &&
              expectedTailLen !== undefined &&
              archiveState.currentEpochTurns.length === expectedTailLen &&
              tailEntry?.baseSig === expectedTailBaseSig &&
              archiveState.epoch === result.epoch &&
              archiveState.currentEpochTurns.length >= rollbackCount
            ) {
              archiveState.currentEpochTurns.splice(-rollbackCount, rollbackCount);
              archiveState.nextStepIndex = Math.max(
                0,
                archiveState.nextStepIndex - result.newTurns
              );
            }
            return false;
          }
          if (fullRes.data && typeof fullRes.data === "object") {
            lastFullData = fullRes.data as Record<string, unknown>;
          }
        }

        // 阶段 2：全部 full 分片均已落盘后再写 transcript 分片；失败时可安全全量恢复 transcript
        let compactFailed = false;
        for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
          const batch = batches[bIdx];
          const batchMode = result.mode === "replace" && bIdx === 0 ? "replace" : "append";
          const compactRes = await callArchiveWithRetry(
            endpoint,
            {
              sessionId: safeSession,
              document: "transcript",
              mode: batchMode,
              format: "jsonl",
              content: batch.compactChunk,
            },
            3000
          );
          if (!compactRes.ok) {
            compactFailed = true;
            break;
          }
        }

        if (compactFailed) {
          archiveState.diskBaselineSynced = false;
          let recovered = false;
          if (snapshotCompactForReplace !== null) {
            const recoveryBatches = splitDualJsonlBatches(
              snapshotCompactForReplace,
              snapshotCompactForReplace
            );
            recovered = true;
            for (let rIdx = 0; rIdx < recoveryBatches.length; rIdx += 1) {
              const recRes = await callSunsetTool(
                endpoint,
                "archive_session",
                {
                  sessionId: safeSession,
                  document: "transcript",
                  mode: rIdx === 0 ? "replace" : "append",
                  format: "jsonl",
                  content: recoveryBatches[rIdx].compactChunk
                    ? `${recoveryBatches[rIdx].compactChunk}\n`
                    : "",
                },
                3000
              );
              if (!recRes.ok) {
                recovered = false;
                break;
              }
            }
          }
          if (!recovered) return false;
        }

        if (typeof lastFullData?.totalLines === "number") {
          if (archiveWriteSeq.get(key) === myWriteSeq) {
            reconcileArchiveDiskLines(archiveState, lastFullData.totalLines);
          } else if (lastFullData.totalLines === expectedDiskLines) {
            archiveState.diskBaselineSynced = true;
          } else {
            archiveState.diskBaselineSynced = false;
          }
        }
        if (result.assetsToSave.length > 0) {
          const category = `13_会话历史/${safeSession}`;
          const latestState = getArchiveState(key);
          const pendingAssets = result.assetsToSave.slice();
          // 图片附件上传放到后台异步执行，避免 15s/张 阻塞 LLM 主对话 context 钩子
          void (async () => {
            try {
              for (const asset of pendingAssets) {
                if (abortController.signal.aborted) break;
                const saveRes = await callSunsetTool(
                  endpoint,
                  "save_asset",
                  {
                    category,
                    document: "transcript",
                    name: asset.name,
                    dataBase64: asset.dataBase64,
                    overwrite: true,
                  },
                  15000,
                  { affectHealth: false }
                );
                if (saveRes.ok) {
                  markAssetArchived(latestState, asset.name);
                }
              }
            } catch {
              // 后台附件上传异常绝不产生未捕获 Rejection
            }
          })();
        }
        return true;
      }).then((ok) => ok === true);
    }

    function rollbackAutoCheckpointAsync(
      key: string,
      endpoint: ResolvedSunsetEndpoint,
      targetEpoch: number
    ): void {
      const history = sessionCompactionCheckpoints.get(key) || [];
      const kept: Array<{ epoch: number; fingerprint: string; payload: Record<string, unknown> }> = [];
      for (const item of history) {
        if (item.epoch > targetEpoch) {
          syncedSummaryHashes.delete(item.fingerprint);
        } else {
          kept.push(item);
        }
      }
      if (kept.length > 0) {
        sessionCompactionCheckpoints.set(key, kept);
      } else {
        sessionCompactionCheckpoints.delete(key);
      }
      briefCache.delete(`${endpoint.url}|${defaultRole}`);

      const safeSession = sanitizeSessionId(key);
      const surviving = kept.length > 0 ? kept[kept.length - 1] : null;
      enqueueArchive(key, async () => {
        if (surviving) {
          await callSunsetTool(endpoint, "save_checkpoint", surviving.payload, 2500);
        } else {
          await callSunsetTool(
            endpoint,
            "save_checkpoint",
            {
              sessionId: safeSession,
              role: defaultRole,
              taskKey: "auto-compaction",
              clear: true,
            },
            2500
          );
        }
      });
    }

    function archiveTurnsAsync(
      key: string,
      endpoint: ResolvedSunsetEndpoint,
      messages: unknown[],
      allowEmptyRewind = false,
      allowRewind = true
    ): { messageLines: Map<unknown, number>; persisted: Promise<boolean>; newTurns: number } {
      if (!archiveEnabled || !endpoint.active) {
        return { messageLines: new Map(), persisted: Promise.resolve(false), newTurns: 0 };
      }
      const state = getArchiveState(key);
      const preLen = state.currentEpochTurns.length;
      const res = collectUnarchivedTurns(messages, state, {
        isCompactionSummary: isCompactionSummaryMessage,
        allowEmptyRewind,
        allowRewind,
        emitLineNumbers: state.diskBaselineSynced,
      });
      const pushedCount =
        res.mode === "append" ? Math.max(0, state.currentEpochTurns.length - preLen) : 0;
      const persisted = enqueueDualTranscriptWrite(key, endpoint, res, pushedCount);
      if (res.rewoundCompactions > 0 && autoCheckpoint) {
        rollbackAutoCheckpointAsync(key, endpoint, res.epoch);
      }
      return { messageLines: res.messageLines, persisted, newTurns: res.newTurns };
    }

    async function fetchSessionMessages(
      sessionId: string
    ): Promise<{ messages: unknown[]; isModelContext: boolean } | null> {
      const sessionApi = asRecord(ctxRecord?.session);
      const clientApi = asRecord(asRecord(ctxRecord?.client)?.session);

      const hasSessionStoreToolParts = (msgs: unknown[]): boolean =>
        msgs.some((m) => {
          const rec = asRecord(m);
          if (!rec || !Array.isArray(rec.content)) return false;
          return rec.content.some((part) => {
            const p = asRecord(part);
            return Boolean(
              p &&
                String(p.type ?? "").toLowerCase() === "tool" &&
                asRecord(p.state)
            );
          });
        });

      // OpenCode V2 首选接口：await ctx.session.context({ sessionID })
      for (const api of [sessionApi, clientApi]) {
        if (!api || typeof api.context !== "function") continue;
        for (const arg of [{ sessionID: sessionId }, sessionId]) {
          try {
            const fn = api.context as (a: unknown) => Promise<unknown>;
            const raw = await fn.call(api, arg);
            const normalized = normalizeContextMessages(raw);
            if (normalized !== null) {
              // OpenCode V2.6+ 的 ctx.session.context() 会将 tool-call 与 tool-result 折叠在 assistant.content[type="tool"] 中，
              // 与 ctx.hook.context 的模型消息条数不同，此类形态走尾轮补录分支避免漏录最终 assistant 回复
              return {
                messages: normalized,
                isModelContext: !hasSessionStoreToolParts(normalized),
              };
            }
          } catch {
            // 探测不同 OpenCode SDK 签名
          }
        }
      }

      // 回退 OpenCode V1 接口：messages / getMessages / listMessages
      for (const api of [sessionApi, clientApi]) {
        if (!api) continue;
        for (const method of ["messages", "getMessages", "listMessages"]) {
          if (typeof api[method] !== "function") continue;
          for (const arg of [{ path: { id: sessionId } }, { sessionID: sessionId }, sessionId]) {
            try {
              const fn = api[method] as (a: unknown) => Promise<unknown>;
              const raw = await fn.call(api, arg);
              const normalized = normalizeContextMessages(raw);
              if (normalized && normalized.length > 0) {
                return { messages: normalized, isModelContext: false };
              }
            } catch {
              // 探测不同 OpenCode SDK 签名
            }
          }
        }
      }

      return null;
    }

    function syncCheckpointAsync(
      endpoint: ResolvedSunsetEndpoint,
      payload: Record<string, unknown>,
      fingerprint: string,
      sessionKey?: string,
      epoch?: number
    ): void {
      inFlightSyncs.add(fingerprint);
      const safePayload = redactValueSecrets(payload) as Record<string, unknown>;
      enqueueArchive(sessionKey || "default", async () => {
        try {
          const { ok } = await callSunsetTool(
            endpoint,
            "save_checkpoint",
            safePayload,
            2500
          );
          if (ok) {
            syncedSummaryHashes.add(fingerprint);
            capSet(syncedSummaryHashes, 100);
            briefCache.delete(`${endpoint.url}|${defaultRole}`);
            if (sessionKey !== undefined && epoch !== undefined) {
              const history = (sessionCompactionCheckpoints.get(sessionKey) || []).filter(
                (item) => item.epoch !== epoch
              );
              history.push({ epoch, fingerprint, payload: safePayload });
              history.sort((a, b) => a.epoch - b.epoch);
              sessionCompactionCheckpoints.set(sessionKey, history);
              capMap(sessionCompactionCheckpoints, 50);
            }
          }
        } finally {
          inFlightSyncs.delete(fingerprint);
        }
      });
    }

    const initialDir = resolveProjectDir(ctx);
    const initialEndpoint = resolveSunsetEndpoint({
      projectDir: initialDir,
      options,
    });
    writeDiagnosticSnapshot(
      {
        phase: "setup",
        ctxKeys: ctxRecord ? Object.keys(ctxRecord) : [],
        resolvedDir: initialDir,
        endpoint: {
          active: initialEndpoint.active,
          reason: initialEndpoint.reason,
          source: initialEndpoint.source,
          url: redactSecrets(initialEndpoint.url),
        },
      },
      debugEnabled
    );
    if (initialEndpoint.active) {
      void probeAndWarmBrief(initialEndpoint, { force: true, timeoutMs: 1200 });
    }

    // 1. 压缩钩子：若 MCP 关闭或不可达则直接静默，不注入任何 Sunset 指令
    await ctx.session.hook("compaction", async (firstArg: unknown, secondArg?: unknown) => {
      try {
        const holder = pickMessagesHolder(firstArg, secondArg);
        const messages = Array.isArray(holder?.messages) ? holder.messages : [];
        const resolvedDir = resolveProjectDir(ctx, firstArg, secondArg);
        const sunsetDetectedInEvent = hasSunsetMcpInEvent(firstArg, secondArg);
        const endpoint = resolveSunsetEndpoint({
          projectDir: resolvedDir,
          options,
          allowDefaultFallback: sunsetDetectedInEvent,
        });
        if (!(await ensureEndpointReady(endpoint, 800))) {
          writeDiagnosticSnapshot(
            {
              phase: "compaction-skipped",
              ctxKeys: ctxRecord ? Object.keys(ctxRecord) : [],
              resolvedDir,
              sunsetDetectedInEvent,
              endpoint: {
                active: endpoint.active,
                reason: endpoint.reason,
                source: endpoint.source,
                url: redactSecrets(endpoint.url),
              },
              healthy: endpoint.url ? isEndpointHealthy(endpoint.url) : false,
            },
            debugEnabled
          );
          return;
        }

        const key = sessionKeyOf(firstArg, secondArg);
        sessionContextSeq.set(key, (sessionContextSeq.get(key) || 0) + 1);
        capMap(sessionContextSeq, 200);
        lastSessionContext.set(key, { endpoint, projectDir: resolvedDir });
        capMap(lastSessionContext, 50);
        pendingRecovery.add(key);
        capSet(pendingRecovery, 200);
        if (archiveEnabled) {
          await ensureArchiveBaselineSynced(key, endpoint);
          if (getArchiveState(key).diskBaselineSynced) {
            archiveTurnsAsync(key, endpoint, messages);
          }
        }
        void probeAndWarmBrief(endpoint, { force: true, timeoutMs: 1500 });
        injectCompactionDirective(
          messages,
          DEFAULT_COMPACTION_DIRECTIVE,
          RECOVERY_TAG
        );
      } catch (error) {
        console.error("[sunset-memory-compaction] compaction hook failed:", error);
      }
    });

    // 2. 主对话请求钩子：
    //    首先检查 MCP 是否启用且在线；未开启或离线时完全静默放行，不修改对话上下文。
    await ctx.session.hook("context", async (firstArg: unknown, secondArg?: unknown) => {
      try {
        const a1 = asRecord(firstArg);
        const a2 = asRecord(secondArg);
        const holder = pickMessagesHolder(firstArg, secondArg);
        const messages = Array.isArray(holder?.messages) ? holder.messages : [];
        const resolvedDir = resolveProjectDir(ctx, firstArg, secondArg);
        const sunsetDetectedInEvent = hasSunsetMcpInEvent(firstArg, secondArg);
        const endpoint = resolveSunsetEndpoint({
          projectDir: resolvedDir,
          options,
          allowDefaultFallback: sunsetDetectedInEvent,
        });
        const ready = await ensureEndpointReady(endpoint, 800);

        if (!ready) {
          writeDiagnosticSnapshot(
            {
              phase: "context-skipped",
              ctxKeys: ctxRecord ? Object.keys(ctxRecord) : [],
              eventKeys: a1 ? Object.keys(a1) : [],
              secondArgKeys: a2 ? Object.keys(a2) : [],
              hasMessages: Array.isArray(holder?.messages),
              messageCount: messages.length,
              resolvedDir,
              sunsetDetectedInEvent,
              endpoint: {
                active: endpoint.active,
                reason: endpoint.reason,
                source: endpoint.source,
                url: redactSecrets(endpoint.url),
              },
              healthy: endpoint.url ? isEndpointHealthy(endpoint.url) : false,
            },
            debugEnabled
          );
          return;
        }

        const key = sessionKeyOf(firstArg, secondArg);
        sessionContextSeq.set(key, (sessionContextSeq.get(key) || 0) + 1);
        capMap(sessionContextSeq, 200);
        lastSessionContext.set(key, { endpoint, projectDir: resolvedDir });
        capMap(lastSessionContext, 50);
        const safeSession = sanitizeSessionId(key);
        const archiveRef = archiveEnabled
          ? `13_会话历史/${safeSession}/transcript`
          : "";
        const force = pendingRecovery.has(key);

        // a) 先对齐历史磁盘行号基线；若基线同步失败则跳过本轮归档与折叠，待下轮重试避免行号漂移
        if (archiveEnabled) {
          await ensureArchiveBaselineSynced(key, endpoint);
        }
        const archiveState = getArchiveState(key);
        const baselineReady = archiveEnabled && archiveState.diskBaselineSynced;
        const archiveOutcome = baselineReady
          ? archiveTurnsAsync(key, endpoint, messages)
          : { messageLines: new Map<unknown, number>(), persisted: Promise.resolve(false), newTurns: 0 };
        const messageLines = archiveOutcome.messageLines;
        const canMutateToStubs =
          baselineReady &&
          (archiveOutcome.newTurns === 0
            ? await (archiveQueues.get(key) ?? Promise.resolve()).then(
                () => getArchiveState(key).diskBaselineSynced
              )
            : await archiveOutcome.persisted);

        // b) 仅在本次归档确认落盘（或无新增未落盘轮次）后才将大输出裁剪/折叠为 stub，防止写入失败时原文永久丢失
        let prunedCount = 0;
        let foldedCount = 0;
        if (canMutateToStubs) {
          if (foldOldOutputsEnabled) {
            foldedCount = foldOldToolOutputs(messages, {
              sessionId: safeSession,
              keepRecentMessages: foldKeepRecent,
              chunkSize: foldChunkSize,
              isCompactionSummary: isCompactionSummaryMessage,
              messageLines,
              toolCallLabels: archiveState.toolCallLabels,
            });
          }

          if (outputTruncateChars > 0) {
            const pruneRes = pruneOversizedToolOutputs(messages, {
              sessionId: safeSession,
              thresholdChars: outputTruncateChars,
              messageLines,
              toolCallLabels: archiveState.toolCallLabels,
            });
            prunedCount = pruneRes.prunedCount;
          }

          if (maxInlineMediaBytes > 0 && archiveState.archivedAssetNames.size > 0) {
            downgradeOldInlineMedia(messages, {
              sessionId: safeSession,
              archivedAssetNames: archiveState.archivedAssetNames,
              maxTotalBytes: maxInlineMediaBytes,
            });
          }
        }

        // c) 压缩后恢复 & 异步镜像 checkpoint（按 sessionId 隔离落盘至 13_会话历史/<sessionId>/checkpoint/checkpoint.md）
        if (autoCheckpoint) {
          const parsed = parseCompactionSummary(messages);
          if (
            parsed &&
            !syncedSummaryHashes.has(parsed.summaryFingerprint) &&
            !inFlightSyncs.has(parsed.summaryFingerprint)
          ) {
            syncCheckpointAsync(
              endpoint,
              {
                sessionId: safeSession,
                role: defaultRole,
                taskKey: "auto-compaction",
                goal: parsed.goal,
                completed: parsed.completed,
                currentState: parsed.currentState,
                blockers: parsed.blockers,
                nextSteps: parsed.nextSteps,
                openFiles: parsed.openFiles,
                ...(archiveRef ? { archiveRef } : {}),
              },
              parsed.summaryFingerprint,
              key,
              archiveState.epoch
            );
          }
        }

        const cachedBrief = briefCache.get(`${endpoint.url}|${defaultRole}`)?.brief;
        const customDirective =
          typeof options.directive === "string" && options.directive.trim()
            ? options.directive.trim()
            : "";
        let postNotice =
          autoBriefEnabled && cachedBrief
            ? formatContextBriefNotice(cachedBrief, {
                tag: RECOVERY_TAG,
                archiveRef,
                isRecovery: true,
              })
            : buildFallbackPostNotice(options, archiveRef);
        if (autoBriefEnabled && cachedBrief && customDirective) {
          const directiveBlock = `\n\n> 自定义恢复指令：${customDirective}`;
          const closeIdx = postNotice.lastIndexOf("</agent_memory>");
          postNotice =
            closeIdx >= 0
              ? `${postNotice.slice(0, closeIdx)}${directiveBlock}\n${postNotice.slice(closeIdx)}`
              : `${postNotice}${directiveBlock}`;
        }

        const recovered = injectPostCompactionContext(messages, {
          force,
          notice: postNotice,
          tag: RECOVERY_TAG,
        });
        const summaryAlreadyTagged =
          messages
            .slice(0, 3)
            .some(
              (msg) =>
                isCompactionSummaryMessage(msg) &&
                (textOfMessage(msg).includes(postNotice) ||
                  isEnrichedRecoveryMessage(textOfMessage(msg)))
            );
        if (force && (recovered || summaryAlreadyTagged)) {
          pendingRecovery.delete(key);
        }

        // 全新会话冷启动注入：有预取简报直接注入精炼约束与 Checkpoint，否则用回退引导
        let coldInjected = false;
        if (coldStartEnabled) {
          const hasBriefContent =
            cachedBrief &&
            Boolean(
              cachedBrief.checkpoint ||
                cachedBrief.constraints?.length ||
                cachedBrief.pitfalls?.length ||
                cachedBrief.relevant?.length ||
                cachedBrief.availableSpecs?.length
            );
          const coldNotice =
            autoBriefEnabled && hasBriefContent
              ? formatContextBriefNotice(cachedBrief, {
                  tag: COLD_START_TAG,
                  archiveRef,
                  isRecovery: false,
                })
              : buildFallbackColdStartNotice(options, archiveRef);
          coldInjected = injectColdStartNotice(messages, coldNotice, COLD_START_TAG);
        }

        // c2) 每轮伴随记忆与路径触发召回：仅追加到当前最后一条 user 消息，绝不改动历史前缀以保护 Prompt Cache
        let ambientInjectedCount = 0;
        if (ambientRecallEnabled && isEndpointHealthy(endpoint.url)) {
          const turnCtx = extractTurnRecallContext(messages);
          if (turnCtx) {
            let recallState = ambientRecallStates.get(key);
            if (!recallState) {
              recallState = createAmbientRecallState();
              ambientRecallStates.set(key, recallState);
              capMap(ambientRecallStates, 200);
            } else {
              // LRU refresh
              ambientRecallStates.delete(key);
              ambientRecallStates.set(key, recallState);
            }
            if (turnCtx.userMsgSig !== recallState.lastUserMsgSig) {
              recallState.turnIndex += 1;
              recallState.lastUserMsgSig = turnCtx.userMsgSig;
            }

            const briefEntryIds = new Set<string>();
            const hasInjectedBriefInMessages = messages
              .slice(0, 4)
              .some((m) => /(?:^|\n)[ \t]*<agent_memory>[ \t]*(?:\r?\n|$)/.test(textOfMessage(m)));
            // 仅当当前窗口确实已注入 <agent_memory> 且仍在冷启动近 3 轮内时才排除简报条目，
            // 避免旧会话续聊或长会话后期导致相关记忆被误排空
            if (cachedBrief && hasInjectedBriefInMessages && recallState.turnIndex <= 3) {
              for (const bucket of [
                cachedBrief.constraints,
                cachedBrief.pitfalls,
                cachedBrief.relevant,
              ]) {
                for (const item of bucket || []) {
                  if (item?.id) briefEntryIds.add(item.id);
                }
              }
            }

            const searchRes = await callSunsetTool(
              endpoint,
              "search_memory",
              {
                query: turnCtx.query,
                ...(turnCtx.filePaths.length > 0 ? { filePaths: turnCtx.filePaths } : {}),
                ...(defaultRole && defaultRole !== "shared" ? { role: defaultRole } : {}),
                limit: 6,
                recordHits: false,
              },
              450,
              { affectHealth: false }
            );
            const rawEntries =
              searchRes.ok &&
              searchRes.data &&
              typeof searchRes.data === "object" &&
              Array.isArray((searchRes.data as Record<string, unknown>).entries)
                ? ((searchRes.data as Record<string, unknown>).entries as AmbientRecallEntry[])
                : [];
            const selected = selectAmbientCandidates(rawEntries, recallState, {
              excludeIds: briefEntryIds,
              maxEntries: 5,
              minScore: 24,
              relativeScoreRatio: 0.45,
              cooldownTurns: 8,
            });
            // 路线 A 兜底：若长期记忆库命中不足 2 条，顺带轻查 13_会话历史跨会话线索（排除当前会话）
            let sessionHits: SessionRecallHit[] = [];
            if (ambientSessionFallbackEnabled && selected.length < 2 && turnCtx.query) {
              const sessRes = await callSunsetTool(
                endpoint,
                "search_sessions",
                {
                  query: turnCtx.query,
                  excludeSessionId: safeSession,
                  limit: 4,
                },
                350,
                { affectHealth: false }
              );
              const rawSessions =
                sessRes.ok &&
                sessRes.data &&
                typeof sessRes.data === "object" &&
                Array.isArray((sessRes.data as Record<string, unknown>).sessions)
                  ? ((sessRes.data as Record<string, unknown>).sessions as unknown[])
                  : [];
              sessionHits = selectSessionFallbackHits(rawSessions, recallState, {
                excludeSessionId: safeSession,
                maxSessions: 2,
                cooldownTurns: 8,
              });
            }
            if (selected.length > 0 || sessionHits.length > 0) {
              const { block, renderedEntries, renderedSessionHits } =
                formatRelevantMemoriesWithMeta(selected, { sessionHits });
              if (block && injectAmbientMemoriesOnLastUser(messages, block)) {
                markAmbientEntriesInjected(recallState, renderedEntries);
                markSessionHitsInjected(recallState, renderedSessionHits);
                ambientInjectedCount =
                  renderedEntries.length + renderedSessionHits.length;
              }
            }
          }
        }
        void ambientInjectedCount;

        // d) 长链路写入脉冲
        if (pulseInterval > 0) {
          const sinceWrite = countToolsSinceLastMemoryWrite(messages);
          const bucket = Math.floor(sinceWrite / pulseInterval);
          const lastBucket = pulsedBuckets.get(key) || 0;
          if (bucket === 0 && lastBucket > 0) {
            pulsedBuckets.delete(key);
            if (autoBriefEnabled || autoConsolidateEnabled) {
              void probeAndWarmBrief(endpoint, { force: true, timeoutMs: 1200 });
            }
          } else if (bucket > 0 && bucket > lastBucket) {
            pulsedBuckets.set(key, bucket);
            capMap(pulsedBuckets, 200);
            injectWritePulse(
              messages,
              DEFAULT_WRITE_PULSE_NOTICE,
              WRITE_PULSE_TAG
            );
          }
        }

        if (debugEnabled) {
          const describeDataKind = (val: unknown): string => {
            if (val === undefined) return "undefined";
            if (val === null) return "null";
            if (val instanceof URL) return "URL";
            if (ArrayBuffer.isView(val)) return "ArrayBufferView";
            if (Array.isArray(val)) return `array(${val.length})`;
            return typeof val;
          };
          const describePart = (part: unknown): Record<string, unknown> => {
            const p = asRecord(part);
            if (!p) return { type: typeof part };
            const out = asRecord(p.output);
            const st = asRecord(p.state);
            const src = asRecord(p.source);
            const fileObj = asRecord(p.file);
            const mediaObj =
              p.media !== undefined &&
              typeof p.media === "object" &&
              p.media !== null &&
              !(p.media instanceof URL) &&
              !ArrayBuffer.isView(p.media) &&
              !Array.isArray(p.media)
                ? asRecord(p.media)
                : null;
            const subArr = Array.isArray(p.content)
              ? p.content
              : Array.isArray(out?.value)
                ? (out.value as unknown[])
                : Array.isArray(st?.content)
                  ? (st.content as unknown[])
                  : null;
            return {
              type: p.type,
              keys: Object.keys(p),
              ...(p.mime ?? p.mediaType ?? p.mimeType ?? p.contentType
                ? { mime: p.mime ?? p.mediaType ?? p.mimeType ?? p.contentType }
                : {}),
              ...(p.data !== undefined ? { dataKind: describeDataKind(p.data) } : {}),
              ...(p.media !== undefined ? { mediaKind: describeDataKind(p.media) } : {}),
              ...(mediaObj ? { mediaKeys: Object.keys(mediaObj) } : {}),
              ...(p.value !== undefined ? { valueKind: describeDataKind(p.value) } : {}),
              ...(fileObj ? { fileKeys: Object.keys(fileObj) } : {}),
              ...(typeof p.uri === "string" ? { hasUri: true } : {}),
              ...(typeof p.url === "string" ? { hasUrl: true } : {}),
              ...(src ? { sourceType: src.type } : {}),
              ...(out ? { outputKeys: Object.keys(out), outputType: out.type } : {}),
              ...(subArr
                ? {
                    subParts: subArr.map((sp) => {
                      const sr = asRecord(sp);
                      return sr
                        ? {
                            type: sr.type,
                            keys: Object.keys(sr),
                            ...(sr.mime ?? sr.mediaType ?? sr.mimeType
                              ? { mime: sr.mime ?? sr.mediaType ?? sr.mimeType }
                              : {}),
                            ...(sr.data !== undefined
                              ? { dataKind: describeDataKind(sr.data) }
                              : {}),
                            ...(typeof sr.uri === "string" ? { hasUri: true } : {}),
                            ...(typeof sr.url === "string" ? { hasUrl: true } : {}),
                          }
                        : { type: typeof sp };
                    }),
                  }
                : {}),
            };
          };
          const messageShapes = messages.map((msg) => {
            const m = asRecord(msg);
            const content = m?.content;
            const extraFiles = Array.isArray(m?.files)
              ? { files: (m.files as unknown[]).map(describePart) }
              : {};
            const extraAtts = Array.isArray(m?.attachments)
              ? { attachments: (m.attachments as unknown[]).map(describePart) }
              : {};
            if (!Array.isArray(content)) {
              return {
                role: m?.role,
                keys: m ? Object.keys(m) : [],
                contentType: typeof content,
                ...extraFiles,
                ...extraAtts,
              };
            }
            return {
              role: m?.role,
              ...(m && (m.files || m.attachments) ? { keys: Object.keys(m) } : {}),
              parts: content.map(describePart),
              ...extraFiles,
              ...extraAtts,
            };
          });

          lastContextSnapshot = {
            phase: "context-ok",
            ctxKeys: ctxRecord ? Object.keys(ctxRecord) : [],
            eventKeys: a1 ? Object.keys(a1) : [],
            secondArgKeys: a2 ? Object.keys(a2) : [],
            hasMessages: Array.isArray(holder?.messages),
            messageCount: messages.length,
            messageShapes,
            resolvedDir,
            sunsetDetectedInEvent,
            endpoint: {
              active: endpoint.active,
              reason: endpoint.reason,
              source: endpoint.source,
              url: redactSecrets(endpoint.url),
            },
            healthy: isEndpointHealthy(endpoint.url),
            prunedCount,
            foldedCount,
            coldInjected,
            recoveryInjected: recovered,
          };
          writeDiagnosticSnapshot(lastContextSnapshot, debugEnabled);
        }
      } catch (error) {
        console.error("[sunset-memory-compaction] context hook failed:", error);
      }
    });

    // 3. OpenCode V2 事件流订阅：消费 AsyncIterable 事件流 + ctx.session.context({ sessionID })
    //    在最后一轮 Assistant 输出完成（session.idle）或 UI 点击 Rewind（session.updated/reverted）时立即同步 Sunset。
    const pendingEventTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingEventKinds = new Map<string, "idle" | "revert" | "update">();

    const isAsyncIterable = (val: unknown): val is AsyncIterable<unknown> =>
      Boolean(
        val &&
          (typeof val === "object" || typeof val === "function") &&
          typeof (val as Record<symbol, unknown>)[Symbol.asyncIterator] === "function"
      );

    const extractEventSessionId = (
      props: Record<string, unknown> | undefined,
      ev: Record<string, unknown> | undefined
    ): string => {
      const direct = sessionKeyOf(props, ev);
      if (direct && direct !== "default") return direct;
      for (const cand of [
        asRecord(ev?.data)?.sessionID,
        asRecord(ev?.durable)?.aggregateID,
        asRecord(props?.info)?.id,
        asRecord(props?.session)?.id,
        asRecord(ev?.info)?.id,
      ]) {
        if (typeof cand === "string" && cand.trim()) return cand.trim();
      }
      return "";
    };

    const scheduleSessionEventSync = (
      sid: string,
      kind: "idle" | "revert" | "update"
    ): void => {
      const prevTimer = pendingEventTimers.get(sid);
      if (prevTimer) clearTimeout(prevTimer);
      const prevKind = pendingEventKinds.get(sid);
      const effectiveKind: "idle" | "revert" | "update" =
        prevKind === "revert" || kind === "revert"
          ? "revert"
          : prevKind === "idle" || kind === "idle"
            ? "idle"
            : kind;
      pendingEventKinds.set(sid, effectiveKind);
      const timer = setTimeout(() => {
        pendingEventTimers.delete(sid);
        const runKind = pendingEventKinds.get(sid) || effectiveKind;
        pendingEventKinds.delete(sid);
        void (async () => {
          try {
            if (abortController.signal.aborted) return;
            if (!archiveEnabled && !(runKind === "idle" && (autoMemoryEnabled || autoConsolidateEnabled))) {
              return;
            }
            const sessionCtx = lastSessionContext.get(sid);
            if (
              !sessionCtx ||
              !sessionCtx.endpoint.active ||
              !isEndpointHealthy(sessionCtx.endpoint.url)
            ) {
              return;
            }

            const seqBefore = sessionContextSeq.get(sid) || 0;
            const fetched = await fetchSessionMessages(sid);
            if (!fetched) return;
            if ((sessionContextSeq.get(sid) || 0) !== seqBefore) return;

            if (archiveEnabled) {
              await ensureArchiveBaselineSynced(sid, sessionCtx.endpoint);
              if ((sessionContextSeq.get(sid) || 0) !== seqBefore) return;
              const st = getArchiveState(sid);
              if (st.diskBaselineSynced) {
                if (fetched.isModelContext) {
                  archiveTurnsAsync(
                    sid,
                    sessionCtx.endpoint,
                    fetched.messages,
                    runKind === "revert",
                    runKind === "revert"
                  );
                } else if (runKind === "revert") {
                  archiveTurnsAsync(
                    sid,
                    sessionCtx.endpoint,
                    expandSessionStoreMessages(fetched.messages),
                    true,
                    true
                  );
                } else if (runKind === "idle" && fetched.messages.length > 0) {
                  const lastMsg = fetched.messages[fetched.messages.length - 1];
                  const res = collectTrailingAssistantTurn(lastMsg, st);
                  void enqueueDualTranscriptWrite(sid, sessionCtx.endpoint, res);
                }
              }
            }

            // 路线 B：会话空闲时后台被动提炼长期记忆 + 达阈值时后台被动整理（复⽤宿主 ctx.generate.text，零阻塞）
            let autoExtractSummary: Record<string, unknown> | undefined;
            let autoConsolidateSummary: Record<string, unknown> | undefined;
            if (runKind === "idle" && hostGenerateText && !abortController.signal.aborted) {
              const toolCaller = (
                name: string,
                args: Record<string, unknown>,
                timeoutMs = 5000
              ) =>
                callSunsetTool(sessionCtx.endpoint, name, args, timeoutMs, {
                  affectHealth: true,
                });

              if (autoMemoryEnabled && fetched.messages.length >= 2) {
                let amState = autoMemoryStates.get(sid);
                if (!amState) {
                  amState = createAutoMemoryState();
                  autoMemoryStates.set(sid, amState);
                  capMap(autoMemoryStates, 100);
                }
                const cached = briefCache.get(`${sessionCtx.endpoint.url}|${defaultRole}`)?.brief;
                const existingTitles: string[] = [];
                if (cached) {
                  for (const bucket of [
                    cached.constraints,
                    cached.pitfalls,
                    cached.relevant,
                  ]) {
                    for (const item of bucket || []) {
                      if (item?.title) existingTitles.push(item.title);
                    }
                  }
                }
                const extractRes = await runPassiveMemoryExtraction({
                  messages: fetched.messages,
                  state: amState,
                  generateText: hostGenerateText,
                  callSunsetTool: toolCaller,
                  role: defaultRole,
                  existingTitles,
                });
                autoExtractSummary = extractRes;
                if (
                  (extractRes.saved > 0 || extractRes.skipped === "model_already_saved") &&
                  (autoBriefEnabled || autoConsolidateEnabled)
                ) {
                  await probeAndWarmBrief(sessionCtx.endpoint, {
                    force: true,
                    timeoutMs: 1200,
                  });
                }
              }

              const epUrl = sessionCtx.endpoint.url;
              const cachedAfter = briefCache.get(`${epUrl}|${defaultRole}`)?.brief;
              const consolidationDue = cachedAfter?.consolidation?.recommended === true;
              const nextAllowedAt = autoConsolidateNextAllowedAt.get(epUrl) || 0;
              if (
                autoConsolidateEnabled &&
                consolidationDue &&
                isEndpointHealthy(epUrl) &&
                !autoConsolidateInFlight.has(epUrl) &&
                Date.now() >= nextAllowedAt
              ) {
                autoConsolidateInFlight.add(epUrl);
                // 基础冷却 30 分钟；失败时按 agy 退避曲线 30min * 2^min(n-1, 4) 指数退避，封顶 8 小时
                const baseCooldownMs = 30 * 60_000;
                autoConsolidateNextAllowedAt.set(epUrl, Date.now() + baseCooldownMs);
                capMap(autoConsolidateNextAllowedAt, 32);
                try {
                  const consRes = await runPassiveMemoryConsolidation({
                    generateText: hostGenerateText,
                    callSunsetTool: toolCaller,
                  });
                  autoConsolidateSummary = consRes;
                  const benignSkip =
                    consRes.skipped === "not_due" ||
                    consRes.skipped === "nothing_to_consolidate" ||
                    consRes.skipped === "no_ops";
                  if (consRes.consolidated) {
                    autoConsolidateFailures.delete(epUrl);
                    autoConsolidateNextAllowedAt.set(epUrl, Date.now() + baseCooldownMs);
                    if (autoBriefEnabled || autoConsolidateEnabled) {
                      void probeAndWarmBrief(sessionCtx.endpoint, {
                        force: true,
                        timeoutMs: 1200,
                      });
                    }
                  } else if (!benignSkip) {
                    const failCount = (autoConsolidateFailures.get(epUrl) || 0) + 1;
                    autoConsolidateFailures.set(epUrl, failCount);
                    capMap(autoConsolidateFailures, 32);
                    const backoffMs = Math.min(
                      8 * 60 * 60_000,
                      baseCooldownMs * Math.pow(2, Math.min(failCount - 1, 4))
                    );
                    autoConsolidateNextAllowedAt.set(epUrl, Date.now() + backoffMs);
                  }
                } finally {
                  autoConsolidateInFlight.delete(epUrl);
                }
              }
            }

            if (debugEnabled) {
              writeDiagnosticSnapshot(
                {
                  phase: "event-sync",
                  kind: runKind,
                  sid,
                  isModelContext: fetched.isModelContext,
                  fetchedCount: fetched.messages.length,
                  ...(autoExtractSummary ? { autoMemory: autoExtractSummary } : {}),
                  ...(autoConsolidateSummary ? { autoConsolidate: autoConsolidateSummary } : {}),
                  ...(lastContextSnapshot ? { lastContext: lastContextSnapshot } : {}),
                },
                debugEnabled
              );
            }
          } catch {
            // event sync 容错：绝不干扰 OpenCode 主流程
          }
        })();
      }, kind === "idle" ? 80 : 180);
      pendingEventTimers.set(sid, timer);
    };

    const handleRuntimeEvent = (rawEvent: unknown): void => {
      try {
        if (
          abortController.signal.aborted ||
          (!archiveEnabled && !autoMemoryEnabled && !autoConsolidateEnabled)
        ) {
          return;
        }
        const ev = asRecord(rawEvent);
        if (!ev) return;
        const evType = String(ev.type ?? "");
        const props =
          asRecord(ev.data) ?? asRecord(ev.properties) ?? asRecord(ev.payload) ?? ev;
        const statusStr = String(
          asRecord(props?.status)?.type ?? props?.status ?? ""
        ).toLowerCase();

        const hasRevertFlag = Boolean(
          asRecord(props?.info)?.revert || props?.revert
        );
        const isIdle =
          evType === "session.idle" ||
          evType === "session.execution.succeeded" ||
          evType === "session.execution.completed" ||
          evType === "session.execution.ended" ||
          (evType === "session.status" && statusStr === "idle");
        const isRevert =
          evType === "session.reverted" ||
          evType === "session.rewound" ||
          evType === "message.removed" ||
          (evType === "session.updated" && hasRevertFlag);
        const isUpdate =
          isRevert ||
          evType === "session.updated" ||
          evType === "session.diff";

        if (!isIdle && !isUpdate) return;
        if (!isIdle && isUpdate && statusStr === "busy") return;

        const sid = extractEventSessionId(props, ev);
        if (!sid || sid === "default") return;
        scheduleSessionEventSync(
          sid,
          isIdle ? "idle" : isRevert ? "revert" : "update"
        );
      } catch {
        // event handler 容错
      }
    };

    let tornDown = false;
    const eventTeardowns: Array<() => void> = [];
    const invokeSafely = (fn: () => void): void => {
      try {
        fn();
      } catch {
        // ignore teardown error
      }
    };
    const registerTeardown = (handle: unknown): void => {
      let cleanup: (() => void) | null = null;
      if (typeof handle === "function") {
        cleanup = () => invokeSafely(handle as () => void);
      } else {
        const rec = asRecord(handle);
        if (rec && typeof rec.unsubscribe === "function") {
          cleanup = () => invokeSafely(() => (rec.unsubscribe as () => void)());
        }
      }
      if (!cleanup) return;
      if (tornDown) {
        cleanup();
      } else {
        eventTeardowns.push(cleanup);
      }
    };

    const eventBus = asRecord(ctxRecord?.event);
    if (eventBus && typeof eventBus.subscribe === "function") {
      const watchTypes = [
        "session.execution.succeeded",
        "session.execution.completed",
        "session.execution.ended",
        "session.idle",
        "session.status",
        "session.updated",
        "session.reverted",
        "session.rewound",
        "message.removed",
        "session.diff",
      ];
      void (async () => {
        try {
          const subscribeFn = eventBus.subscribe as (...args: unknown[]) => unknown;
          let sub: unknown;
          let usedCallback = false;
          try {
            sub = await Promise.resolve(
              subscribeFn.call(eventBus, {
                types: watchTypes,
                signal: abortController.signal,
              })
            );
          } catch {
            try {
              sub = await Promise.resolve(subscribeFn.call(eventBus));
            } catch {
              usedCallback = true;
              sub = subscribeFn.call(eventBus, (rawEv: unknown) => {
                handleRuntimeEvent(rawEv);
              });
            }
          }
          registerTeardown(sub);
          if (tornDown) return;

          const stream = isAsyncIterable(sub)
            ? sub
            : isAsyncIterable(asRecord(sub)?.stream)
              ? (asRecord(sub)!.stream as AsyncIterable<unknown>)
              : null;

          if (stream) {
            const retFn = asRecord(stream)?.return;
            if (typeof retFn === "function") {
              const closeStream = () => {
                try {
                  void Promise.resolve((retFn as () => unknown).call(stream)).catch(() => {});
                } catch {
                  // ignore teardown error
                }
              };
              if (tornDown) {
                closeStream();
                return;
              }
              eventTeardowns.push(closeStream);
            }
            for await (const ev of stream) {
              if (tornDown || abortController.signal.aborted) break;
              handleRuntimeEvent(ev);
            }
          } else if (!usedCallback && sub === undefined && !tornDown) {
            try {
              const cbHandle = subscribeFn.call(eventBus, (rawEv: unknown) => {
                handleRuntimeEvent(rawEv);
              });
              registerTeardown(cbHandle);
            } catch {
              // 忽略不支持回调模式的宿主版本
            }
          }
        } catch {
          // 忽略事件流结束或不支持的宿主签名
        }
      })();
    }

    return () => {
      tornDown = true;
      abortController.abort();
      for (const timer of pendingEventTimers.values()) {
        clearTimeout(timer);
      }
      pendingEventTimers.clear();
      while (eventTeardowns.length > 0) {
        eventTeardowns.pop()?.();
      }
    };
  },
});
