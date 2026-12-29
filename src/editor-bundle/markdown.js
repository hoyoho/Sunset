import MarkdownIt from 'markdown-it';
import {
  MarkdownParser,
  MarkdownSerializer,
  MarkdownSerializerState,
  defaultMarkdownSerializer,
} from 'prosemirror-markdown';
import { editorSchema } from './schema.js';
import {
  cjkFriendlyEmphasisPlugin,
  isCjkChar,
  isPunctChar,
  firstCharAfter,
  lastCharBefore,
} from './cjk-emphasis.js';

if (
  MarkdownSerializerState?.prototype?.endInline &&
  !MarkdownSerializerState.prototype.__sunsetCjkEndInlinePatched
) {
  const origEndInline = MarkdownSerializerState.prototype.endInline;
  MarkdownSerializerState.prototype.__sunsetCjkEndInlinePatched = true;
  MarkdownSerializerState.prototype.endInline = function endInlineCjk() {
    const inline = this.inlineContext;
    if (inline && Array.isArray(inline.markup) && inline.markup.length > 0) {
      const text = inline.text;
      const markup = inline.markup;
      for (let i = 0; i < markup.length; ) {
        const startIdx = i;
        const first = markup[i++];
        if (!first.expel) continue;
        let from = first.from;
        let to = first.to;
        const open = first.open;
        while (
          i < markup.length &&
          markup[i].from === to &&
          markup[i].expel &&
          markup[i].open === open
        ) {
          to = markup[i++].to;
        }
        const runText = text.slice(from, to);
        if (!/^[*~]+$/.test(runText)) continue;
        const chBefore = from > 0 ? lastCharBefore(text, from) : ' ';
        const chAfter = to < text.length ? firstCharAfter(text, to) : ' ';
        const spaceBefore = !chBefore || /\s/.test(chBefore);
        const spaceAfter = !chAfter || /\s/.test(chAfter);
        const cjkOpenSafe = open && !spaceAfter && isPunctChar(chAfter) && isCjkChar(chBefore);
        const cjkCloseSafe = !open && !spaceBefore && isPunctChar(chBefore) && isCjkChar(chAfter);
        if (cjkOpenSafe || cjkCloseSafe) {
          for (let k = startIdx; k < i; k += 1) {
            markup[k].expel = false;
          }
        }
      }
    }
    return origEndInline.call(this);
  };
}

function brTagPlugin(md) {
  md.inline.ruler.before('html_inline', 'br_tag', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c) return false;
    const slice = state.src.slice(state.pos, state.posMax);
    const match = slice.match(/^<br\s*\/?>/i);
    if (!match) return false;

    if (!silent) {
      state.push('hardbreak', 'br', 0);
    }

    state.pos += match[0].length;
    return true;
  });
}

function mathInlinePlugin(md) {
  md.inline.ruler.after('backticks', 'math_inline', (state, silent) => {
    const start = state.pos;
    if (state.src.charCodeAt(start) !== 0x24) return false;
    if (state.src.charCodeAt(start + 1) === 0x24) return false;

    const afterOpen = state.src.charCodeAt(start + 1);
    if (afterOpen === 0x20 || afterOpen === 0x09 || Number.isNaN(afterOpen)) return false;

    let pos = start + 1;
    let found = -1;
    while (pos < state.posMax) {
      const ch = state.src.charCodeAt(pos);
      if (ch === 0x5c) {
        pos += 2;
        continue;
      }
      if (ch === 0x0a) return false;
      if (ch === 0x24) {
        const prev = state.src.charCodeAt(pos - 1);
        const next = state.src.charCodeAt(pos + 1);
        const nextIsDigit = next >= 0x30 && next <= 0x39;
        if (prev !== 0x20 && prev !== 0x09 && !nextIsDigit) {
          found = pos;
          break;
        }
      }
      pos++;
    }

    if (found === -1) return false;
    const content = state.src.slice(start + 1, found);
    if (!content.trim()) return false;

    if (!silent) {
      const token = state.push('math_inline', 'math', 0);
      token.markup = '$';
      token.content = content;
    }

    state.pos = found + 1;
    return true;
  });
}

