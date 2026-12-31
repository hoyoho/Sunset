import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { Compartment, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { sunsetCodeMirrorTheme, sunsetLanguages, sunsetSyntaxHighlighting } from './highlight.js';

const setSearchHighlightsEffect = StateEffect.define();

function computeTextDiff(oldText, newText) {
  if (oldText === newText) return null;
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start += 1;
  }
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return {
    from: start,
    to: oldEnd,
    insert: newText.slice(start, newEnd),
  };
}

const searchHighlightField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    decos = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setSearchHighlightsEffect)) {
        const { ranges, activeIndex } = effect.value;
        if (!ranges || ranges.length === 0) return Decoration.none;
        const docLen = tr.state.doc.length;
        const marks = [];
        for (let i = 0; i < ranges.length; i += 1) {
          const from = Math.max(0, Math.min(ranges[i].start, docLen));
          const to = Math.max(from, Math.min(ranges[i].end, docLen));
          if (to > from) {
            marks.push(
              Decoration.mark({
                class: i === activeIndex ? 'search-hit search-hit-current' : 'search-hit',
              }).range(from, to),
            );
          }
        }
        return Decoration.set(marks, true);
      }
    }
    return decos;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function createSourceEditor({
  mountEl,
  initialValue = '',
  cleanValue,
  initialDirty = false,
  wrapCode = false,
  onChange,
  onSave,
  onToggleSource,
}) {
  const wrapCompartment = new Compartment();
  let suppressChange = false;
  let cleanDoc = null;
  let hasSearchHighlights = false;

  const view = new EditorView({
    state: EditorState.create({
      doc: initialValue,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        sunsetCodeMirrorTheme,
        history(),
        markdown({ codeLanguages: sunsetLanguages }),
        sunsetSyntaxHighlighting,
        searchHighlightField,
        wrapCompartment.of(wrapCode ? EditorView.lineWrapping : []),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              if (onSave) {
                onSave();
                return true;
              }
              return false;
            },
          },
          {
            key: 'Mod-/',
            run: () => {
              if (onToggleSource) {
                onToggleSource();
                return true;
              }
              return false;
            },
          },
          indentWithTab,
          ...historyKeymap,
          ...defaultKeymap.filter((binding) => binding.key !== 'Mod-/'),
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressChange) {
            const dirty = cleanDoc
              ? update.state.doc.length !== cleanDoc.length || !update.state.doc.eq(cleanDoc)
              : true;
            onChange?.(dirty);
          }
        }),
      ],
    }),
    parent: mountEl,
  });

  if (cleanValue !== undefined) {
    cleanDoc =
      cleanValue === initialValue
        ? view.state.doc
        : EditorState.create({ doc: String(cleanValue) }).doc;
  } else if (!initialDirty) {
    cleanDoc = view.state.doc;
  }

  return {
    kind: 'source',
    view,

    getValue() {
      return view.state.doc.toString();
    },

    setValue(text, { silent = true, preserveView = false } = {}) {
      const nextText = String(text ?? '');
      const scroller = view.scrollDOM;
      const prevScrollTop = scroller.scrollTop;
      const prevScrollLeft = scroller.scrollLeft;
      const diff = computeTextDiff(view.state.doc.toString(), nextText);
      if (diff) {
        suppressChange = silent;
        try {
          view.dispatch({
            changes: diff,
            annotations: Transaction.addToHistory.of(false),
          });
        } finally {
          suppressChange = false;
        }
      }
      if (silent) {
        cleanDoc = view.state.doc;
      }
      if (preserveView) {
        scroller.scrollTop = prevScrollTop;
        scroller.scrollLeft = prevScrollLeft;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (scroller.isConnected) {
              scroller.scrollTop = prevScrollTop;
              scroller.scrollLeft = prevScrollLeft;
            }
          });
        }
      }
    },

    getScrollPosition() {
      return {
        top: view.scrollDOM.scrollTop,
        left: view.scrollDOM.scrollLeft,
      };
    },

    setScrollPosition({ top = 0, left = 0 } = {}) {
      view.scrollDOM.scrollTop = top;
      view.scrollDOM.scrollLeft = left;
    },

    markClean() {
      cleanDoc = view.state.doc;
    },

    setCleanValue(text) {
      cleanDoc = EditorState.create({ doc: String(text ?? '') }).doc;
    },

    focus() {
      view.focus();
    },

    hasFocus() {
      return view.hasFocus || mountEl.contains(document.activeElement);
    },

    getSelectedText() {
      const { from, to } = view.state.selection.main;
      if (to <= from) return '';
      return view.state.sliceDoc(from, to);
    },

    setSelectionRange(start, end, { scroll = true } = {}) {
      const docLen = view.state.doc.length;
      const from = Math.max(0, Math.min(start, docLen));
      const to = Math.max(from, Math.min(end, docLen));
      const effects = scroll ? [EditorView.scrollIntoView(from, { y: 'center' })] : [];
      view.dispatch({
        selection: { anchor: from, head: to },
        effects,
      });
    },

    setSearchDecorations(ranges, activeIndex) {
      const nextHas = Array.isArray(ranges) && ranges.length > 0;
      if (!nextHas && !hasSearchHighlights) return;
      hasSearchHighlights = nextHas;
      view.dispatch({
        effects: setSearchHighlightsEffect.of({ ranges, activeIndex }),
      });
    },

    clearSearch() {
      if (!hasSearchHighlights) return;
      hasSearchHighlights = false;
      view.dispatch({
        effects: setSearchHighlightsEffect.of({ ranges: [], activeIndex: -1 }),
      });
    },

    replaceRange(start, end, replacement) {
      const docLen = view.state.doc.length;
      const from = Math.max(0, Math.min(start, docLen));
      const to = Math.max(from, Math.min(end, docLen));
      view.dispatch({
        changes: { from, to, insert: replacement },
        selection: { anchor: from + replacement.length },
      });
    },

    replaceAllText(nextText) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextText },
      });
    },

    focusLine(line) {
      const lineNum = Math.max(1, Math.min(Number(line) || 1, view.state.doc.lines));
      const lineObj = view.state.doc.line(lineNum);
      view.dispatch({
        selection: { anchor: lineObj.from },
        effects: [EditorView.scrollIntoView(lineObj.from, { y: 'center' })],
      });
      view.focus();
    },

    setWrapCode(enabled) {
      view.dispatch({
        effects: wrapCompartment.reconfigure(enabled ? EditorView.lineWrapping : []),
      });
    },

    destroy() {
      view.destroy();
    },
  };
}
