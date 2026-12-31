import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  wrappingInputRule,
} from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import {
  baseKeymap,
  chainCommands,
  exitCode,
  lift,
  setBlockType,
  toggleMark,
  wrapIn,
} from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import { goToNextCell, isInTable } from 'prosemirror-tables';
import { NodeSelection, Selection, TextSelection } from 'prosemirror-state';
import { liftTarget } from 'prosemirror-transform';
import { editorSchema } from './schema.js';

function markInputRule(regexp, markType) {
  return new InputRule(regexp, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.marks().some((m) => m.type === editorSchema.marks.code)) {
      return null;
    }
    const text = match[1];
    if (!text) return null;
    const tr = state.tr;
    tr.replaceWith(start, end, editorSchema.text(text));
    tr.addMark(start, start + text.length, markType.create());
    tr.removeStoredMark(markType);
    return tr;
  });
}

function headingRule(nodeType) {
  return textblockTypeInputRule(/^(#{1,6})\s$/, nodeType, (match) => ({
    level: match[1].length,
  }));
}

function blockquoteRule(nodeType) {
  return wrappingInputRule(/^\s*>\s$/, nodeType);
}

function bulletListRule(nodeType) {
  return wrappingInputRule(/^\s*([-+*])\s$/, nodeType);
}

function orderedListRule(nodeType) {
  return wrappingInputRule(
    /^(\d+)\.\s$/,
    nodeType,
    (match) => ({ order: Number(match[1]) }),
    (match, node) => node.childCount + node.attrs.order === Number(match[1]),
  );
}

