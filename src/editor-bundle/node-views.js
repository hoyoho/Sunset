import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { Compartment, EditorState as CMState, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  EditorView as CMView,
  drawSelection,
  highlightActiveLine,
  keymap as cmKeymap,
  lineNumbers,
} from '@codemirror/view';
import katex from 'katex';
import { redo as pmRedo, undo as pmUndo } from 'prosemirror-history';
import { Selection, TextSelection } from 'prosemirror-state';
import { loadLanguageSupport, sunsetCodeMirrorTheme, sunsetSyntaxHighlighting } from './highlight.js';
import { editorSchema } from './schema.js';

const setCodeSearchHighlightsEffect = StateEffect.define();

const codeSearchHighlightField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    decos = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setCodeSearchHighlightsEffect)) {
        const ranges = effect.value || [];
        if (ranges.length === 0) return Decoration.none;
        const docLen = tr.state.doc.length;
        const marks = [];
        for (const r of ranges) {
          const from = Math.max(0, Math.min(r.start, docLen));
          const to = Math.max(from, Math.min(r.end, docLen));
          if (to > from) {
            marks.push(
              Decoration.mark({
                class: r.isCurrent ? 'search-hit search-hit-current' : 'search-hit',
              }).range(from, to),
            );
          }
        }
        return Decoration.set(marks, true);
      }
    }
    return decos;
  },
  provide: (field) => CMView.decorations.from(field),
});

let mermaidCounter = 0;

function computeDiff(oldText, newText) {
  if (oldText === newText) return null;
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start++;
  }
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }
  return {
    from: start,
    to: oldEnd,
    text: newText.slice(start, newEnd),
  };
}

function configureMermaidFromSunsetTheme() {
  if (window.SunsetMarkdownView?.configureMermaid) {
    return window.SunsetMarkdownView.configureMermaid();
  }
  if (!window.mermaid) return false;
  try {
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      dompurifyConfig: {
        FORBID_TAGS: [
          'style',
          'iframe',
          'object',
          'embed',
          'img',
          'image',
          'feImage',
          'use',
          'form',
          'input',
          'button',
          'textarea',
          'select',
          'option',
          'dialog',
          'audio',
          'video',
          'picture',
          'source',
        ],
        FORBID_ATTR: ['srcset', 'background', 'srcdoc', 'xlink:href'],
        ALLOW_DATA_ATTR: false,
      },
      secure: [
        'secure',
        'securityLevel',
        'startOnLoad',
        'maxTextSize',
        'maxEdges',
        'suppressErrorRendering',
        'dompurifyConfig',
        'theme',
        'themeCSS',
        'themeVariables',
        'htmlLabels',
        'fontFamily',
        'deterministicIds',
        'deterministicIDSeed',
      ],
      theme: 'base',
      htmlLabels: true,
      flowchart: { useMaxWidth: true, wrappingWidth: 200 },
      sequence: { useMaxWidth: false },
    });
    return true;
  } catch {
    return false;
  }
}

export class CodeBlockNodeView {
  constructor(node, view, getPos, options = {}) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.onSave = options.onSave;
    this.langCompartment = new Compartment();
    this.wrapCompartment = new Compartment();
    this.mermaidTimer = null;
    this.updating = false;

    this.dom = document.createElement('div');
    this.dom.className = 'pm-fences';

    this.mermaidPreview = document.createElement('div');
    this.mermaidPreview.className = 'pm-mermaid-preview';
    this.mermaidPreview.style.display = 'none';
    this.dom.appendChild(this.mermaidPreview);

    const cmHost = document.createElement('div');
    cmHost.className = 'pm-fences-cm';
    this.dom.appendChild(cmHost);

    const footer = document.createElement('div');
    footer.className = 'pm-fences-footer';

    this.langInput = document.createElement('input');
    this.langInput.type = 'text';
    this.langInput.className = 'pm-fences-lang';
    this.langInput.placeholder = 'plain text';
    this.langInput.value = node.attrs.params || '';
    this.langInput.setAttribute('spellcheck', 'false');

