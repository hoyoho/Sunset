'use strict';

const path = require('node:path');
const fsNative = require('node:fs');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const {
  isOutsideRoot,
  resolveWithinRoot,
  assertNotMetaPath,
  assertRealPathWithinRoot,
  samePath,
} = require('./paths');
const { normalizeName } = require('./names');
const { writeFileAtomic } = require('./atomic');
const { assertNotTimedOut } = require('./write-queue');
const { isVersionDirName } = require('./versions');

const MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10MB

const ASSET_TYPES = {
  '.png': { kind: 'image', mimeType: 'image/png', isText: false },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg', isText: false },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg', isText: false },
  '.webp': { kind: 'image', mimeType: 'image/webp', isText: false },
  '.gif': { kind: 'image', mimeType: 'image/gif', isText: false },
  '.bmp': { kind: 'image', mimeType: 'image/bmp', isText: false },
  '.svg': { kind: 'image', mimeType: 'image/svg+xml', isText: true },
  '.pdf': { kind: 'binary', mimeType: 'application/pdf', isText: false },
  '.csv': { kind: 'text', mimeType: 'text/csv', isText: true },
  '.tsv': { kind: 'text', mimeType: 'text/tab-separated-values', isText: true },
  '.json': { kind: 'text', mimeType: 'application/json', isText: true },
  '.yaml': { kind: 'text', mimeType: 'text/yaml', isText: true },
  '.yml': { kind: 'text', mimeType: 'text/yaml', isText: true },
  '.xml': { kind: 'text', mimeType: 'application/xml', isText: true },
  '.txt': { kind: 'text', mimeType: 'text/plain', isText: true },
  '.log': { kind: 'text', mimeType: 'text/plain', isText: true },
  '.drawio': { kind: 'text', mimeType: 'application/xml', isText: true },
  '.excalidraw': { kind: 'text', mimeType: 'application/json', isText: true },
  '.puml': { kind: 'text', mimeType: 'text/plain', isText: true },
  '.plantuml': { kind: 'text', mimeType: 'text/plain', isText: true },
};

const SUPPORTED_EXTENSIONS = Object.keys(ASSET_TYPES).join(', ');

function normalizeAssetName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('缺少附件名称 name');
  }

  let normalized = name.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+|\/+$/g, '');
  if (!normalized) {
    throw new Error('缺少附件名称 name');
  }

  const rawSegments = normalized.split('/');
  const cleanSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i].trim();
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error(`附件路径不合法：${name}`);
    }
    cleanSegments.push(
      normalizeName(seg, { field: i === rawSegments.length - 1 ? '附件名称' : '附件目录' })
    );
  }

  const fileName = cleanSegments[cleanSegments.length - 1];
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.md' || ext === '.jsonl') {
    throw new Error('附件不能使用 .md 或 .jsonl 扩展名');
  }
  const spec = ASSET_TYPES[ext];
  if (!spec) {
    throw new Error(`不支持的附件格式「${ext || '(无扩展名)'}」，允许：${SUPPORTED_EXTENSIONS}`);
  }

  return {
    relPath: cleanSegments.join('/'),
    segments: cleanSegments,
    fileName,
    ext,
    spec,
  };
}

