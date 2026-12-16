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
import {
  collectTrailingAssistantTurn,
  collectUnarchivedTurns,
  createArchiveState,
  foldOldToolOutputs,
  formatContextBriefNotice,
  hydrateArchiveBaseline,
  markAssetArchived,
  normalizeContextMessages,
  pruneOversizedToolOutputs,
  reconcileArchiveDiskLines,
  sanitizeSessionId,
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

const STATUS_FILE_PATH = path.join(
  os.tmpdir(),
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
    fs.writeFileSync(
      STATUS_FILE_PATH,
      `${JSON.stringify({ updatedAt: new Date().toISOString(), ...snapshot }, null, 2)}\n`,
      "utf8"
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
    const base = `${RECOVERY_TAG} 会话上下文已完成压缩（工作现场已自动镜像至 Sunset checkpoint）。如果压缩后本会话尚未调用过 Sunset MCP 的 \`get_context_brief\`，请在执行任何代码修改、命令运行或技术判断前，先调用 \`get_context_brief\`（role="${role}"，并传入当前 task、scope）恢复最新的项目红线约束、踩坑记录与 checkpoint；若摘要中的 Decisions / Important Context 含有尚未沉淀的新决策或踩坑，请顺手用 \`save_memory\` 持久化；若压缩后已处理过，则无需重复调用。`;
    return appendArchivePointer(base, archiveRef);
  }
  return appendArchivePointer(DEFAULT_POST_COMPACTION_NOTICE, archiveRef);
}

function buildFallbackColdStartNotice(options: Options, archiveRef: string): string {
  if (typeof options.role === "string" && options.role.trim()) {
    const role = options.role.trim();
    const base = `${COLD_START_TAG} 新会话开始：若本任务涉及既有项目约定、代码修改或排障，请先调用 Sunset MCP 的 \`get_context_brief\`（role="${role}"）恢复红线约束、踩坑记录与工作现场；完成重要阶段或解决踩坑后，请用 \`save_checkpoint\` / \`save_memory\` 沉淀。`;
    return appendArchivePointer(base, archiveRef);
  }
  return appendArchivePointer(DEFAULT_COLD_START_NOTICE, archiveRef);
}

export default Plugin.define({
  id: "sunset-memory-compaction",
  async setup(ctx) {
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
    const baselineSyncInFlight = new Map<string, Promise<void>>();
    const archiveQueues = new Map<string, Promise<void>>();
    const sessionCompactionCheckpoints = new Map<
      string,
      Array<{ epoch: number; fingerprint: string; payload: Record<string, unknown> }>
    >();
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

    async function callSunsetTool(
      endpoint: ResolvedSunsetEndpoint,
      name: string,
      args: Record<string, unknown>,
      timeoutMs = 2500,
      { affectHealth = true }: { affectHealth?: boolean } = {}
    ): Promise<{ ok: boolean; data: unknown; isToolError?: boolean }> {
      if (!endpoint.active || !endpoint.url) {
        return { ok: false, data: null };
      }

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
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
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
        const json = (await response.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        if (!json || json.error) return { ok: false, data: null };
        const result = json.result as Record<string, unknown> | undefined;
        if (result?.isError) return { ok: false, data: null, isToolError: true };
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
          return isEndpointHealthy(endpoint.url);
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
          void probeAndWarmBrief(endpoint, { force: true, timeoutMs: 1200 });
        }
        return false;
      }
      const cacheKey = `${endpoint.url}|${defaultRole}`;
      const cached = briefCache.get(cacheKey);
      if (autoBriefEnabled && (!cached || Date.now() - cached.fetchedAt > 30_000)) {
        void probeAndWarmBrief(endpoint, { force: true, timeoutMs: 1200 });
      }
      return true;
    }

    function enqueueArchive(key: string, task: () => Promise<void>): void {
      const prev = archiveQueues.get(key) || Promise.resolve();
      const next = prev
        .then(task)
        .catch(() => {
          // 归档异步失败绝不阻塞主对话
        });
      archiveQueues.set(key, next);
      capMap(archiveQueues, 200);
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
          1000,
          { affectHealth: false }
        );
        if (res.isToolError) {
          hydrateArchiveBaseline(state, 0);
          return;
        }
        if (!res.ok || !res.data || typeof res.data !== "object") {
          return;
        }
        const rec = res.data as Record<string, unknown>;
        const rawTotal =
          typeof rec.totalLines === "number" && Number.isFinite(rec.totalLines)
            ? Math.max(0, Math.floor(rec.totalLines))
            : 0;
        let exactLines = rawTotal;
        if (rawTotal === 1) {
          exactLines = String(rec.content ?? "") === "" ? 0 : 1;
        } else if (rawTotal >= 2) {
          const lastRes = await callSunsetTool(
            endpoint,
            "read_source",
            {
              category,
              document: "transcript_full",
              offset: rawTotal,
              limit: 1,
            },
            1000,
            { affectHealth: false }
          );
          if (!lastRes.ok || !lastRes.data || typeof lastRes.data !== "object") {
            return;
          }
          const lastRec = lastRes.data as Record<string, unknown>;
          if (String(lastRec.content ?? "") === "") {
            exactLines = rawTotal - 1;
          }
        }
        hydrateArchiveBaseline(state, exactLines);
      })().finally(() => {
        baselineSyncInFlight.delete(key);
      });

      baselineSyncInFlight.set(key, promise);
      await promise;
    }

    function enqueueDualTranscriptWrite(
      key: string,
      endpoint: ResolvedSunsetEndpoint,
      result: ArchiveCollectResult
    ): void {
      if (!result.compactChunk && !result.rewound) return;
      const safeSession = sanitizeSessionId(key);
      enqueueArchive(key, async () => {
        const fullRes = await callSunsetTool(
          endpoint,
          "archive_session",
          {
            sessionId: safeSession,
            document: "transcript_full",
            mode: result.mode,
            format: "jsonl",
            content: result.fullChunk,
          },
          3000
        );
        if (!fullRes.ok) return;
        const compactRes = await callSunsetTool(
          endpoint,
          "archive_session",
          {
            sessionId: safeSession,
            document: "transcript",
            mode: result.mode,
            format: "jsonl",
            content: result.compactChunk,
          },
          3000
        );
        if (!compactRes.ok) return;
        const fullData =
          fullRes.data && typeof fullRes.data === "object"
            ? (fullRes.data as Record<string, unknown>)
            : null;
        if (typeof fullData?.totalLines === "number") {
          reconcileArchiveDiskLines(getArchiveState(key), fullData.totalLines);
        }
        if (result.assetsToSave.length > 0) {
          const category = `13_会话历史/${safeSession}`;
          const archiveState = getArchiveState(key);
          for (const asset of result.assetsToSave) {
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
              markAssetArchived(archiveState, asset.name);
            }
          }
        }
      });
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

      const surviving = kept.length > 0 ? kept[kept.length - 1] : null;
      enqueueArchive(key, async () => {
        if (surviving) {
          await callSunsetTool(endpoint, "save_checkpoint", surviving.payload, 2500);
        } else {
          await callSunsetTool(
            endpoint,
            "save_checkpoint",
            { role: defaultRole, taskKey: "auto-compaction", clear: true },
            2500
          );
        }
      });
    }

    function archiveTurnsAsync(
      key: string,
      endpoint: ResolvedSunsetEndpoint,
      messages: unknown[],
      allowEmptyRewind = false
    ): Map<unknown, number> {
      if (!archiveEnabled || !endpoint.active) return new Map();
      const state = getArchiveState(key);
      const res = collectUnarchivedTurns(messages, state, {
        isCompactionSummary: isCompactionSummaryMessage,
        allowEmptyRewind,
        emitLineNumbers: state.diskBaselineSynced,
      });
      enqueueDualTranscriptWrite(key, endpoint, res);
      if (res.rewoundCompactions > 0 && autoCheckpoint) {
        rollbackAutoCheckpointAsync(key, endpoint, res.epoch);
      }
      return res.messageLines;
    }

    async function fetchSessionMessages(
      sessionId: string
    ): Promise<{ messages: unknown[]; isModelContext: boolean } | null> {
      const sessionApi = asRecord(ctxRecord?.session);
      const clientApi = asRecord(asRecord(ctxRecord?.client)?.session);

      // OpenCode V2 首选接口：await ctx.session.context({ sessionID })
      for (const api of [sessionApi, clientApi]) {
        if (!api || typeof api.context !== "function") continue;
        for (const arg of [{ sessionID: sessionId }, sessionId]) {
          try {
            const fn = api.context as (a: unknown) => Promise<unknown>;
            const raw = await fn.call(api, arg);
            const normalized = normalizeContextMessages(raw);
            if (normalized !== null) {
              return { messages: normalized, isModelContext: true };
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
      enqueueArchive(sessionKey || "default", async () => {
        try {
          const { ok } = await callSunsetTool(
            endpoint,
            "save_checkpoint",
            payload,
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
              history.push({ epoch, fingerprint, payload });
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
          url: initialEndpoint.url,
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
                url: endpoint.url,
              },
              healthy: endpoint.url ? isEndpointHealthy(endpoint.url) : false,
            },
            debugEnabled
          );
          return;
        }

        const key = sessionKeyOf(firstArg, secondArg);
        lastSessionContext.set(key, { endpoint, projectDir: resolvedDir });
        capMap(lastSessionContext, 50);
        pendingRecovery.add(key);
        capSet(pendingRecovery, 200);
        if (archiveEnabled) {
          await ensureArchiveBaselineSynced(key, endpoint);
        }
        archiveTurnsAsync(key, endpoint, messages);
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
                url: endpoint.url,
              },
              healthy: endpoint.url ? isEndpointHealthy(endpoint.url) : false,
            },
            debugEnabled
          );
          return;
        }

        const key = sessionKeyOf(firstArg, secondArg);
        lastSessionContext.set(key, { endpoint, projectDir: resolvedDir });
        capMap(lastSessionContext, 50);
        const safeSession = sanitizeSessionId(key);
        const archiveRef = archiveEnabled
          ? `13_会话历史/${safeSession}/transcript`
          : "";
        const force = pendingRecovery.has(key);

        // a) 先对齐历史磁盘行号基线，再捕获原始全文（在截断和折叠之前执行），并拿到各消息对应的精确行号
        if (archiveEnabled) {
          await ensureArchiveBaselineSynced(key, endpoint);
        }
        const archiveState = getArchiveState(key);
        const messageLines = archiveTurnsAsync(key, endpoint, messages);

        // b) 执行按固定块折叠旧轮次 & 确定性超长输出截断（均直指 transcript_full 精确行号）
        let prunedCount = 0;
        let foldedCount = 0;
        if (archiveEnabled) {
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
        }

        // c) 压缩后恢复 & 异步镜像 checkpoint（携带 archiveRef）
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
          postNotice = `${postNotice}\n\n> 自定义恢复指令：${customDirective}`;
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
                cachedBrief.relevant?.length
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

        // d) 长链路写入脉冲
        if (pulseInterval > 0) {
          const sinceWrite = countToolsSinceLastMemoryWrite(messages);
          const bucket = Math.floor(sinceWrite / pulseInterval);
          const lastBucket = pulsedBuckets.get(key) || 0;
          if (bucket === 0 && lastBucket > 0) {
            pulsedBuckets.delete(key);
            if (autoBriefEnabled) {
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
              url: endpoint.url,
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
    const abortController = new AbortController();
    const pendingEventTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
      const timer = setTimeout(() => {
        pendingEventTimers.delete(sid);
        void (async () => {
          try {
            if (abortController.signal.aborted || !archiveEnabled) return;
            const sessionCtx = lastSessionContext.get(sid);
            if (!sessionCtx || !sessionCtx.endpoint.active) return;

            const fetched = await fetchSessionMessages(sid);
            if (!fetched) return;

            await ensureArchiveBaselineSynced(sid, sessionCtx.endpoint);
            if (fetched.isModelContext) {
              archiveTurnsAsync(
                sid,
                sessionCtx.endpoint,
                fetched.messages,
                kind === "revert"
              );
            } else if (kind === "idle" && fetched.messages.length > 0) {
              const lastMsg = fetched.messages[fetched.messages.length - 1];
              const res = collectTrailingAssistantTurn(lastMsg, getArchiveState(sid));
              enqueueDualTranscriptWrite(sid, sessionCtx.endpoint, res);
            }

            if (debugEnabled) {
              writeDiagnosticSnapshot(
                {
                  phase: "event-sync",
                  kind,
                  sid,
                  isModelContext: fetched.isModelContext,
                  fetchedCount: fetched.messages.length,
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
        if (!archiveEnabled || abortController.signal.aborted) return;
        const ev = asRecord(rawEvent);
        if (!ev) return;
        const evType = String(ev.type ?? "");
        const props = asRecord(ev.properties) ?? asRecord(ev.payload) ?? ev;
        const statusStr = String(
          asRecord(props?.status)?.type ?? props?.status ?? ""
        ).toLowerCase();

        const isIdle =
          evType === "session.idle" ||
          (evType === "session.status" && statusStr === "idle");
        const isRevert =
          evType === "session.reverted" ||
          evType === "session.rewound" ||
          evType === "message.removed";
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

    const eventTeardowns: Array<() => void> = [];
    const registerTeardown = (handle: unknown): void => {
      if (typeof handle === "function") {
        eventTeardowns.push(() => {
          try {
            (handle as () => void)();
          } catch {
            // ignore teardown error
          }
        });
      } else {
        const rec = asRecord(handle);
        if (rec && typeof rec.unsubscribe === "function") {
          eventTeardowns.push(() => {
            try {
              (rec.unsubscribe as () => void)();
            } catch {
              // ignore teardown error
            }
          });
        }
      }
    };

    const eventBus = asRecord(ctxRecord?.event);
    if (eventBus && typeof eventBus.subscribe === "function") {
      const watchTypes = [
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

          const stream = isAsyncIterable(sub)
            ? sub
            : isAsyncIterable(asRecord(sub)?.stream)
              ? (asRecord(sub)!.stream as AsyncIterable<unknown>)
              : null;

          if (stream) {
            const retFn = asRecord(stream)?.return;
            if (typeof retFn === "function") {
              eventTeardowns.push(() => {
                try {
                  void Promise.resolve((retFn as () => unknown).call(stream)).catch(() => {});
                } catch {
                  // ignore teardown error
                }
              });
            }
            for await (const ev of stream) {
              if (abortController.signal.aborted) break;
              handleRuntimeEvent(ev);
            }
          } else if (!usedCallback && sub === undefined) {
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
