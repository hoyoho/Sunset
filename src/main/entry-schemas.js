'use strict';

// 字段表：仅保留 key 与 label，供条目解析与配置直接引用
const SR_FIELDS = [
  { key: 'source', label: '来源 IR/场景/UC' },
  { key: 'method', label: '分解方法' },
  { key: 'type', label: '类型' },
  { key: 'priority', label: '优先级' },
  { key: 'description', label: 'SR 描述' },
  { key: 'acceptance', label: '验收标准' },
  { key: 'trace', label: '追溯' }
];

const AR_FIELDS = [
  { key: 'parentSr', label: '父 SR' },
  { key: 'allocationTarget', label: '分配目标' },
  { key: 'targetType', label: '目标类型' },
  { key: 'priority', label: '优先级' },
  { key: 'description', label: '需求描述' },
  { key: 'acceptance', label: '验收标准' },
  { key: 'designTrace', label: '设计追溯' },
  { key: 'dependency', label: '依赖/约束' }
];

const CASE_FIELDS = [
  { key: 'source', label: '来源SR/AC' },
  { key: 'level', label: '级别' },
  { key: 'type', label: '类型' },
  { key: 'factors', label: '因子组合' },
  { key: 'preconditions', label: '前置条件' },
  { key: 'steps', label: '步骤' },
  { key: 'expected', label: '预期结果' },
  { key: 'data', label: '测试数据' },
  { key: 'priority', label: '优先级' },
  { key: 'automation', label: '自动化' }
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
  { key: 'note', label: '备注' }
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
  { key: 'note', label: '备注' }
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
  { key: 'note', label: '备注' }
];

const MEMORY_FIELDS = [
  { key: 'type', label: '类型' },
  { key: 'content', label: '内容' },
  { key: 'tags', label: '标签' }
];

const COMMIT_FIELDS = [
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
  { key: 'risk', label: '风险/回滚' }
];

const TITLE_DESCRIPTION = '条目名称，写入文档的二级标题，用于快速识别。';

const TITLE_FIELD = {
  key: 'title',
  label: '标题',
  required: true,
  full: true,
  description: TITLE_DESCRIPTION
};

// 表单：字段顺序即 UI 顺序，required/full/textarea/default/owner/description 直接内联
const TEST_CASE_FORM = {
  typeId: 'test-case',
  title: '增加用例',
  fields: [
    TITLE_FIELD,
    {
      key: 'source',
      label: '来源SR/AC',
      required: true,
      full: false,
      textarea: false,
      description: '用例覆盖的系统需求或验收标准编号。'
    },
    {
      key: 'level',
      label: '级别',
      required: false,
      full: false,
      textarea: false,
      description: '用例级别，例如单元、集成、系统或验收。'
    },
    {
      key: 'type',
      label: '类型',
      required: false,
      full: false,
      textarea: false,
      description: '用例类型，例如功能、边界、异常或性能。'
    },
    {
      key: 'factors',
      label: '因子组合',
      required: false,
      full: false,
      textarea: false,
      description: '覆盖的输入因子与组合方式。'
    },
    {
      key: 'preconditions',
      label: '前置条件',
      required: false,
      full: true,
      textarea: false,
      description: '执行用例前需要满足的环境与数据条件。'
    },
    {
      key: 'steps',
      label: '步骤',
      required: true,
      full: true,
      textarea: true,
      description: '可复现的执行步骤，逐条描述。'
    },
    {
      key: 'expected',
      label: '预期结果',
      required: true,
      full: true,
      textarea: true,
      description: '期望的输出、状态或数据结果。'
    },
    {
      key: 'data',
      label: '测试数据',
      required: false,
      full: false,
      textarea: false,
      description: '执行用例使用的输入数据。'
    },
    {
      key: 'priority',
      label: '优先级',
      required: false,
      full: false,
      textarea: false,
      description: '执行优先级，例如高、中、低。'
    },
    {
      key: 'automation',
      label: '自动化',
      required: false,
      full: true,
      textarea: false,
      description: '自动化实现方式或是否已自动化。'
    }
  ]
};