function validateAssetBuffer(ext, spec, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('附件内容不能为空');
  }
  if (buffer.length > MAX_ASSET_BYTES) {
    throw new Error(`附件大小不能超过 ${MAX_ASSET_BYTES / (1024 * 1024)}MB`);
  }

  if (ext === '.png') {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buffer.length < 8 || !buffer.subarray(0, 8).equals(pngSig)) {
      throw new Error('PNG 文件头校验失败');
    }
    return;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    if (
      buffer.length < 3 ||
      buffer[0] !== 0xff ||
      buffer[1] !== 0xd8 ||
      buffer[2] !== 0xff
    ) {
      throw new Error('JPEG 文件头校验失败');
    }
    return;
  }
  if (ext === '.gif') {
    const head = buffer.subarray(0, 6).toString('ascii');
    if (head !== 'GIF87a' && head !== 'GIF89a') {
      throw new Error('GIF 文件头校验失败');
    }
    return;
  }
  if (ext === '.webp') {
    if (
      buffer.length < 12 ||
      buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw new Error('WebP 文件头校验失败');
    }
    return;
  }
  if (ext === '.bmp') {
    if (buffer.length < 2 || buffer.subarray(0, 2).toString('ascii') !== 'BM') {
      throw new Error('BMP 文件头校验失败');
    }
    return;
  }
  if (ext === '.pdf') {
    if (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('PDF 文件头校验失败');
    }
    return;
  }
  if (ext === '.svg') {
    if (buffer.includes(0x00)) {
      throw new Error('SVG 内容不能包含二进制空字节');
    }
    const text = buffer.toString('utf8');
    if (!/<svg\b/i.test(text)) {
      throw new Error('SVG 内容必须包含 <svg> 根元素');
    }
    return;
  }
  if (spec.isText && buffer.includes(0x00)) {
    throw new Error(`文本附件 ${ext} 不能包含二进制空字节`);
  }
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsNative.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function encodeMarkdownAssetPath(relPath) {
  return String(relPath || '')
    .split('/')
    .map((seg) =>
      seg.replace(/[\s()#?<>%"\\]/g, (ch) => {
        const code = ch.charCodeAt(0);
        return code < 0x80
          ? `%${code.toString(16).toUpperCase().padStart(2, '0')}`
          : encodeURIComponent(ch);
      })
    )
    .join('/');
}

function formatAssetMarkdown(relPath, spec) {
  const baseName = path.basename(relPath, path.extname(relPath));
  const safeAlt = baseName.replace(/[[\]\\]/g, '\\$&');
  const encodedDest = encodeMarkdownAssetPath(relPath);
  return spec.kind === 'image'
    ? `![${safeAlt}](./${encodedDest})`
    : `[${safeAlt}](./${encodedDest})`;
}

async function isNestedDocumentDir(dirPath) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(
    (entry) =>
      (entry.isFile() && /\.(?:md|jsonl)$/i.test(entry.name)) ||
      (entry.isDirectory() && isVersionDirName(entry.name))
  );
}

async function resolveAssetTarget(rootDir, versionDir, name) {
  const normalized = normalizeAssetName(name);
  const cleanVersionDir = resolveWithinRoot(rootDir, versionDir);
  assertNotMetaPath(rootDir, cleanVersionDir);
  await assertRealPathWithinRoot(rootDir, cleanVersionDir);

  const target = resolveWithinRoot(
    cleanVersionDir,
    path.join(cleanVersionDir, ...normalized.segments)
  );
  assertNotMetaPath(rootDir, target);
  await assertRealPathWithinRoot(rootDir, target);
  await assertRealPathWithinRoot(cleanVersionDir, target);

  let curDir = cleanVersionDir;
  for (let i = 0; i < normalized.segments.length - 1; i += 1) {
    curDir = path.join(curDir, normalized.segments[i]);
    if (await isNestedDocumentDir(curDir)) {
      throw new Error(`附件路径不能跨入子文档目录：${normalized.relPath}`);
    }
  }

  return {
    ...normalized,
    cleanVersionDir,
    target,
  };
}

