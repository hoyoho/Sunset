'use strict';

function field(key, label, options = {}) {
  return { key, label, ...options };
}

const FIELDS = {
  'system-requirement': [
    field('source', '来源 IR/场景/UC', { description: '该 SR 的来源初始需求、用户场景或用例编号。' }),
    field('method', '分解方法', { description: '从来源需求分解到本条 SR 所采用的方法。' }),
    field('type', '类型', { description: '需求类型，例如功能、性能、接口或约束。' }),
    field('priority', '优先级', { description: '实现优先级，例如高、中、低。' }),
    field('description', 'SR 描述', { full: true, textarea: true, description: '系统需求的完整描述。' }),
    field('acceptance', '验收标准', { full: true, textarea: true, description: '可验证的验收条件。' }),
    field('trace', '追溯', { full: true, description: '关联的原始需求与下游分配需求。' })
  ],
  'allocated-requirement': [
    field('parentSr', '父 SR', { description: '本条分配需求对应的父级 SR 编号。' }),
    field('allocationTarget', '分配目标', { description: '需求分配到的软件、硬件或模块。' }),
    field('targetType', '目标类型', { default: 'module', description: '分配目标类型，默认 module。' }),
    field('priority', '优先级', { description: '实现优先级，例如高、中、低。' }),
    field('description', '需求描述', { full: true, textarea: true, description: '分配需求的完整描述。' }),
    field('acceptance', '验收标准', { full: true, textarea: true, description: '可验证的验收条件。' }),
    field('designTrace', '设计追溯', { full: true, description: '关联的详细设计章节或标识。' }),
    field('dependency', '依赖/约束', { full: true, textarea: true, description: '实现依赖与外部约束。' })
  ],
  'test-case': [
    field('source', '来源SR/AC', { description: '用例覆盖的系统需求或验收标准编号。' }),
    field('level', '级别', { description: '用例级别，例如单元、集成、系统或验收。' }),
    field('type', '类型', { description: '用例类型，例如功能、边界、异常或性能。' }),
    field('factors', '因子组合', { description: '覆盖的输入因子与组合方式。' }),
    field('preconditions', '前置条件', { full: true, description: '执行用例前需要满足的环境与数据条件。' }),
    field('steps', '步骤', { full: true, textarea: true, description: '可复现的执行步骤，逐条描述。' }),
    field('expected', '预期结果（输出/状态/数据）', { full: true, textarea: true, description: '期望的输出、状态或数据结果。' }),
    field('data', '测试数据', { description: '执行用例使用的输入数据。' }),
    field('priority', '优先级', { description: '执行优先级，例如高、中、低。' }),
    field('automation', '自动化', { full: true, description: '自动化实现方式或是否已自动化。' })
  ],
  'project-memory': [
    field('type', '类型', { description: '记忆类型，例如决策、约定或背景。' }),
    field('content', '内容', { full: true, textarea: true, description: '需要长期保留的项目记忆内容。' }),
    field('tags', '标签', { description: '用于检索的标签，多个标签用逗号分隔。' })
  ],
  'commit-record': [
    field('ticket', '工单/变更 ID', { description: '本次提交关联的工单或变更编号。' }),
    field('commit', 'Commit ID', { description: '代码提交的唯一标识。' }),
    field('branch', '分支', { full: true, description: '提交所在的分支名称。' }),
    field('message', 'Commit message', { full: true, description: '提交说明的完整内容。' }),
    field('requirement', '关联 SR/AC', { description: '本次提交实现的系统需求或验收标准。' }),
    field('bug', '关联 BUG', { description: '本次提交修复的缺陷编号。' }),
    field('files', '变更文件/范围', { full: true, textarea: true, description: '本次提交改动的文件或模块范围。' }),
    field('build', '构建/类型检查', { description: '构建与类型检查结果。' }),
    field('unitTest', '单元测试', { description: '单元测试执行结果。' }),
    field('regression', '回归/冒烟', { description: '回归或冒烟测试结果。' }),
    field('staticCheck', '静态检查', { description: '静态检查或代码扫描结果。' }),
    field('performance', '性能自查', { description: '性能影响自查结论。' }),
    field('testCases', '新增/修改用例', { description: '本次提交新增或修改的测试用例。' }),
    field('coverage', '覆盖率/未覆盖项', { full: true, textarea: true, description: '测试覆盖率与未覆盖项说明。' }),
    field('trace', '追溯', { full: true, description: '需求、缺陷与代码提交之间的追溯关系。' }),
    field('risk', '风险/回滚', { full: true, textarea: true, description: '上线风险与回滚方案。' })
  ],
  'change-request': [
    field('requirement', '关联需求/用例', { description: '变更关联的需求或用例编号。' }),
    field('severity', '严重级别', { description: '变更的严重级别。' }),
    field('priority', '优先级', { description: '变更处理优先级。' }),
    field('status', '状态', { description: '变更处理状态。' }),
    field('versionCommit', '版本Commit ID', { full: true, description: '承载该变更的版本提交标识。' }),
    field('reason', '变更原因', { full: true, textarea: true, description: '提出变更的原因与背景。' }),
    field('description', '变更内容', { full: true, textarea: true, description: '变更的具体内容。' }),
    field('impact', '影响范围', { full: true, textarea: true, description: '变更影响的需求、设计与测试范围。' }),
    field('designImpact', '影响设计', { full: true, textarea: true, description: '变更对架构与详细设计的影响。' }),
    field('solution', '变更方案', { full: true, textarea: true, description: '实施变更的技术方案。' }),
    field('effectiveVersion', '生效版本', { description: '变更生效的版本号。' }),
    field('commit', '关联提交', { description: '实现变更的代码提交 ID。' }),
    field('note', '备注', { full: true, textarea: true, description: '补充说明。' })
  ],
  'bug-record': [
    field('severity', '严重级别', { description: '缺陷严重程度。' }),
    field('priority', '优先级', { description: '缺陷修复优先级。' }),
    field('status', '状态', { description: '缺陷当前处理状态。' }),
    field('foundVersion', '发现版本', { description: '发现缺陷的版本。' }),
    field('fixVersion', '修复版本', { description: '修复缺陷的版本。' }),
    field('environment', '发现环境', { description: '发现问题时的软硬件环境。' }),
    field('requirement', '关联需求/用例', { full: true, description: '缺陷关联的需求或用例。' }),
    field('description', '问题描述', { full: true, textarea: true, description: '缺陷现象与影响的完整描述。' }),
    field('steps', '复现步骤', { full: true, textarea: true, description: '稳定复现缺陷的步骤。' }),
    field('expected', '期望结果', { full: true, textarea: true, description: '符合需求预期的结果。' }),
    field('actual', '实际结果', { full: true, textarea: true, description: '实际观察到的错误结果。' }),
    field('rootCause', '根因分析', { full: true, textarea: true, description: '缺陷根因分析，说明代码、配置或设计上的原因。' }),
    field('fix', '修复方案', { full: true, textarea: true, description: '修复缺陷的技术方案。' }),
    field('verification', '验证结果', { full: true, textarea: true, description: 'TEST 对修复结果的验证结论和证据。' }),
    field('regression', '回归范围', { full: true, textarea: true, description: '修复后需要回归的功能范围。' }),
    field('commit', '关联提交', { full: true, description: '修复缺陷对应的代码提交 ID。' }),
    field('note', '备注', { full: true, textarea: true, description: '补充说明。' })
  ],
  'issue-record': [
    field('category', '问题类别', { description: '问题类别，例如流程、环境、协作。' }),
    field('severity', '严重级别', { description: '问题严重级别。' }),
    field('priority', '优先级', { description: '问题处理优先级。' }),
    field('status', '状态', { description: '问题当前处理状态。' }),
    field('versionCommit', '版本Commit ID', { full: true, description: '问题对应的版本提交标识。' }),
    field('description', '问题描述', { full: true, textarea: true, description: '问题的完整描述。' }),
    field('impact', '影响说明', { full: true, textarea: true, description: '问题造成的影响。' }),
    field('closeCriteria', '关闭条件', { full: true, textarea: true, description: '判定问题可关闭的条件。' }),
    field('requirement', '关联需求/用例', { description: '问题关联的需求或用例。' }),
    field('commit', '关联提交', { description: '问题关联的代码提交。' }),
    field('note', '备注', { full: true, textarea: true, description: '补充说明。' })
  ]
};

