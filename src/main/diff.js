const { normalizeLines } = require('./source-view');

const MAX_DP_CELLS = 1_000_000;

function computeMiddleOps(oldMid, newMid) {
  const m = oldMid.length;
  const n = newMid.length;

  if (m === 0) {
    return newMid.map((text) => ({ type: 'add', text }));
  }
  if (n === 0) {
    return oldMid.map((text) => ({ type: 'remove', text }));
  }

  if (m * n > MAX_DP_CELLS) {
    return [
      ...oldMid.map((text) => ({ type: 'remove', text })),
      ...newMid.map((text) => ({ type: 'add', text })),
    ];
  }

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);

  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldMid[i] === newMid[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (oldMid[i] === newMid[j]) {
      ops.push({ type: 'context', text: oldMid[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ type: 'remove', text: oldMid[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', text: newMid[j] });
      j += 1;
    }
  }

  while (i < m) {
    ops.push({ type: 'remove', text: oldMid[i] });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'add', text: newMid[j] });
    j += 1;
  }

  return ops;
}

function buildHunks(ops, contextSize) {
  const changeIndices = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].type !== 'context') changeIndices.push(index);
  }
  if (changeIndices.length === 0) return [];

  const groups = [];
  let groupStart = Math.max(0, changeIndices[0] - contextSize);
  let groupEnd = Math.min(ops.length - 1, changeIndices[0] + contextSize);

  for (let k = 1; k < changeIndices.length; k += 1) {
    const idx = changeIndices[k];
    const start = Math.max(0, idx - contextSize);
    const end = Math.min(ops.length - 1, idx + contextSize);
    if (start <= groupEnd + 1) {
      groupEnd = Math.max(groupEnd, end);
    } else {
      groups.push([groupStart, groupEnd]);
      groupStart = start;
      groupEnd = end;
    }
  }
  groups.push([groupStart, groupEnd]);

  return groups.map(([start, end]) => {
    const lines = ops.slice(start, end + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldLines = 0;
    let newLines = 0;

    for (const item of lines) {
      if (item.oldLine !== null) {
        if (oldStart === 0) oldStart = item.oldLine;
        oldLines += 1;
      }
      if (item.newLine !== null) {
        if (newStart === 0) newStart = item.newLine;
        newLines += 1;
      }
    }

    if (oldStart === 0) {
      const prev = start > 0 ? ops[start - 1] : null;
      oldStart = prev && prev.oldLine !== null ? prev.oldLine : 0;
    }
    if (newStart === 0) {
      const prev = start > 0 ? ops[start - 1] : null;
      newStart = prev && prev.newLine !== null ? prev.newLine : 0;
    }

    return {
      oldStart,
      oldLines,
      newStart,
      newLines,
      lines,
    };
  });
}

function formatUnified(hunks) {
  if (hunks.length === 0) return '';

  return hunks
    .map((hunk) => {
      const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
      const body = hunk.lines.map((line) => {
        const prefix =
          line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
        return `${prefix}${line.text}`;
      });
      return [header, ...body].join('\n');
    })
    .join('\n');
}

function diffLines(oldText, newText, options = {}) {
  const rawContext = options.context;
  const contextSize =
    rawContext === undefined || rawContext === null ? 3 : Number(rawContext);

  if (!Number.isInteger(contextSize) || contextSize < 0) {
    throw new Error('context 必须是非负整数');
  }

  const oldLines = normalizeLines(oldText);
  const newLines = normalizeLines(newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const middleOps = computeMiddleOps(oldMid, newMid);

  const rawOps = [
    ...oldLines.slice(0, prefix).map((text) => ({ type: 'context', text })),
    ...middleOps,
    ...oldLines
      .slice(oldLines.length - suffix)
      .map((text) => ({ type: 'context', text })),
  ];

  let oldLine = 1;
  let newLine = 1;
  let added = 0;
  let removed = 0;
  let unchanged = 0;

  const ops = rawOps.map((item) => {
    if (item.type === 'context') {
      unchanged += 1;
      return {
        type: 'context',
        oldLine: oldLine++,
        newLine: newLine++,
        text: item.text,
      };
    }
    if (item.type === 'remove') {
      removed += 1;
      return {
        type: 'remove',
        oldLine: oldLine++,
        newLine: null,
        text: item.text,
      };
    }
    added += 1;
    return {
      type: 'add',
      oldLine: null,
      newLine: newLine++,
      text: item.text,
    };
  });

  const hunks = buildHunks(ops, contextSize);

  return {
    stats: { added, removed, unchanged },
    hunks,
    unified: formatUnified(hunks),
  };
}

module.exports = { diffLines };
