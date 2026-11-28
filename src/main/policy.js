'use strict';

const { getType, resolveTypeId } = require('./document-types');
const { STATUS, STATUS_RANK, STATUS_LABELS } = require('./constants');

function computeGuiSourceEdit(type) {
  if (!type.structured) return type.capabilities.writeSource === true;
  if (type.versioned) return false;
  return type.capabilities.writeEntries === true;
}

function getCapabilities(typeId) {
  const type = getType(typeId);
  return {
    edit: type.capabilities.edit === true,
    comment: type.capabilities.comment === true,
    writeSource: type.capabilities.writeSource === true,
    writeEntries: type.capabilities.writeEntries === true,
    iterate: type.capabilities.iterate === true,
    snapshot: type.capabilities.snapshot === true,
    delete: type.capabilities.delete === true,
    createFile: type.capabilities.createFile !== false,
    createDirectory: type.capabilities.createDirectory === true,
    guiSourceEdit: computeGuiSourceEdit(type)
  };
}

function getTypeInfo(category, document) {
  const typeId = resolveTypeId(category, document);
  const type = getType(typeId);
  return {
    category,
    document: document || null,
    typeId,
    label: type.label,
    versioned: type.versioned,
    structured: type.structured,
    commentable: type.commentable,
    editMode: type.editMode,
    capabilities: getCapabilities(typeId)
  };
}

/** 默认状态：非最大版本 stale；版本化 baseline；非版本化 editable */
function defaultStatus(typeId, isMax) {
  if (!isMax) return STATUS.STALE;
  return getType(typeId).versioned ? STATUS.BASELINE : STATUS.EDITABLE;
}

/** GUI 状态下拉：当前状态及更高等级；stale 只有自身 */
function statusChoices(current) {
  if (current === STATUS.STALE) return [STATUS.STALE];
  const rank = STATUS_RANK[current] || 0;
  return Object.keys(STATUS_RANK)
    .filter((status) => STATUS_RANK[status] >= rank)
    .sort((a, b) => STATUS_RANK[a] - STATUS_RANK[b]);
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status;
}

module.exports = {
  computeGuiSourceEdit,
  getCapabilities,
  getTypeInfo,
  defaultStatus,
  statusChoices,
  statusLabel,
  STATUS,
  STATUS_LABELS
};
