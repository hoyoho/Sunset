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
  parseCompactionSummary,
  textOfMessage,
} from "./inject";
import { resolveSunsetEndpoint } from "./endpoint";

function resolveProjectDir(ctx: unknown, event: unknown): string {
  const ev =
    event && typeof event === "object"
      ? (event as Record<string, unknown>)
      : undefined;
  const c =
    ctx && typeof ctx === "object"
      ? (ctx as Record<string, unknown>)
      : undefined;
  const project =
    c?.project && typeof c.project === "object"
      ? (c.project as Record<string, unknown>)
      : undefined;

  for (const candidate of [
    ev?.directory,
    ev?.cwd,
    c?.directory,
    c?.worktree,
    project?.worktree,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return process.cwd();
}

interface Options {
  /** 自定义压缩后恢复提示。 */
  directive?: unknown;
  /** 可选默认角色名（如 DEV/ARCH/TEST），留空则由会话提示词决定（自动镜像 checkpoint 默认落 shared）。 */
  role?: unknown;
  /** Sunset MCP 地址，用于压缩后异步自动镜像 checkpoint，默认 http://127.0.0.1:3927/mcp。 */
  sunsetUrl?: unknown;
  /** 可选 Bearer Token（仅非本机 Sunset 需要）。 */
  authToken?: unknown;
  /** 是否在压缩后自动将结构化摘要异步镜像为 Sunset checkpoint，默认 true。 */
  autoCheckpoint?: unknown;
  /** 是否在全新会话首轮注入冷启动提示，默认 true。 */
  coldStart?: unknown;
  /** 连续多少次工具调用未写入 Sunset 时触发一次写入脉冲提醒，默认 15；设为 0 关闭。 */
  pulseInterval?: unknown;
}

function buildPostCompactionNotice(options: Options): string {
  if (typeof options.directive === "string" && options.directive.trim()) {
    return options.directive.trim();
  }
  if (typeof options.role === "string" && options.role.trim()) {
    const role = options.role.trim();
    return `${RECOVERY_TAG} 会话上下文已完成压缩（工作现场已自动镜像至 Sunset checkpoint）。如果压缩后本会话尚未调用过 Sunset MCP 的 \`get_context_brief\`，请在执行任何代码修改、命令运行或技术判断前，先调用 \`get_context_brief\`（role="${role}"，并传入当前 task、scope）恢复最新的项目红线约束、踩坑记录与 checkpoint；若摘要中的 Decisions / Important Context 含有尚未沉淀的新决策或踩坑，请顺手用 \`save_memory\` 持久化；若压缩后已处理过，则无需重复调用。`;
  }
  return DEFAULT_POST_COMPACTION_NOTICE;
}

function buildColdStartNotice(options: Options): string {
  if (typeof options.role === "string" && options.role.trim()) {
    const role = options.role.trim();
    return `${COLD_START_TAG} 新会话开始：若本任务涉及既有项目约定、代码修改或排障，请先调用 Sunset MCP 的 \`get_context_brief\`（role="${role}"）恢复红线约束、踩坑记录与工作现场；完成重要阶段或解决踩坑后，请用 \`save_checkpoint\` / \`save_memory\` 沉淀。`;
  }
  return DEFAULT_COLD_START_NOTICE;
}

function sessionKeyOf(event: unknown): string {
  if (!event || typeof event !== "object") return "default";
  const record = event as Record<string, unknown>;
  const direct = record.sessionID ?? record.sessionId;
  if (typeof direct === "string" && direct) return direct;
  const session = record.session as Record<string, unknown> | undefined;
  if (session && typeof session.id === "string" && session.id) return session.id;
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

async function syncCheckpointAsync(
  sunsetUrl: string,
  authToken: string,
  payload: Record<string, unknown>,
  fingerprint: string,
  syncedSummaryHashes: Set<string>,
  inFlightSyncs: Set<string>
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  inFlightSyncs.add(fingerprint);
  try {
    const response = await fetch(sunsetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: {
          name: "save_checkpoint",
          arguments: payload,
        },
      }),
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return;
    }
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!json || json.error) return;
    const result = json.result as Record<string, unknown> | undefined;
    if (result?.isError) return;
    syncedSummaryHashes.add(fingerprint);
    capSet(syncedSummaryHashes, 100);
  } catch {
    // 异步镜像失败绝不阻塞主对话
  } finally {
    inFlightSyncs.delete(fingerprint);
  }
}