async function decodeInputBuffer(
  rootDir,
  ext,
  spec,
  { sourcePath, dataBase64, textContent, allowSourcePath = true }
) {
  const hasSourcePath =
    sourcePath !== undefined && sourcePath !== null && String(sourcePath).trim() !== '';
  const hasBase64 =
    dataBase64 !== undefined && dataBase64 !== null && String(dataBase64).trim() !== '';
  const hasText = textContent !== undefined && textContent !== null;

  const provided = [hasSourcePath, hasBase64, hasText].filter(Boolean).length;

  if (provided === 0) {
    throw new Error('必须提供 sourcePath、dataBase64 或 textContent 之一');
  }
  if (provided > 1) {
    throw new Error('sourcePath、dataBase64 与 textContent 只能三选一');
  }

  let buffer;
  if (hasSourcePath) {
    if (!allowSourcePath) {
      throw new Error('当前上下文禁止使用 sourcePath');
    }
    if (typeof sourcePath !== 'string') {
      throw new Error('sourcePath 必须是字符串');
    }
    const trimmed = sourcePath.trim();
    const resolved = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(rootDir, trimmed);
    if (isOutsideRoot(path.relative(path.resolve(rootDir), resolved))) {
      throw new Error('sourcePath 必须位于当前工程目录内');
    }
    assertNotMetaPath(rootDir, resolved);
    const srcExt = path.extname(resolved).toLowerCase();
    const srcSpec = ASSET_TYPES[srcExt];
    if (!srcSpec || srcSpec.kind !== spec.kind) {
      throw new Error(`sourcePath 扩展名「${srcExt || '(无)'}」与目标附件类型 ${ext} 不匹配`);
    }

    let lstat;
    try {
      lstat = await fs.lstat(resolved);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`源文件不存在：${sourcePath}`);
      throw error;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('sourcePath 必须是普通文件');
    }
    const realSource = await fs.realpath(resolved);
    const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
    if (isOutsideRoot(path.relative(realRoot, realSource))) {
      throw new Error('sourcePath 必须位于当前工程目录内');
    }
    assertNotMetaPath(realRoot, realSource);
    if (lstat.size <= 0 || lstat.size > MAX_ASSET_BYTES) {
      throw new Error(
        lstat.size <= 0
          ? '源文件不能为空'
          : `源文件大小不能超过 ${MAX_ASSET_BYTES / (1024 * 1024)}MB`
      );
    }
    buffer = await fs.readFile(realSource);
  } else if (hasBase64) {
    if (typeof dataBase64 !== 'string') {
      throw new Error('dataBase64 必须是字符串');
    }
    const maxEncodedLen = Math.ceil((MAX_ASSET_BYTES * 4) / 3) + 4;
    if (dataBase64.length > maxEncodedLen + 512) {
      throw new Error(`附件大小不能超过 ${MAX_ASSET_BYTES / (1024 * 1024)}MB`);
    }
    let payload = dataBase64.trim();
    if (/^data:/i.test(payload)) {
      const commaIdx = payload.indexOf(',');
      if (commaIdx > 5) {
        const meta = payload.slice(5, commaIdx);
        const parts = meta.split(';').map((p) => p.trim().toLowerCase());
        if (parts.slice(1).includes('base64')) {
          payload = payload.slice(commaIdx + 1);
        }
      }
    }
    payload = payload.replace(/\s+/g, '');
    if (!payload || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) {
      throw new Error('dataBase64 格式无效');
    }
    if (payload.length > maxEncodedLen) {
      throw new Error(`附件大小不能超过 ${MAX_ASSET_BYTES / (1024 * 1024)}MB`);
    }
    buffer = Buffer.from(payload, 'base64');
  } else {
    if (!spec.isText) {
      throw new Error(`附件格式 ${ext} 不支持 textContent，请改用 sourcePath 或 dataBase64`);
    }
    if (typeof textContent !== 'string') {
      throw new Error('textContent 必须是字符串');
    }
    buffer = Buffer.from(textContent, 'utf8');
  }

  validateAssetBuffer(ext, spec, buffer);
  return buffer;
}

async function saveAssetFile(rootDir, versionDir, name, options = {}) {
  const { relPath, ext, spec, cleanVersionDir, target } = await resolveAssetTarget(
    rootDir,
    versionDir,
    name
  );

  const overwrite = options.overwrite !== false;
  if (!overwrite) {
    try {
      await fs.access(target);
      throw new Error(`附件已存在：${relPath}（传 overwrite=true 可覆盖）`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const buffer = await decodeInputBuffer(rootDir, ext, spec, options);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await assertRealPathWithinRoot(rootDir, target);
  await assertRealPathWithinRoot(cleanVersionDir, target);
  await writeFileAtomic(target, buffer);

  return {
    name: relPath,
    relativePath: `./${relPath}`,
    encodedRelativePath: `./${encodeMarkdownAssetPath(relPath)}`,
    markdown: formatAssetMarkdown(relPath, spec),
    mimeType: spec.mimeType,
    kind: spec.kind,
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
  };
}

async function listAssetFiles(rootDir, versionDir) {
  const dir = resolveWithinRoot(rootDir, versionDir);
  assertNotMetaPath(rootDir, dir);
  await assertRealPathWithinRoot(rootDir, dir);

  const items = [];
  async function walk(currentDir, prefix, isTop) {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
      throw error;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      if (isTop && entry.isDirectory() && isVersionDirName(entry.name)) continue;

      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (await isNestedDocumentDir(fullPath)) continue;
        await walk(fullPath, rel, false);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isTop && /\.(?:md|jsonl)$/i.test(entry.name)) continue;

      const ext = path.extname(entry.name).toLowerCase();
      const spec = ASSET_TYPES[ext];
      if (!spec) continue;

      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }
      let sha256 = null;
      if (stat.size <= MAX_ASSET_BYTES) {
        try {
          sha256 = await sha256FileStream(fullPath);
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          throw err;
        }
      }
      items.push({
        name: rel,
        relativePath: `./${rel}`,
        markdown: formatAssetMarkdown(rel, spec),
        mimeType: spec.mimeType,
        kind: spec.kind,
        bytes: stat.size,
        sha256,
      });
    }
  }

  await walk(dir, '', true);
  return items;
}

