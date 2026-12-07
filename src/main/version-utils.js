function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }

  return 0;
}

function nextVersion(version) {
  const parts = version.split('.');

  if (parts.length === 2) {
    const next = Math.round((Number(version) + 0.1) * 10) / 10;
    return next.toFixed(1);
  }

  const nextParts = parts.map(Number);
  nextParts[nextParts.length - 1] += 1;
  return nextParts.join('.');
}

module.exports = { compareVersions, nextVersion };
