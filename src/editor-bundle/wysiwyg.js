import { lift, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { redo, undo } from 'prosemirror-history';
import { liftListItem, wrapInList } from 'prosemirror-schema-list';
import { Fragment, Slice } from 'prosemirror-model';
import { insertPoint } from 'prosemirror-transform';
import { EditorState, Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import {
  addColumnAfter,
  addRowAfter,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  tableEditing,
} from 'prosemirror-tables';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { createInputRulesPlugin, createKeymapPlugins } from './input-rules.js';
import { parseMarkdownToDoc, serializeDocToMarkdown } from './markdown.js';
import {
  CodeBlockNodeView,
  ImageNodeView,
  MathBlockNodeView,
  MathInlineNodeView,
  TableNodeView,
  TaskItemNodeView,
} from './node-views.js';
import { editorSchema } from './schema.js';

const searchPluginKey = new PluginKey('sunset-pm-search');
const SEARCH_MAX_MATCHES = 3000;

function findRegexMatchesInDoc(doc, regex) {
  if (!regex) return [];
  const matches = [];
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;

  doc.descendants((node, pos) => {
    if (matches.length >= SEARCH_MAX_MATCHES) return false;
    if (!node.isTextblock) return true;

    let blockText = '';
    const posMap = [];
    node.forEach((child, offset) => {
      const childStart = pos + 1 + offset;
      if (child.isText && child.text) {
        for (let i = 0; i < child.text.length; i += 1) {
          posMap.push(childStart + i);
        }
        blockText += child.text;
      } else {
        for (let i = 0; i < child.nodeSize; i += 1) {
          posMap.push(-1);
          blockText += '\uFFFC';
        }
      }
    });

    if (!blockText) return false;

    const re = new RegExp(regex.source, flags);
    let m;
    while ((m = re.exec(blockText)) !== null) {
      if (m[0].length === 0) {
        const cp = blockText.codePointAt(re.lastIndex);
        re.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
        continue;
      }
      const start = m.index;
      const end = m.index + m[0].length;
      let crossesSentinel = false;
      for (let i = start; i < end; i += 1) {
        if (posMap[i] < 0) {
          crossesSentinel = true;
          break;
        }
      }
      if (!crossesSentinel) {
        matches.push({
          from: posMap[start],
          to: posMap[end - 1] + 1,
          text: m[0],
          blockText,
          blockStart: start,
          blockEnd: end,
          groups: Array.from(m),
          namedGroups: m.groups || null,
        });
        if (matches.length >= SEARCH_MAX_MATCHES) break;
      }
    }

    return false;
  });

  return matches;
}

function createSearchPlugin() {
  return new Plugin({
    key: searchPluginKey,
    state: {
      init: () => ({ regex: null, matches: [], activeIndex: -1 }),
      apply(tr, value, _oldState, newState) {
        const meta = tr.getMeta(searchPluginKey);
        if (meta) {
          const regex = meta.regex !== undefined ? meta.regex : value.regex;
          const matches = regex ? findRegexMatchesInDoc(newState.doc, regex) : [];
          let activeIndex = meta.activeIndex !== undefined ? meta.activeIndex : value.activeIndex;
          if (matches.length === 0) activeIndex = -1;
          else if (activeIndex < 0 || activeIndex >= matches.length) activeIndex = 0;
          return { regex, matches, activeIndex };
        }
        if (tr.docChanged && value.regex) {
          const matches = findRegexMatchesInDoc(newState.doc, value.regex);
          const activeIndex =
            matches.length > 0 ? Math.min(Math.max(value.activeIndex, 0), matches.length - 1) : -1;
          return { regex: value.regex, matches, activeIndex };
        }
        return value;
      },
    },
    props: {
      decorations(state) {
        const s = searchPluginKey.getState(state);
        if (!s || s.matches.length === 0) return DecorationSet.empty;
        const decos = s.matches.map((m, idx) =>
          Decoration.inline(m.from, m.to, {
            class: idx === s.activeIndex ? 'search-hit search-hit-current' : 'search-hit',
          }),
        );
        return DecorationSet.create(state.doc, decos);
      },
    },
  });
}

function isMarkActive(state, markType) {
  if (!markType) return false;
  const { from, $from, to, empty } = state.selection;
  if (empty) {
    return Boolean(markType.isInSet(state.storedMarks || $from.marks()));
  }
  return state.doc.rangeHasMark(from, to, markType);
}

function hasAncestor(state, nodeType) {
  if (!nodeType) return false;
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type === nodeType) return true;
  }
  return false;
}