    this.langInput.addEventListener('input', () => this.updateLangAttr());
    this.langInput.addEventListener('change', () => this.updateLangAttr());
    this.langInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        this.updateLangAttr();
        if (this.onSave) this.onSave();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        this.updateLangAttr();
        this.cm.focus();
      }
    });

    footer.appendChild(this.langInput);
    this.dom.appendChild(footer);

    const wrapExt = options.getWrapCode?.() ? CMView.lineWrapping : [];

    this.hasSearchHighlights = false;
    this.cm = new CMView({
      state: CMState.create({
        doc: node.textContent,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          drawSelection(),
          sunsetCodeMirrorTheme,
          sunsetSyntaxHighlighting,
          codeSearchHighlightField,
          this.langCompartment.of([]),
          this.wrapCompartment.of(wrapExt),
          cmKeymap.of([
            ...this.buildExitKeymap(),
            indentWithTab,
            ...defaultKeymap.filter(
              (binding) =>
                binding.key !== 'Mod-/' &&
                String(binding.key || '').toLowerCase() !== 'shift-mod-k',
            ),
          ]),
          CMView.updateListener.of((update) => {
            if (update.docChanged && !this.updating) {
              this.syncToProseMirror();
            } else if (update.selectionSet && update.view.hasFocus && !this.updating) {
              this.forwardSelection();
            }
            if (update.focusChanged) {
              this.dom.classList.toggle('is-focused', update.view.hasFocus);
              if (update.view.hasFocus && !this.updating) {
                this.forwardSelection();
              }
            }
          }),
        ],
      }),
      parent: cmHost,
    });

    this.langSeq = 0;
    this.mermaidSeq = 0;

    this.onThemeChange = () => this.renderMermaidIfNeeded();
    document.addEventListener('sunset-theme-changed', this.onThemeChange);

    this.loadLanguage(node.attrs.params || '');
    this.renderMermaidIfNeeded();
  }

  setWrapCode(enabled) {
    this.cm.dispatch({
      effects: this.wrapCompartment.reconfigure(enabled ? CMView.lineWrapping : []),
    });
  }

  setSearchHighlights(ranges) {
    const list = Array.isArray(ranges) ? ranges : [];
    if (list.length === 0 && !this.hasSearchHighlights) return;
    this.hasSearchHighlights = list.length > 0;
    this.cm.dispatch({
      effects: setCodeSearchHighlightsEffect.of(list),
    });
  }

  forwardSelection() {
    if (!this.cm.hasFocus) return;
    const pos = this.getPos();
    if (pos === undefined) return;
    const startPos = pos + 1;
    const main = this.cm.state.selection.main;
    const maxLen = this.node.content.size;
    const anchor = startPos + Math.max(0, Math.min(main.anchor, maxLen));
    const head = startPos + Math.max(0, Math.min(main.head, maxLen));
    const cur = this.view.state.selection;
    if (cur.anchor === anchor && cur.head === head) return;
    this.updating = true;
    try {
      this.view.dispatch(
        this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, anchor, head)),
      );
    } finally {
      this.updating = false;
    }
  }

  setSelection(anchor, head) {
    if (this.updating) return;
    if (document.activeElement === this.langInput) return;
    const docLen = this.cm.state.doc.length;
    const clampedAnchor = Math.max(0, Math.min(anchor, docLen));
    const clampedHead = Math.max(0, Math.min(head, docLen));
    if (!this.cm.hasFocus) {
      this.cm.focus();
    }
    const cur = this.cm.state.selection.main;
    if (cur.anchor === clampedAnchor && cur.head === clampedHead) return;
    this.updating = true;
    try {
      this.cm.dispatch({
        selection: { anchor: clampedAnchor, head: clampedHead },
        scrollIntoView: true,
      });
    } finally {
      this.updating = false;
    }
  }

  buildExitKeymap() {
    return [
      {
        key: 'Mod-s',
        run: () => {
          if (this.onSave) {
            this.onSave();
            return true;
          }
          return false;
        },
      },
      {
        key: 'Mod-z',
        run: () => {
          pmUndo(this.view.state, this.view.dispatch);
          if (!this.dom.isConnected) this.view.focus();
          return true;
        },
      },
      {
        key: 'Mod-y',
        run: () => {
          pmRedo(this.view.state, this.view.dispatch);
          if (!this.dom.isConnected) this.view.focus();
          return true;
        },
      },
      {
        key: 'Mod-Shift-z',
        run: () => {
          pmRedo(this.view.state, this.view.dispatch);
          if (!this.dom.isConnected) this.view.focus();
          return true;
        },
      },
      {
        key: 'Shift-Mod-k',
        run: () => this.convertToParagraph(),
      },
      {
        key: 'Shift-Mod-K',
        run: () => this.convertToParagraph(),
      },
      {
        key: 'ArrowUp',
        run: (cmView) => {
          const { main } = cmView.state.selection;
          if (!main.empty) return false;
          const line = cmView.state.doc.lineAt(main.head);
          if (line.number === 1) return this.exitToProseMirror(-1);
          return false;
        },
      },
      {
        key: 'ArrowLeft',
        run: (cmView) => {
          const { main } = cmView.state.selection;
          if (main.empty && main.head === 0) return this.exitToProseMirror(-1);
          return false;
        },
      },
      {
        key: 'ArrowDown',
        run: (cmView) => {
          const { main } = cmView.state.selection;
          if (!main.empty) return false;
          const line = cmView.state.doc.lineAt(main.head);
          if (line.number === cmView.state.doc.lines) return this.exitToProseMirror(1);
          return false;
        },
      },
      {
        key: 'ArrowRight',
        run: (cmView) => {
          const { main } = cmView.state.selection;
          if (main.empty && main.head === cmView.state.doc.length) {
            return this.exitToProseMirror(1);
          }
          return false;
        },
      },
      {
        key: 'Backspace',
        run: (cmView) => {
          if (cmView.state.doc.length === 0) {
            const pos = this.getPos();
            if (pos === undefined) return false;
            const tr = this.view.state.tr.replaceWith(
              pos,
              pos + this.node.nodeSize,
              editorSchema.nodes.paragraph.create(),
            );
            tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
            this.view.dispatch(tr);
            this.view.focus();
            return true;
          }
          return false;
        },
      },
      {
        key: 'Mod-Enter',
        run: () => {
          const pos = this.getPos();
          if (pos === undefined) return false;
          const after = pos + this.node.nodeSize;
          const tr = this.view.state.tr.insert(after, editorSchema.nodes.paragraph.create());
          tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)));
          this.view.dispatch(tr);
          this.view.focus();
          return true;
        },
      },
    ];
  }

  convertToParagraph() {
    const pos = this.getPos();
    if (pos === undefined) return false;
    const text = this.cm.state.doc.toString();
    const para = text
      ? editorSchema.nodes.paragraph.create(null, editorSchema.text(text))
      : editorSchema.nodes.paragraph.create();
    const headOffset = Math.min(this.cm.state.selection.main.head, text.length);
    const tr = this.view.state.tr.replaceWith(pos, pos + this.node.nodeSize, para);
    tr.setSelection(
      TextSelection.near(tr.doc.resolve(Math.min(pos + 1 + headOffset, tr.doc.content.size))),
    );
    this.view.dispatch(tr.scrollIntoView());
    this.view.focus();
    return true;
  }

  exitToProseMirror(dir) {
    const pos = this.getPos();
    if (pos === undefined) return false;
    const targetPos = dir < 0 ? pos : pos + this.node.nodeSize;
    const selection = Selection.near(this.view.state.doc.resolve(targetPos), dir);
    this.view.dispatch(this.view.state.tr.setSelection(selection).scrollIntoView());
    this.view.focus();
    return true;
  }

  updateLangAttr() {
    const pos = this.getPos();
    if (pos === undefined) return;
    const nextLang = this.langInput.value.trim();
    if (nextLang !== (this.node.attrs.params || '')) {
      const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
        ...this.node.attrs,
        params: nextLang,
      });
      this.updating = true;
      try {
        this.view.dispatch(tr);
      } finally {
        this.updating = false;
      }
    }
  }

  async loadLanguage(langName) {
    const seq = ++this.langSeq;
    const support = await loadLanguageSupport(langName);
    if (!this.dom.isConnected || seq !== this.langSeq) return;
    this.cm.dispatch({ effects: this.langCompartment.reconfigure(support || []) });
  }

  renderMermaidIfNeeded() {
    const seq = ++this.mermaidSeq;
    if (this.mermaidTimer) {
      window.clearTimeout(this.mermaidTimer);
      this.mermaidTimer = null;
    }

    const lang = (this.node.attrs.params || '').trim().toLowerCase();
    if (lang !== 'mermaid' && lang !== 'mmd') {
      this.mermaidPreview.style.display = 'none';
      this.dom.classList.remove('is-mermaid');
      return;
    }

    this.dom.classList.add('is-mermaid');
    this.mermaidPreview.style.display = 'block';
    const source = this.cm.state.doc.toString().trim();
    if (!source) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'pm-mermaid-empty';
      emptyEl.textContent = '空白 Mermaid 图表';
      this.mermaidPreview.replaceChildren(emptyEl);
      return;
    }

    this.mermaidTimer = window.setTimeout(async () => {
      this.mermaidTimer = null;
      if (!this.dom.isConnected || seq !== this.mermaidSeq) return;
      if (!configureMermaidFromSunsetTheme()) {
        this.mermaidPreview.textContent = '图表渲染器未加载';
        return;
      }
      try {
        const id = `sunset-pm-mermaid-${Date.now()}-${++mermaidCounter}`;
        const result = await window.mermaid.render(id, source);
        if (!this.dom.isConnected || seq !== this.mermaidSeq) return;
        const svg = typeof result === 'string' ? result : result?.svg || '';
        const fragment = window.SunsetMarkdownView?.sanitizeMermaidSvgToFragment
          ? window.SunsetMarkdownView.sanitizeMermaidSvgToFragment(svg)
          : window.DOMPurify
            ? window.DOMPurify.sanitize(svg, {
                USE_PROFILES: { html: true, svg: true, svgFilters: true },
                ALLOW_DATA_ATTR: false,
                RETURN_DOM_FRAGMENT: true,
                ADD_TAGS: ['foreignObject'],
                ADD_ATTR: ['dominant-baseline'],
                HTML_INTEGRATION_POINTS: { foreignobject: true },
                FORBID_TAGS: [
                  'style',
                  'form',
                  'input',
                  'button',
                  'textarea',
                  'select',
                  'option',
                  'dialog',
                  'audio',
                  'video',
                  'picture',
                  'source',
                  'iframe',
                  'object',
                  'embed',
                  'img',
                  'image',
                  'feImage',
                  'use',
                ],
                FORBID_ATTR: ['style', 'srcset', 'background'],
              })
            : null;
        if (!fragment || !fragment.childNodes.length) {
          const errEl = document.createElement('div');
          errEl.className = 'pm-mermaid-error';
          errEl.textContent = '图表安全净化组件未加载';
          this.mermaidPreview.replaceChildren(errEl);
          return;
        }
        this.mermaidPreview.replaceChildren(fragment);
      } catch (err) {
        if (!this.dom.isConnected || seq !== this.mermaidSeq) return;
        const msg = err instanceof Error ? err.message : String(err);
        const errEl = document.createElement('div');
        errEl.className = 'pm-mermaid-error';
        errEl.textContent = `图表渲染失败：${msg}`;
        this.mermaidPreview.replaceChildren(errEl);
      }
    }, 180);
  }

  syncToProseMirror() {
    const pos = this.getPos();
    if (pos === undefined) return;
    const cmText = this.cm.state.doc.toString();
    const pmText = this.node.textContent;
    const diff = computeDiff(pmText, cmText);
    if (!diff) return;

    const startPos = pos + 1;
    const tr = this.view.state.tr;
    if (diff.text) {
      tr.replaceWith(startPos + diff.from, startPos + diff.to, editorSchema.text(diff.text));
    } else {
      tr.delete(startPos + diff.from, startPos + diff.to);
    }
    const main = this.cm.state.selection.main;
    const selAnchor = startPos + Math.max(0, Math.min(main.anchor, cmText.length));
    const selHead = startPos + Math.max(0, Math.min(main.head, cmText.length));
    tr.setSelection(TextSelection.create(tr.doc, selAnchor, selHead));
    this.updating = true;
    try {
      this.view.dispatch(tr);
    } finally {
      this.updating = false;
    }
    this.renderMermaidIfNeeded();
  }

  update(node) {
    if (node.type !== this.node.type) return false;
    const oldLang = this.node.attrs.params || '';
    const newLang = node.attrs.params || '';
    this.node = node;

    if (oldLang !== newLang) {
      this.langInput.value = newLang;
      this.loadLanguage(newLang);
      this.renderMermaidIfNeeded();
    }

    const cmText = this.cm.state.doc.toString();
    const pmText = node.textContent;
    const diff = computeDiff(cmText, pmText);
    if (diff) {
      this.updating = true;
      try {
        this.cm.dispatch({
          changes: { from: diff.from, to: diff.to, insert: diff.text },
        });
      } finally {
        this.updating = false;
      }
      this.renderMermaidIfNeeded();
    }
    return true;
  }

  stopEvent(event) {
    return this.dom.contains(event.target);
  }

  ignoreMutation() {
    return true;
  }

  destroy() {
    this.langSeq += 1;
    this.mermaidSeq += 1;
    if (this.mermaidTimer) {
      window.clearTimeout(this.mermaidTimer);
      this.mermaidTimer = null;
    }
    document.removeEventListener('sunset-theme-changed', this.onThemeChange);
    this.cm.destroy();
  }
}