function mathBlockPlugin(md) {
  md.block.ruler.before(
    'fence',
    'math_block',
    (state, startLine, endLine, silent) => {
      let pos = state.bMarks[startLine] + state.tShift[startLine];
      let max = state.eMarks[startLine];

      if (pos + 2 > max) return false;
      if (state.src.slice(pos, pos + 2) !== '$$') return false;

      const firstLineRest = state.src.slice(pos + 2, max).trim();
      if (firstLineRest.endsWith('$$') && firstLineRest.length >= 2) {
        if (silent) return true;
        const token = state.push('math_block', 'math', 0);
        token.block = true;
        token.markup = '$$';
        token.content = firstLineRest.slice(0, -2).trim();
        token.map = [startLine, startLine + 1];
        state.line = startLine + 1;
        return true;
      }

      if (firstLineRest.length > 0) return false;

      let nextLine = startLine;
      let closed = false;
      while (++nextLine < endLine) {
        pos = state.bMarks[nextLine] + state.tShift[nextLine];
        max = state.eMarks[nextLine];
        if (pos < max && state.sCount[nextLine] < state.blkIndent) break;
        const lineText = state.src.slice(pos, max).trim();
        if (lineText === '$$') {
          closed = true;
          break;
        }
      }

      if (!closed) return false;
      if (silent) return true;

      const contentLines = [];
      for (let line = startLine + 1; line < nextLine; line++) {
        const lineStart = state.bMarks[line] + Math.min(state.tShift[line], state.blkIndent);
        const lineEnd = state.eMarks[line];
        contentLines.push(state.src.slice(lineStart, lineEnd));
      }

      const token = state.push('math_block', 'math', 0);
      token.block = true;
      token.markup = '$$';
      token.content = contentLines.join('\n');
      token.map = [startLine, nextLine + 1];
      state.line = nextLine + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
}

function findMatchingClose(tokens, openIndex, openType, closeType) {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++;
    else if (tokens[i].type === closeType) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function getTaskItemState(tokens, liOpenIndex, liCloseIndex) {
  // 仅当列表项首个直接子节点是 paragraph 时才识别任务项，避免误改 "- > [x] quote"
  const firstChildIdx = liOpenIndex + 1;
  if (firstChildIdx >= liCloseIndex || tokens[firstChildIdx].type !== 'paragraph_open') {
    return { isTask: false, checked: false, inlineTokenIndex: -1 };
  }
  const inlineIdx = firstChildIdx + 1;
  if (
    inlineIdx < liCloseIndex &&
    tokens[inlineIdx].type === 'inline' &&
    tokens[inlineIdx].children &&
    tokens[inlineIdx].children.length > 0
  ) {
    const firstChild = tokens[inlineIdx].children[0];
    if (firstChild.type === 'text') {
      const match = firstChild.content.match(/^\[([ xX])\]\s(.*)$/s);
      if (match) {
        return { isTask: true, checked: match[1].toLowerCase() === 'x', inlineTokenIndex: inlineIdx };
      }
      const emptyMatch = firstChild.content.match(/^\[([ xX])\]$/);
      if (emptyMatch && tokens[inlineIdx].children.length === 1) {
        return { isTask: true, checked: emptyMatch[1].toLowerCase() === 'x', inlineTokenIndex: inlineIdx };
      }
    }
  }
  return { isTask: false, checked: false, inlineTokenIndex: -1 };
}

function taskListPlugin(md) {
  md.core.ruler.after('inline', 'sunset_task_lists', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'bullet_list_open') continue;
      const ulClose = findMatchingClose(tokens, i, 'bullet_list_open', 'bullet_list_close');
      if (ulClose === -1) continue;

      const directItems = [];
      let j = i + 1;
      while (j < ulClose) {
        if (tokens[j].type === 'list_item_open') {
          const liClose = findMatchingClose(tokens, j, 'list_item_open', 'list_item_close');
          if (liClose === -1) break;
          const info = getTaskItemState(tokens, j, liClose);
          directItems.push({
            open: j,
            close: liClose,
            isTask: info.isTask,
            checked: info.checked,
            inlineIdx: info.inlineTokenIndex,
          });
          j = liClose + 1;
        } else {
          j++;
        }
      }

      if (directItems.length === 0 || !directItems.some((item) => item.isTask)) continue;

      if (directItems.every((item) => item.isTask)) {
        tokens[i].type = 'task_list_open';
        tokens[i].tag = 'ul';
        tokens[ulClose].type = 'task_list_close';
        tokens[ulClose].tag = 'ul';

        for (const item of directItems) {
          tokens[item.open].type = 'task_item_open';
          tokens[item.open].attrSet('data-checked', String(item.checked));
          tokens[item.close].type = 'task_item_close';
          if (item.inlineIdx !== -1) {
            const inlineTok = tokens[item.inlineIdx];
            const firstChild = inlineTok.children[0];
            firstChild.content = firstChild.content.replace(/^\[([ xX])\]\s?/, '');
            inlineTok.content = inlineTok.content.replace(/^\[([ xX])\]\s?/, '');
          }
        }
        continue;
      }

      // 混排任务列表与普通列表时，拆分为连续的 task_list / bullet_list 块，防止 [x] 被转义丢失
      const openListTok = tokens[i];
      const closeListTok = tokens[ulClose];
      const TokenCtor = openListTok.constructor;
      const replacement = [];
      let idx = 0;
      while (idx < directItems.length) {
        const isTaskRun = directItems[idx].isTask;
        let endIdx = idx + 1;
        while (endIdx < directItems.length && directItems[endIdx].isTask === isTaskRun) {
          endIdx += 1;
        }
        const runOpen = new TokenCtor(
          isTaskRun ? 'task_list_open' : 'bullet_list_open',
          'ul',
          1
        );
        runOpen.markup = openListTok.markup;
        runOpen.hidden = openListTok.hidden;
        replacement.push(runOpen);

        for (let k = idx; k < endIdx; k += 1) {
          const item = directItems[k];
          if (isTaskRun) {
            tokens[item.open].type = 'task_item_open';
            tokens[item.open].attrSet('data-checked', String(item.checked));
            tokens[item.close].type = 'task_item_close';
            if (item.inlineIdx !== -1) {
              const inlineTok = tokens[item.inlineIdx];
              const firstChild = inlineTok.children[0];
              firstChild.content = firstChild.content.replace(/^\[([ xX])\]\s?/, '');
              inlineTok.content = inlineTok.content.replace(/^\[([ xX])\]\s?/, '');
            }
          }
          for (let t = item.open; t <= item.close; t += 1) {
            replacement.push(tokens[t]);
          }
        }

        const runClose = new TokenCtor(
          isTaskRun ? 'task_list_close' : 'bullet_list_close',
          'ul',
          -1
        );
        runClose.markup = closeListTok.markup;
        runClose.hidden = closeListTok.hidden;
        replacement.push(runClose);
        idx = endIdx;
      }

      tokens.splice(i, ulClose - i + 1, ...replacement);
      // 不跳过 replacement，确保拆分后块内部嵌套的子任务列表也能被外层循环正常遍历转换
    }
  });
}

