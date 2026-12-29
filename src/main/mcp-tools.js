'use strict';

const VIEW_KEY_SCHEMA = {
  category: {
    type: 'string',
    description: '分类目录名（可用 / 分隔多级目录，如 "04_架构设计" 或 "13_会话历史/ses_xxx"）',
  },
  document: {
    type: 'string',
    description:
      '最后一级文档名（不含 /；多级子目录前缀请放入 category，如 category="13_会话历史/ses_xxx", document="transcript"）',
  },
};

function handleManageComments(workspace, args) {
  switch (args.action) {
    case 'list':
      return workspace.getComments(args.category, args.document, args.version);
    case 'add': {
      const missing = ['line', 'text'].filter(
        (key) => args[key] === undefined || args[key] === null
      );
      if (missing.length > 0) {
        throw Object.assign(
          new Error(`action=add 缺少必填参数：${missing.join('、')}`),
          { code: 'MISSING_ARGUMENT', recovery: { required: missing } }
        );
      }
      return workspace.addComment(args.category, args.document, args);
    }
    case 'update':
      if (!args.commentId || !String(args.commentId).trim()) {
        throw Object.assign(
          new Error('action=update 缺少必填参数：commentId'),
          { code: 'MISSING_ARGUMENT', recovery: { required: ['commentId'] } }
        );
      }
      return workspace.updateComment(args.category, args.document, args);
    case 'delete':
      if (!args.commentId || !String(args.commentId).trim()) {
        throw Object.assign(
          new Error('action=delete 缺少必填参数：commentId'),
          { code: 'MISSING_ARGUMENT', recovery: { required: ['commentId'] } }
        );
      }
      return workspace.deleteComment(args.category, args.document, args);
    default:
      throw Object.assign(
        new Error(
          `不支持的 action：${args.action}，可选值为 list/add/update/delete`
        ),
        { code: 'INVALID_ARGUMENT' }
      );
  }
}