async function readAssetFile(rootDir, versionDir, name) {
  const { relPath, ext, spec, target } = await resolveAssetTarget(
    rootDir,
    versionDir,
    name
  );

  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Object.assign(new Error(`附件不存在：${relPath}`), {
        code: 'ASSET_NOT_FOUND',
        recovery: { tool: 'list_assets' },
      });
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('附件路径无效');
  }
  if (stat.size > MAX_ASSET_BYTES) {
    throw new Error('附件体积超出可读上限');
  }

  const buffer = await fs.readFile(target);
  return {
    name: relPath,
    relativePath: `./${relPath}`,
    ext,
    spec,
    mimeType: spec.mimeType,
    kind: spec.kind,
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
    buffer,
  };
}

async function deleteAssetFile(rootDir, versionDir, name) {
  const { relPath, cleanVersionDir, target } = await resolveAssetTarget(
    rootDir,
    versionDir,
    name
  );

  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('附件路径无效');
    }
    assertNotTimedOut();
    await fs.unlink(target);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Object.assign(new Error(`附件不存在：${relPath}`), {
        code: 'ASSET_NOT_FOUND',
        recovery: { tool: 'list_assets' },
      });
    }
    throw error;
  }

  // 若图片曾放在子目录（如 images/a.png）且删空，清理空子目录
  const rootStop = path.resolve(cleanVersionDir);
  let parent = path.dirname(target);
  while (parent !== rootStop && !samePath(parent, rootStop) && parent !== path.dirname(parent)) {
    try {
      const rest = await fs.readdir(parent);
      if (rest.length > 0) break;
      await fs.rmdir(parent);
      parent = path.dirname(parent);
    } catch {
      break;
    }
  }

  return { name: relPath, deleted: true };
}

async function diffAssetDirs(rootDir, fromDir, toDir) {
  if (!fromDir || !toDir || samePath(fromDir, toDir)) return [];

  const [fromList, toList] = await Promise.all([
    listAssetFiles(rootDir, fromDir),
    listAssetFiles(rootDir, toDir),
  ]);

  const fromMap = new Map(fromList.map((item) => [item.name, item]));
  const toMap = new Map(toList.map((item) => [item.name, item]));
  const allNames = Array.from(new Set([...fromMap.keys(), ...toMap.keys()])).sort((a, b) =>
    a.localeCompare(b, 'zh-CN')
  );

  const changes = [];
  for (const name of allNames) {
    const prev = fromMap.get(name);
    const next = toMap.get(name);
    if (!prev && next) {
      changes.push({
        name,
        change: 'added',
        mimeType: next.mimeType,
        bytes: next.bytes,
        sha256: next.sha256,
      });
    } else if (prev && !next) {
      changes.push({
        name,
        change: 'removed',
        mimeType: prev.mimeType,
        bytes: prev.bytes,
        sha256: prev.sha256,
      });
    } else if (prev && next && (prev.bytes !== next.bytes || prev.sha256 !== next.sha256)) {
      changes.push({
        name,
        change: 'modified',
        mimeType: next.mimeType,
        fromBytes: prev.bytes,
        toBytes: next.bytes,
        fromSha256: prev.sha256,
        toSha256: next.sha256,
      });
    }
  }
  return changes;
}

module.exports = {
  MAX_ASSET_BYTES,
  ASSET_TYPES,
  normalizeAssetName,
  validateAssetBuffer,
  saveAssetFile,
  listAssetFiles,
  readAssetFile,
  deleteAssetFile,
  diffAssetDirs,
};