export class MathBlockNodeView {
  constructor(node, view, getPos) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.editing = false;

    this.dom = document.createElement('div');
    this.dom.className = 'pm-math-block';

    this.editorBox = document.createElement('textarea');
    this.editorBox.className = 'pm-math-editor';
    this.editorBox.rows = 3;
    this.editorBox.placeholder = '输入 LaTeX 公式...';
    this.editorBox.value = node.attrs.content || '';
    this.editorBox.style.display = 'none';

    this.previewBox = document.createElement('div');
    this.previewBox.className = 'pm-math-preview';

    this.dom.appendChild(this.editorBox);
    this.dom.appendChild(this.previewBox);

    this.renderMath(node.attrs.content || '');

    this.previewBox.addEventListener('click', (e) => {
      e.stopPropagation();
      this.enterEdit();
    });

    this.editorBox.addEventListener('input', () => {
      this.renderMath(this.editorBox.value);
      this.commitContent(this.editorBox.value);
    });

    this.editorBox.addEventListener('blur', () => this.exitEdit());

    this.editorBox.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' && (e.ctrlKey || e.metaKey)) || e.key === 'Escape') {
        e.preventDefault();
        this.exitEdit();
        const pos = this.getPos();
        if (pos !== undefined) {
          const after = pos + this.node.nodeSize;
          const tr = this.view.state.tr;
          tr.setSelection(Selection.near(tr.doc.resolve(Math.min(after, tr.doc.content.size))));
          this.view.dispatch(tr);
          this.view.focus();
        }
      }
    });
  }

  enterEdit() {
    if (this.editing) return;
    this.editing = true;
    this.dom.classList.add('is-editing');
    this.editorBox.style.display = 'block';
    this.editorBox.value = this.node.attrs.content || '';
    this.editorBox.focus();
  }

  exitEdit() {
    if (!this.editing) return;
    this.editing = false;
    this.dom.classList.remove('is-editing');
    this.editorBox.style.display = 'none';
  }

  commitContent(content) {
    const pos = this.getPos();
    if (pos === undefined || content === this.node.attrs.content) return;
    const tr = this.view.state.tr.setNodeMarkup(pos, undefined, { content });
    this.view.dispatch(tr);
  }

  renderMath(latex) {
    const trimmed = latex.trim();
    if (!trimmed) {
      const placeholder = document.createElement('span');
      placeholder.className = 'pm-math-placeholder';
      placeholder.textContent = '空数学公式块（点击编辑）';
      this.previewBox.replaceChildren(placeholder);
      return;
    }
    try {
      katex.render(trimmed, this.previewBox, {
        displayMode: true,
        throwOnError: false,
      });
    } catch (err) {
      this.previewBox.textContent = err instanceof Error ? err.message : trimmed;
    }
  }

  selectNode() {
    this.dom.classList.add('ProseMirror-selectednode');
  }

  deselectNode() {
    this.dom.classList.remove('ProseMirror-selectednode');
    this.exitEdit();
  }

  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    const content = node.attrs.content || '';
    if (!this.editing || this.editorBox.value !== content) {
      this.editorBox.value = content;
    }
    this.renderMath(content);
    return true;
  }

  stopEvent(event) {
    return event.target === this.editorBox;
  }

  ignoreMutation() {
    return true;
  }
}