const AR_FORM = {
  typeId: 'allocated-requirement',
  title: '增加分配需求',
  fields: [
    TITLE_FIELD,
    {
      key: 'parentSr',
      label: '父 SR',
      required: true,
      full: false,
      textarea: false,
      description: '本条分配需求对应的父级 SR 编号。'
    },
    {
      key: 'priority',
      label: '优先级',
      required: false,
      full: false,
      textarea: false,
      description: '实现优先级，例如高、中、低。'
    },
    {
      key: 'allocationTarget',
      label: '分配目标',
      required: true,
      full: false,
      textarea: false,
      description: '需求分配到的软件、硬件或模块。'
    },
    {
      key: 'targetType',
      label: '目标类型',
      required: false,
      full: false,
      textarea: false,
      default: 'module',
      description: '分配目标类型，默认 module。'
    },
    {
      key: 'description',
      label: '需求描述',
      required: true,
      full: true,
      textarea: true,
      description: '分配需求的完整描述。'
    },
    {
      key: 'acceptance',
      label: '验收标准',
      required: true,
      full: true,
      textarea: true,
      description: '可验证的验收条件。'
    },
    {
      key: 'designTrace',
      label: '设计追溯',
      required: false,
      full: true,
      textarea: false,
      description: '关联的详细设计章节或标识。'
    },
    {
      key: 'dependency',
      label: '依赖/约束',
      required: false,
      full: true,
      textarea: true,
      description: '实现依赖与外部约束。'
    }
  ]
};

const SR_FORM = {
  typeId: 'system-requirement',
  title: '增加系统需求',
  fields: [
    TITLE_FIELD,
    {
      key: 'source',
      label: '来源 IR/场景/UC',
      required: true,
      full: false,
      textarea: false,
      description: '该 SR 的来源初始需求、用户场景或用例编号。'
    },
    {
      key: 'method',
      label: '分解方法',
      required: false,
      full: false,
      textarea: false,
      description: '从来源需求分解到本条 SR 所采用的方法。'
    },
    {
      key: 'type',
      label: '类型',
      required: false,
      full: false,
      textarea: false,
      default: '功能',
      description: '需求类型，例如功能、性能、接口或约束。'
    },
    {
      key: 'priority',
      label: '优先级',
      required: false,
      full: false,
      textarea: false,
      description: '实现优先级，例如高、中、低。'
    },
    {
      key: 'description',
      label: 'SR 描述',
      required: true,
      full: true,
      textarea: true,
      description: '系统需求的完整描述。'
    },
    {
      key: 'acceptance',
      label: '验收标准',
      required: true,
      full: true,
      textarea: true,
      description: '可验证的验收条件。'
    },
    {
      key: 'trace',
      label: '追溯',
      required: false,
      full: true,
      textarea: false,
      description: '关联的原始需求与下游分配需求。'
    }
  ]
};

const ISSUE_FORM = {
  typeId: 'issue-record',
  title: '新增综合问题',
  fields: [
    TITLE_FIELD,
    {
      key: 'category',
      label: '问题类别',
      required: true,
      full: false,
      textarea: false,
      description: '问题类别，例如流程、环境、协作。'
    },
    {
      key: 'severity',
      label: '严重级别',
      required: false,
      full: false,
      textarea: false,
      description: '问题严重级别。'
    },
    {
      key: 'priority',
      label: '优先级',
      required: false,
      full: false,
      textarea: false,
      description: '问题处理优先级。'
    },
    {
      key: 'status',
      label: '状态',
      required: false,
      full: false,
      textarea: false,
      description: '问题当前处理状态。'
    },
    {
      key: 'versionCommit',
      label: '版本Commit ID',
      required: false,
      full: true,
      textarea: false,
      description: '问题对应的版本提交标识。'
    },
    {
      key: 'description',
      label: '问题描述',
      required: true,
      full: true,
      textarea: true,
      description: '问题的完整描述。'
    },
    {
      key: 'impact',
      label: '影响说明',
      required: false,
      full: true,
      textarea: true,
      description: '问题造成的影响。'
    },
    {
      key: 'closeCriteria',
      label: '关闭条件',
      required: false,
      full: true,
      textarea: true,
      description: '判定问题可关闭的条件。'
    },
    {
      key: 'requirement',
      label: '关联需求/用例',
      required: false,
      full: false,
      textarea: false,
      description: '问题关联的需求或用例。'
    },
    {
      key: 'commit',
      label: '关联提交',
      required: false,
      full: false,
      textarea: false,
      description: '问题关联的代码提交。'
    },
    {
      key: 'note',
      label: '备注',
      required: false,
      full: true,
      textarea: true,
      description: '补充说明。'
    }
  ]
};

