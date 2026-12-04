'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const META_DIR_NAME = '.sunset';

/** 目标是否越出根目录：'..'、'../' 前缀或绝对路径均视为越界 */
function isOutsideRoot(rootDir, targetPath) {
  const relative = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/** 目标路径是否位于应用的 .sunset 元数据目录内 */
function isMetaPath(rootDir, targetPath) {
  const relative = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (!relative) return false;
  return relative
    .split(/[\\/]+/)
    .some((segment) => segment.toLowerCase() === META_DIR_NAME);
}

function assertNotMetaPath(rootDir, targetPath) {
  if (isMetaPath(rootDir, targetPath)) {
    throw new Error('不能访问应用元数据目录');
  }
}

/** 解析并校验目标路径位于根目录内，不做存在性与符号链接检查 */
function resolveWithinRoot(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || typeof targetPath !== 'string') {
    throw new Error('路径参数无效');
  }
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(rootAbs, targetPath);
  if (isOutsideRoot(rootAbs, targetAbs)) {
    throw new Error('路径不在当前目录内');
  }
  return targetAbs;
}

async function realpathOrNull(target) {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/**
 * 校验目标路径的真实路径位于根目录内：
 * 先 realpath 根目录，再从目标逐级上溯到最近的已存在祖先做 realpath 比对，
 * 防止符号链接把路径带出工程目录。
 */
async function assertRealPathWithinRoot(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || typeof targetPath !== 'string') {
    throw new Error('路径参数无效');
  }
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(rootAbs, targetPath);
  if (isOutsideRoot(rootAbs, targetAbs)) {
    throw new Error('路径不在当前目录内');
  }

  const realRoot = (await realpathOrNull(rootAbs)) || rootAbs;
  const missing = [];
  let probe = targetAbs;
  let realProbe = await realpathOrNull(probe);
  while (!realProbe) {
    if (probe === rootAbs || path.dirname(probe) === probe) {
      throw new Error('路径不在当前目录内');
    }
    missing.unshift(path.basename(probe));
    probe = path.dirname(probe);
    realProbe = await realpathOrNull(probe);
  }
  const resolved = path.resolve(realProbe, ...missing);
  if (isOutsideRoot(realRoot, resolved)) {
    throw new Error('路径不在当前目录内');
  }
  return targetAbs;
}

/** 解析 Markdown 文件路径：校验越界、元数据目录与 .md 后缀 */
function resolveMarkdownPath(rootDir, targetPath) {
  const resolved = resolveWithinRoot(rootDir, targetPath);
  assertNotMetaPath(rootDir, resolved);
  if (!resolved.toLowerCase().endsWith('.md')) {
    throw new Error('仅支持 Markdown 文件');
  }
  return resolved;
}

module.exports = {
  META_DIR_NAME,
  isOutsideRoot,
  isMetaPath,
  assertNotMetaPath,
  assertRealPathWithinRoot,
  resolveWithinRoot,
  resolveMarkdownPath
};
