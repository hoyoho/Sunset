'use strict';

const OUTLINE_PATTERN = /^(#{1,6})\s+(.+?)\s*$/;

/**
 * 解析 Markdown 标题大纲。
 * 单一正则按行匹配，代码围栏内的标题也会进入大纲，行尾 # 不做特殊处理。
 */
function parseOutline(content) {
  const lines = String(content ?? '').split('\n');
  const items = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = OUTLINE_PATTERN.exec(lines[index]);
    if (!match) continue;
    items.push({
      level: match[1].length,
      text: match[2].trim(),
      line: index + 1
    });
  }
  return items;
}

module.exports = { parseOutline };