function codeBlockRule(nodeType) {
  return textblockTypeInputRule(/^```([a-zA-Z0-9_+-]*)\s$/, nodeType, (match) => ({
    params: match[1] || '',
  }));
}

function horizontalRuleInputRule() {
  return new InputRule(/^(?:---|___|\*\*\*)\s$/, (state, _match, start, end) => {
    const $start = state.doc.resolve(start);
    if (
      $start.parent.type !== editorSchema.nodes.paragraph ||
      $start.depth < 1 ||
      end !== $start.end()
    ) {
      return null;
    }
    const hr = editorSchema.nodes.horizontal_rule.create();
    const para = editorSchema.nodes.paragraph.create();
    const blockStart = $start.before();
    const blockEnd = $start.after();
    const tr = state.tr.replaceWith(blockStart, blockEnd, [hr, para]);
    const nextPos = Math.min(tr.doc.content.size, blockStart + hr.nodeSize + 1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(nextPos)));
    return tr;
  });
}

function mathBlockInputRule() {
  return new InputRule(/^\$\$\s$/, (state, _match, start, end) => {
    const $start = state.doc.resolve(start);
    if (
      $start.parent.type !== editorSchema.nodes.paragraph ||
      $start.depth < 1 ||
      end !== $start.end()
    ) {
      return null;
    }
    const mathNode = editorSchema.nodes.math_block.create({ content: 'E = mc^2' });
    const blockStart = $start.before();
    const blockEnd = $start.after();
    const tr = state.tr;
    tr.replaceWith(blockStart, blockEnd, mathNode);
    let mathPos = blockStart;
    if (tr.doc.nodeAt(mathPos)?.type !== editorSchema.nodes.math_block) {
      const limit = Math.min(tr.doc.content.size, blockStart + 4);
      for (let pos = blockStart; pos <= limit; pos += 1) {
        if (tr.doc.nodeAt(pos)?.type === editorSchema.nodes.math_block) {
          mathPos = pos;
          break;
        }
      }
    }
    if (tr.doc.nodeAt(mathPos)?.type === editorSchema.nodes.math_block) {
      tr.setSelection(NodeSelection.create(tr.doc, mathPos));
    }
    return tr;
  });
}

function isSafeHref(href) {
  const value = String(href ?? '')
    .replace(/[\u0000-\u001F\u007F]+/g, '')
    .trim();
  if (!value || value.startsWith('//')) return false;
  if (
    value.startsWith('#') ||
    value.startsWith('/') ||
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
  ) {
    return true;
  }
  return /^(https?:|mailto:)/i.test(value);
}

function taskListInputRule() {
  return new InputRule(/^\s*\[([ xX])\]\s$/, (state, match, start, end) => {
    const checked = match[1].toLowerCase() === 'x';
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== editorSchema.nodes.paragraph) return null;
    if (
      $start.depth >= 2 &&
      $start.node($start.depth - 1).type === editorSchema.nodes.task_item
    ) {
      return null;
    }
    const blockStart = $start.before();
    const blockEnd = $start.after();
    const inListItem =
      $start.depth >= 2 &&
      $start.node($start.depth - 1).type === editorSchema.nodes.list_item;
    const isFirstBlockInListItem =
      inListItem && $start.index($start.depth - 1) === 0;
    const isSingleBulletItem =
      isFirstBlockInListItem &&
      $start.depth >= 3 &&
      $start.node($start.depth - 2).type === editorSchema.nodes.bullet_list &&
      $start.node($start.depth - 2).childCount === 1;
    // 多条普通列表项或列表项非首段内输入 [ ] 时不替换整棵列表，避免误删前段
    if (inListItem && !isSingleBulletItem) return null;

    const listStart = isSingleBulletItem ? $start.before($start.depth - 2) : null;
    const listEnd = isSingleBulletItem ? $start.after($start.depth - 2) : null;
    const extraBlocks = [];
    if (isSingleBulletItem) {
      const listItemNode = $start.node($start.depth - 1);
      for (let i = 1; i < listItemNode.childCount; i += 1) {
        extraBlocks.push(listItemNode.child(i));
      }
    }

    const tr = state.tr;
    tr.delete(start, end);
    const mappedStart = tr.mapping.map(blockStart);
    const mappedEnd = tr.mapping.map(blockEnd);
    const remainingPara = tr.doc.nodeAt(mappedStart);
    const firstPara =
      remainingPara && remainingPara.type === editorSchema.nodes.paragraph
        ? remainingPara
        : editorSchema.nodes.paragraph.create();
    const taskItem = editorSchema.nodes.task_item.create(
      { checked },
      [firstPara, ...extraBlocks],
    );
    const taskList = editorSchema.nodes.task_list.create(null, taskItem);

    if (isSingleBulletItem) {
      const mListStart = tr.mapping.map(listStart);
      const mListEnd = tr.mapping.map(listEnd);
      tr.replaceWith(mListStart, mListEnd, taskList);
      tr.setSelection(TextSelection.near(tr.doc.resolve(mListStart + 3)));
      return tr;
    }

    tr.replaceWith(mappedStart, mappedEnd, taskList);
    tr.setSelection(TextSelection.near(tr.doc.resolve(mappedStart + 3)));
    return tr;
  });
}

function inlineMathInputRule() {
  return new InputRule(/(?<!\\)\$([^$\n]+)\$$/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.marks().some((m) => m.type === editorSchema.marks.code)) {
      return null;
    }
    const content = match[1];
    if (!content.trim() || content.startsWith('$') || /^\s|\s$/.test(content)) {
      return null;
    }
    const node = editorSchema.nodes.math_inline.create({ content });
    return state.tr.replaceWith(start, end, node);
  });
}

function imageInputRule() {
  return new InputRule(/!\[([^\]]*)\]\(([^)\s]+)\)$/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.marks().some((m) => m.type === editorSchema.marks.code)) {
      return null;
    }
    const alt = match[1] || '';
    const src = match[2];
    const node = editorSchema.nodes.image.create({ src, alt });
    return state.tr.replaceWith(start, end, node);
  });
}

function linkInputRule() {
  return new InputRule(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)$/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.marks().some((m) => m.type === editorSchema.marks.code)) {
      return null;
    }
    const text = match[1];
    const href = match[2];
    if (!isSafeHref(href)) return null;
    const mark = editorSchema.marks.link.create({ href });
    const tr = state.tr.replaceWith(start, end, editorSchema.text(text, [mark]));
    tr.removeStoredMark(editorSchema.marks.link);
    return tr;
  });
}

export function createInputRulesPlugin() {
  return inputRules({
    rules: [
      headingRule(editorSchema.nodes.heading),
      blockquoteRule(editorSchema.nodes.blockquote),
      taskListInputRule(),
      bulletListRule(editorSchema.nodes.bullet_list),
      orderedListRule(editorSchema.nodes.ordered_list),
      codeBlockRule(editorSchema.nodes.code_block),
      mathBlockInputRule(),
      horizontalRuleInputRule(),
      markInputRule(/\*\*([^*\s][^*]*?[^*\s]|[^*\s])\*\*$/, editorSchema.marks.strong),
      markInputRule(/(?<![\w_])__([^_\s][^_]*?[^_\s]|[^_\s])__$/, editorSchema.marks.strong),
      markInputRule(/(?<!\*)\*([^*\s][^*]*?[^*\s]|[^*\s])\*$/, editorSchema.marks.em),
      markInputRule(/(?<![\w_])_([^_\s][^_]*?[^_\s]|[^_\s])_$/, editorSchema.marks.em),
      markInputRule(/~~([^~\s][^~]*?[^~\s]|[^~\s])~~$/, editorSchema.marks.strike),
      markInputRule(/`([^`]+)`$/, editorSchema.marks.code),
      inlineMathInputRule(),
      imageInputRule(),
      linkInputRule(),
    ],
  });
}

function insertHardBreak(state, dispatch) {
  const { $from } = state.selection;
  if ($from.parent.type === editorSchema.nodes.code_block) return false;
  if (dispatch) {
    dispatch(state.tr.replaceSelectionWith(editorSchema.nodes.hard_break.create()).scrollIntoView());
  }
  return true;
}

function handleTab(state, dispatch, view) {
  if (isInTable(state)) {
    return goToNextCell(1)(state, dispatch, view);
  }
  if (sinkListItem(editorSchema.nodes.list_item)(state, dispatch)) return true;
  if (sinkListItem(editorSchema.nodes.task_item)(state, dispatch)) return true;
  return false;
}

