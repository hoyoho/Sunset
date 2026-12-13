const SR_FIELDS = [
  { key: 'source', label: '来源 IR/场景/UC' },
  { key: 'method', label: '分解方法' },
  { key: 'type', label: '类型' },
  { key: 'priority', label: '优先级' },
  { key: 'description', label: 'SR 描述' },
  { key: 'acceptance', label: '验收标准' },
  { key: 'trace', label: '追溯' },
];

const AR_FIELDS = [
  { key: 'parentSr', label: '父 SR' },
  { key: 'allocationTarget', label: '分配目标' },
  { key: 'targetType', label: '目标类型' },
  { key: 'priority', label: '优先级' },
  { key: 'description', label: '需求描述' },
  { key: 'acceptance', label: '验收标准' },
  { key: 'designTrace', label: '设计追溯' },
  { key: 'dependency', label: '依赖/约束' },
];

const CASE_FIELDS = [
  { key: 'source', label: '来源SR/AC' },
  { key: 'level', label: '级别' },
  { key: 'type', label: '类型' },
  { key: 'factors', label: '因子组合' },
  { key: 'preconditions', label: '前置条件' },
  { key: 'steps', label: '步骤' },
  { key: 'expected', label: '预期结果（输出/状态/数据）' },
  { key: 'data', label: '测试数据' },
  { key: 'priority', label: '优先级' },
  { key: 'automation', label: '自动化' },
];

const MEMORY_FIELDS = [
  { key: 'type', label: '类型' },
  { key: 'scope', label: '作用域' },
  { key: 'status', label: '状态' },
  { key: 'pinned', label: '置顶' },
  { key: 'source', label: '证据来源' },
  { key: 'content', label: '内容' },
  { key: 'tags', label: '标签' },
  { key: 'supersededBy', label: '替代条目' },
  { key: 'updatedAt', label: '更新时间' },
];

const COMMIT_FIELDS = [
  { key: 'title', label: '标题' },
  { key: 'ticket', label: '工单/变更 ID' },
  { key: 'commit', label: 'Commit ID' },
  { key: 'branch', label: '分支' },
  { key: 'message', label: 'Commit message' },
  { key: 'requirement', label: '关联 SR/AC' },
  { key: 'bug', label: '关联 BUG' },
  { key: 'files', label: '变更文件/范围' },
  { key: 'build', label: '构建/类型检查' },
  { key: 'unitTest', label: '单元测试' },
  { key: 'regression', label: '回归/冒烟' },
  { key: 'staticCheck', label: '静态检查' },
  { key: 'performance', label: '性能自查' },
  { key: 'testCases', label: '新增/修改用例' },
  { key: 'coverage', label: '覆盖率/未覆盖项' },
  { key: 'trace', label: '追溯' },
  { key: 'risk', label: '风险/回滚' },
];

const TEST_CASE_FORM = {
  title: '增加用例',
  fields: [
    { key: 'title', label: '标题', required: true, full: true },
    { key: 'source', label: '来源SR/AC', required: true },
    { key: 'level', label: '级别' },
    { key: 'type', label: '类型' },
    { key: 'factors', label: '因子组合' },
    { key: 'preconditions', label: '前置条件', full: true },
    {
      key: 'steps',
      label: '步骤',
      required: true,
      full: true,
      textarea: true,
    },
    {
      key: 'expected',
      label: '预期结果',
      required: true,
      full: true,
      textarea: true,
    },
    { key: 'data', label: '测试数据' },
    { key: 'priority', label: '优先级' },
    { key: 'automation', label: '自动化', full: true },
  ],
};

const AR_FORM = {
  title: '增加分配需求',
  fields: [
    { key: 'title', label: '标题', required: true, full: true },
    { key: 'parentSr', label: '父 SR', required: true },
    { key: 'priority', label: '优先级' },
    {
      key: 'allocationTarget',
      label: '分配目标',
      required: true,
    },
    { key: 'targetType', label: '目标类型', default: 'module' },
    {
      key: 'description',
      label: '需求描述',
      required: true,
      full: true,
      textarea: true,
    },
    {
      key: 'acceptance',
      label: '验收标准',
      required: true,
      full: true,
      textarea: true,
    },
    { key: 'designTrace', label: '设计追溯', full: true },
    {
      key: 'dependency',
      label: '依赖/约束',
      full: true,
      textarea: true,
    },
  ],
};

