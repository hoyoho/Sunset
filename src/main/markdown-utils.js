'use strict';

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

function isEscaped(text, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) count += 1;
  return count % 2 === 1;
}

/** 拆分 Markdown 表格行（保留转义符，后续由 unescapeCell 还原） */
function splitRow(line) {
  let text = String(line ?? '').trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !isEscaped(text, text.length - 1)) text = text.slice(0, -1);
  const cells = [];
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '|' && !isEscaped(text, i)) {
      cells.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current);
  return cells;
}

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>')
    .replace(/\|/g, '\\|')
    .trim();
}

function unescapeCell(cell) {
  return String(cell ?? '')
    .trim()
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\\|/g, '|');
}

function parseTableRow(line) {
  return splitRow(line).map(unescapeCell);
}

function isTableRow(line) {
  return typeof line === 'string' && line.trimStart().startsWith('|');
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

module.exports = {
  normalizeNewlines,
  isEscaped,
  splitRow,
  escapeCell,
  unescapeCell,
  parseTableRow,
  isTableRow,
  isSeparatorRow
};