function listIsTight(tokens, i) {
  while (++i < tokens.length) {
    if (tokens[i].type !== 'list_item_open' && tokens[i].type !== 'task_item_open') {
      return Boolean(tokens[i].hidden);
    }
  }
  return false;
}

function getCellAlignment(tok) {
  const style = tok.attrGet('style') || '';
  const match = style.match(/text-align:\s*(left|center|right)/i);
  return match ? match[1].toLowerCase() : null;
}

function createTokenizer(breaks = false) {
  const md = new MarkdownIt('default', {
    html: false,
    linkify: true,
    breaks: Boolean(breaks),
  });
  md.use(brTagPlugin);
  md.use(mathInlinePlugin);
  md.use(mathBlockPlugin);
  md.use(taskListPlugin);
  md.use(cjkFriendlyEmphasisPlugin);
  return md;
}

const parserTokens = {
  blockquote: { block: 'blockquote' },
  paragraph: { block: 'paragraph' },
  list_item: { block: 'list_item' },
  bullet_list: {
    block: 'bullet_list',
    getAttrs: (_tok, tokens, i) => ({ tight: listIsTight(tokens, i) }),
  },
  ordered_list: {
    block: 'ordered_list',
    getAttrs: (tok, tokens, i) => ({
      order: (() => {
        const raw = tok.attrGet('start');
        if (raw === null || raw === '') return 1;
        const parsed = Number(raw);
        return Number.isInteger(parsed) && parsed >= 0 ? parsed : 1;
      })(),
      tight: listIsTight(tokens, i),
    }),
  },
  task_list: { block: 'task_list' },
  task_item: {
    block: 'task_item',
    getAttrs: (tok) => ({
      checked: tok.attrGet('data-checked') === 'true',
    }),
  },
  heading: {
    block: 'heading',
    getAttrs: (tok) => ({ level: Number(tok.tag.slice(1)) || 1 }),
  },
  code_block: { block: 'code_block', noCloseToken: true },
  fence: {
    block: 'code_block',
    getAttrs: (tok) => ({ params: tok.info || '' }),
    noCloseToken: true,
  },
  hr: { node: 'horizontal_rule' },
  image: {
    node: 'image',
    getAttrs: (tok) => ({
      src: tok.attrGet('src') || '',
      title: tok.attrGet('title') || null,
      alt: (tok.children || []).map((c) => c.content || '').join('') || null,
    }),
  },
  hardbreak: { node: 'hard_break' },
  math_block: {
    node: 'math_block',
    getAttrs: (tok) => ({ content: tok.content || '' }),
  },
  math_inline: {
    node: 'math_inline',
    getAttrs: (tok) => ({ content: tok.content || '' }),
  },
  table: { block: 'table' },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: 'table_row' },
  th: {
    block: 'table_header',
    getAttrs: (tok) => ({ alignment: getCellAlignment(tok) }),
  },
  td: {
    block: 'table_cell',
    getAttrs: (tok) => ({ alignment: getCellAlignment(tok) }),
  },
  em: { mark: 'em' },
  strong: { mark: 'strong' },
  s: { mark: 'strike' },
  link: {
    mark: 'link',
    getAttrs: (tok) => ({
      href: tok.attrGet('href') || '',
      title: tok.attrGet('title') || null,
    }),
  },
  code_inline: { mark: 'code', noCloseToken: true },
};