const SR_FORM = {
  title: '增加系统需求',
  fields: [
    { key: 'title', label: '标题', required: true, full: true },
    { key: 'source', label: '来源 IR/场景/UC', required: true },
    { key: 'method', label: '分解方法' },
    { key: 'type', label: '类型', default: '功能' },
    { key: 'priority', label: '优先级' },
    {
      key: 'description',
      label: 'SR 描述',
      required: true,
      full: true,
      textarea: true,
    },
    {
      key: 'acceptance',
      label: '验收标准',
      required: true,
      full: true,
      textarea: true,
    },
    { key: 'trace', label: '追溯', full: true },
  ],
};

const MEMORY_FORM = {
  title: '增加记忆',
  fields: [
    { key: 'title', label: '标题', required: true, full: true },
    {
      key: 'type',
      label: '类型',
      description: '推荐大类：constraint（红线与约束）/ pitfall（踩坑与避雷）/ decision（关键决策）/ fact（环境与事实）/ workflow（流程与经验）',
    },
    {
      key: 'scope',
      label: '作用域',
      description: '模块或目录范围，默认 global',
    },
    { key: 'tags', label: '标签' },
    {
      key: 'source',
      label: '证据来源',
      description: '关联的代码路径、文档路径、Commit 或 BUG/SR ID（如 src/main/mcp.js#L1501, BUG-012）',
    },
    {
      key: 'pinned',
      label: '置顶',
      description: '填写 true 表示核心红线常驻上下文简报',
    },
    {
      key: 'content',
      label: '内容',
      required: true,
      full: true,
      textarea: true,
    },
  ],
};

const COMMIT_FORM = {
  title: '新增上库记录',
  sectionTitle: '上库记录',
  fields: [
    { key: 'title', label: '标题', required: true, full: true },
    { key: 'ticket', label: '工单/变更 ID', required: true },
    { key: 'commit', label: 'Commit ID', required: true },
    { key: 'branch', label: '分支', required: true, full: true },
    { key: 'message', label: 'Commit message', required: true, full: true },
    { key: 'requirement', label: '关联 SR/AC', required: true },
    { key: 'bug', label: '关联 BUG' },
    {
      key: 'files',
      label: '变更文件/范围',
      required: true,
      full: true,
      textarea: true,
    },
    { key: 'build', label: '构建/类型检查', required: true },
    { key: 'unitTest', label: '单元测试', required: true },
    { key: 'regression', label: '回归/冒烟' },
    { key: 'staticCheck', label: '静态检查' },
    { key: 'performance', label: '性能自查' },
    { key: 'testCases', label: '新增/修改用例' },
    {
      key: 'coverage',
      label: '覆盖率/未覆盖项',
      full: true,
      textarea: true,
    },
    { key: 'trace', label: '追溯', required: true, full: true },
    { key: 'risk', label: '风险/回滚', full: true, textarea: true },
  ],
};

const TEST_CASE_ACTIONS = [
  {
    id: 'add-test-case',
    label: '增加条目',
    form: 'test-case',
    typeId: 'test-case',
  },
];

const AR_ACTIONS = [
  {
    id: 'add-allocated-requirement',
    label: '增加条目',
    form: 'allocated-requirement',
    typeId: 'allocated-requirement',
  },
];

const SR_ACTIONS = [
  {
    id: 'add-system-requirement',
    label: '增加条目',
    form: 'system-requirement',
    typeId: 'system-requirement',
  },
];

const MEMORY_ACTIONS = [
  {
    id: 'add-memory',
    label: '增加条目',
    kind: 'memory-add',
    form: 'memory-entry',
    typeId: 'project-memory',
  },
];

const COMMIT_ACTIONS = [
  {
    id: 'add-record',
    label: '增加条目',
    form: 'commit-record',
    typeId: 'commit-record',
  },
];

const CHANGE_FIELDS = [
  { key: 'requirement', label: '关联需求/用例' },
  { key: 'severity', label: '严重级别' },
  { key: 'priority', label: '优先级' },
  { key: 'status', label: '状态' },
  { key: 'versionCommit', label: '版本Commit ID' },
  { key: 'reason', label: '变更原因' },
  { key: 'description', label: '变更内容' },
  { key: 'impact', label: '影响范围' },
  { key: 'designImpact', label: '影响设计' },
  { key: 'solution', label: '变更方案' },
  { key: 'effectiveVersion', label: '生效版本' },
  { key: 'commit', label: '关联提交' },
  { key: 'note', label: '备注' },
];