const CHANGE_FORM = {
  typeId: 'change-request',
  title: '新增需求变更',
  fields: [
    {
      key: 'title',
      label: '标题',
      required: true,
      full: true,
      owner: 'QA、TEST、SE',
      description: TITLE_DESCRIPTION
    },
    {
      key: 'requirement',
      label: '关联需求/用例',
      required: false,
      full: false,
      textarea: false,
      owner: 'SE、TEST',
      description: '变更关联的需求或用例编号。'
    },
    {
      key: 'severity',
      label: '严重级别',
      required: false,
      full: false,
      textarea: false,
      owner: 'QA',
      description: '变更的严重级别。'
    },
    {
      key: 'priority',
      label: '优先级',
      required: false,
      full: false,
      textarea: false,
      owner: 'QA、SE',
      description: '变更处理优先级。'
    },
    {
      key: 'status',
      label: '状态',
      required: false,
      full: false,
      textarea: false,
      owner: 'SE、DEV、TEST、QA',
      description: '变更处理状态。'
    },
    {
      key: 'versionCommit',
      label: '版本Commit ID',
      required: false,
      full: true,
      textarea: false,
      owner: 'DEV',
      description: '承载该变更的版本提交标识。'
    },
    {
      key: 'reason',
      label: '变更原因',
      required: true,
      full: true,
      textarea: true,
      owner: 'QA、TEST、SE',
      description: '提出变更的原因与背景。'
    },
    {
      key: 'description',
      label: '变更内容',
      required: true,
      full: true,
      textarea: true,
      owner: 'SE',
      description: '变更的具体内容。'
    },
    {
      key: 'impact',
      label: '影响范围',
      required: true,
      full: true,
      textarea: true,
      owner: 'SE、TEST、QA',
      description: '变更影响的需求、设计与测试范围。'
    },
    {
      key: 'designImpact',
      label: '影响设计',
      required: false,
      full: true,
      textarea: true,
      owner: 'SE',
      description: '变更对架构与详细设计的影响。'
    },
    {
      key: 'solution',
      label: '变更方案',
      required: false,
      full: true,
      textarea: true,
      owner: 'SE、DEV',
      description: '实施变更的技术方案。'
    },
    {
      key: 'effectiveVersion',
      label: '生效版本',
      required: false,
      full: false,
      textarea: false,
      owner: 'SE、DEV',
      description: '变更生效的版本号。'
    },
    {
      key: 'commit',
      label: '关联提交',
      required: false,
      full: false,
      textarea: false,
      owner: 'DEV',
      description: '实现变更的代码提交 ID。'
    },
    {
      key: 'note',
      label: '备注',
      required: false,
      full: true,
      textarea: true,
      owner: 'SE、DEV、TEST、QA',
      description: '补充说明。'
    }
  ]
};