function createToolDefinitions(workspace) {
  return [
    {
      name: 'search_project',
      description:
        '文档位置未知时，跨文档搜索最新版本的正文（默认排除 13_会话历史；检索冷会话历史请传 typeId="session-archive"）。已知目标文档路径时改用 search_source，语义/按角色检索项目记忆改用 search_memory。带 entryId 的命中可用 get_entries 读取完整条目；其他命中用 read_source 并将 line 作为 offset。nextOffset 可取下一页。',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            description: '检索关键词或短语，不能为空',
          },
          typeId: {
            type: 'string',
            description:
              '可选，按文档类型 ID 过滤（如 system-requirement、architecture-design、test-case、issue-tracking、project-memory、session-archive 等）；检索 13_会话历史 必须传 session-archive',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description: '分页偏移量，默认 0（可传上次返回的 nextOffset）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: '单页最多返回命中条数，默认 20，最大 100',
          },
        },
        required: ['query'],
      },
      handler: (args) => workspace.searchProject(args),
    },
    {
      name: 'get_file_view',
      description:
        '浏览项目目录树，返回分类/文档名称、类型与子节点结构。按正文内容查找文档请用 search_project；读取某份文档内部章节大纲请用 get_outline。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: () => workspace.getFileView(),
    },
    {
      name: 'get_info',
      description:
        '查看目标目录或最新文档的类型、状态、评论数（commentCount）、创建/更新时间（createdAt/updatedAt）、最新版本号、字段说明与可执行操作（统一替代独立状态查询）。suggestedTools 是当前状态的推荐操作子集；verbose=true 时返回版本列表、mcpTools、availableTools（当前状态下允许的工具）、statusTargets 与表单定义。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          verbose: {
            type: 'boolean',
            description:
              '返回完整元数据（含版本列表、mcpTools、availableTools 与表单定义），默认 false',
          },
        },
        required: ['category'],
      },
      handler: (args) =>
        workspace.getInfo(args.category, args.document, {
          verbose: args.verbose === true,
        }),
    },
    {
      name: 'get_outline',
      description:
        '已知文档时读取指定版本的章节标题与行号（省略 version 使用最新版本），适合在 read_source(headingPath) 前快速定位长文档结构。不要用于浏览项目目录树（用 get_file_view）。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，省略默认最大版本',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getOutline(
          args.category,
          args.document,
          args.version
        ),
    },
    {
      name: 'diff_versions',
      description:
        '对比版本化文档两个版本之间的行级正文差异及附件目录变更（assetChanges：新增/删除/修改的附件，默认对比最新版本与上一版本）。仅适用于拥有至少两个版本的版本化文档；对比单一历史版本原文请用 read_source。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          fromVersion: {
            type: 'string',
            description: '旧版本号，默认紧邻 toVersion 的上一版本',
          },
          toVersion: {
            type: 'string',
            description: '新版本号，默认最大版本',
          },
          context: {
            type: 'integer',
            minimum: 0,
            description: '差异上下文行数，默认 3',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.diffVersions(args.category, args.document, {
          fromVersion: args.fromVersion,
          toVersion: args.toVersion,
          context: args.context,
        }),
    },
    {
      name: 'check_traceability',
      description:
        '检查全项目 SR/AR/TC/Commit/问题 的追溯覆盖率、未拆解或未测试条目与断链引用（自动排除 10_项目记忆 与 13_会话历史）；传入 entryId 时只返回该条目的上下游影响范围。不要用于检索正文或记忆（用 search_project / search_memory）。',
      inputSchema: {
        type: 'object',
        properties: {
          entryId: {
            type: 'string',
            description: '可选，传入如 SR-001 时只分析该条目的上下游影响面',
          },
        },
      },
      handler: (args) =>
        workspace.checkTraceability({ entryId: args.entryId }),
    },
    {
      name: 'get_context_brief',
      description:
        '冷启动或上下文压缩恢复首选：单次调用按优先级与预算拉取当前角色的 Active Checkpoint、公共层与本角色硬约束（constraint/pinned）、相关踩坑记录（pitfall）与关键决策/事实。多角色记忆默认共享可读，并按本角色 > 公共层 > 其他角色排序且标明来源 role。仅需定向关键词搜索历史记忆时用 search_memory。',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: '当前 Agent 角色名（如 SE/ARCH/DEV/TEST/QA），省略默认 shared（公共层）',
          },
          sessionId: {
            type: 'string',
            description: '可选，限定仅拉取该会话（13_会话历史/<sessionId>/checkpoint/checkpoint.md）的工作现场，避免跨会话串台',
          },
          includeCheckpoint: {
            type: 'boolean',
            default: true,
            description: '是否附带 checkpoint 摘要（全新会话冷启动传 false 仅拉取长期记忆，默认 true）',
          },
          task: {
            type: 'string',
            description: '当前任务描述或关键词，用于检索相关踩坑、决策与事实',
          },
          scope: {
            type: 'string',
            description: '当前涉及的模块/目录作用域（如 kernel/dsi、src/main/mcp）',
          },
          filePaths: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，当前正在查看或修改的文件路径列表，用于触发关联源码证据（source）与作用域（scope）记忆',
          },
          roles: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，限定仅从指定角色列表读取记忆（如 ["shared", "DEV", "ARCH"]）',
          },
          includeOtherRoles: {
            type: 'boolean',
            default: true,
            description: '是否共享读取其他角色的记忆（默认 true）',
          },
          includePeerCheckpoints: {
            type: 'boolean',
            default: false,
            description: '是否附带其他角色当前的活跃 checkpoint 摘要（用于多角色协作交接）',
          },
          includeSuperseded: {
            type: 'boolean',
            default: false,
            description: '是否包含已替代（superseded）的历史条目，默认 false',
          },
          budgetChars: {
            type: 'integer',
            minimum: 800,
            maximum: 30000,
            default: 4000,
            description: '上下文简报字符预算，默认 4000；超出预算的关联条目会折叠进 overflowIndex',
          },
        },
      },
      handler: (args, ctx) => workspace.getContextBrief(args, ctx),
    },
    {
      name: 'search_memory',
      description:
        '按关键词、角色、大类或作用域定向检索 10_项目记忆（支持中英文分词 + 语义概念混合召回；仅返回 active 条目，传 status="all" 可看历史）。冷启动恢复请先用 get_context_brief；检索需求/设计/会话历史等非记忆文档请用 search_project。读取条目全文请用 get_entries + entryId。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或短语，省略则按优先级列出条目' },
          role: { type: 'string', description: '当前角色名，用于亲疏加权排序（默认不偏向特定角色）' },
          roles: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，限定只检索这些角色的记忆目录',
          },
          includeOtherRoles: {
            type: 'boolean',
            default: true,
            description: '当传了 role 时是否同时包含其他角色记忆，默认 true',
          },
          type: {
            type: 'string',
            enum: ['constraint', 'pitfall', 'decision', 'fact', 'workflow'],
            description: '按大类过滤：constraint / pitfall / decision / fact / workflow（或中文别名）',
          },
          scope: { type: 'string', description: '按作用域加权匹配（如 src/main/mcp）' },
          filePaths: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，当前正在读写的文件路径列表，按 source 证据与 scope 作用域做路径触发加权召回',
          },
          status: {
            type: 'string',
            enum: ['active', 'superseded', 'archived', 'all'],
            default: 'active',
            description: '按条目状态过滤，默认 active',
          },
          pinnedOnly: {
            type: 'boolean',
            default: false,
            description: '仅返回置顶（pinned）记忆',
          },
          hybrid: {
            type: 'boolean',
            default: true,
            description: '启用本地语义概念向量 + 词法 RRF 混合检索（默认 true，支持零字面重叠同义词召回）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 20,
            description: '最多返回条目数，默认 20，最大 100',
          },
        },
      },
      handler: (args, ctx) => workspace.searchMemory(args, ctx),
    },
    {
      name: 'save_memory',
      description:
        '保存、更正或作废长期项目记忆（5 大类 enum：constraint 红线约束 / pitfall 踩坑避雷 / decision 关键决策 / fact 环境事实 / workflow 流程经验；传 role+type 自动路由或建档，省略 role 或传 shared 写共享目录；短期现场改用 save_checkpoint）。① 原地更正错误记忆：传 entryId + 新 title/content（推荐带 expectHash）；② 单独作废/撤回错误记忆：传 entryId + status="archived"（保留原文供追溯且自动从默认检索排除；物理删除需改用 patch_entry(operation="delete")，会触发人工确认）；③ 写入新结论并作废旧结论：传 supersedes（支持新建时传入，或对已有条目传 entryId + supersedes 补标）。若返回 saved=false（如 status="similar_entries"，候选列表在 similar 字段）表示尚未入库，按 hint 改用 entryId、supersedes 或传 allowSimilar=true；若写入成功但返回 possibleSupersedes，可按 hint 一键补标 supersedes。',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: '写入的目标角色目录（可扩展自由命名，常用 DEV/ARCH/TEST/QA；省略或传 shared 写入「共享」目录，不存在自动创建）',
          },
          category: VIEW_KEY_SCHEMA.category,
          document: VIEW_KEY_SCHEMA.document,
          title: { type: 'string', description: '使用后续任务能搜到的主题，如「记忆写入超时后的重试」，避免用日期或任务进度命名' },
          content: { type: 'string', description: '写明适用条件和可执行结论，必要时补充原因或例外' },
          type: {
            type: 'string',
            enum: ['constraint', 'pitfall', 'decision', 'fact', 'workflow'],
            description: '记忆大类：constraint（红线与约束）/ pitfall（踩坑与避雷）/ decision（关键决策）/ fact（环境与事实）/ workflow（流程与经验）',
          },
          scope: { type: 'string', description: '适用模块/路径作用域，如 global、kernel/dsi、src/main/mcp' },
          source: { type: 'string', description: '证据来源（关联代码路径、文档路径、Commit 或 BUG/SR ID，如 src/main/mcp.js#L1501, BUG-012）；audit_memory 会校验文件是否存在' },
          status: {
            type: 'string',
            enum: ['active', 'superseded', 'archived'],
            description: '条目状态：新建默认 active；单独作废/撤回错误记忆时传 entryId + status="archived"（无需重填 title/content）；被新结论取代时由 supersedes 自动标为 superseded',
          },
          pinned: {
            type: 'boolean',
            description: '是否置顶为高优红线（常驻 get_context_brief）',
          },
          tags: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
            description:
              '标签（逗号分隔字符串或字符串数组，建议填 2-5 个同义词或症状关键词提升召回）',
          },
          entryId: { type: 'string', description: '原地更正或作废已有条目时传入，支持自动跨文档定位（仅作废时只需配合 status="archived"）' },
          expectHash: { type: 'string', description: '乐观锁 hash，更新时推荐传入' },
          supersedes: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
            description: '可选，本次结论取代的旧条目 ID（单个或数组；新建写入或传 entryId 原地更新时均可传入），成功后自动将旧条目标为 superseded',
          },
          allowSimilar: {
            type: 'boolean',
            default: false,
            description: '确认与 status="similar_entries" 返回的 similar 列表中的已有条目并非重复后，置为 true 强制写入，默认 false',
          },
        },
      },
      handler: (args) => workspace.saveMemory(args),
    },
    {
      name: 'save_checkpoint',
      description:
        '保存或按字段增量更新会话的短期工作现场（目标、已完成、当前状态、下一步、阻塞点、关注文件），落盘为可读 Markdown 文件 `13_会话历史/<sessionId>/checkpoint/checkpoint.md`（与 `transcript`、`transcript_full` 并列），不污染长期记忆文档。按 (sessionId, role, taskKey) 独立存储：未传字段保持原值，传 "" 可清空单个旧字段，传 clear=true 删除整条 checkpoint；不接受全空新建。需要跨任务沉淀长期规则或避坑经验请用 save_memory。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: '会话 ID（落盘到 13_会话历史/<sessionId>/checkpoint/checkpoint.md；省略时自动从 archiveRef 提取，否则写入 _default）',
          },
          role: { type: 'string', description: '角色名（省略默认 shared）' },
          taskKey: { type: 'string', default: 'default', description: '任务标识，默认 default' },
          goal: { type: 'string', description: '当前任务目标' },
          completed: { type: 'string', description: '已完成的关键步骤或验证结论' },
          currentState: { type: 'string', description: '当前所处状态/环境现场' },
          nextSteps: { type: 'string', description: '接下来要做的具体步骤' },
          blockers: { type: 'string', description: '当前阻塞点、待用户确认事项或风险' },
          openFiles: { type: 'string', description: '正在处理的关键文件路径' },
          archiveRef: {
            type: 'string',
            description: '关联的会话历史归档位置（如 13_会话历史/<sessionId>/transcript）',
          },
          clear: { type: 'boolean', default: false, description: '为 true 时删除该 checkpoint' },
        },
      },
      handler: (args) => workspace.saveCheckpoint(args),
    },
    {
      name: 'get_checkpoint',
      description:
        '读取存储在 `13_会话历史/<sessionId>/checkpoint/checkpoint.md` 中的工作现场 checkpoint（传 sessionId 仅查指定会话，传 includePeers=true 查看同会话/跨角色进度，传 all=true 列出全部）。冷启动或上下文压缩恢复需要同时拉取长期记忆约束与踩坑时，请直接用 get_context_brief。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: '可选，仅读取指定会话（13_会话历史/<sessionId>/checkpoint/checkpoint.md）；省略时跨会话返回最近更新的匹配项',
          },
          role: { type: 'string', description: '角色名（省略默认 shared）' },
          taskKey: { type: 'string', description: '可选，指定任务 key；省略返回该角色最近更新的一条' },
          includePeers: { type: 'boolean', default: false, description: '是否同时返回其他角色的 checkpoint' },
          all: { type: 'boolean', default: false, description: '是否列出全部 checkpoint' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 20,
            description: '列出多条 checkpoint 时最多返回条数，默认 20，最大 100',
          },
        },
      },
      handler: (args) => workspace.getCheckpoint(args),
    },
    {
      name: 'audit_memory',
      description:
        '确定性记忆体检（零 LLM 依赖）：按角色/大类/状态汇总 10_项目记忆 分布，排查疑似重复条目、长期未命中（stale）条目、缺少 type/scope/tags 的不完整条目以及已失效源码证据路径。适合定期整理记忆时使用；日常检索记忆请用 search_memory。',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', description: '可选，仅体检指定角色目录；省略体检全部角色' },
          staleDays: { type: 'integer', minimum: 0, default: 30, description: '超过多少天未命中判定为 stale，默认 30' },
          duplicateThreshold: { type: 'number', minimum: 0.3, maximum: 1, default: 0.65, description: '疑似重复标题相似度阈值，默认 0.65' },
          codeRoot: { type: 'string', description: '可选，本地代码或资料根目录（可位于 Sunset 文档库外部，拒绝磁盘根目录/系统目录/网络路径）；用于解析相对路径 source 证据文件，本地绝对路径则直接按磁盘实际存在性校验' },
        },
      },
      handler: (args) => workspace.auditMemory(args),
    },
    {
      name: 'consolidate_memory',
      description:
        '带防抹空护栏（Anti-Wipeout Guardrail）的批量记忆整理工具：配合 audit_memory 结果执行 merge（多条合并为 1 条并自动 supersede 旧条目）、supersede（标记已被取代）、archive（归档作废）或 update（精炼正文/标签）。内置护栏会自动拦截清空全库/清空单角色/清空全部 constraint+decision/误删置顶条目/单批净减超 50% 的异常计划；支持 dryRun=true 先做护栏预检，整理完成后自动清零脏写计数。',
      inputSchema: {
        type: 'object',
        properties: {
          operations: {
            type: 'array',
            minItems: 1,
            description: '批量整理操作数组（1~50 条），每项为 archive / supersede / update / merge',
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['archive', 'supersede', 'update', 'merge'],
                  description: '操作类型：archive 归档 / supersede 标为已取代 / update 原地精炼 / merge 合并多条为一条新记忆',
                },
                entryId: {
                  type: 'string',
                  description: 'archive / supersede / update 的目标条目 ID',
                },
                supersededBy: {
                  type: 'string',
                  description: 'action=supersede 时必填，指向取代它的 active 条目 ID',
                },
                expectHash: {
                  type: 'string',
                  description: '可选乐观锁 hash，校验通过才允许修改',
                },
                fields: {
                  type: 'object',
                  description: 'action=update 时要更新的字段（title/content/type/scope/source/tags/pinned）',
                  additionalProperties: true,
                },
                targetIds: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'action=merge 时必填（至少 2 个待合并的旧条目 ID）',
                },
                merged: {
                  type: 'object',
                  description: 'action=merge 时必填，合并后的新记忆（含 title/content 及可选 role/type/scope/source/tags/pinned）',
                  additionalProperties: true,
                },
              },
              required: ['action'],
            },
          },
          role: {
            type: 'string',
            description: '可选，本次整理所属角色；省略则整理完成后重置全部角色脏写计数',
          },
          dryRun: {
            type: 'boolean',
            default: false,
            description: '为 true 时仅执行护栏校验与变更预览，不写盘',
          },
          allowPinned: {
            type: 'boolean',
            default: false,
            description: '是否允许归档/替换 pinned=true 置顶条目，默认 false',
          },
          force: {
            type: 'boolean',
            default: false,
            description: '确认无误后覆盖 50% 批量削减或单角色清空护栏（仍禁止清空全部活跃记忆），默认 false',
          },
        },
        required: ['operations'],
      },
      handler: (args) => workspace.consolidateMemory(args),
    },
    {
      name: 'search_sessions',
      description:
        '跨历史会话检索或列出近期会话摘要（基于 SQLite FTS5 分块索引与代码标识符展开，覆盖 13_会话历史）。省略 query 时按最近修改时间列出历史会话摘要；传入 query 时返回命中的会话、精确行号区间（firstLine..lastLine）、片段摘要及可直接调用的 read_source 参数提示。',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '检索关键词、代码符号或短语；省略或传空字符串时列出近期历史会话',
          },
          sessionId: {
            type: 'string',
            description: '可选，限定只在指定会话 ID 内检索',
          },
          excludeSessionId: {
            type: 'string',
            description: '可选，排除指定会话 ID（例如排除当前正在进行的会话）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 10,
            description: '最多返回会话条数，默认 10，最大 50',
          },
        },
      },
      handler: (args) => workspace.searchSessions(args),
    },
    {
      name: 'get_entries',
      description:
        '读取结构化文档（需求/设计条目/测试用例/缺陷/记忆等）的条目列表或单条详情。默认返回轻量骨架（id/title/line/type/tags/chars/hash），传 includeContent=true 返回完整字段；传 entryId 读取单条详情。自由文本文档（如 04_架构设计、11_规范文件、13_会话历史）请用 read_source。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          entryId: { type: 'string', description: '可选，条目 ID（返回单条详情）' },
          includeContent: {
            type: 'boolean',
            description: '返回每条条目的完整字段，默认 false',
          },
          includeTags: {
            type: 'boolean',
            description:
              '列表结果是否返回 tags 数组，默认 true；只关心标题和定位时可传 false',
          },
          type: {
            type: 'string',
            description: '按条目的 type 字段过滤（仅该文档类型有 type 字段时有效）',
          },
          tag: {
            type: 'string',
            description: '按条目的 tags 字段过滤（仅项目记忆等有 tags 字段时有效）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: '最多返回条数（正整数，省略表示不限）',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description: '跳过条数，默认 0',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getEntries(args.category, args.document, {
          entryId: args.entryId,
          includeContent: args.includeContent === true,
          includeTags: args.includeTags !== false,
          type: args.type,
          tag: args.tag,
          limit: args.limit,
          offset: args.offset,
        }),
    },
    {
      name: 'create_file',
      description:
        '在指定分类目录下创建新文档（版本化文档自动初始化 v0.1，结构化模板自动初始化表头）。不要用于创建子目录（用 create_directory）；写入长期记忆优先用 save_memory 自动建档。',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string', description: '文档名称（不含版本号或 .md 后缀）' },
        },
        required: ['category', 'name'],
      },
      handler: (args) => workspace.createFile(args.category, args.name),
    },
    {
      name: 'create_directory',
      description:
        '在支持多级嵌套的分类下新增子目录（可先用 get_info 查看 capabilities.createDirectory）。不要用于创建 Markdown 文档（用 create_file）。',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string', description: '子目录名称（不能包含 / 或保留名）' },
        },
        required: ['category', 'name'],
      },
      handler: (args) =>
        workspace.createDirectory(args.category, args.name),
    },
    {
      name: 'patch_entry',
      description:
        '结构化文档条目编辑（仅限结构化类型最新可编辑版本）。新增用 operation=insert + title + fields（不需要 entryId）；更新用 operation=update 按字段合并；追加用 operation=append；删除用 operation=delete（含 ## 标题行并重排评论行号）。项目记忆优先用 save_memory；自由文本文档请用 patch_source。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，省略默认最大版本' },
          operation: {
            type: 'string',
            enum: ['update', 'insert', 'append', 'delete'],
            description:
              '操作类型，默认 update；insert 新建条目；append 追加到 content 末尾；delete 删除整条（含标题行）',
          },
          entryId: {
            type: 'string',
            description: '条目 ID，update/append/delete 时必填',
          },
          title: { type: 'string', description: '条目标题（insert 时必填）' },
          fields: {
            type: 'object',
            description:
              '要设置或更新的字段键值对；未传字段保持不变。字段名与填写角色见 get_info.fieldGuide',
            additionalProperties: true,
          },
          text: {
            type: 'string',
            description: 'append 时追加的文本（可含换行，系统自动转义）',
          },
          expectHash: {
            type: 'string',
            description:
              'update/append/delete 时传入读取到的 hash；不一致则拒绝写入，避免覆盖或误删他人修改',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.patchEntry(args.category, args.document, args),
    },
    {
      name: 'patch_source',
      description:
        '自由文本文档局部精确编辑（仅限最新可编辑版本且无评论）：支持单处替换（oldString/newString，可选 replaceAll=true）或原子批量替换（edits 数组：全部匹配均按原文件定位且互不重叠，任一失败则整批不落盘并报错）。结构化文档请用 patch_entry；整篇重写才用 write_source。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，省略默认最大版本' },
          oldString: {
            type: 'string',
            description:
              '单处编辑模式：待替换原文（字面匹配，自动兼容 LF/CRLF），需包含足够上下文以保证唯一；与 edits 二选一',
          },
          newString: {
            type: 'string',
            description: '单处编辑模式：替换后的内容（空字符串表示删除）；与 edits 二选一',
          },
          replaceAll: {
            type: 'boolean',
            default: false,
            description: '单处编辑模式：是否替换全部匹配，默认 false',
          },
          edits: {
            type: 'array',
            minItems: 1,
            description:
              '原子批量编辑模式：按原文件定位多处不重叠修改并一次提交；任一项失败或区间重叠则全批中止不改文件。与 oldString/newString 二选一',
            items: {
              type: 'object',
              properties: {
                oldString: {
                  type: 'string',
                  description: '待替换原文（非空字面匹配，自动兼容 LF/CRLF）',
                },
                newString: {
                  type: 'string',
                  description: '替换后的内容',
                },
                replaceAll: {
                  type: 'boolean',
                  default: false,
                  description: '是否替换该原文的全部匹配，默认 false',
                },
              },
              required: ['oldString', 'newString'],
            },
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.patchSource(args.category, args.document, args),
    },
    {
      name: 'iterate_document',
      description:
        '将已冻结的版本化文档（需处于 baseline 或 review 状态）迭代出下一个可编辑版本（同步复制正文与当前版本附件到新版本目录）。当前已是 editable 状态或非版本化文档无需也不能迭代。',
      inputSchema: {
        type: 'object',
        properties: VIEW_KEY_SCHEMA,
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.iterateDocument(args.category, args.document),
    },
    {
      name: 'read_source',
      description:
        '读取文档（或历史版本、13_会话历史 transcript）的 Markdown/JSONL 原文。支持 offset/limit 行范围与 headingPath 章节过滤，长文档建议先用 get_outline 再分段读。numbered=true 时只返回带行号的 numbered 文本（适合为 manage_comments 确定行号）。读取图片/PDF 等附件请用 read_asset。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，省略默认最大版本',
          },
          offset: {
            type: 'integer',
            minimum: 1,
            description: '起始行号，从 1 开始；默认 1',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: '最多返回行数；省略时返回整篇或整节',
          },
          headingPath: {
            type: 'array',
            items: { type: 'string' },
            description:
              '标题路径，从目标标题开始，如 ["3. 我的原始需求", "RR-001 ..."]',
          },
          numbered: {
            type: 'boolean',
            description: '返回「行号: 内容」格式，默认 false',
          },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.readSource(args.category, args.document, {
          version: args.version,
          offset: args.offset,
          limit: args.limit,
          headingPath: args.headingPath,
          numbered: args.numbered === true,
        }),
    },
    {
      name: 'search_source',
      description:
        '已知目标文档时在其指定版本（默认最新）内检索正文（支持 13_会话历史 transcript / transcript_full），返回命中行号、原文片段与前后文；单行默认截断到 500 字符（truncated 标记是否截断）。不知道文档名称时请用 search_project。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
          query: {
            type: 'string',
            description: '检索关键词，不能为空',
          },
          context: {
            type: 'integer',
            minimum: 0,
            description: '命中行前后返回的上下文行数，默认 1',
          },
          maxLineChars: {
            type: 'integer',
            minimum: 0,
            description: '单行最多返回字符数，默认 500；0 表示不截断',
          },
        },
        required: ['category', 'document', 'query'],
      },
      handler: (args) =>
        workspace.searchSource(args.category, args.document, {
          version: args.version,
          query: args.query,
          context: args.context,
          maxLineChars: args.maxLineChars,
        }),
    },
    {
      name: 'manage_comments',
      description:
        '管理文档指定版本的评审评论（list 查看列表 / add 新增 / update 修改 / delete 删除）。版本化文档需处于 review 状态才可新增或修改评论，问题跟踪文档在 editable 状态即可评论；不确定当前权限时先看 get_info 的 state.canAddComment / canModifyComment。仅确认评论总数无需调用本工具，get_info 已返回 commentCount。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          action: {
            type: 'string',
            enum: ['list', 'add', 'update', 'delete'],
            description:
              '操作类型：list 查看评论列表（含 role/createdAt/updatedAt）；add 新增评论（需传 line、text）；update 修改评论（需传 commentId）；delete 删除评论（需传 commentId）',
          },
          version: {
            type: 'string',
            description: '版本号，省略默认最大版本',
          },
          commentId: {
            type: 'string',
            description: '评论 ID（action=update 或 delete 时必填）',
          },
          line: {
            type: 'integer',
            minimum: 1,
            description: '源码行号，从 1 开始（action=add 时必填，update 时可选）',
          },
          text: {
            type: 'string',
            description: '评论内容（action=add 时必填，update 时可选）',
          },
          quote: {
            type: 'string',
            description: '引用原文片段（add/update 可选；add 省略时默认取对应行内容）',
          },
          role: {
            type: 'string',
            description: '评论者角色，如 BA/SE/DEV/TEST/QA；add 省略时默认 agent',
          },
        },
        required: ['category', 'document', 'action'],
      },
      handler: (args) => handleManageComments(workspace, args),
    },
    {
      name: 'get_comments',
      hiddenFromList: true,
      description: '兼容别名：读取指定版本评论（请改用 manage_comments(action="list")）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getComments(
          args.category,
          args.document,
          args.version
        ),
    },
    {
      name: 'add_comment',
      hiddenFromList: true,
      description: '兼容别名：新增评论（请改用 manage_comments(action="add")）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          line: { type: 'integer', minimum: 1, description: '行号，从 1 开始' },
          text: { type: 'string', description: '评论内容' },
          quote: { type: 'string', description: '引用文本，默认取对应行内容' },
          role: {
            type: 'string',
            description: '评论者角色，如 BA/SE/DEV/TEST/QA；默认 agent',
          },
        },
        required: ['category', 'document', 'line', 'text'],
      },
      handler: (args) => workspace.addComment(args.category, args.document, args),
    },
    {
      name: 'update_comment',
      hiddenFromList: true,
      description: '兼容别名：修改评论（请改用 manage_comments(action="update")）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          commentId: { type: 'string', description: '评论 ID' },
          line: { type: 'integer', minimum: 1, description: '新的行号' },
          text: { type: 'string', description: '新的评论内容' },
          quote: { type: 'string', description: '新的引用文本' },
          role: { type: 'string', description: '新的评论者角色' },
        },
        required: ['category', 'document', 'commentId'],
      },
      handler: (args) =>
        workspace.updateComment(args.category, args.document, args),
    },
    {
      name: 'delete_comment',
      hiddenFromList: true,
      description: '兼容别名：删除评论（请改用 manage_comments(action="delete")）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          commentId: { type: 'string', description: '评论 ID' },
        },
        required: ['category', 'document', 'commentId'],
      },
      handler: (args) =>
        workspace.deleteComment(args.category, args.document, args),
    },
    {
      name: 'get_status',
      hiddenFromList: true,
      description: '兼容别名：查询状态（请改用 get_info）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.getStatus(
          args.category,
          args.document,
          args.version
        ),
    },
    {
      name: 'set_status',
      description:
        '流转版本化文档最大版本的状态（可选值以 get_info.statusTargets 为准，常见为 review 送审或 baseline 归档定版）。一旦置为 review 或 baseline 即锁定直接编辑，后续修改需先调用 iterate_document 生成新版本；非版本化文档不支持此工具。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          status: {
            type: 'string',
            enum: ['baseline', 'review'],
            description: '目标状态：baseline（基线）或 review（评审）',
          },
        },
        required: ['category', 'document', 'status'],
      },
      handler: (args) =>
        workspace.setStatus(
          args.category,
          args.document,
          args.status
        ),
    },
    {
      name: 'write_source',
      description:
        '整篇覆盖自由文本文档最新可编辑版本的 Markdown 正文。仅在新建后首次落稿或确需全文重写时使用，局部修改务必用 patch_source；结构化文档请用 patch_entry。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          content: {
            type: 'string',
            description: '完整的 Markdown 原文',
          },
        },
        required: ['category', 'document', 'content'],
      },
      handler: (args) =>
        workspace.writeSource(
          args.category,
          args.document,
          args.content,
          args.version
        ),
    },
    {
      name: 'delete_file',
      description:
        '永久删除整份文档（含所有历史版本与附件，不可恢复），仅当文档处于可删除状态（见 get_info.state.canDeleteDocument）时可用。不要用于删除分类目录（用 delete_directory）或单个附件（用 delete_asset）。',
      inputSchema: {
        type: 'object',
        properties: VIEW_KEY_SCHEMA,
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.deleteFile(args.category, args.document),
    },
    {
      name: 'delete_directory',
      description:
        '删除已清空的子目录（仅允许删除空目录；若目录内仍有文档或非空子目录将报错）。删除文档请用 delete_file。',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
        },
        required: ['category'],
      },
      handler: (args) => workspace.deleteDirectory(args.category),
    },
    {
      name: 'archive_session',
      hiddenFromList: true,
      description:
        '向 13_会话历史/<sessionId>/<document> 持续追加或写入会话记录（compact 版 transcript + 全文 transcript_full 双 JSONL 严格同行号对齐；懒创建目录，不污染 10_项目记忆 检索）。写入后可用 search_source / read_source 局部回读。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: '会话标识（自动清洗为安全目录名）',
          },
          document: {
            type: 'string',
            default: 'transcript',
            description: '归档文档名（默认 compact 版 transcript，全文版为 transcript_full）',
          },
          content: {
            type: 'string',
            description: '待归档内容（markdown 或每行一条 JSON 的 jsonl 文本）',
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            default: 'append',
            description: 'append 追加到末尾；replace 覆盖写入',
          },
          format: {
            type: 'string',
            enum: ['markdown', 'jsonl'],
            default: 'jsonl',
            description:
              'jsonl 按单换行写入 13_会话历史/<sessionId>/<document>/<document>.jsonl（默认，确保 transcript 与 transcript_full 严格 1:1 同行号对齐）；markdown 保留标题与空行分段',
          },
          title: {
            type: 'string',
            description: '可选，首次创建或覆盖时的文档一级标题（仅 markdown 模式生效）',
          },
        },
        required: ['sessionId', 'content'],
      },
      handler: (args) => workspace.archiveSession(args),
    },
    {
      name: 'save_asset',
      description:
        '向文档当前可编辑版本目录保存或覆盖附件（图片：.png/.jpg/.jpeg/.webp/.gif/.svg/.bmp；工程/图表：.pdf/.csv/.tsv/.json/.yaml/.yml/.xml/.txt/.log/.drawio/.excalidraw/.puml/.plantuml；单文件上限 10MB）。数据三选一：sourcePath（仅限本机 loopback 监听模式且位于当前工程目录内的文件，扩展名需与 name 一致）、dataBase64 或 textContent（仅文本/SVG）。版本化文档会自动存入 _vX.Y/ 并隔离历史版本，返回 encodedRelativePath 与可直接嵌入正文的 markdown 片段。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          name: {
            type: 'string',
            description: '相对附件文件名或子路径，如 arch.png 或 images/arch.png（不能包含 ..、.md 或 .jsonl，且需在白名单内）',
          },
          sourcePath: {
            type: 'string',
            description: '可选，当前工程目录内的源文件路径（仅本机 loopback 模式可用，最省 token；不可越出工程目录或指向 .sunset；扩展名须与 name 同类；与 dataBase64 / textContent 三选一）',
          },
          dataBase64: {
            type: 'string',
            description: '可选，Base64 编码字节内容或 data URL（跨机或非本机监听模式使用；与 sourcePath / textContent 三选一）',
          },
          textContent: {
            type: 'string',
            description: '可选，纯文本或 SVG 源码内容（仅限 .svg/.json/.yaml/.csv/.puml 等文本格式；与 sourcePath / dataBase64 三选一）',
          },
          overwrite: {
            type: 'boolean',
            default: true,
            description: '是否允许覆盖当前版本内同名附件，默认 true',
          },
        },
        required: ['category', 'document', 'name'],
      },
      handler: (args) =>
        workspace.saveAsset(args.category, args.document, args),
    },
    {
      name: 'list_assets',
      description:
        '列出文档指定版本（省略默认最新版本）目录下的所有附件元数据及相对引用路径，也适用于查看 13_会话历史/<sessionId>（document="transcript"）中归档的图片列表。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，省略默认最大版本' },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.listAssets(args.category, args.document, args.version),
    },
    {
      name: 'read_asset',
      description:
        '读取文档或 13_会话历史/<sessionId>（document="transcript"）中的附件内容：位图直接返回原生 MCP image 块供多模态模型看图；SVG 与文本附件返回原文；PDF 默认返回 Base64。省略 version 使用最新版本。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          name: { type: 'string', description: '附件相对路径（如 arch.png 或 images/arch.svg；会话归档图片见 transcript 占位符）' },
          version: { type: 'string', description: '版本号，省略默认最大版本' },
          includeBase64: {
            type: 'boolean',
            default: true,
            description: '读取 PDF 时是否附带 dataBase64，默认 true',
          },
        },
        required: ['category', 'document', 'name'],
      },
      handler: (args) =>
        workspace.readAsset(args.category, args.document, args),
    },
    {
      name: 'delete_asset',
      description:
        '从文档最新可编辑版本目录中删除指定附件（历史版本目录内的同名附件不受影响）。仅适用于可编辑状态的文档；不要用于删除 Markdown 正文（用 delete_file 或 patch_source）。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          name: { type: 'string', description: '要删除的附件相对路径' },
        },
        required: ['category', 'document', 'name'],
      },
      handler: (args) =>
        workspace.deleteAsset(args.category, args.document, args),
    },
  ];
}

module.exports = {
  VIEW_KEY_SCHEMA,
  createToolDefinitions,
};