function computeFormatState(state) {
  const { $from } = state.selection;
  const { nodes, marks } = editorSchema;
  const parentType = $from.parent.type;
  return {
    heading: parentType === nodes.heading ? $from.parent.attrs.level : null,
    paragraph: parentType === nodes.paragraph,
    bold: isMarkActive(state, marks.strong),
    italic: isMarkActive(state, marks.em),
    strike: isMarkActive(state, marks.strike),
    code: isMarkActive(state, marks.code),
    blockquote: hasAncestor(state, nodes.blockquote),
    bulletList: hasAncestor(state, nodes.bullet_list),
    orderedList: hasAncestor(state, nodes.ordered_list),
    taskList: hasAncestor(state, nodes.task_list),
    codeBlock: parentType === nodes.code_block,
    inTable: isInTable(state),
  };
}

export function createWysiwygEditor({
  mountEl,
  initialMarkdown = '',
  cleanMarkdown,
  initialDirty = false,
  wrapCode = false,
  breaks = false,
  onChange,
  onSave,
  onTableStateChange,
  onFormatStateChange,
  onOpenLink,
  resolveImageSrc,
  onInsertImageFile,
}) {
  let currentWrapCode = Boolean(wrapCode);
  let currentBreaks = Boolean(breaks);
  let suppressChange = false;
  let editorDestroyed = false;
  const codeBlockViews = new Set();

  function collectImageFiles(dataTransfer) {
    if (!dataTransfer) return [];
    const out = [];
    for (const file of Array.from(dataTransfer.files || [])) {
      if (
        (file.type && file.type.startsWith('image/')) ||
        /\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(file.name || '')
      ) {
        out.push(file);
      }
    }
    if (out.length === 0 && dataTransfer.items) {
      for (const item of Array.from(dataTransfer.items)) {
        if (item.kind === 'file' && item.type?.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) out.push(f);
        }
      }
    }
    return out;
  }

  async function insertImageFiles(files, dropPos = null) {
    if (!onInsertImageFile || files.length === 0) return;
    const uploaded = [];
    for (const file of files) {
      let inserted;
      try {
        inserted = await onInsertImageFile(file);
      } catch {
        continue;
      }
      if (editorDestroyed) return;
      if (inserted?.src) uploaded.push(inserted);
    }
    if (editorDestroyed || uploaded.length === 0) return;

    const imageNodes = uploaded.map((item) =>
      editorSchema.nodes.image.create({
        src: item.src,
        alt: item.alt ?? '',
      })
    );
    const fragment = Fragment.from(imageNodes);
    const tr = view.state.tr;

    if (typeof dropPos === 'number') {
      const clamped = Math.min(Math.max(0, dropPos), tr.doc.content.size);
      const $pos = tr.doc.resolve(clamped);
      if ($pos.parent.type.spec.code) {
        const afterCode = $pos.after($pos.depth);
        const para = editorSchema.nodes.paragraph.create(null, fragment);
        tr.insert(afterCode, para);
        tr.setSelection(
          TextSelection.near(
            tr.doc.resolve(Math.min(afterCode + para.nodeSize, tr.doc.content.size))
          )
        );
      } else if ($pos.parent.inlineContent) {
        tr.insert(clamped, fragment);
      } else {
        const para = editorSchema.nodes.paragraph.create(null, fragment);
        const safePos = insertPoint(tr.doc, clamped, editorSchema.nodes.paragraph);
        if (safePos !== null) {
          tr.insert(safePos, para);
        } else {
          tr.replaceSelection(new Slice(fragment, 0, 0));
        }
      }
    } else {
      tr.replaceSelection(new Slice(fragment, 0, 0));
    }

    view.dispatch(tr);
  }

  const initialDoc = parseMarkdownToDoc(initialMarkdown, { breaks: currentBreaks });
  let cleanDoc = initialDirty
    ? (cleanMarkdown !== undefined
      ? parseMarkdownToDoc(cleanMarkdown, { breaks: currentBreaks })
      : null)
    : initialDoc;
  const state = EditorState.create({
    doc: initialDoc,
    plugins: [
      createInputRulesPlugin(),
      ...createKeymapPlugins({ onSave }),
      dropCursor({ width: 2 }),
      gapCursor(),
      tableEditing(),
      createSearchPlugin(),
    ],
  });

  const view = new EditorView(mountEl, {
    state,
    nodeViews: {
      code_block: (node, pmView, getPos) => {
        const nv = new CodeBlockNodeView(node, pmView, getPos, {
          onSave,
          getWrapCode: () => currentWrapCode,
        });
        codeBlockViews.add(nv);
        const origDestroy = nv.destroy.bind(nv);
        nv.destroy = () => {
          codeBlockViews.delete(nv);
          origDestroy();
        };
        return nv;
      },
      math_block: (node, pmView, getPos) => new MathBlockNodeView(node, pmView, getPos),
      math_inline: (node, pmView, getPos) => new MathInlineNodeView(node, pmView, getPos),
      task_item: (node, pmView, getPos) => new TaskItemNodeView(node, pmView, getPos),
      table: (node) => new TableNodeView(node),
      image: (node, pmView, getPos) =>
        new ImageNodeView(node, pmView, getPos, { resolveImageSrc }),
    },
    handlePaste(_pmView, event) {
      if (!onInsertImageFile) return false;
      const files = collectImageFiles(event.clipboardData);
      if (files.length === 0) return false;

      const fileNames = new Set(
        files.map((f) => String(f.name || '').trim()).filter(Boolean)
      );
      const plain = String(event.clipboardData?.getData('text/plain') || '').trim();
      const plainLines = plain
        ? plain
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
      const hasNonFilePlain =
        plainLines.length > 0 && !plainLines.every((line) => fileNames.has(line));

      let hasNonImageHtml = false;
      const html = String(event.clipboardData?.getData('text/html') || '').trim();
      if (html && typeof DOMParser !== 'undefined') {
        try {
          const parsed = new DOMParser().parseFromString(html, 'text/html');
          hasNonImageHtml = Boolean(
            parsed.body?.textContent?.trim() ||
              parsed.body?.querySelector(
                'table, ul, ol, pre, blockquote, h1, h2, h3, h4, h5, h6'
              )
          );
        } catch {
          hasNonImageHtml = false;
        }
      }

      if (hasNonFilePlain || hasNonImageHtml) return false;
      event.preventDefault();
      void insertImageFiles(files, null);
      return true;
    },
    handleDrop(pmView, event, _slice, moved) {
      if (moved || !onInsertImageFile) return false;
      const files = collectImageFiles(event.dataTransfer);
      if (files.length === 0) return false;
      event.preventDefault();
      const coords = pmView.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      void insertImageFiles(files, coords?.pos ?? null);
      return true;
    },
    handleDOMEvents: {
      click(_pmView, event) {
        if (!(event.ctrlKey || event.metaKey)) return false;
        const target = event.target instanceof Element ? event.target : event.target?.parentElement;
        const anchor = target?.closest?.('a[href]');
        if (!anchor) return false;
        const href = String(anchor.getAttribute('href') || '').trim();
        if (!href) return false;
        if (onOpenLink) {
          const handled = onOpenLink(href);
          if (handled) {
            event.preventDefault();
            return true;
          }
          return false;
        }
        if (/^https?:\/\//i.test(href)) {
          event.preventDefault();
          window.open(href, '_blank', 'noopener');
          return true;
        }
        return false;
      },
    },
    dispatchTransaction(tr) {
      const prevSearch = searchPluginKey.getState(view.state);
      const nextState = view.state.apply(tr);
      view.updateState(nextState);
      const nextSearch = searchPluginKey.getState(nextState);
      const hadMatches = (prevSearch?.matches?.length || 0) > 0;
      const hasMatches = (nextSearch?.matches?.length || 0) > 0;
      if (hadMatches || hasMatches) {
        if (tr.docChanged || nextSearch !== prevSearch) {
          syncCodeBlockSearchHighlights(nextState);
        }
      }
      if (tr.docChanged && !suppressChange) {
        const dirty = cleanDoc
          ? nextState.doc.content.size !== cleanDoc.content.size || !nextState.doc.eq(cleanDoc)
          : true;
        onChange?.(dirty);
      }
      if (tr.selectionSet || tr.docChanged || tr.storedMarksSet) {
        const fmt = computeFormatState(nextState);
        onFormatStateChange?.(fmt);
        onTableStateChange?.(fmt.inTable);
      }
    },
  });

  function syncCodeBlockSearchHighlights(state) {
    if (codeBlockViews.size === 0) return;
    const searchState = searchPluginKey.getState(state);
    const matches = searchState?.matches || [];
    const activeIndex = searchState?.activeIndex ?? -1;
    for (const cbView of codeBlockViews) {
      if (typeof cbView.setSearchHighlights !== 'function') continue;
      if (matches.length === 0) {
        cbView.setSearchHighlights([]);
        continue;
      }
      let pos;
      try {
        pos = cbView.getPos?.();
      } catch {
        pos = null;
      }
      if (typeof pos !== 'number') {
        cbView.setSearchHighlights([]);
        continue;
      }
      const contentStart = pos + 1;
      const contentEnd = contentStart + (cbView.node?.content?.size || 0);
      const localRanges = [];
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i];
        if (m.to <= contentStart || m.from >= contentEnd) continue;
        localRanges.push({
          start: Math.max(0, m.from - contentStart),
          end: Math.min(contentEnd - contentStart, m.to - contentStart),
          isCurrent: i === activeIndex,
        });
      }
      cbView.setSearchHighlights(localRanges);
    }
  }

  {
    const fmt = computeFormatState(view.state);
    onFormatStateChange?.(fmt);
    onTableStateChange?.(fmt.inTable);
  }

  const flashTimers = new WeakMap();

  function scrollPosIntoView(pos, { flash = false } = {}) {
    try {
      const domAt = view.domAtPos(pos);
      const rawEl = domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
      const blockEl =
        rawEl?.closest?.('h1, h2, h3, h4, h5, h6, p, pre, blockquote, li, tr') || rawEl;
      if (!blockEl) return;
      const behavior =
        typeof matchMedia === 'function' &&
        matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth';
      blockEl.scrollIntoView({ behavior, block: 'center' });
      if (flash) {
        const prevTimer = flashTimers.get(blockEl);
        if (prevTimer) clearTimeout(prevTimer);
        blockEl.classList.remove('pm-focus-flash');
        void blockEl.offsetWidth;
        blockEl.classList.add('pm-focus-flash');
        const nextTimer = setTimeout(() => {
          blockEl.classList.remove('pm-focus-flash');
          if (flashTimers.get(blockEl) === nextTimer) {
            flashTimers.delete(blockEl);
          }
        }, 1200);
        flashTimers.set(blockEl, nextTimer);
      }
    } catch {
      // ignore out of range
    }
  }

  return {
    kind: 'wysiwyg',
    view,

    getValue() {
      return serializeDocToMarkdown(view.state.doc, { breaks: currentBreaks });
    },

    setValue(markdown, { silent = true, preserveView = false } = {}) {
      const nextDoc = parseMarkdownToDoc(markdown, { breaks: currentBreaks });
      const oldDoc = view.state.doc;
      const diffStart = oldDoc.content.findDiffStart(nextDoc.content);
      if (diffStart === null) {
        if (silent) cleanDoc = view.state.doc;
        return;
      }

      const oldAnchor = view.state.selection.anchor;
      const diffEnd = oldDoc.content.findDiffEnd(nextDoc.content);
      let endA = diffEnd ? diffEnd.a : oldDoc.content.size;
      let endB = diffEnd ? diffEnd.b : nextDoc.content.size;
      const overlap = diffStart - Math.min(endA, endB);
      if (overlap > 0) {
        endA += overlap;
        endB += overlap;
      }

      let tr = view.state.tr.replace(diffStart, endA, nextDoc.slice(diffStart, endB));
      if (!tr.doc.eq(nextDoc)) {
        tr = view.state.tr.replaceWith(0, oldDoc.content.size, nextDoc.content);
        if (preserveView) {
          const clamped = Math.max(0, Math.min(oldAnchor, tr.doc.content.size));
          tr.setSelection(TextSelection.near(tr.doc.resolve(clamped)));
        }
      }
      if (!preserveView) {
        tr.setSelection(TextSelection.atStart(tr.doc));
      }
      tr.setMeta('addToHistory', false);
      suppressChange = silent;
      try {
        view.dispatch(tr);
      } finally {
        suppressChange = false;
      }
      if (silent) {
        cleanDoc = view.state.doc;
      }
    },

    markClean() {
      cleanDoc = view.state.doc;
    },

    setCleanValue(markdown) {
      cleanDoc = parseMarkdownToDoc(String(markdown ?? ''), { breaks: currentBreaks });
    },

    setBreaks(enabled, sourceMarkdown) {
      const next = Boolean(enabled);
      if (next === currentBreaks) return;
      const wasClean = Boolean(cleanDoc && view.state.doc.eq(cleanDoc));
      const md = sourceMarkdown !== undefined
        ? sourceMarkdown
        : serializeDocToMarkdown(view.state.doc, { breaks: currentBreaks });
      currentBreaks = next;
      const doc = parseMarkdownToDoc(md, { breaks: currentBreaks });
      const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
      tr.setSelection(TextSelection.atStart(tr.doc));
      tr.setMeta('addToHistory', false);
      suppressChange = true;
      try {
        view.dispatch(tr);
      } finally {
        suppressChange = false;
      }
      if (wasClean && sourceMarkdown !== undefined) {
        cleanDoc = view.state.doc;
      }
    },

    focus() {
      view.focus();
    },

    hasFocus() {
      return view.hasFocus() || mountEl.contains(document.activeElement);
    },

    getSelectedText() {
      const { from, to, empty } = view.state.selection;
      if (empty) return '';
      return view.state.doc.textBetween(from, to, ' ');
    },

    setWrapCode(enabled) {
      currentWrapCode = Boolean(enabled);
      for (const nv of codeBlockViews) {
        nv.setWrapCode(currentWrapCode);
      }
    },

    // Search & Replace API for Sunset's SearchPanel
    search(regex, { keepIndex = false, activeIndex = 0, scroll = true } = {}) {
      const prev = searchPluginKey.getState(view.state);
      const nextIdx = keepIndex && prev && prev.activeIndex >= 0 ? prev.activeIndex : activeIndex;
      view.dispatch(view.state.tr.setMeta(searchPluginKey, { regex, activeIndex: nextIdx }));
      const s = searchPluginKey.getState(view.state);
      if (!s || s.matches.length === 0) return { total: 0, index: -1 };
      if (scroll) scrollPosIntoView(s.matches[s.activeIndex].from);
      return { total: s.matches.length, index: s.activeIndex };
    },

    focusMatch(index, { scroll = true } = {}) {
      const s = searchPluginKey.getState(view.state);
      if (!s || s.matches.length === 0) return { total: 0, index: -1 };
      const clamped = Math.max(0, Math.min(index, s.matches.length - 1));
      view.dispatch(view.state.tr.setMeta(searchPluginKey, { activeIndex: clamped }));
      if (scroll) scrollPosIntoView(s.matches[clamped].from);
      return { total: s.matches.length, index: clamped };
    },

    replaceCurrent(getReplacement) {
      const s = searchPluginKey.getState(view.state);
      if (!s || s.matches.length === 0 || s.activeIndex < 0) return false;
      const match = s.matches[s.activeIndex];
      const replacement = getReplacement(
        match.text,
        match.blockText,
        match.blockStart,
        match.blockEnd
      );
      if (replacement === null || replacement === undefined) return false;
      const nextAfterPos = match.from + replacement.length;
      const tr = view.state.tr.insertText(replacement, match.from, match.to);
      view.dispatch(tr);
      const updated = searchPluginKey.getState(view.state);
      let activeIndex = -1;
      let total = 0;
      if (updated && updated.matches.length > 0) {
        total = updated.matches.length;
        const nextIdx = updated.matches.findIndex((m) => m.from >= nextAfterPos);
        activeIndex = nextIdx >= 0 ? nextIdx : 0;
        view.dispatch(view.state.tr.setMeta(searchPluginKey, { activeIndex }));
        scrollPosIntoView(updated.matches[activeIndex].from);
      }
      return { replaced: true, total, activeIndex };
    },

    replaceAll(regex, replaceText, { literal = true } = {}) {
      const matches = findRegexMatchesInDoc(view.state.doc, regex);
      if (matches.length === 0) return 0;
      const expand = (m) => {
        if (literal) return replaceText;
        const groups = m.groups || [m.text];
        const named = m.namedGroups || {};
        return replaceText.replace(
          /\$(?:\$|&|`|'|<([^>]+)>|(\d{1,2}))/g,
          (tok, name, num) => {
            if (tok === '$$') return '$';
            if (tok === '$&') return groups[0] ?? '';
            if (tok === '$`') return (m.blockText || '').slice(0, m.blockStart || 0);
            if (tok === "$'") return (m.blockText || '').slice(m.blockEnd || 0);
            if (name !== undefined) return Object.hasOwn(named, name) ? (named[name] ?? '') : '';
            if (num !== undefined) {
              const idx = Number(num);
              if (idx >= 1 && idx < groups.length) return groups[idx] ?? '';
              if (num.length === 2) {
                const first = Number(num[0]);
                if (first >= 1 && first < groups.length) return (groups[first] ?? '') + num[1];
              }
            }
            return tok;
          }
        );
      };
      const tr = view.state.tr;
      for (let i = matches.length - 1; i >= 0; i -= 1) {
        const m = matches[i];
        tr.insertText(expand(m), m.from, m.to);
      }
      view.dispatch(tr);
      return matches.length;
    },

    clearSearch() {
      const prev = searchPluginKey.getState(view.state);
      if (!prev || (!prev.regex && prev.matches.length === 0)) return;
      view.dispatch(view.state.tr.setMeta(searchPluginKey, { regex: null, activeIndex: -1 }));
    },

    getOutline() {
      const items = [];
      view.state.doc.forEach((node, pos) => {
        if (node.type !== editorSchema.nodes.heading) return;
        let text = '';
        node.descendants((child) => {
          if (child.isText && child.text) text += child.text;
          else if (child.type === editorSchema.nodes.math_inline && child.attrs.content) {
            text += `$${child.attrs.content}$`;
          }
        });
        items.push({
          level: node.attrs.level,
          text: text.trim() || '(无标题)',
          pos,
        });
      });
      return items;
    },

    scrollToPos(pos, { flash = true } = {}) {
      if (!Number.isFinite(pos)) return;
      const clamped = Math.max(1, Math.min(pos + 1, view.state.doc.content.size));
      view.dispatch(
        view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(clamped))),
      );
      scrollPosIntoView(clamped, { flash });
      view.focus();
    },

    focusLine(line, sourceText = '') {
      // Match heading by (level, text) and nth occurrence up to `line`, otherwise scroll proportionally
      const lines = String(sourceText || '').replace(/\r\n?/g, '\n').split('\n');
      const targetIndex = Math.max(0, Number(line) - 1);
      const targetLineText = (lines[targetIndex] || '').trim();
      const headingMatch = targetLineText.match(/^(#{1,6})\s+(.*)$/);
      if (headingMatch) {
        const targetLevel = headingMatch[1].length;
        const rawHeadingText = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
        let plainHeadingText = rawHeadingText;
        try {
          const parsedHeading = parseMarkdownToDoc(targetLineText, { breaks: currentBreaks });
          const text = parsedHeading.firstChild?.textContent?.trim();
          if (text) plainHeadingText = text;
        } catch {
          // fallback to raw heading text
        }
        const matchesHeadingText = (candidate) =>
          candidate === plainHeadingText || candidate === rawHeadingText;

        let nth = 0;
        let fence = null;
        for (let i = 0; i < targetIndex && i < lines.length; i += 1) {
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
          const m = raw.trim().match(/^(#{1,6})\s+(.*)$/);
          if (m && m[1].length === targetLevel) {
            const candidateRaw = m[2].replace(/\s+#+\s*$/, '').trim();
            let matched = matchesHeadingText(candidateRaw);
            if (!matched) {
              try {
                const candidatePlain = parseMarkdownToDoc(raw.trim(), {
                  breaks: currentBreaks,
                }).firstChild?.textContent?.trim();
                if (candidatePlain) matched = matchesHeadingText(candidatePlain);
              } catch {
                // ignore malformed heading
              }
            }
            if (matched) {
              nth += 1;
            }
          }
        }

        let firstMatchPos = null;
        let nthMatchPos = null;
        let seen = 0;
        view.state.doc.descendants((node, pos) => {
          if (nthMatchPos !== null) return false;
          if (
            node.type === editorSchema.nodes.heading &&
            node.attrs.level === targetLevel &&
            matchesHeadingText(node.textContent.trim())
          ) {
            if (firstMatchPos === null) firstMatchPos = pos;
            if (seen === nth) {
              nthMatchPos = pos;
              return false;
            }
            seen += 1;
          }
          return true;
        });
        const foundPos = nthMatchPos !== null ? nthMatchPos : firstMatchPos;
        if (foundPos !== null) {
          const clamped = Math.min(foundPos + 1, view.state.doc.content.size);
          view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(clamped))));
          scrollPosIntoView(clamped, { flash: true });
          view.focus();
          return;
        }
      }

      const ratio = lines.length > 1 ? Math.min(1, Math.max(0, (Number(line) - 1) / lines.length)) : 0;
      const approxPos = Math.floor(view.state.doc.content.size * ratio);
      const clamped = Math.max(1, Math.min(approxPos, view.state.doc.content.size));
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(clamped))));
      scrollPosIntoView(clamped, { flash: true });
      view.focus();
    },

    // Formatting commands
    undo: () => {
      undo(view.state, view.dispatch);
      view.focus();
    },
    redo: () => {
      redo(view.state, view.dispatch);
      view.focus();
    },
    setHeading: (level) => {
      const { $from } = view.state.selection;
      if (
        $from.parent.type === editorSchema.nodes.heading &&
        $from.parent.attrs.level === level
      ) {
        setBlockType(editorSchema.nodes.paragraph)(view.state, view.dispatch);
      } else {
        setBlockType(editorSchema.nodes.heading, { level })(view.state, view.dispatch);
      }
      view.focus();
    },
    setParagraph: () => {
      setBlockType(editorSchema.nodes.paragraph)(view.state, view.dispatch);
      view.focus();
    },
    toggleBold: () => {
      toggleMark(editorSchema.marks.strong)(view.state, view.dispatch);
      view.focus();
    },
    toggleItalic: () => {
      toggleMark(editorSchema.marks.em)(view.state, view.dispatch);
      view.focus();
    },
    toggleStrike: () => {
      toggleMark(editorSchema.marks.strike)(view.state, view.dispatch);
      view.focus();
    },
    toggleInlineCode: () => {
      toggleMark(editorSchema.marks.code)(view.state, view.dispatch);
      view.focus();
    },
    toggleBlockquote: () => {
      if (hasAncestor(view.state, editorSchema.nodes.blockquote)) {
        lift(view.state, view.dispatch);
      } else {
        wrapIn(editorSchema.nodes.blockquote)(view.state, view.dispatch);
      }
      view.focus();
    },
    toggleBulletList: () => {
      if (hasAncestor(view.state, editorSchema.nodes.bullet_list)) {
        liftListItem(editorSchema.nodes.list_item)(view.state, view.dispatch);
      } else {
        wrapInList(editorSchema.nodes.bullet_list)(view.state, view.dispatch);
      }
      view.focus();
    },
    toggleOrderedList: () => {
      if (hasAncestor(view.state, editorSchema.nodes.ordered_list)) {
        liftListItem(editorSchema.nodes.list_item)(view.state, view.dispatch);
      } else {
        wrapInList(editorSchema.nodes.ordered_list)(view.state, view.dispatch);
      }
      view.focus();
    },
    insertTaskList: () => {
      const taskItem = editorSchema.nodes.task_item.create(
        { checked: false },
        editorSchema.nodes.paragraph.create(),
      );
      const taskList = editorSchema.nodes.task_list.create(null, taskItem);
      const { $from } = view.state.selection;
      let tableDepth = -1;
      for (let d = $from.depth; d > 0; d -= 1) {
        if ($from.node(d).type === editorSchema.nodes.table) {
          tableDepth = d;
          break;
        }
      }
      if (tableDepth > 0) {
        const afterTable = $from.after(tableDepth);
        const tr = view.state.tr.insert(afterTable, taskList);
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(afterTable + 2, tr.doc.content.size))));
        view.dispatch(tr.scrollIntoView());
      } else {
        view.dispatch(view.state.tr.replaceSelectionWith(taskList).scrollIntoView());
      }
      view.focus();
    },
    insertCodeBlock: () => {
      if (view.state.selection.$from.parent.type === editorSchema.nodes.code_block) {
        setBlockType(editorSchema.nodes.paragraph)(view.state, view.dispatch);
      } else {
        setBlockType(editorSchema.nodes.code_block, { params: '' })(view.state, view.dispatch);
      }
      view.focus();
    },
    insertMathBlock: () => {
      const node = editorSchema.nodes.math_block.create({ content: 'E = mc^2' });
      const { $from } = view.state.selection;
      let tableDepth = -1;
      for (let d = $from.depth; d > 0; d -= 1) {
        if ($from.node(d).type === editorSchema.nodes.table) {
          tableDepth = d;
          break;
        }
      }
      if (tableDepth > 0) {
        const afterTable = $from.after(tableDepth);
        const tr = view.state.tr.insert(afterTable, node);
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(afterTable + 1, tr.doc.content.size))));
        view.dispatch(tr.scrollIntoView());
      } else {
        view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
      }
      view.focus();
    },
    insertTable: (rows = 3, cols = 3) => {
      const headerCells = Array.from({ length: cols }, (_, i) =>
        editorSchema.nodes.table_header.create(null, editorSchema.text(`列 ${i + 1}`)),
      );
      const headerRow = editorSchema.nodes.table_row.create(null, headerCells);
      const bodyRows = Array.from({ length: Math.max(1, rows - 1) }, () => {
        const cells = Array.from({ length: cols }, () => editorSchema.nodes.table_cell.create());
        return editorSchema.nodes.table_row.create(null, cells);
      });
      const table = editorSchema.nodes.table.create(null, [headerRow, ...bodyRows]);
      const { $from } = view.state.selection;
      let tableDepth = -1;
      for (let d = $from.depth; d > 0; d -= 1) {
        if ($from.node(d).type === editorSchema.nodes.table) {
          tableDepth = d;
          break;
        }
      }
      if (tableDepth > 0) {
        const afterTable = $from.after(tableDepth);
        const tr = view.state.tr.insert(afterTable, table);
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(afterTable + 3, tr.doc.content.size))));
        view.dispatch(tr.scrollIntoView());
      } else {
        view.dispatch(view.state.tr.replaceSelectionWith(table).scrollIntoView());
      }
      view.focus();
    },
    addTableRow: () => {
      addRowAfter(view.state, view.dispatch);
      view.focus();
    },
    addTableColumn: () => {
      addColumnAfter(view.state, view.dispatch);
      view.focus();
    },
    deleteTableRow: () => {
      deleteRow(view.state, view.dispatch);
      view.focus();
    },
    deleteTableColumn: () => {
      deleteColumn(view.state, view.dispatch);
      view.focus();
    },
    deleteTable: () => {
      deleteTable(view.state, view.dispatch);
      view.focus();
    },
    insertHr: () => {
      const hr = editorSchema.nodes.horizontal_rule.create();
      const para = editorSchema.nodes.paragraph.create();
      const { $from } = view.state.selection;
      let tableDepth = -1;
      for (let d = $from.depth; d > 0; d -= 1) {
        if ($from.node(d).type === editorSchema.nodes.table) {
          tableDepth = d;
          break;
        }
      }
      if (tableDepth > 0) {
        const afterTable = $from.after(tableDepth);
        const tr = view.state.tr.insert(afterTable, [hr, para]);
        tr.setSelection(
          TextSelection.near(tr.doc.resolve(Math.min(afterTable + hr.nodeSize + 1, tr.doc.content.size))),
        );
        view.dispatch(tr.scrollIntoView());
        view.focus();
        return;
      }
      if ($from.parent.type !== editorSchema.nodes.paragraph) {
        const candidatePos =
          $from.depth === 0 ? view.state.selection.to : $from.after();
        const afterBlock =
          insertPoint(
            view.state.doc,
            candidatePos,
            editorSchema.nodes.horizontal_rule,
          ) ?? candidatePos;
        const tr = view.state.tr.insert(afterBlock, [hr, para]);
        tr.setSelection(
          TextSelection.near(
            tr.doc.resolve(Math.min(afterBlock + hr.nodeSize + 1, tr.doc.content.size)),
          ),
        );
        view.dispatch(tr.scrollIntoView());
        view.focus();
        return;
      }
      const tr = view.state.tr.replaceSelectionWith(hr);
      const posAfter = tr.selection.to;
      const $after = tr.doc.resolve(posAfter);
      if ($after.parent.type !== editorSchema.nodes.paragraph) {
        tr.insert(posAfter, para);
        tr.setSelection(
          TextSelection.near(tr.doc.resolve(Math.min(posAfter + 1, tr.doc.content.size))),
        );
      }
      view.dispatch(tr.scrollIntoView());
      view.focus();
    },

    destroy() {
      editorDestroyed = true;
      view.destroy();
    },
  };
}