export class MathInlineNodeView {
  constructor(node, view, getPos) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.popover = null;

    this.dom = document.createElement('span');
    this.dom.className = 'pm-math-inline';

    this.renderSpan = document.createElement('span');
    this.renderSpan.className = 'pm-math-inline-render';
    this.dom.appendChild(this.renderSpan);

    this.renderMath(node.attrs.content || '');

    this.dom.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openPopover();
    });
  }

  renderMath(latex) {
    try {
      katex.render(latex || '\\square', this.renderSpan, {
        displayMode: false,
        throwOnError: false,
      });
    } catch {
      this.renderSpan.textContent = `$${latex}$`;
    }
  }

  openPopover() {
    if (this.popover) return;
    const pop = document.createElement('div');
    pop.className = 'pm-math-popover';

    const input = document.createElement('input');
    input.type = 'text';
    input.value = this.node.attrs.content || '';
    input.placeholder = 'LaTeX 行内公式';
    pop.appendChild(input);

    this.dom.appendChild(pop);
    this.popover = pop;

    const rect = pop.getBoundingClientRect();
    const maxRight = window.innerWidth - 12;
    if (rect.right > maxRight) {
      const shift = Math.min(rect.right - maxRight, Math.max(0, rect.left - 12));
      pop.style.left = `${-shift}px`;
    }

    input.focus();
    input.select();

    const close = () => {
      if (this.blurTimer) {
        window.clearTimeout(this.blurTimer);
        this.blurTimer = null;
      }
      if (this.popover) {
        this.popover.remove();
        this.popover = null;
      }
    };

    input.addEventListener('input', () => {
      const pos = this.getPos();
      if (pos !== undefined) {
        const tr = this.view.state.tr.setNodeMarkup(pos, undefined, { content: input.value });
        this.view.dispatch(tr);
      }
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        close();
        this.view.focus();
      }
    });

    input.addEventListener('blur', () => {
      if (this.blurTimer) window.clearTimeout(this.blurTimer);
      this.blurTimer = window.setTimeout(close, 120);
    });
  }

  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.renderMath(node.attrs.content || '');
    return true;
  }

  stopEvent(event) {
    return Boolean(this.popover && this.popover.contains(event.target));
  }

  ignoreMutation() {
    return true;
  }

  destroy() {
    if (this.blurTimer) {
      window.clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    if (this.popover) {
      this.popover.remove();
      this.popover = null;
    }
  }
}

