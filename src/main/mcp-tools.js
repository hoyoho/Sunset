'use strict';

const VIEW_KEY_SCHEMA = {
  category: {
    type: 'string',
    description: '分类名称（可用 / 分隔多级目录）',
  },
  document: {
    type: 'string',
    description:
      '最后一级文档名称（不含 /；多级子目录前缀请放入 category，如 category="13_会话历史/ses_xxx", document="transcript"）',
  },
};

function createToolDefinitions(workspace) {
  return [
    {
      name: 'search_project',
      description:
        '文档位置未知时，跨文档搜索最新版本的正文（默认排除 13_会话历史；检索冷会话历史请传 typeId="session-archive"）。带 entryId 的命中可用 get_entries 读取完整条目；其他命中用 read_source 并将 line 作为 offset。nextOffset 可取下一页。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1 },
          typeId: { type: 'string' },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['query'],
      },
      handler: (args) => workspace.searchProject(args),
    },
    {
      name: 'get_file_view',
      description:
        '浏览项目目录树，返回名称、类型和子节点。按内容找文档用 search_project，读取某份文档的章节目录用 get_outline。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: () => workspace.getFileView(),
    },
    {
      name: 'get_info',
      description:
        '了解目标目录或最新文档的类型、状态与字段。suggestedTools 是常用操作的推荐子集。verbose=true 时 mcpTools 列出类型支持的工具，availableTools 列出针对当前目标和状态可选的操作，statusTargets 列出可切换到的新状态。调用时仍校验参数、目录内容和确认条件。详细结果还含表单与版本列表。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          verbose: {
            type: 'boolean',
            description: '返回完整元数据（含 UI 用的 actions/forms/版本列表），默认 false',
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
      description: '已知文档时，读取指定版本的章节标题与行号。省略 version 使用最新版本。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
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
        '对比文档两个版本之间的行级正文差异（默认对比最新版本与其上一版本）。用于迭代后复核改动。',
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
        '检查全项目 SR/AR/TC/Commit/问题 的追溯覆盖率、未拆解/未测试需求与断链引用；传入 entryId 时返回该条目的上下游影响范围。',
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
        '冷启动或上下文压缩恢复首选：单次调用按优先级与预算拉取当前角色的 Active Checkpoint、公共层及本角色硬约束（constraint/pinned）、相关踩坑记录（pitfall）与关键决策/事实。多角色记忆默认共享可读，并按本角色 > 公共层 > 其他角色加权排序且标明来源 role。',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: '当前 Agent 角色名（如 SE/ARCH/DEV/TEST/QA），省略默认 shared（公共层）',
          },
          task: {
            type: 'string',
            description: '当前任务描述或关键词，用于检索相关踩坑、决策与事实',
          },
          scope: {
            type: 'string',
            description: '当前涉及的模块/目录作用域（如 kernel/dsi、src/main/mcp）',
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
      handler: (args) => workspace.getContextBrief(args),
    },
    {
      name: 'search_memory',
      description:
        '多角色多词加权检索项目记忆。支持中英文分词加权、按 role/roles/type/scope/status 过滤；默认共享读取所有角色并按本角色 > 公共层 > 其他角色排序，仅返回 active 条目（传 status="all" 可看历史）。读取全文请用 get_entries + entryId。',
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
            description: '按大类过滤：constraint / pitfall / decision / fact / workflow（或中文别名）',
          },
          scope: { type: 'string', description: '按作用域加权匹配（如 src/main/mcp）' },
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
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
      },
      handler: (args) => workspace.searchMemory(args),
    },
    {
      name: 'save_memory',
      description:
        '保存可指导后续任务的长期记忆（红线约束 constraint、踩坑避雷 pitfall、关键决策 decision、环境事实 fact、流程经验 workflow）。传 role + type 时自动路由到对应角色目录及大类文档，不存在则自动创建（省略 role 写入共享目录）；一次性进度请用 save_checkpoint。更新旧条目传 entryId（无需记住原文档位置，可传 expectHash）。取代旧结论时传 supersedes 自动将旧条目置为 superseded。similar_entries 表示尚未写入，确认非重复后才传 allowSimilar=true。',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: '写入的目标角色目录（如 DEV/ARCH/TEST/QA；省略或传 shared 写入「共享」目录，不存在自动创建）',
          },
          category: VIEW_KEY_SCHEMA.category,
          document: VIEW_KEY_SCHEMA.document,
          title: { type: 'string', description: '使用后续任务能搜到的主题，如「记忆写入超时后的重试」，避免用日期或任务进度命名。' },
          content: { type: 'string', description: '写明适用条件和可执行结论，必要时补充原因或例外。' },
          type: {
            type: 'string',
            description: '记忆大类：constraint（红线与约束）/ pitfall（踩坑与避雷）/ decision（关键决策）/ fact（环境与事实）/ workflow（流程与经验）',
          },
          scope: { type: 'string', description: '适用模块/路径作用域，如 global、kernel/dsi、src/main/mcp' },
          source: { type: 'string', description: '证据来源（关联代码路径、文档路径、Commit 或 BUG/SR ID，如 src/main/mcp.js#L1501, BUG-012）；audit_memory 会自动校验文件是否存在' },
          status: {
            type: 'string',
            enum: ['active', 'superseded', 'archived'],
            description: '条目状态，新建默认 active',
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
          entryId: { type: 'string', description: '更新已有条目时传入，支持自动跨文档定位' },
          expectHash: { type: 'string', description: '乐观锁 hash，更新时推荐传入' },
          supersedes: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
            description: '可选，本次新结论取代的旧条目 ID（单个或数组），写入成功后自动将旧条目标为 superseded',
          },
          allowSimilar: { type: 'boolean', default: false },
        },
      },
      handler: (args) => workspace.saveMemory(args),
    },
    {
      name: 'save_checkpoint',
      description:
        '保存或按字段增量更新当前角色的短期工作现场（目标、已完成、当前状态、下一步、阻塞点、关注文件），用于上下文压缩恢复与跨会话续做，不污染长期记忆文档。按 (role, taskKey) 独立存储：未传字段保持原值，传 "" 可清空单个旧字段（如 blockers=""），传 clear=true 删除整条 checkpoint；不接受未定义参数或全空新建。',
      inputSchema: {
        type: 'object',
        properties: {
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
      description: '读取指定角色的工作现场 checkpoint；传 includePeers=true 可同时查看其他角色的协作进度，传 all=true 列出全部 checkpoint。',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', description: '角色名（省略默认 shared）' },
          taskKey: { type: 'string', description: '可选，指定任务 key；省略返回该角色最近更新的一条' },
          includePeers: { type: 'boolean', default: false, description: '是否同时返回其他角色的 checkpoint' },
          all: { type: 'boolean', default: false, description: '是否列出全部 checkpoint' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
      },
      handler: (args) => workspace.getCheckpoint(args),
    },
    {
      name: 'audit_memory',
      description:
        '确定性记忆体检（零 LLM 依赖）：按角色/大类/状态汇总记忆分布，扫出疑似重复条目、长期未命中（stale）条目、缺少 type/scope/tags 的不完整条目，以及已取代条目校验结果。适合作为记忆整理与 GUI 健康看板的数据源。',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', description: '可选，仅体检指定角色目录；省略体检全部角色' },
          staleDays: { type: 'integer', minimum: 1, default: 30, description: '超过多少天未命中判定为 stale，默认 30' },
          duplicateThreshold: { type: 'number', minimum: 0.3, maximum: 1, default: 0.65, description: '疑似重复标题相似度阈值，默认 0.65' },
          codeRoot: { type: 'string', description: '可选，代码仓库根目录；传入后用于校验相对路径 source 证据文件是否仍存在' },
        },
      },
      handler: (args) => workspace.auditMemory(args),
    },
    {
      name: 'get_entries',
      description:
        '获取结构化条目。默认只返回骨架（id/title/line/type/tags/chars/hash），不含正文；传 includeContent=true 返回完整字段。传 entryId 读取单条详情。支持 type/tag 过滤与 limit/offset 分页；includeTags=false 可省掉 tags 数组',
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
      description: '在指定分类下新增文件',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string', description: '文件名称（不含版本号）' },
        },
        required: ['category', 'name'],
      },
      handler: (args) => workspace.createFile(args.category, args.name),
    },
    {
      name: 'create_directory',
      description: '在指定分类下新增子目录（分类层级）',
      inputSchema: {
        type: 'object',
        properties: {
          category: VIEW_KEY_SCHEMA.category,
          name: { type: 'string', description: '目录名称' },
        },
        required: ['category', 'name'],
      },
      handler: (args) =>
        workspace.createDirectory(args.category, args.name),
    },
    {
      name: 'patch_entry',
      description:
        '结构化条目编辑。项目记忆的新增和更新优先用 save_memory，任务过程留在当前会话。新建用 operation=insert + title + fields（不需要 entryId）；更新用 operation=update 按字段合并；追加用 operation=append（仅限有 content 字段的类型）；删除用 operation=delete（含 ## 标题行，并同步调整评论行号）。仅最大版本、编辑状态。返回只含定位信息与 changed，不回传正文；insert 若命中相似标题会返回 similar',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          operation: {
            type: 'string',
            enum: ['update', 'insert', 'append', 'delete'],
            description:
              '默认 update；append 追加到 content 末尾；delete 删除整条（含标题行）',
          },
          entryId: {
            type: 'string',
            description: '条目 ID，update/append/delete 必填',
          },
          title: { type: 'string', description: '条目标题' },
          fields: {
            type: 'object',
            description:
              '要更新的字段；未传字段保持不变。字段用途与填写角色见 get_info.fieldGuide',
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
        '自由文本精确编辑：按 oldString 字面匹配替换为 newString（类似编辑器 edit）；默认要求唯一匹配，replaceAll=true 替换全部；仅最大版本、编辑状态',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          oldString: {
            type: 'string',
            description: '要替换的原文，字面匹配，需包含足够上下文以保证唯一',
          },
          newString: {
            type: 'string',
            description: '替换后的内容',
          },
          replaceAll: {
            type: 'boolean',
            description: '替换所有匹配，默认 false',
          },
        },
        required: ['category', 'document', 'oldString', 'newString'],
      },
      handler: (args) =>
        workspace.patchSource(args.category, args.document, args),
    },
    {
      name: 'iterate_document',
      description:
        '将文档迭代到下一个版本（需基线或评审状态），新版本为可编辑状态',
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
        '按文件视图 + 版本号读取原文；支持 offset/limit 行范围和 headingPath 章节读取。默认返回 content；numbered=true 时只返回带行号的 numbered（不再返回 content）',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
          offset: {
            type: 'number',
            description: '起始行号，从 1 开始；默认 1',
          },
          limit: {
            type: 'number',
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
        '已知文档时检索正文，可指定历史版本。返回命中行号、片段和上下文，单行默认截断到 500 字符，truncated 标记是否截断。',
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
      name: 'get_comments',
      description:
        '以文件视图 + 版本号为 Key 获取评论，含评论者角色 role、创建时间 createdAt 与更新时间 updatedAt',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: {
            type: 'string',
            description: '版本号，默认最大版本',
          },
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
      description: '在指定版本的源码行添加评审意见。版本化文档需处于评审状态，问题跟踪文档可在可编辑状态评论。可通过 get_info 查看当前操作。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          line: { type: 'number', description: '行号，从 1 开始' },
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
      description: '以文件视图 + 版本号为 Key 修改评论',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          commentId: { type: 'string', description: '评论 ID' },
          line: { type: 'number', description: '新的行号' },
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
      description: '以文件视图 + 版本号为 Key 删除评论',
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
      description:
        '查询指定版本的状态、评论数、创建和更新时间。省略 version 使用最新版本。需要字段或可执行操作时直接用 get_info。',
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
      description: '设置最大版本的状态（基线/评审）',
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
        '替换整份自由文本文档的 Markdown 正文。仅在确需全文覆盖时使用，局部修改用 patch_source。仅限最新可编辑版本。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
          content: {
            type: 'string',
            description: '新的 Markdown 原文',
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
      description: '删除文档（含全部版本，需文档处于可删除状态）',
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
        '删除分类目录（仅允许删除空目录；删除文档请用 delete_file）',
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
            default: 'markdown',
            description:
              'markdown 保留标题与空行（默认）；jsonl 原样按单换行追加/覆盖（不加 # 标题与空行），确保 transcript 与 transcript_full 严格 1:1 同行号对齐',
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
        '向文档当前可编辑版本目录保存或覆盖附件（图片：.png/.jpg/.jpeg/.webp/.gif/.svg/.bmp；工程文档与图表源码：.pdf/.csv/.tsv/.json/.yaml/.yml/.xml/.txt/.log/.drawio/.excalidraw/.puml/.plantuml；上限 10MB）。数据支持 sourcePath（同机本地路径）、dataBase64 或 textContent（仅文本/SVG）。版本化文档会写入独立版本目录 _vX.Y/，返回 Markdown 可直接写正文的 ./相对路径，无需关心版本号前缀。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          name: {
            type: 'string',
            description: '相对附件文件名或子路径，如 arch.png 或 images/arch.png（不能包含 .. 或 .md）',
          },
          sourcePath: {
            type: 'string',
            description: '可选，同机源文件绝对/相对路径（最省 token；与 dataBase64 / textContent 三选一）',
          },
          dataBase64: {
            type: 'string',
            description: '可选，Base64 编码字节内容或 data URL（跨机传图；与 sourcePath / textContent 三选一）',
          },
          textContent: {
            type: 'string',
            description: '可选，纯文本或 SVG 源码内容（仅限 .svg/.json/.yaml/.csv/.puml 等文本格式；三选一）',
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
      description: '列出文档指定版本（默认最新版本）目录下的所有附件及相对引用路径。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          version: { type: 'string', description: '版本号，默认最大版本' },
        },
        required: ['category', 'document'],
      },
      handler: (args) =>
        workspace.listAssets(args.category, args.document, args.version),
    },
    {
      name: 'read_asset',
      description:
        '读取文档附件内容：位图直接返回 MCP 原生 image 块供多模态模型看图；SVG 与文本附件返回原文；PDF 默认返回 Base64。省略 version 使用最新版本。',
      inputSchema: {
        type: 'object',
        properties: {
          ...VIEW_KEY_SCHEMA,
          name: { type: 'string', description: '附件相对路径（如 aaa.png 或 images/arch.svg）' },
          version: { type: 'string', description: '版本号，默认最大版本' },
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
      description: '删除最新可编辑版本目录中的指定附件（不影响历史版本目录中的原附件）。',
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
