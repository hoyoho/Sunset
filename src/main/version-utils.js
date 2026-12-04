'use strict';

/** 数字段逐段比较，返回首个非零差值 */
function compareVersions(a, b) {
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 下一版本号：
 * - 两段版本（如 0.1）整体加 0.1，保留一位小数；
 * - 多段版本只递增最后一段。
 */
function nextVersion(version) {
  const parts = String(version).split('.').map(Number);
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

module.exports = { compareVersions, nextVersion };
