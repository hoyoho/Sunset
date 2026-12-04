'use strict';

/** 单元格文本：换行转 <br>、转义竖线并去除首尾空白 */
function markdownCell(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>')
    .replace(/\|/g, '\\|')
    .trim();
}

/** 拆分 Markdown 表格行：吃掉 \| 转义并统一 trim 单元格 */
function splitCells(line) {
  const text = String(line ?? '').trim();
  const cells = [];
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && text[index + 1] === '|') {
      current += '|';
      index += 1;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  if (cells.length && cells[0] === '' && text.startsWith('|')) cells.shift();
  if (cells.length && cells[cells.length - 1] === '' && text.endsWith('|')) cells.pop();
  return cells;
}

/** 是否 Markdown 表格行：仅以行首竖线判断 */
function isTableLine(line) {
  return typeof line === 'string' && /^\s*\|/.test(line);
}

module.exports = { isTableLine, markdownCell, splitCells };