const BUG_FORM = {
  typeId: 'bug-record',
  title: '新增缺陷',
  fields: [
    {
      key: 'title',
      label: '标题',
      required: true,
      full: true,
      owner: 'TEST',
      description: TITLE_DESCRIPTION
    },
    {
      key: 'severity',
      label: '严重级别',
      required: false,
      full: false,
      textarea: false,
      owner: 'TEST',
      description: '缺陷严重程度。'
    },
    {
      key: 'priority',
      label: '优先级',
      required: false,
      full: false,
      textarea: false,
      owner: 'TEST、DEV',
      description: '缺陷修复优先级。'
    },
    {
      key: 'status',
      label: '状态',
      required: false,
      full: false,
      textarea: false,
      owner: 'TEST、DEV',
      description: '缺陷当前处理状态。'
    },
    {
      key: 'foundVersion',
      label: '发现版本',
      required: false,
      full: false,
      textarea: false,
      owner: 'TEST',
      description: '发现缺陷的版本。'
    },
    {
      key: 'fixVersion',
      label: '修复版本',
      required: false,
      full: false,
      textarea: false,
      owner: 'DEV',
      description: '修复缺陷的版本。'
    },
    {
      key: 'environment',
      label: '发现环境',
      required: false,
      full: false,
      textarea: false,
      owner: 'TEST',
      description: '发现问题时的软硬件环境。'
    },
    {
      key: 'requirement',
      label: '关联需求/用例',
      required: false,
      full: true,
      textarea: false,
      owner: 'TEST',
      description: '缺陷关联的需求或用例。'
    },
    {
      key: 'description',
      label: '问题描述',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '缺陷现象与影响的完整描述。'
    },
    {
      key: 'steps',
      label: '复现步骤',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '稳定复现缺陷的步骤。'
    },
    {
      key: 'expected',
      label: '期望结果',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '符合需求预期的结果。'
    },
    {
      key: 'actual',
      label: '实际结果',
      required: true,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '实际观察到的错误结果。'
    },
    {
      key: 'rootCause',
      label: '根因分析',
      required: false,
      full: true,
      textarea: true,
      owner: 'DEV',
      description: '缺陷根因分析，说明代码、配置或设计上的原因。'
    },
    {
      key: 'fix',
      label: '修复方案',
      required: false,
      full: true,
      textarea: true,
      owner: 'DEV',
      description: '修复缺陷的技术方案。'
    },
    {
      key: 'verification',
      label: '验证结果',
      required: false,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: 'TEST 对修复结果的验证结论和证据。'
    },
    {
      key: 'regression',
      label: '回归范围',
      required: false,
      full: true,
      textarea: true,
      owner: 'TEST',
      description: '修复后需要回归的功能范围。'
    },
    {
      key: 'commit',
      label: '关联提交',
      required: false,
      full: true,
      textarea: false,
      owner: 'DEV',
      description: '修复缺陷对应的代码提交 ID。'
    },
    {
      key: 'note',
      label: '备注',
      required: false,
      full: true,
      textarea: true,
      owner: 'TEST、DEV',
      description: '补充说明。'
    }
  ]
};

const MEMORY_FORM = {
  typeId: 'project-memory',
  title: '增加记忆',
  fields: [
    TITLE_FIELD,
    {
      key: 'type',
      label: '类型',
      required: false,
      full: false,
      textarea: false,
      description: '记忆类型，例如决策、约定或背景。'
    },
    {
      key: 'tags',
      label: '标签',
      required: false,
      full: false,
      textarea: false,
      description: '用于检索的标签，多个标签用逗号分隔。'
    },
    {
      key: 'content',
      label: '内容',
      required: true,
      full: true,
      textarea: true,
      description: '需要长期保留的项目记忆内容。'
    }
  ]
};

