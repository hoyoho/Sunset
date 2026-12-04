'use strict';

const path = require('node:path');
const { isOutsideRoot } = require('./storage/paths');
const {
  DEFAULT_FOLDERS,
  getDocumentType,
  getTypeForFolderPath
} = require('./document-types');

// 单向状态流转：编辑 -> 评审 -> 基线；同状态视为可流转
const STATUS_TRANSITIONS = {
  editable: ['review'],
  review: ['baseline']
};

function canTransitionStatus(current, next) {
  if (!current || !next) return false;
  if (current === next) return true;
  const allowed = STATUS_TRANSITIONS[current];
  return Array.isArray(allowed) && allowed.includes(next);
}

/** 能力补全：createDirectory 默认关闭，GUI 源码编辑按编辑模式推导 */
function resolveCapabilities(type) {
  const base = type.capabilities || {};
  let guiSourceEdit;
  if (type.editMode !== 'structured') {
    guiSourceEdit = base.writeSource === true;
  } else if (type.versioned) {
    guiSourceEdit = false;
  } else {
    guiSourceEdit = base.writeEntries === true;
  }
  return {
    edit: base.edit === true,
    comment: base.comment === true,
    writeSource: base.writeSource === true,
    writeEntries: base.writeEntries === true,
    iterate: base.iterate === true,
    snapshot: base.snapshot === true,
    delete: base.delete === true,
    createFile: base.createFile === true,
    createDirectory: base.createDirectory === true,
    guiSourceEdit
  };
}

/** 状态能力：current 为 null 表示分类级判断，用于新建文档 */
function getStateCapabilities(type, status) {
  const rules = type.rules || {};
  const current = status === undefined || status === null || status === '' ? null : status;
  const allows = (key) => (rules[key] || []).includes(current);
  const canSetStatus = current !== null
    && current !== 'stale'
    && (rules.statusFrom || []).includes(current);
  return {
    canWriteSource: allows('writeSource'),
    canWriteEntries: allows('writeEntries'),
    canAddComment: allows('addComment'),
    canModifyComment: allows('modifyComment'),
    canIterate: type.versioned === true && allows('iterate'),
    canDeleteDocument: allows('deleteDocument'),
    canSetStatus,
    canCreateDocument: (rules.createDocument || []).includes(null),
    mcpCanSetStatus: canSetStatus
  };
}

/** 字段指南：把各表单字段拉平为 form/key/label/required/owner/description */
function getFieldGuide(type) {
  const guide = [];
  for (const form of Object.values(type.forms || {})) {
    for (const field of form.fields || []) {
      const item = {
        form: form.title,
        key: field.key,
        label: field.label,
        required: field.required === true
      };
      if (field.owner) item.owner = field.owner;
      if (field.description) item.description = field.description;
      guide.push(item);
    }
  }
  return guide;
}

/** 目录是否为分类级节点（相对路径只有一段） */
function isCategoryNode(rootDir, folderPath) {
  if (typeof rootDir !== 'string' || typeof folderPath !== 'string') return false;
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(rootAbs, folderPath);
  if (isOutsideRoot(rootAbs, targetAbs)) return false;
  const relative = path.relative(rootAbs, targetAbs);
  if (!relative) return false;
  return relative.split(path.sep).filter(Boolean).length === 1;
}

/**
 * 类型信息：同时兼容 MCP 的 (category, document) 与工作区的 (rootDir, folderPath)。
 * 第一个参数是绝对路径时按路径解析，否则按分类/文档名解析。
 */
function getTypeInfo(category, document) {
  const type = typeof category === 'string' && path.isAbsolute(category)
    ? getTypeForFolderPath(category, document)
    : getDocumentType(category, document);
  return {
    typeId: type.id,
    versioned: type.versioned,
    editMode: type.editMode,
    capabilities: resolveCapabilities(type),
    rules: type.rules,
    statuses: type.statuses,
    actions: type.actions || [],
    forms: type.forms || {},
    mcpTools: type.mcpTools || []
  };
}

/** 路径级能力：分类节点用 categoryActions，文档节点用 actions */
function getCapabilities(rootDir, folderPath, status) {
  const type = getTypeForFolderPath(rootDir, folderPath);
  const category = isCategoryNode(rootDir, folderPath);
  return {
    typeId: type.id,
    versioned: type.versioned,
    editMode: type.editMode,
    capabilities: resolveCapabilities(type),
    state: getStateCapabilities(type, status),
    statuses: type.statuses,
    actions: category ? (type.categoryActions || []) : (type.actions || []),
    forms: type.forms || {},
    fieldGuide: getFieldGuide(type),
    mcpTools: type.mcpTools || [],
    rules: type.rules,
    mcpStatusTo: (type.rules && type.rules.mcpStatusTo) || []
  };
}

function getInitialFolders() {
  return DEFAULT_FOLDERS.slice();
}

module.exports = {
  getInitialFolders,
  getTypeInfo,
  getCapabilities,
  canTransitionStatus
};
