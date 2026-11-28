'use strict';

const { createError } = require('./errors');

/** 精确字符串替换 */
function replaceExact(content, oldString, newString, replaceAll = false) {
  const text = String(content ?? '');
  const target = String(oldString ?? '');
  if (!target) throw createError('E_INVALID_ARGUMENT', 'oldString 不能为空');
  const replacement = String(newString ?? '');

  const indexes = [];
  let index = text.indexOf(target);
  while (index !== -1) {
    indexes.push(index);
    index = text.indexOf(target, index + target.length);
  }
  if (indexes.length === 0) {
    throw createError('E_STRING_NOT_FOUND', '未找到要替换的文本');
  }
  if (indexes.length > 1 && !replaceAll) {
    throw createError('E_STRING_AMBIGUOUS', '目标文本不唯一，请提供更精确的 oldString 或开启 replaceAll');
  }

  let result = '';
  let cursor = 0;
  for (const position of indexes) {
    result += text.slice(cursor, position) + replacement;
    cursor = position + target.length;
  }
  result += text.slice(cursor);

  return {
    content: result,
    replaced: indexes.length,
    bytes: Buffer.byteLength(result, 'utf8')
  };
}

module.exports = { replaceExact };