const REQUIRED = {
  'test-case': ['source', 'steps', 'expected'],
  'system-requirement': ['source', 'description', 'acceptance'],
  'allocated-requirement': ['parentSr', 'allocationTarget', 'description', 'acceptance'],
  'change-request': ['reason', 'description', 'impact'],
  'bug-record': ['description', 'steps', 'expected', 'actual'],
  'issue-record': ['category', 'description'],
  'project-memory': ['content'],
  'commit-record': ['ticket', 'commit', 'branch', 'message', 'requirement', 'files', 'build', 'unitTest', 'trace']
};

const FORM_KEYS = {
  'test-case': ['source', 'level', 'type', 'factors', 'preconditions', 'steps', 'expected', 'data', 'priority', 'automation'],
  'allocated-requirement': ['parentSr', 'priority', 'allocationTarget', 'targetType', 'description', 'acceptance', 'designTrace', 'dependency'],
  'system-requirement': ['source', 'method', 'type', 'priority', 'description', 'acceptance', 'trace'],
  'project-memory': ['type', 'tags', 'content'],
  'commit-record': ['ticket', 'commit', 'branch', 'message', 'requirement', 'bug', 'files', 'build', 'unitTest', 'regression', 'staticCheck', 'performance', 'testCases', 'coverage', 'trace', 'risk'],
  'change-request': ['requirement', 'severity', 'priority', 'status', 'versionCommit', 'reason', 'description', 'impact', 'designImpact', 'solution', 'effectiveVersion', 'commit', 'note'],
  'bug-record': ['severity', 'priority', 'status', 'foundVersion', 'fixVersion', 'environment', 'requirement', 'description', 'steps', 'expected', 'actual', 'rootCause', 'fix', 'verification', 'regression', 'commit', 'note'],
  'issue-record': ['category', 'severity', 'priority', 'status', 'versionCommit', 'description', 'impact', 'closeCriteria', 'requirement', 'commit', 'note']
};