function handleShiftTab(state, dispatch, view) {
  if (isInTable(state)) {
    return goToNextCell(-1)(state, dispatch, view);
  }
  if (liftListItem(editorSchema.nodes.list_item)(state, dispatch)) return true;
  if (liftListItem(editorSchema.nodes.task_item)(state, dispatch)) return true;
  return false;
}

function toggleHeadingCommand(level) {
  return (state, dispatch) => {
    const { $from } = state.selection;
    if (
      $from.parent.type === editorSchema.nodes.heading &&
      $from.parent.attrs.level === level
    ) {
      return setBlockType(editorSchema.nodes.paragraph)(state, dispatch);
    }
    return setBlockType(editorSchema.nodes.heading, { level })(state, dispatch);
  };
}

function toggleCodeBlockCommand(state, dispatch) {
  if (state.selection.$from.parent.type === editorSchema.nodes.code_block) {
    return setBlockType(editorSchema.nodes.paragraph)(state, dispatch);
  }
  return setBlockType(editorSchema.nodes.code_block, { params: '' })(state, dispatch);
}

function toggleBlockquoteCommand(state, dispatch) {
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to, (node) => node.type === editorSchema.nodes.blockquote);
  if (range) {
    const childStart = state.doc.resolve(Math.min(range.start + 1, state.doc.content.size));
    const childEnd = state.doc.resolve(Math.max(range.start + 1, range.end - 1));
    const innerRange = childStart.blockRange(childEnd);
    if (innerRange) {
      const target = liftTarget(innerRange);
      if (target !== null) {
        if (dispatch) dispatch(state.tr.lift(innerRange, target).scrollIntoView());
        return true;
      }
    }
    return lift(state, dispatch);
  }
  return wrapIn(editorSchema.nodes.blockquote)(state, dispatch);
}

function arrowIntoCodeBlock(dir) {
  return (state, dispatch, view) => {
    if (!view || !state.selection.empty || !view.endOfTextblock(dir)) return false;
    const side = dir === 'left' || dir === 'up' ? -1 : 1;
    const { $head } = state.selection;
    if ($head.parent.type === editorSchema.nodes.code_block) return false;
    const edgePos = side > 0 ? $head.after() : $head.before();
    if (edgePos < 0 || edgePos > state.doc.content.size) return false;
    const nextSel = Selection.near(state.doc.resolve(edgePos), side);
    if (nextSel.$head.parent.type !== editorSchema.nodes.code_block) return false;
    if (dispatch) {
      dispatch(state.tr.setSelection(nextSel).scrollIntoView());
    }
    return true;
  };
}

export function createKeymapPlugins({ onSave } = {}) {
  const enterCommand = chainCommands(
    splitListItem(editorSchema.nodes.task_item, { checked: false }),
    splitListItem(editorSchema.nodes.list_item),
    baseKeymap['Enter'],
  );

  return [
    history(),
    keymap({
      'Mod-s': () => {
        if (onSave) {
          onSave();
          return true;
        }
        return false;
      },
      'Mod-z': undo,
      'Mod-y': redo,
      'Mod-Shift-z': redo,
      'Mod-Shift-Z': redo,
      'Mod-b': toggleMark(editorSchema.marks.strong),
      'Mod-i': toggleMark(editorSchema.marks.em),
      'Mod-`': toggleMark(editorSchema.marks.code),
      'Alt-Shift-5': toggleMark(editorSchema.marks.strike),
      'Mod-Shift-x': toggleMark(editorSchema.marks.strike),
      'Mod-Shift-X': toggleMark(editorSchema.marks.strike),
      'Mod-0': setBlockType(editorSchema.nodes.paragraph),
      'Mod-1': toggleHeadingCommand(1),
      'Mod-2': toggleHeadingCommand(2),
      'Mod-3': toggleHeadingCommand(3),
      'Mod-4': toggleHeadingCommand(4),
      'Mod-5': toggleHeadingCommand(5),
      'Mod-6': toggleHeadingCommand(6),
      'Mod-Shift-k': toggleCodeBlockCommand,
      'Mod-Shift-K': toggleCodeBlockCommand,
      'Mod->': toggleBlockquoteCommand,
      'Mod-Shift-.': toggleBlockquoteCommand,
      'Alt-Shift-q': toggleBlockquoteCommand,
      'Alt-Shift-Q': toggleBlockquoteCommand,
      ArrowLeft: arrowIntoCodeBlock('left'),
      ArrowRight: arrowIntoCodeBlock('right'),
      ArrowUp: arrowIntoCodeBlock('up'),
      ArrowDown: arrowIntoCodeBlock('down'),
      'Shift-Enter': chainCommands(exitCode, insertHardBreak),
      Enter: enterCommand,
      Tab: handleTab,
      'Shift-Tab': handleShiftTab,
      Backspace: baseKeymap['Backspace'],
      Delete: baseKeymap['Delete'],
      'Mod-Backspace': baseKeymap['Mod-Backspace'],
      'Mod-Delete': baseKeymap['Mod-Delete'],
      'Mod-a': baseKeymap['Mod-a'],
    }),
  ];
}
