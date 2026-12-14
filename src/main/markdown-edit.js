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
  let targetOld = oldString;
  let targetNew = newString;
  let count = countOccurrences(source, targetOld);

  if (
    count === 0 &&
    source.includes('\r\n') &&
    !oldString.includes('\r\n')
  ) {
    const crlfOld = oldString.replace(/\r?\n/g, '\r\n');
    const crlfCount = countOccurrences(source, crlfOld);
    if (crlfCount > 0) {
      targetOld = crlfOld;
      targetNew = newString.replace(/\r?\n/g, '\r\n');
      count = crlfCount;
    }
  }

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

module.exports = { replaceExact, countOccurrences };