const COMMIT_FORM = {
  typeId: 'commit-record',
  title: '新增上库记录',
  sectionTitle: '上库记录',
  fields: [
    TITLE_FIELD,
    {
      key: 'ticket',
      label: '工单/变更 ID',
      required: true,
      full: false,
      textarea: false,
      description: '本次提交关联的工单或变更编号。'
    },
    {
      key: 'commit',
      label: 'Commit ID',
      required: true,
      full: false,
      textarea: false,
      description: '代码提交的唯一标识。'
    },
    {
      key: 'branch',
      label: '分支',
      required: true,
      full: true,
      textarea: false,
      description: '提交所在的分支名称。'
    },
    {
      key: 'message',
      label: 'Commit message',
      required: true,
      full: true,
      textarea: false,
      description: '提交说明的完整内容。'
    },
    {
      key: 'requirement',
      label: '关联 SR/AC',
      required: true,
      full: false,
      textarea: false,
      description: '本次提交实现的系统需求或验收标准。'
    },
    {
      key: 'bug',
      label: '关联 BUG',
      required: false,
      full: false,
      textarea: false,
      description: '本次提交修复的缺陷编号。'
    },
    {
      key: 'files',
      label: '变更文件/范围',
      required: true,
      full: true,
      textarea: true,
      description: '本次提交改动的文件或模块范围。'
    },
    {
      key: 'build',
      label: '构建/类型检查',
      required: true,
      full: false,
      textarea: false,
      description: '构建与类型检查结果。'
    },
    {
      key: 'unitTest',
      label: '单元测试',
      required: true,
      full: false,
      textarea: false,
      description: '单元测试执行结果。'
    },
    {
      key: 'regression',
      label: '回归/冒烟',
      required: false,
      full: false,
      textarea: false,
      description: '回归或冒烟测试结果。'
    },
    {
      key: 'staticCheck',
      label: '静态检查',
      required: false,
      full: false,
      textarea: false,
      description: '静态检查或代码扫描结果。'
    },
    {
      key: 'performance',
      label: '性能自查',
      required: false,
      full: false,
      textarea: false,
      description: '性能影响自查结论。'
    },
    {
      key: 'testCases',
      label: '新增/修改用例',
      required: false,
      full: false,
      textarea: false,
      description: '本次提交新增或修改的测试用例。'
    },
    {
      key: 'coverage',
      label: '覆盖率/未覆盖项',
      required: false,
      full: true,
      textarea: true,
      description: '测试覆盖率与未覆盖项说明。'
    },
    {
      key: 'trace',
      label: '追溯',
      required: true,
      full: true,
      textarea: false,
      description: '需求、缺陷与代码提交之间的追溯关系。'
    },
    {
      key: 'risk',
      label: '风险/回滚',
      required: false,
      full: true,
      textarea: true,
      description: '上线风险与回滚方案。'
    }
  ]
};

// 动作：供右键菜单与记录表单绑定，form 指向 forms 中的键
const TEST_CASE_ACTIONS = [
  { id: 'add-test-case', label: '增加条目', form: 'test-case', typeId: 'test-case' }
];

const AR_ACTIONS = [
  { id: 'add-allocated-requirement', label: '增加条目', form: 'allocated-requirement', typeId: 'allocated-requirement' }
];

const SR_ACTIONS = [
  { id: 'add-system-requirement', label: '增加条目', form: 'system-requirement', typeId: 'system-requirement' }
];

const MEMORY_ACTIONS = [
  { id: 'add-memory', label: '增加条目', form: 'memory-entry', typeId: 'project-memory', kind: 'memory-add' }
];

const COMMIT_ACTIONS = [
  { id: 'add-commit-record', label: '增加条目', form: 'commit-record', typeId: 'commit-record' }
];

const CHANGE_ACTIONS = [
  { id: 'add-change-request', label: '新增变更', form: 'change-request', typeId: 'change-request' }
];

const BUG_ACTIONS = [
  { id: 'add-bug-record', label: '新增缺陷', form: 'bug-record', typeId: 'bug-record' }
];

const ISSUE_RECORD_ACTIONS = [
  { id: 'add-issue-record', label: '新增问题', form: 'issue-record', typeId: 'issue-record' }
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
  CHANGE_ACTIONS,
  BUG_ACTIONS,
  ISSUE_RECORD_ACTIONS
};
