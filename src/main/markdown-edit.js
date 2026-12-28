function countOccurrences(content, needle) {
  if (typeof needle !== 'string' || needle === '') return 0;

  let count = 0;
  let index = content.indexOf(needle);

  while (index !== -1) {
    count += 1;
    index = content.indexOf(needle, index + needle.length);
  }

  return count;
}

function resolveTargetPair(source, oldString, newString) {
  const sourceHasCrlf = source.includes('\r\n');
  let targetOld = oldString;
  let targetNew = newString;
  let count = countOccurrences(source, targetOld);

  if (count === 0 && sourceHasCrlf && !oldString.includes('\r\n')) {
    const crlfOld = oldString.replace(/\r?\n/g, '\r\n');
    const crlfCount = countOccurrences(source, crlfOld);
    if (crlfCount > 0) {
      targetOld = crlfOld;
      targetNew = newString.replace(/\r?\n/g, '\r\n');
      count = crlfCount;
    }
  } else if (count === 0 && !sourceHasCrlf && oldString.includes('\r\n')) {
    const lfOld = oldString.replace(/\r\n/g, '\n');
    const lfCount = countOccurrences(source, lfOld);
    if (lfCount > 0) {
      targetOld = lfOld;
      targetNew = newString.replace(/\r\n/g, '\n');
      count = lfCount;
    }
  } else if (count > 0 && sourceHasCrlf && targetNew.includes('\n') && !targetNew.includes('\r\n')) {
    targetNew = targetNew.replace(/\r?\n/g, '\r\n');
  } else if (count > 0 && !sourceHasCrlf && targetNew.includes('\r\n')) {
    targetNew = targetNew.replace(/\r\n/g, '\n');
  }

  return { targetOld, targetNew, count };
}

function replaceExact(content, oldString, newString, replaceAll = false) {
  if (typeof oldString !== 'string' || oldString === '') {
    throw new Error('oldString 需为非空字符串');
  }
  if (typeof newString !== 'string') {
    throw new Error('newString 需为字符串');
  }
  if (oldString === newString) {
    throw new Error('oldString 与 newString 相同');
  }

  const source = String(content ?? '');
  const { targetOld, targetNew, count } = resolveTargetPair(
    source,
    oldString,
    newString
  );

  if (count === 0) throw Object.assign(new Error('oldString 未找到'), {
    code: 'TEXT_NOT_FOUND', recovery: { tool: 'read_source' },
  });
  if (count > 1 && replaceAll !== true) {
    throw Object.assign(new Error(`oldString 匹配 ${count} 处，请提供更多上下文或设置 replaceAll`), {
      code: 'TEXT_AMBIGUOUS', recovery: { tool: 'search_source', query: oldString },
    });
  }

  if (replaceAll === true) {
    return {
      content: source.split(targetOld).join(targetNew),
      replaced: count,
    };
  }

  const index = source.indexOf(targetOld);
  return {
    content:
      source.slice(0, index) +
      targetNew +
      source.slice(index + targetOld.length),
    replaced: 1,
  };
}

/**
 * Locate all batch edits against the original content and apply them atomically if none fail or overlap.
 */
function applyEditsBatch(content, edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw Object.assign(new Error('edits 需为非空数组'), {
      code: 'MISSING_ARGUMENT',
    });
  }

  const source = String(content ?? '');
  const failures = [];
  const spans = [];

  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
      failures.push({ index: i, code: 'INVALID_ARGUMENT', message: `edits[${i}]: 编辑项需为对象` });
      continue;
    }
    if (typeof edit.oldString !== 'string' || edit.oldString === '') {
      failures.push({ index: i, code: 'INVALID_ARGUMENT', message: `edits[${i}]: oldString 需为非空字符串` });
      continue;
    }
    if (typeof edit.newString !== 'string') {
      failures.push({ index: i, code: 'INVALID_ARGUMENT', message: `edits[${i}]: newString 需为字符串` });
      continue;
    }
    if (edit.oldString === edit.newString) {
      failures.push({ index: i, code: 'INVALID_ARGUMENT', message: `edits[${i}]: oldString 与 newString 相同` });
      continue;
    }

    const { targetOld, targetNew, count } = resolveTargetPair(
      source,
      edit.oldString,
      edit.newString
    );
    if (count === 0) {
      failures.push({ index: i, code: 'TEXT_NOT_FOUND', message: `edits[${i}]: oldString 未找到` });
      continue;
    }
    if (count > 1 && edit.replaceAll !== true) {
      failures.push({
        index: i,
        code: 'TEXT_AMBIGUOUS',
        message: `edits[${i}]: oldString 匹配 ${count} 处，请提供更多上下文或设置 replaceAll`,
      });
      continue;
    }

    if (edit.replaceAll === true) {
      let pos = source.indexOf(targetOld);
      while (pos !== -1) {
        spans.push({ index: i, start: pos, end: pos + targetOld.length, replacement: targetNew });
        pos = source.indexOf(targetOld, pos + targetOld.length);
      }
    } else {
      const idx = source.indexOf(targetOld);
      spans.push({ index: i, start: idx, end: idx + targetOld.length, replacement: targetNew });
    }
  }

  const sortedAsc = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  let maxEndSpan = sortedAsc[0] || null;
  for (let j = 1; j < sortedAsc.length; j += 1) {
    const current = sortedAsc[j];
    if (maxEndSpan && maxEndSpan.end > current.start) {
      failures.push({
        index: current.index,
        code: 'TEXT_OVERLAP',
        message: `edits[${maxEndSpan.index}] 与 edits[${current.index}] 匹配区域重叠`,
      });
    }
    if (!maxEndSpan || current.end > maxEndSpan.end) {
      maxEndSpan = current;
    }
  }

  if (failures.length > 0) {
    const code = failures.every((f) => f.code === 'TEXT_NOT_FOUND')
      ? 'TEXT_NOT_FOUND'
      : failures.some((f) => f.code === 'TEXT_OVERLAP')
        ? 'TEXT_OVERLAP'
        : failures[0].code;
    const recovery = code === 'TEXT_NOT_FOUND' ? { tool: 'read_source' } : undefined;
    throw Object.assign(
      new Error(`批量编辑失败（未应用任何修改）：${failures.map((f) => f.message).join('；')}`),
      { code, ...(recovery ? { recovery } : {}), failures }
    );
  }

  const descending = [...spans].sort((a, b) => b.start - a.start);
  let next = source;
  for (const span of descending) {
    next = next.slice(0, span.start) + span.replacement + next.slice(span.end);
  }
  return {
    content: next,
    replaced: spans.length,
    editCount: edits.length,
  };
}

module.exports = { replaceExact, applyEditsBatch, countOccurrences };