export const markdownParser = new MarkdownParser(
  editorSchema,
  createTokenizer(false),
  parserTokens,
);

const markdownParserWithBreaks = new MarkdownParser(
  editorSchema,
  createTokenizer(true),
  {
    ...parserTokens,
    softbreak: { node: 'hard_break' },
  },
);

function formatMarkdownHref(rawHref) {
  const href = String(rawHref || '');
  return /[\s()<>]/.test(href)
    ? `<${href.replace(/[<>\\]/g, '\\$&')}>`
    : href;
}

function formatMarkdownTitle(rawTitle) {
  if (!rawTitle) return '';
  const escapedTitle = String(rawTitle)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n|\r|\n/g, ' ');
  return ` "${escapedTitle}"`;
}

function isPlainAutolink(mark, parent, index) {
  if (mark.attrs.title || !/^\w+:/.test(String(mark.attrs.href || ''))) return false;
  if (/[\s<>]/.test(String(mark.attrs.href || ''))) return false;
  const content = parent.child(index);
  if (
    !content.isText ||
    content.text !== mark.attrs.href ||
    content.marks[content.marks.length - 1] !== mark
  ) {
    return false;
  }
  return index === parent.childCount - 1 || !mark.isInSet(parent.child(index + 1).marks);
}

const sharedMarks = {
  ...defaultMarkdownSerializer.marks,
  link: {
    open(state, mark, parent, index) {
      state.inAutolink = isPlainAutolink(mark, parent, index);
      return state.inAutolink ? '<' : '[';
    },
    close(state, mark) {
      const inAutolink = state.inAutolink;
      state.inAutolink = undefined;
      return inAutolink
        ? '>'
        : `](${formatMarkdownHref(mark.attrs.href)}${formatMarkdownTitle(mark.attrs.title)})`;
    },
    mixable: true,
  },
  strike: {
    open: '~~',
    close: '~~',
    mixable: true,
    expelEnclosingWhitespace: true,
  },
};

function serializeTextNode(state, node) {
  if (state.inAutolink) {
    state.text(node.text, false);
    return;
  }
  const startOfLine = Boolean(state.inlineContext?.start && !state.inlineContext?.text);
  const escaped = state
    .esc(node.text, startOfLine)
    .replace(/\$/g, '\\$')
    .replace(/<(?=(?:br)\s*\/?>)/gi, '\\<');
  state.text(escaped, false);
}

function serializeImageNode(state, node) {
  const alt = state.esc(node.attrs.alt || '');
  const src = formatMarkdownHref(node.attrs.src || '');
  const title = formatMarkdownTitle(node.attrs.title);
  state.text(`![${alt}](${src}${title})`, false);
}

function serializeMathInlineNode(state, node) {
  const content = String(node.attrs.content ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/(^|[^\\])((?:\\\\)*)\$/g, '$1$2\\$')
    .trim();
  if (!content) return;
  state.text(`$${content}$`, false);
}