const FORM_TITLES = {
  'test-case': '增加用例',
  'allocated-requirement': '增加分配需求',
  'system-requirement': '增加系统需求',
  'project-memory': '增加记忆',
  'commit-record': '新增上库记录',
  'change-request': '新增需求变更',
  'bug-record': '新增缺陷',
  'issue-record': '新增综合问题'
};

const ACTION_LABELS = {
  'test-case': '增加条目',
  'allocated-requirement': '增加条目',
  'system-requirement': '增加条目',
  'project-memory': '增加条目',
  'commit-record': '增加条目',
  'change-request': '新增变更',
  'bug-record': '新增缺陷',
  'issue-record': '新增问题'
};

const OWNERS = {
  'change-request': {
    title: ['QA', 'TEST', 'SE'],
    requirement: ['SE', 'TEST'],
    severity: ['QA'],
    priority: ['QA', 'SE'],
    status: ['SE', 'DEV', 'TEST', 'QA'],
    versionCommit: ['DEV'],
    reason: ['QA', 'TEST', 'SE'],
    description: ['SE'],
    impact: ['SE', 'TEST', 'QA'],
    designImpact: ['SE'],
    solution: ['SE', 'DEV'],
    effectiveVersion: ['SE', 'DEV'],
    commit: ['DEV'],
    note: ['SE', 'DEV', 'TEST', 'QA']
  },
  'bug-record': {
    title: ['TEST'],
    severity: ['TEST'],
    priority: ['TEST', 'DEV'],
    status: ['TEST', 'DEV'],
    foundVersion: ['TEST'],
    fixVersion: ['DEV'],
    environment: ['TEST'],
    requirement: ['TEST'],
    description: ['TEST'],
    steps: ['TEST'],
    expected: ['TEST'],
    actual: ['TEST'],
    rootCause: ['DEV'],
    fix: ['DEV'],
    verification: ['TEST'],
    regression: ['TEST'],
    commit: ['DEV'],
    note: ['TEST', 'DEV']
  }
};

const TITLE_DESCRIPTION = '条目名称，写入文档的二级标题，用于快速识别。';

function getFieldDefinitions(typeId) {
  return FIELDS[typeId] || [];
}

function getField(typeId, key) {
  return getFieldDefinitions(typeId).find((item) => item.key === key) || null;
}

function getFieldLabel(typeId, key) {
  if (key === 'title') return '标题';
  const item = getField(typeId, key);
  return item ? item.label : key;
}

function getForm(typeId) {
  const keys = FORM_KEYS[typeId];
  if (!keys) return null;
  const required = REQUIRED[typeId] || [];
  const owners = OWNERS[typeId] || {};
  const fields = [{
    key: 'title',
    label: '标题',
    required: true,
    full: true,
    description: TITLE_DESCRIPTION
  }];
  for (const key of keys) {
    const definition = getField(typeId, key);
    if (!definition) continue;
    fields.push({
      key,
      label: definition.label,
      required: required.includes(key),
      full: definition.full === true,
      textarea: definition.textarea === true,
      ...(definition.default ? { default: definition.default } : {}),
      ...(owners[key] ? { owner: owners[key] } : {}),
      description: definition.description || ''
    });
  }
  return {
    typeId,
    title: FORM_TITLES[typeId] || '新增条目',
    action: ACTION_LABELS[typeId] || '增加条目',
    fields
  };
}

function getFieldGuide(typeId) {
  const form = getForm(typeId);
  if (!form) return [];
  return form.fields.map((item) => ({
    form: form.title,
    key: item.key,
    label: item.label,
    required: item.required === true,
    ...(item.owner ? { owner: item.owner } : {}),
    ...(item.description ? { description: item.description } : {})
  }));
}

module.exports = {
  FIELDS,
  REQUIRED,
  FORM_KEYS,
  FORM_TITLES,
  ACTION_LABELS,
  OWNERS,
  getFieldDefinitions,
  getField,
  getFieldLabel,
  getForm,
  getFieldGuide
};
