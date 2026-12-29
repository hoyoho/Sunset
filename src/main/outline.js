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

function normalizeHeadingTitle(rawTitle) {
  return String(rawTitle ?? '')
    .replace(/\s+#+\s*$/, '')
    .trim();
}

function parseFieldRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = stripped.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
  if (cells.length < 2) return null;
  return { label: cells[0], value: cells[1] };
}

function findMemoryEntryLine(content, target = {}) {
  if (!target || typeof target !== 'object') return null;
  const source = String(content ?? '').replace(/\r\n?/g, '\n');
  if (!source) return null;
  const lines = source.split('\n');

  const targetId = String(target.id ?? '').trim().toLowerCase();
  const targetTitle = normalizeHeadingTitle(target.title);
  const sections = [];
  let current = null;
  let fence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (fence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
      if (
        closeMatch &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.len
      ) {
        fence = null;
      }
      continue;
    }
    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (openMatch) {
      const marker = openMatch[1];
      const info = raw.slice(openMatch[0].length);
      if (!(marker[0] === '`' && info.includes('`'))) {
        fence = { char: marker[0], len: marker.length };
        continue;
      }
    }

    if (/^#\s+\S/.test(raw)) {
      current = null;
      continue;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) {
      current = {
        line: i + 1,
        title: normalizeHeadingTitle(h2[1]),
        id: '',
        inTable: true,
        seenTableRow: false,
      };
      sections.push(current);
      continue;
    }
    if (!current || !current.inTable) continue;

    const row = parseFieldRow(raw);
    if (row) {
      current.seenTableRow = true;
      if (
        !current.id &&
        (row.label === '编号' || row.label === '记忆编号' || row.label.toUpperCase() === 'ID') &&
        row.value &&
        !/^:?-{1,}:?$/.test(row.value)
      ) {
        current.id = row.value.trim().toLowerCase();
      }
    } else if (!raw.trim()) {
      if (current.seenTableRow) current.inTable = false;
    } else {
      current.inTable = false;
    }
  }

  if (targetId) {
    const byId = sections.find((s) => s.id === targetId);
    if (byId) return byId.line;
  }

  if (targetTitle) {
    const byExactTitle = sections.find((s) => s.title === targetTitle);
    if (byExactTitle) return byExactTitle.line;

    const outlineItems = parseOutline(source);
    const byOutline = outlineItems.find(
      (item) => item.level === 2 && item.text === targetTitle
    );
    if (byOutline) return byOutline.line;

    const lowerTitle = targetTitle.toLowerCase();
    const byLower = sections.find((s) => s.title.toLowerCase() === lowerTitle);
    if (byLower) return byLower.line;
  }

  const fallbackLine = Number(target.line);
  if (Number.isInteger(fallbackLine) && fallbackLine >= 1 && fallbackLine <= lines.length) {
    return fallbackLine;
  }
  return null;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseOutline, findMemoryEntryLine };
} else {
  window.sunsetMarkdown = { parseOutline, findMemoryEntryLine };
}
