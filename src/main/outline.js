// The renderer and MCP use the same Markdown lexer and heading labels.
function headingText(tokens) {
  return tokens.map((token) => {
    if (token.type === 'html') return '';
    if (token.type === 'br') return ' ';
    return token.tokens ? headingText(token.tokens) : token.text || '';
  }).join('');
}

function parseOutline(content) {
  const parser = typeof window === 'undefined' ? require('marked').marked : window.marked;
  const items = [];
  let line = 1;
  for (const token of parser.lexer(String(content ?? ''))) {
    if (token.type === 'heading') {
      items.push({ level: token.depth, text: headingText(token.tokens).trim() || '(无标题)', line });
    }
    line += (token.raw.match(/\n/g) || []).length;
  }
  return items;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { parseOutline };
else window.sunsetMarkdown = { parseOutline };
