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
  const nums = String(version).split('.').map(Number);

  if (nums.length === 2) {
    const [major, minor] = nums;
    return minor === 9 ? `${major + 1}.0` : `${major}.${minor + 1}`;
  }

  nums[nums.length - 1] += 1;
  return nums.join('.');
}

module.exports = { compareVersions, nextVersion };
