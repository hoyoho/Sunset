const path = require('node:path');
const fs = require('node:fs/promises');

const META_DIR_NAME = '.sunset';

function isOutsideRoot(relative) {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

function resolveTargetAgainstRoot(root, targetPath) {
  return path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(root, targetPath);
}

function hasWindowsStreamSegment(relative) {
  if (process.platform !== 'win32' || !relative) return false;
  return relative
    .split(path.sep)
    .filter(Boolean)
    .some((segment) => segment.includes(':'));
}

function isMetaPath(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = resolveTargetAgainstRoot(root, targetPath);
  const relative = path.relative(root, target);

  if (!relative) return false;

  return relative
    .split(path.sep)
    .filter(Boolean)
    .some(
      (segment) =>
        segment
          .replace(/:.*$/, '')
          .replace(/[. ]+$/, '')
          .toLowerCase() === META_DIR_NAME
    );
}

function assertNotMetaPath(rootDir, targetPath) {
  if (isMetaPath(rootDir, targetPath)) {
    throw new Error('不能访问应用元数据目录');
  }
}

function resolveWithinRoot(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || typeof targetPath !== 'string') {
    throw new Error('参数无效');
  }

  const root = path.resolve(rootDir);
  const target = resolveTargetAgainstRoot(root, targetPath);
  const relative = path.relative(root, target);

  if (isOutsideRoot(relative)) {
    throw new Error('路径不在当前目录内');
  }
  if (hasWindowsStreamSegment(relative)) {
    throw new Error('路径包含非法字符');
  }

  return target;
}

async function assertRealPathWithinRoot(rootDir, targetPath, options = {}) {
  const allowMeta = options.allowMeta === true;
  const root = path.resolve(rootDir);
  const target = resolveTargetAgainstRoot(root, targetPath);
  if (!allowMeta) {
    assertNotMetaPath(root, target);
  }
  let realRoot;

  try {
    realRoot = await fs.realpath(root);
  } catch {
    realRoot = root;
  }

  let probe = target;

  while (true) {
    try {
      const real = await fs.realpath(probe);
      const relative = path.relative(realRoot, real);
      if (isOutsideRoot(relative)) {
        throw new Error('路径不在当前目录内');
      }
      if (!allowMeta) {
        assertNotMetaPath(realRoot, real);
      }
      return real;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        try {
          const stat = await fs.lstat(probe);
          if (stat.isSymbolicLink()) {
            throw new Error('路径不在当前目录内');
          }
        } catch (lstatError) {
          if (
            lstatError.code !== 'ENOENT' &&
            lstatError.code !== 'ENOTDIR'
          ) {
            throw lstatError;
          }
        }
        const parent = path.dirname(probe);
        if (parent === probe) throw new Error('路径不在当前目录内');
        probe = parent;
        continue;
      }
      throw error;
    }
  }
}

function resolveMarkdownPath(rootDir, filePath) {
  const target = resolveWithinRoot(rootDir, filePath);
  assertNotMetaPath(rootDir, target);
  if (!/\.(?:md|jsonl)$/i.test(target)) {
    throw new Error('仅支持 Markdown 或 JSONL 文档文件');
  }
  return target;
}

function pathKey(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
  return pathKey(left) === pathKey(right);
}

module.exports = {
  META_DIR_NAME,
  isOutsideRoot,
  isMetaPath,
  assertNotMetaPath,
  assertRealPathWithinRoot,
  resolveWithinRoot,
  resolveMarkdownPath,
  pathKey,
  samePath,
};