const tableCellSerializer = new MarkdownSerializer(
  {
    text: serializeTextNode,
    paragraph(state, node) {
      state.renderInline(node, false);
    },
    hard_break(state) {
      state.text('<br>', false);
    },
    image: serializeImageNode,
    math_inline: serializeMathInlineNode,
  },
  sharedMarks,
);

function escapeTablePipes(text) {
  return String(text || '').replace(/\|/g, '\\|');
}

function serializeTableCellText(cell) {
  const para = editorSchema.nodes.paragraph.create(null, cell.content);
  const wrapper = editorSchema.nodes.doc.create(null, para);
  const serialized = tableCellSerializer
    .serialize(wrapper, { tightLists: true })
    .replace(/\r?\n/g, '<br>');
  return escapeTablePipes(serialized);
}

function createSerializer(breaks = false) {
  return new MarkdownSerializer(
    {
      ...defaultMarkdownSerializer.nodes,
      text: serializeTextNode,
      hard_break(state, node, parent, index) {
        for (let i = index + 1; i < parent.childCount; i++) {
          if (parent.child(i).type !== node.type) {
            const adjacentBreak =
              (index > 0 && parent.child(index - 1).type === node.type) ||
              (index + 1 < parent.childCount && parent.child(index + 1).type === node.type);
            if (parent.type.name === 'heading' || (breaks && adjacentBreak)) {
              state.text('<br>', false);
            } else {
              state.text(breaks ? '\n' : '\\\n', false);
            }
            return;
          }
        }
      },
      bullet_list(state, node) {
        state.renderList(node, '  ', () => '- ');
      },
      image: serializeImageNode,
      task_list(state, node) {
        state.renderList(node, '  ', () => '- ');
      },
      task_item(state, node) {
        state.write(node.attrs.checked ? '[x] ' : '[ ] ');
        state.renderContent(node);
      },
      code_block(state, node) {
        const rawParams = String(node.attrs.params || '').replace(/[\r\n`]/g, '').trim();
        const text = node.textContent || '';
        const fenceRuns = text.match(/`{3,}/g) || [];
        const maxBackticks = fenceRuns.reduce((m, s) => Math.max(m, s.length), 2);
        const fence = '`'.repeat(maxBackticks + 1);
        state.write(`${fence}${rawParams}\n`);
        state.text(text, false);
        if (text.length > 0) state.write('\n');
        state.write(fence);
        state.closeBlock(node);
      },
      math_block(state, node) {
        const body = String(node.attrs.content || '').replace(/^\s*\$\$\s*$/gm, '\\$\\$');
        state.write('$$\n');
        state.text(body, false);
        if (body.length > 0) state.write('\n');
        state.write('$$');
        state.closeBlock(node);
      },
      math_inline: serializeMathInlineNode,
      table(state, node) {
        const rows = [];
        const alignments = [];

        node.forEach((row, _offset, rowIndex) => {
          const cells = [];
          row.forEach((cell, _cellOffset, colIndex) => {
            cells.push(serializeTableCellText(cell));
            if (rowIndex === 0) {
              alignments[colIndex] = cell.attrs.alignment || null;
            }
          });
          rows.push(cells);
        });

        if (rows.length === 0) return;

        const colCount = Math.max(...rows.map((r) => r.length));
        const formatRow = (cells) =>
          `| ${Array.from({ length: colCount }, (_, idx) => cells[idx] || '').join(' | ')} |`;

        state.write(formatRow(rows[0]) + '\n');

        const separator = Array.from({ length: colCount }, (_, idx) => {
          const align = alignments[idx];
          if (align === 'center') return ':---:';
          if (align === 'right') return '---:';
          if (align === 'left') return ':---';
          return '---';
        });
        state.write(`| ${separator.join(' | ')} |\n`);

        for (let r = 1; r < rows.length; r++) {
          state.write(formatRow(rows[r]) + '\n');
        }
        state.closeBlock(node);
      },
      table_row() {},
      table_cell() {},
      table_header() {},
    },
    sharedMarks,
  );
}

export const markdownSerializer = createSerializer(false);
const markdownSerializerWithBreaks = createSerializer(true);

export function parseMarkdownToDoc(markdown, { breaks = false } = {}) {
  const parser = breaks ? markdownParserWithBreaks : markdownParser;
  return parser.parse(markdown || '');
}

export function serializeDocToMarkdown(doc, { breaks = false } = {}) {
  const serializer = breaks ? markdownSerializerWithBreaks : markdownSerializer;
  return serializer.serialize(doc, { tightLists: true });
}
