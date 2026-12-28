'use strict';

const path = require('node:path');
const files = require('./files');
const { getTypeForFolderPath } = require('./document-types');
const { assertNotTimedOut } = require('./storage/write-queue');
const { canTransitionStatus } = require('./policy');
const { diffLines } = require('./diff');
const { diffAssetDirs } = require('./storage/assets');
const { analyzeTraceability } = require('./traceability');
const { entriesView } = require('./structured-entries');
const { getEntryConfig } = require('./entry-configs');
const {
  requireCapability,
  requireStateCapability,
} = require('./access-policy');

function createWorkspaceReviewOps(ctx) {
  const {
    getRoot,
    folderOf,
    categoryKey,
    safeName,
    versionState,
    projectDocuments,
    statusLabel,
    fileTimes,
    notify,
  } = ctx;

  return {
    async diffVersions(category, document, options = {}) {
      const { root, versions, target: toTarget } = await versionState(
        category,
        document,
        options.toVersion
      );

      let fromTarget = null;
      if (options.fromVersion) {
        fromTarget = versions.find(
          (item) => item.version === String(options.fromVersion)
        );
        if (!fromTarget) {
          throw Object.assign(
            new Error(`版本不存在：${options.fromVersion}`),
            {
              code: 'VERSION_NOT_FOUND',
              recovery: { tool: 'get_info', verbose: true },
            }
          );
        }
      } else {
        const index = versions.findIndex(
          (item) => item.version === toTarget.version
        );
        fromTarget = index >= 0 ? versions[index + 1] || null : null;
        if (!fromTarget) {
          throw Object.assign(new Error('没有可用于对比的上一版本'), {
            code: 'NO_PREVIOUS_VERSION',
            recovery: { tool: 'get_info', verbose: true },
          });
        }
      }

      const [fromContent, toContent, assetChanges] = await Promise.all([
        files.readMarkdownText(root, fromTarget.filePath),
        files.readMarkdownText(root, toTarget.filePath),
        diffAssetDirs(
          root,
          path.dirname(fromTarget.filePath),
          path.dirname(toTarget.filePath)
        ),
      ]);

      const diff = diffLines(fromContent, toContent, {
        context: options.context,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        fromVersion: fromTarget.version,
        toVersion: toTarget.version,
        ...diff,
        assetChanges,
      };
    },

    async checkTraceability(options = {}) {
      const root = getRoot();
      const records = [];

      for await (const {
        category,
        document,
        typeId,
        latest,
      } of projectDocuments(root)) {
        if (typeId === 'project-memory' || typeId === 'session-archive') continue;
        const config = getEntryConfig(typeId);
        if (!config) continue;

        const content = await files.readMarkdownText(root, latest.filePath);
        const entries = entriesView(content, config);
        for (const entry of entries) {
          records.push({
            id: entry.id,
            typeId,
            category,
            document,
            version: latest.version,
            title: entry.title,
            line: entry.line,
            fields: entry.fields,
          });
        }
      }

      return analyzeTraceability(records, { entryId: options.entryId });
    },

    async iterateDocument(category, document) {
      const root = getRoot();
      const folder = folderOf(category, document);
      requireCapability(root, folder, 'iterate');

      const state = await files.getDocumentState(root, folder);
      const status = state.status || 'baseline';
      requireStateCapability(
        root,
        folder,
        status,
        'canIterate',
        '当前状态不可迭代'
      );

      const result = await files.iterateFolder(root, folder);

      notify({
        kind: 'iterate',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: result.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: result.version,
        sourceVersion: result.sourceVersion,
        fileName: result.fileName,
      };
    },

    async getComments(category, document, version) {
      const { root, target } = await versionState(
        category,
        document,
        version
      );
      const data = await files.readMarkdown(root, target.filePath);

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        fileName: target.fileName,
        comments: data.comments,
      };
    },

    async addComment(category, document, args = {}) {
      const { root, folder, target, max, status } = await versionState(
        category,
        document,
        args.version
      );
      const caps = requireCapability(root, folder, 'comment', status);
      if (!caps.state.canAddComment) {
        const allowedStatuses = getTypeForFolderPath(root, folder).rules.addComment;
        const recovery = { tool: 'get_info', currentStatus: status, allowedStatuses };
        if (
          target.version === max.version &&
          caps.state.mcpCanSetStatus &&
          caps.mcpTools.includes('set_status') &&
          caps.mcpStatusTo.includes('review') &&
          allowedStatuses.includes('review') &&
          canTransitionStatus(status, 'review')
        ) {
          recovery.optionalTransition = {
            when: '仅当本次任务已授权将该文档送审时使用。',
            tool: 'set_status',
            arguments: { category, document, status: 'review' },
          };
        }
        throw Object.assign(
          new Error(`当前状态 ${status} 不可添加评论；允许评论的状态为 ${allowedStatuses.join('、')}。`),
          { code: 'STATE_NOT_ALLOWED', recovery }
        );
      }

      const lineNumber = Math.trunc(Number(args.line));
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!Number.isFinite(lineNumber) || lineNumber < 1) {
        throw new Error('line 需为从 1 开始的行号');
      }
      if (!text) throw new Error('评论内容不能为空');

      const data = await files.readMarkdown(root, target.filePath);
      const lines = (data.content || '').split('\n');
      const lineCount = Math.max(lines.length, 1);
      if (lineNumber > lineCount) {
        throw new Error(`行号超出范围（1-${lineCount}）`);
      }
      const line = lineNumber;
      const sourceLine = lines[line - 1] ?? '';
      const quote =
        typeof args.quote === 'string' && args.quote.trim()
          ? args.quote.trim()
          : sourceLine.trim().replace(/\s+/g, ' ').slice(0, 60);

      const comments = Array.isArray(data.comments)
        ? data.comments.slice()
        : [];
      const role =
        typeof args.role === 'string' && args.role.trim()
          ? args.role.trim()
          : 'agent';
      const comment = {
        id: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        line,
        quote,
        text,
        role,
      };
      comments.push(comment);

      assertNotTimedOut();
      const saved = await files.saveComments(
        root,
        target.filePath,
        comments
      );
      const stored =
        (saved.comments || []).find((item) => item.id === comment.id) ??
        comment;

      notify({
        kind: 'comments',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        comment: stored,
        commentCount: comments.length,
      };
    },

    async updateComment(category, document, args = {}) {
      const { root, folder, target, status } = await versionState(
        category,
        document,
        args.version
      );
      requireCapability(root, folder, 'comment');
      requireStateCapability(
        root,
        folder,
        status,
        'canModifyComment',
        '当前状态不可修改评论'
      );

      const data = await files.readMarkdown(root, target.filePath);
      const comments = Array.isArray(data.comments)
        ? data.comments.slice()
        : [];
      const index = comments.findIndex(
        (item) => item.id === String(args.commentId)
      );
      if (index === -1) throw new Error('评论不存在');

      const comment = { ...comments[index] };

      if (args.line !== undefined) {
        const lineNumber = Math.trunc(Number(args.line));
        if (!Number.isFinite(lineNumber) || lineNumber < 1) {
          throw new Error('line 需为从 1 开始的行号');
        }
        const lineCount = Math.max(
          (data.content || '').split('\n').length,
          1
        );
        if (lineNumber > lineCount) {
          throw new Error(`行号超出范围（1-${lineCount}）`);
        }
        comment.line = lineNumber;
      }

      if (args.text !== undefined) {
        const text = String(args.text).trim();
        if (!text) throw new Error('评论内容不能为空');
        comment.text = text;
      }

      if (args.quote !== undefined) {
        comment.quote = String(args.quote).trim();
      }

      if (args.role !== undefined) {
        comment.role = String(args.role).trim();
      }

      comments[index] = comment;
      assertNotTimedOut();
      const saved = await files.saveComments(
        root,
        target.filePath,
        comments
      );
      const stored =
        (saved.comments || []).find((item) => item.id === comment.id) ??
        comment;

      notify({
        kind: 'comments',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        comment: stored,
        commentCount: comments.length,
      };
    },

    async deleteComment(category, document, args = {}) {
      const { root, folder, target, status } = await versionState(
        category,
        document,
        args.version
      );
      requireCapability(root, folder, 'comment');
      requireStateCapability(
        root,
        folder,
        status,
        'canModifyComment',
        '当前状态不可删除评论'
      );

      const data = await files.readMarkdown(root, target.filePath);
      const comments = Array.isArray(data.comments) ? data.comments : [];
      const next = comments.filter(
        (item) => item.id !== String(args.commentId)
      );
      if (next.length === comments.length) {
        throw new Error('评论不存在');
      }

      assertNotTimedOut();
      await files.saveComments(root, target.filePath, next);

      notify({
        kind: 'comments',
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        commentCount: next.length,
      };
    },

    async getStatus(category, document, version) {
      const { root, target, status } = await versionState(
        category,
        document,
        version
      );

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        status,
        label: statusLabel(status),
        commentCount: await files.countComments(root, target.filePath),
        ...(await fileTimes(target.filePath)),
      };
    },

    async setStatus(category, document, status) {
      const { root, folder, max, status: currentStatus } = await versionState(
        category,
        document
      );
      const caps = requireStateCapability(
        root,
        folder,
        currentStatus,
        'mcpCanSetStatus',
        '当前状态不可设置状态'
      );
      if (!(caps.mcpStatusTo || []).includes(status)) {
        throw new Error('状态只能设置为基线或评审');
      }
      if (!canTransitionStatus(currentStatus, status)) {
        throw new Error('状态只能向更高优先级切换，如需编辑请先迭代');
      }
      assertNotTimedOut();
      const result = await files.setDocumentState(root, folder, status);

      notify({
        kind: 'status',
        category: categoryKey(category),
        document: safeName(document, '文档'),
      });

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: max.version,
        status: result.status,
        label: statusLabel(result.status),
      };
    },
  };
}

module.exports = { createWorkspaceReviewOps };
