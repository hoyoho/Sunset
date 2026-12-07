const path = require('node:path');
const { isOutsideRoot } = require('./storage/paths');
const {
  DEFAULT_FOLDERS,
  STATUS_LABELS,
  getDocumentType,
  getTypeForFolderPath,
} = require('./document-types');

function getInitialFolders() {
  return DEFAULT_FOLDERS.slice();
}

function includesStatus(list, status) {
  return Array.isArray(list) && list.includes(status);
}

const STATUS_TRANSITIONS = {
  editable: ['review'],
  review: ['baseline'],
};

function canTransitionStatus(current, next) {
  if (!current || !next) return false;
  if (current === next) return true;

  const allowed = STATUS_TRANSITIONS[current];
  return Array.isArray(allowed) && allowed.includes(next);
}

function getStateCapabilities(type, status) {
  const rules = type.rules || {};
  const current = status ?? null;

  return {
    status: current,
    canCreateDocument: includesStatus(rules.createDocument, current),
    canIterate:
      Boolean(type.versioned) && includesStatus(rules.iterate, current),
    canWriteSource: includesStatus(rules.writeSource, current),
    canWriteEntries: includesStatus(rules.writeEntries, current),
    canAddComment: includesStatus(rules.addComment, current),
    canModifyComment: includesStatus(rules.modifyComment, current),
    canDeleteDocument: includesStatus(rules.deleteDocument, current),
    canSetStatus: includesStatus(rules.statusFrom, current),
    mcpCanSetStatus: includesStatus(rules.statusFrom, current),
  };
}

function resolveCapabilities(type) {
  const capabilities = type.capabilities || {};
  const editMode = type.editMode || 'free-text';
  // 人用的源码模式：自由文本按 writeSource；
  // 非版本化结构化文档的正文就是条目表，按 writeEntries。
  // 版本化结构化文档不开放（评论行号与快照语义耦合）。
  const guiSourceEdit =
    (editMode === 'free-text' && capabilities.writeSource === true) ||
    (editMode === 'structured' &&
      type.versioned === false &&
      capabilities.writeEntries === true);

  return {
    ...capabilities,
    createDirectory: capabilities.createDirectory === true,
    guiSourceEdit,
  };
}

function getFieldGuide(type) {
  const guide = [];

  for (const [formId, form] of Object.entries(type.forms || {})) {
    for (const field of form.fields || []) {
      guide.push({
        form: formId,
        key: field.key,
        label: field.label,
        required: Boolean(field.required),
        owner: field.owner || '',
        description: field.description || '',
      });
    }
  }

  return guide;
}

function getTypeInfo(category, document) {
  const type = getDocumentType(category, document);

  return {
    typeId: type.id,
    editMode: type.editMode || 'free-text',
    versioned: type.versioned,
    capabilities: resolveCapabilities(type),
    rules: type.rules,
    statuses: type.statuses,
    actions: type.actions || [],
    forms: type.forms || {},
    fieldGuide: getFieldGuide(type),
    mcpTools: type.mcpTools || [],
  };
}

function isCategoryNode(rootDir, folderPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(folderPath);
  const relative = path.relative(root, target);

  if (!relative || isOutsideRoot(relative)) {
    return false;
  }

  return relative.split(path.sep).filter(Boolean).length <= 1;
}

function getCapabilities(rootDir, folderPath, status) {
  const type = getTypeForFolderPath(rootDir, folderPath);
  const actions = isCategoryNode(rootDir, folderPath)
    ? type.categoryActions || []
    : type.actions || [];

  return {
    typeId: type.id,
    editMode: type.editMode || 'free-text',
    versioned: type.versioned,
    capabilities: resolveCapabilities(type),
    state: getStateCapabilities(type, status),
    actions,
    forms: type.forms || {},
    fieldGuide: getFieldGuide(type),
    statuses: type.statuses,
    statusLabels: STATUS_LABELS,
    mcpStatusTo: type.rules?.mcpStatusTo || [],
    mcpTools: type.mcpTools || [],
  };
}

module.exports = {
  getInitialFolders,
  getTypeInfo,
  getCapabilities,
  canTransitionStatus,
};
