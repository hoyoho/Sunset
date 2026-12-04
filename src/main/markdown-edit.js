'use strict';

/** 统计子串出现次数（不重叠） */
function countOccurrences(content, target) {
  const text = String(content ?? '');
  const needle = String(target ?? '');
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

/** 精确字符串替换 */
function replaceExact(content, oldString, newString, replaceAll = false) {
  if (typeof content !== 'string' || typeof oldString !== 'string' || typeof newString !== 'string') {
    throw new Error('参数必须是字符串');
  }
  if (!oldString) throw new Error('oldString 不能为空');
  if (oldString === newString) throw new Error('oldString 与 newString 不能相同');

  const total = countOccurrences(content, oldString);
  if (total === 0) throw new Error('未找到要替换的文本');

  if (replaceAll) {
    return { content: content.split(oldString).join(newString), replaced: total };
  }
  return { content: content.replace(oldString, newString), replaced: 1 };
}

module.exports = { countOccurrences, replaceExact };