const BUG_FIELDS = [
  { key: 'severity', label: '严重级别' },
  { key: 'priority', label: '优先级' },
  { key: 'status', label: '状态' },
  { key: 'foundVersion', label: '发现版本' },
  { key: 'fixVersion', label: '修复版本' },
  { key: 'environment', label: '发现环境' },
  { key: 'requirement', label: '关联需求/用例' },
  { key: 'description', label: '问题描述' },
  { key: 'steps', label: '复现步骤' },
  { key: 'expected', label: '期望结果' },
  { key: 'actual', label: '实际结果' },
  { key: 'rootCause', label: '根因分析' },
  { key: 'fix', label: '修复方案' },
  { key: 'verification', label: '验证结果' },
  { key: 'regression', label: '回归范围' },
  { key: 'commit', label: '关联提交' },
  { key: 'note', label: '备注' },
];

const ISSUE_FIELDS = [
  { key: 'category', label: '问题类别' },
  { key: 'severity', label: '严重级别' },
  { key: 'priority', label: '优先级' },
  { key: 'status', label: '状态' },
  { key: 'versionCommit', label: '版本Commit ID' },
  { key: 'description', label: '问题描述' },
  { key: 'impact', label: '影响说明' },
  { key: 'closeCriteria', label: '关闭条件' },
  { key: 'requirement', label: '关联需求/用例' },
  { key: 'commit', label: '关联提交' },
  { key: 'note', label: '备注' },
];

const CHANGE_FORM = {
  title: '新增需求变更',
  fields: [
    {
      key: 'title',
      label: '标题',
      required: true,
      full: true,
      owner: 'QA、TEST、SE',
      description: '变更标题，简要说明变更对象和目的。',
    },
    {
      key: 'requirement',
      label: '关联需求/用例',
      owner: 'SE、TEST',
      description: '关联的需求、用例或验收项 ID。',
    },
    {
      key: 'severity',
      label: '严重级别',
      owner: 'QA',
      description: '变更影响的严重程度，用于评估处理优先级。',
    },
    {
      key: 'priority',
      label: '优先级',
      owner: 'QA、SE',
      description: '建议处理优先级，可由 QA 和 SE 确认。',
    },
    {
      key: 'status',
      label: '状态',
      owner: 'SE、DEV、TEST、QA',
      description: '变更当前处理状态，如提出、分析中、已批准、已实施、已验证。',
    },
    {
      key: 'versionCommit',
      label: '版本Commit ID',
      full: true,
      owner: 'DEV',
      description: '变更实际进入的版本或对应提交 ID。',
    },
    {
      key: 'reason',
      label: '变更原因',
      required: true,
      full: true,
      textarea: true,
      owner: 'QA、TEST、SE',
      description: '提出变更的原因，如需求调整、缺陷规避、外部约束。',
    },
    {
      key: 'description',
      label: '变更内容',
      required: true,
      full: true,
      textarea: true,
      owner: 'SE',
      description: '变更的具体内容，说明需要修改什么。',
    },
    {
      key: 'impact',
      label: '影响范围',
      required: true,
      full: true,
      textarea: true,
      owner: 'SE、TEST、QA',
      description: '变更对需求、设计、代码、测试和交付的影响范围。',
    },
    {
      key: 'designImpact',
      label: '影响设计',
      full: true,
      textarea: true,
      owner: 'SE',
      description: '变更对架构、接口、数据或详细设计的影响。',
    },
    {
      key: 'solution',
      label: '变更方案',
      full: true,
      textarea: true,
      owner: 'SE、DEV',
      description: '变更实现方案和技术路线。',
    },
    {
      key: 'effectiveVersion',
      label: '生效版本',
      owner: 'SE、DEV',
      description: '变更计划生效的版本。',
    },
    {
      key: 'commit',
      label: '关联提交',
      owner: 'DEV',
      description: '变更对应的代码提交 ID。',
    },
    {
      key: 'note',
      label: '备注',
      full: true,
      textarea: true,
      owner: 'SE、DEV、TEST、QA',
      description: '补充说明、决策记录或沟通信息。',
    },
  ],
};

