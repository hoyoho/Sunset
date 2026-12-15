'use strict';

const path = require('node:path');
const files = require('./files');
const { requireCapability } = require('./access-policy');
const {
  saveAssetFile,
  listAssetFiles,
  readAssetFile,
  deleteAssetFile,
} = require('./storage/assets');

function createWorkspaceAssetOps(ctx) {
  const {
    categoryKey,
    safeName,
    versionState,
    assertNotTimedOut,
    notify,
  } = ctx;

  return {
    async saveAsset(category, document, args = {}) {
      const catKey = categoryKey(category);
      const docName = safeName(document, '文档');
      const { root, folder, target } = await versionState(category, document);
      requireCapability(root, folder, 'edit');
      await files.assertWritableLatest(root, target.filePath);
      assertNotTimedOut?.();

      const versionDir = path.dirname(target.filePath);
      const saved = await saveAssetFile(root, versionDir, args.name, {
        sourcePath: args.sourcePath,
        dataBase64: args.dataBase64,
        textContent: args.textContent,
        overwrite: args.overwrite !== false,
      });

      notify({
        kind: 'asset',
        category: catKey,
        document: docName,
        version: target.version,
        name: saved.name,
      });

      return {
        status: 'saved',
        category: catKey,
        document: docName,
        version: target.version,
        ...saved,
      };
    },

    async listAssets(category, document, version) {
      const { root, target } = await versionState(category, document, version);
      const versionDir = path.dirname(target.filePath);
      const assets = await listAssetFiles(root, versionDir);

      return {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        total: assets.length,
        assets,
      };
    },

    async readAsset(category, document, args = {}) {
      const { root, target } = await versionState(
        category,
        document,
        args.version
      );
      const versionDir = path.dirname(target.filePath);
      const asset = await readAssetFile(root, versionDir, args.name);

      const meta = {
        category: categoryKey(category),
        document: safeName(document, '文档'),
        version: target.version,
        name: asset.name,
        relativePath: asset.relativePath,
        mimeType: asset.mimeType,
        kind: asset.kind,
        bytes: asset.bytes,
        sha256: asset.sha256,
      };

      if (asset.kind === 'image' && !asset.spec.isText) {
        return {
          __mcpContent: [
            { type: 'text', text: JSON.stringify(meta) },
            {
              type: 'image',
              data: asset.buffer.toString('base64'),
              mimeType: asset.mimeType,
            },
          ],
        };
      }

      if (asset.spec.isText) {
        return {
          ...meta,
          textContent: asset.buffer.toString('utf8'),
        };
      }

      return {
        ...meta,
        ...(args.includeBase64 !== false
          ? { dataBase64: asset.buffer.toString('base64') }
          : {}),
      };
    },

    async deleteAsset(category, document, args = {}) {
      const catKey = categoryKey(category);
      const docName = safeName(document, '文档');
      const { root, folder, target } = await versionState(category, document);
      requireCapability(root, folder, 'edit');
      await files.assertWritableLatest(root, target.filePath);
      assertNotTimedOut?.();

      const versionDir = path.dirname(target.filePath);
      const deleted = await deleteAssetFile(root, versionDir, args.name);
      notify({
        kind: 'asset',
        category: catKey,
        document: docName,
        version: target.version,
        name: deleted.name,
      });

      return {
        category: catKey,
        document: docName,
        version: target.version,
        ...deleted,
      };
    },
  };
}

module.exports = { createWorkspaceAssetOps };