export class TaskItemNodeView {
  constructor(node, view, getPos) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;

    this.dom = document.createElement('li');
    this.dom.className = 'pm-task-item';
    this.dom.setAttribute('data-task-item', 'true');
    this.dom.setAttribute('data-checked', String(Boolean(node.attrs.checked)));

    this.checkbox = document.createElement('input');
    this.checkbox.type = 'checkbox';
    this.checkbox.className = 'pm-task-checkbox';
    this.checkbox.contentEditable = 'false';
    this.checkbox.checked = Boolean(node.attrs.checked);

    this.checkbox.addEventListener('change', () => {
      const pos = this.getPos();
      if (pos === undefined) return;
      const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
        ...this.node.attrs,
        checked: this.checkbox.checked,
      });
      this.view.dispatch(tr);
    });

    this.contentDOM = document.createElement('div');
    this.contentDOM.className = 'pm-task-content';

    this.dom.appendChild(this.checkbox);
    this.dom.appendChild(this.contentDOM);
  }

  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    const checked = Boolean(node.attrs.checked);
    this.checkbox.checked = checked;
    this.dom.setAttribute('data-checked', String(checked));
    return true;
  }

  stopEvent(event) {
    return event.target === this.checkbox;
  }
}

export class TableNodeView {
  constructor(node) {
    this.node = node;
    this.dom = document.createElement('div');
    this.dom.className = 'markdown-table-scroll pm-table-wrap';

    this.table = document.createElement('table');
    this.contentDOM = document.createElement('tbody');
    this.table.appendChild(this.contentDOM);
    this.dom.appendChild(this.table);
    this.syncFieldTableClass(node);
  }