const BUG_FORM = {
  title: '新增缺陷',
  fields: [
    {
      key: 'title',
      label: '标题',
      required: true,
      full: true,
      owner: 'TEST',
      description: '缺陷标题，简要说明异常现象和影响。',
    },
    {
      key: 'severity',
      label: '严重级别',
      owner: 'TEST',
      description: '缺陷严重程度，用于评估影响范围和处理优先级。',
    },
    {
      key: 'priority',
      label: '优先级',
      owner: 'TEST、DEV',
      description: '建议修复优先级，最终可由 DEV 或负责人确认。',
    },
    {
      key: 'status',
      label: '状态',
      owner: 'TEST、DEV',
      description: '缺陷当前处理状态，如新建、修复中、待验证、已关闭。',
    },
    {
      key: 'foundVersion',
      label: '发现版本',
      owner: 'TEST',
      description: '发现缺陷的软件版本或构建号。',
    },
    {
      key: 'fixVersion',
      label: '修复版本',
      owner: 'DEV',
      description: '计划或实际修复缺陷的版本。',
    },
    {
      key: 'environment',
      label: '发现环境',
      owner: 'TEST',
      description: '发现缺陷的环境，如操作系统、硬件、配置或部署方式。',
    },
    {
      key: 'requirement',
      label: '关联需求/用例',
      full: true,
      owner: 'TEST',
      description: '关联的需求、用例或验收项 ID。',
    },
    {
      key: 'description',
      label: '问题描述',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '缺陷现象、影响和触发条件的概述。',
    },
    {
      key: 'steps',
      label: '复现步骤',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '可重复执行的最小复现步骤。',
    },
    {
      key: 'expected',
      label: '期望结果',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '按需求或设计应得到的结果。',
    },
    {
      key: 'actual',
      label: '实际结果',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '实际观察到的错误结果或异常。',
    },
    {
      key: 'rootCause',
      label: '根因分析',
      full: true,
      textarea: true,
      owner: 'DEV',
      description: '缺陷根因分析，说明代码、配置或设计上的原因。',
    },
    {
      key: 'fix',
      label: '修复方案',
      full: true,
      textarea: true,
      owner: 'DEV',
      description: '修复方案和修改范围。',
    },
    {
      key: 'verification',
      label: '验证结果',
      full: true,
      textarea: true,
      owner: 'TEST',
      description: 'TEST 对修复结果的验证结论和证据。',
    },
    {
      key: 'regression',
      label: '回归范围',
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '需要回归的模块、用例或风险范围。',
    },
    {
      key: 'commit',
      label: '关联提交',
      full: true,
      owner: 'DEV',
      description: '修复缺陷对应的代码提交 ID。',
    },
    {
      key: 'note',
      label: '备注',
      full: true,
      textarea: true,
      owner: 'TEST、DEV',
      description: '其他补充信息或沟通记录。',
    },
  ],
};

const ISSUE_FORM = {
  title: '新增综合问题',
  fields: [
    { key: 'title', label: '标题', required: true, full: true },
    { key: 'category', label: '问题类别', required: true },
    { key: 'severity', label: '严重级别' },
    { key: 'priority', label: '优先级' },
    { key: 'status', label: '状态' },
    { key: 'versionCommit', label: '版本Commit ID', full: true },
    {
      key: 'description',
      label: '问题描述',
      required: true,
      full: true,
      textarea: true,
    },
    { key: 'impact', label: '影响说明', full: true, textarea: true },
    { key: 'closeCriteria', label: '关闭条件', full: true, textarea: true },
    { key: 'requirement', label: '关联需求/用例' },
    { key: 'commit', label: '关联提交' },
    { key: 'note', label: '备注', full: true, textarea: true },
  ],
};

const CHANGE_ACTIONS = [
  {
    id: 'add-change',
    label: '新增变更',
    form: 'change-request',
    typeId: 'change-request',
  },
];

const BUG_ACTIONS = [
  {
    id: 'add-bug',
    label: '新增缺陷',
    form: 'bug-record',
    typeId: 'bug-record',
  },
];

const ISSUE_RECORD_ACTIONS = [
  {
    id: 'add-issue',
    label: '新增问题',
    form: 'issue-record',
    typeId: 'issue-record',
  },
];

module.exports = {
  SR_FIELDS,
  AR_FIELDS,
  CASE_FIELDS,
  ISSUE_FIELDS,
  CHANGE_FIELDS,
  BUG_FIELDS,
  MEMORY_FIELDS,
  COMMIT_FIELDS,
  TEST_CASE_FORM,
  AR_FORM,
  SR_FORM,
  ISSUE_FORM,
  CHANGE_FORM,
  BUG_FORM,
  MEMORY_FORM,
  COMMIT_FORM,
  TEST_CASE_ACTIONS,
  AR_ACTIONS,
  SR_ACTIONS,
  MEMORY_ACTIONS,
  COMMIT_ACTIONS,
  ISSUE_RECORD_ACTIONS,
  CHANGE_ACTIONS,
  BUG_ACTIONS,
};
