'use strict';

const { getType } = require('./document-types');
const { STATUS, STATUS_RANK } = require('./constants');
const { createError } = require('./errors');

function isRuleAllowed(typeId, ruleKey, status) {
  const rules = getType(typeId).rules || {};
  const list = rules[ruleKey] || [];
  return list.includes(status === undefined ? null : status);
}

function assertRule(typeId, ruleKey, status, message) {
  if (!isRuleAllowed(typeId, ruleKey, status)) {
    throw createError('E_STATUS', message || '当前状态不允许该操作');
  }
}

function assertCapability(typeId, capability, message) {
  const type = getType(typeId);
  if (!type.capabilities[capability]) {
    throw createError('E_CAPABILITY', message || `当前文档类型不支持 ${capability}`);
  }
}

function canForwardStatus(current, target) {
  if (!STATUS_RANK[current] || !STATUS_RANK[target]) return false;
  return STATUS_RANK[target] >= STATUS_RANK[current];
}

function assertForwardStatus(current, target) {
  if (!canForwardStatus(current, target)) {
    throw createError('E_STATUS_FLOW', `状态不能从 ${current} 流转到 ${target}`);
  }
}

function assertStatusFrom(typeId, current) {
  const type = getType(typeId);
  if (!(type.rules.statusFrom || []).includes(current)) {
    throw createError('E_STATUS', current === STATUS.STALE ? '非最大版本不可切换状态' : '当前状态不可切换状态');
  }
}

function isMcpStatus(status) {
  return status === STATUS.REVIEW || status === STATUS.BASELINE;
}

module.exports = {
  isRuleAllowed,
  assertRule,
  assertCapability,
  canForwardStatus,
  assertForwardStatus,
  assertStatusFrom,
  isMcpStatus
};