  syncFieldTableClass(node) {
    const firstRow = node.childCount > 0 ? node.child(0) : null;
    const isFieldTable =
      firstRow &&
      firstRow.childCount === 2 &&
      firstRow.child(0).textContent.trim() === '字段' &&
      firstRow.child(1).textContent.trim() === '内容';
    this.table.classList.toggle('field-table', Boolean(isFieldTable));
  }

  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.syncFieldTableClass(node);
    return true;
  }
}

export class ImageNodeView {
  constructor(node, _view, _getPos, options = {}) {
    this.node = node;
    this.resolveImageSrc = options.resolveImageSrc;
    this.dom = document.createElement('img');
    this.dom.className = 'pm-image';
    this.syncAttrs(node);
  }

  syncAttrs(node) {
    const rawSrc = node.attrs.src || '';
    this.dom.dataset.rawSrc = rawSrc;
    const displaySrc = this.resolveImageSrc ? this.resolveImageSrc(rawSrc) : rawSrc;
    if (displaySrc) {
      this.dom.setAttribute('src', displaySrc);
    } else {
      this.dom.removeAttribute('src');
    }
    if (node.attrs.alt !== null && node.attrs.alt !== undefined) {
      this.dom.setAttribute('alt', node.attrs.alt);
    } else {
      this.dom.removeAttribute('alt');
    }
    if (node.attrs.title !== null && node.attrs.title !== undefined) {
      this.dom.setAttribute('title', node.attrs.title);
    } else {
      this.dom.removeAttribute('title');
    }
  }

  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.syncAttrs(node);
    return true;
  }
}
