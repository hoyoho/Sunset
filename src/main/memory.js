'use strict';

const { normalizeNewlines } = require('./markdown-utils');

/** 解析 Markdown 标题大纲（跳过代码围栏） */
function parseOutline(content) {
  const lines = normalizeNewlines(content).split('\n');
  const items = [];
  let inFence = false;
  let fenceChar = '';
  for (let i = 0; i < lines.length; i += 1) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      const char = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})[ \t]+(.+?)\s*$/.exec(lines[i]);
    if (!match) continue;
    items.push({
      level: match[1].length,
      text: match[2].replace(/\s*#+\s*$/, '').trim(),
      line: i + 1
    });
  }
  return { items };
}

module.exports = { parseOutline };