export default Plugin.define({
  id: "sunset-memory-compaction",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options;
    const postNotice = buildPostCompactionNotice(options);
    const coldNotice = buildColdStartNotice(options);
    const defaultRole =
      typeof options.role === "string" && options.role.trim()
        ? options.role.trim()
        : "shared";
    const autoCheckpoint = options.autoCheckpoint !== false;
    const coldStartEnabled = options.coldStart !== false;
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

    // 1. 压缩发生时记录会话，并向压缩器补充保留提示
    await ctx.session.hook("compaction", (event: { messages: unknown[] }) => {
      try {
        pendingRecovery.add(sessionKeyOf(event));
        capSet(pendingRecovery, 200);
        injectCompactionDirective(
          event.messages,
          DEFAULT_COMPACTION_DIRECTIVE,
          RECOVERY_TAG
        );
      } catch (error) {
        console.error("[sunset-memory-compaction] compaction hook failed:", error);
      }
    });

    // 2. 主对话请求钩子：
    //    a) 全新会话首轮冷启动提示（前缀稳定）
    //    b) 压缩后确定性恢复提示 + 异步自动镜像结构化摘要到 Sunset Checkpoint
    //    c) 长链路工具执行达到阈值时触发轻量写入脉冲
    await ctx.session.hook("context", (event: { messages: unknown[] }) => {
      try {
        const key = sessionKeyOf(event);
        const force = pendingRecovery.has(key);

        // b) 压缩后恢复 & 异步镜像 checkpoint
        if (autoCheckpoint) {
          const parsed = parseCompactionSummary(event.messages);
          if (
            parsed &&
            !syncedSummaryHashes.has(parsed.summaryFingerprint) &&
            !inFlightSyncs.has(parsed.summaryFingerprint)
          ) {
            const endpoint = resolveSunsetEndpoint({
              projectDir: resolveProjectDir(ctx, event),
              options,
            });
            void syncCheckpointAsync(
              endpoint.url,
              endpoint.authToken,
              {
                role: defaultRole,
                taskKey: "auto-compaction",
                goal: parsed.goal,
                completed: parsed.completed,
                currentState: parsed.currentState,
                blockers: parsed.blockers,
                nextSteps: parsed.nextSteps,
                openFiles: parsed.openFiles,
              },
              parsed.summaryFingerprint,
              syncedSummaryHashes,
              inFlightSyncs
            );
          }
        }

        const recovered = injectPostCompactionContext(event.messages, {
          force,
          notice: postNotice,
          tag: RECOVERY_TAG,
        });
        const summaryAlreadyTagged =
          Array.isArray(event.messages) &&
          event.messages
            .slice(0, 3)
            .some(
              (msg) =>
                isCompactionSummaryMessage(msg) &&
                textOfMessage(msg).includes(RECOVERY_TAG)
            );
        if (force && (recovered || summaryAlreadyTagged)) {
          pendingRecovery.delete(key);
        }

        // a) 未压缩的新会话首轮冷启动提示
        if (coldStartEnabled) {
          injectColdStartNotice(event.messages, coldNotice, COLD_START_TAG);
        }

        // c) 长链路写入脉冲
        if (pulseInterval > 0) {
          const sinceWrite = countToolsSinceLastMemoryWrite(event.messages);
          const bucket = Math.floor(sinceWrite / pulseInterval);
          const lastBucket = pulsedBuckets.get(key) || 0;
          if (bucket === 0 && lastBucket > 0) {
            pulsedBuckets.delete(key);
          } else if (bucket > 0 && bucket > lastBucket) {
            pulsedBuckets.set(key, bucket);
            capMap(pulsedBuckets, 200);
            injectWritePulse(
              event.messages,
              DEFAULT_WRITE_PULSE_NOTICE,
              WRITE_PULSE_TAG
            );
          }
        }
      } catch (error) {
        console.error("[sunset-memory-compaction] context hook failed:", error);
      }
    });
  },
});
