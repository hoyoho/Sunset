import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  wrappingInputRule,
} from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap, chainCommands, toggleMark, exitCode } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import { goToNextCell, isInTable } from 'prosemirror-tables';
import { NodeSelection, TextSelection } from 'prosemirror-state';
import { editorSchema } from './schema.js';

function markInputRule(regexp, markType) {
  return new InputRule(regexp, (state, match, start, end) => {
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
  return new InputRule(/^(?:---|___|\*\*\*)\s$/, (state, _match, start) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== editorSchema.nodes.paragraph || $start.depth < 1) {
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
  return new InputRule(/^\$\$\s$/, (state, _match, start) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== editorSchema.nodes.paragraph) return null;
    const mathNode = editorSchema.nodes.math_block.create({ content: 'E = mc^2' });
    const tr = state.tr;
    tr.replaceWith($start.before(), $start.after(), mathNode);
    tr.setSelection(NodeSelection.create(tr.doc, $start.before()));
    return tr;
  });
}

function isSafeHref(href) {
  const value = String(href ?? '').trim();
  if (!value) return false;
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
    const blockStart = $start.before();
    const blockEnd = $start.after();
    const isSingleBulletItem =
      $start.depth >= 2 &&
      $start.node($start.depth - 1).type === editorSchema.nodes.list_item &&
      $start.node($start.depth - 2).type === editorSchema.nodes.bullet_list &&
      $start.node($start.depth - 2).childCount === 1;
    const listStart = isSingleBulletItem ? $start.before($start.depth - 2) : null;
    const listEnd = isSingleBulletItem ? $start.after($start.depth - 2) : null;

    const tr = state.tr;
    tr.delete(start, end);
    const mappedStart = tr.mapping.map(blockStart);
    const mappedEnd = tr.mapping.map(blockEnd);
    const remainingPara = tr.doc.nodeAt(mappedStart);
    const taskItem = editorSchema.nodes.task_item.create(
      { checked },
      remainingPara ? remainingPara.content : editorSchema.nodes.paragraph.create().content,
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
  return new InputRule(/\$([^$\n]+)\$$/, (state, match, start, end) => {
    const content = match[1];
    if (!content.trim() || content.startsWith('$')) return null;
    const node = editorSchema.nodes.math_inline.create({ content });
    return state.tr.replaceWith(start, end, node);
  });
}

function imageInputRule() {
  return new InputRule(/!\[([^\]]*)\]\(([^)\s]+)\)$/, (state, match, start, end) => {
    const alt = match[1] || '';
    const src = match[2];
    const node = editorSchema.nodes.image.create({ src, alt });
    return state.tr.replaceWith(start, end, node);
  });
}

function linkInputRule() {
  return new InputRule(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)$/, (state, match, start, end) => {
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
      markInputRule(/\*\*([^*]+)\*\*$/, editorSchema.marks.strong),
      markInputRule(/__([^_]+)__$/, editorSchema.marks.strong),
      markInputRule(/(?<!\*)\*([^*]+)\*$/, editorSchema.marks.em),
      markInputRule(/(?<!_)_([^_]+)_$/, editorSchema.marks.em),
      markInputRule(/~~([^~]+)~~$/, editorSchema.marks.strike),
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

export function createKeymapPlugins({ onSave } = {}) {
  const enterCommand = chainCommands(
    splitListItem(editorSchema.nodes.task_item),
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
      'Mod-b': toggleMark(editorSchema.marks.strong),
      'Mod-i': toggleMark(editorSchema.marks.em),
      'Mod-`': toggleMark(editorSchema.marks.code),
      'Alt-Shift-5': toggleMark(editorSchema.marks.strike),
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
