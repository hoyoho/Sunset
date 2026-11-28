'use strict';

/** 解析版本号为数字段数组，非法返回 null */
function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const text = version.trim();
  if (!/^\d+(?:\.\d+)*$/.test(text)) return null;
  return text.split('.').map((part) => Number(part));
}

function isValidVersion(version) {
  return parseVersion(version) !== null;
}

/** 数字段逐段比较：a>b 返回 1，a<b 返回 -1，相等返回 0 */
function compareVersions(a, b) {
  const left = parseVersion(a) || [];
  const right = parseVersion(b) || [];
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

function sortVersionsDesc(versions) {
  return [...versions].sort((a, b) => compareVersions(b, a));
}

/**
 * 下一版本：
 * - 两段版本（如 0.1）整体加 0.1，保留一位小数；
 * - 多段版本只递增最后一段。
 */
function nextVersion(version) {
  const parts = parseVersion(version);
  if (!parts) return null;
  if (parts.length <= 2) {
    const major = parts[0] || 0;
    const minor = parts[1] || 0;
    const total = Math.round((major + minor / 10 + 0.1) * 10) / 10;
    return total.toFixed(1);
  }
  const next = [...parts];
  next[next.length - 1] += 1;
  return next.join('.');
}

module.exports = {
  parseVersion,
  isValidVersion,
  compareVersions,
  sortVersionsDesc,
  nextVersion
};
