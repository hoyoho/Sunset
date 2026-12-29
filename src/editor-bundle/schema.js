import { Schema } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';

const baseTableNodes = tableNodes({
  tableGroup: 'block',
  cellContent: 'inline*',
  cellAttributes: {
    alignment: {
      default: null,
      getFromDOM(dom) {
        const align = dom.style?.textAlign;
        return align === 'left' || align === 'center' || align === 'right' ? align : null;
      },
      setDOMAttr(value, attrs) {
        if (value) {
          attrs.style = `${attrs.style ? `${attrs.style};` : ''}text-align:${value}`;
        }
      },
    },
  },
});

const nodes = {
  doc: {
    content: 'block+',
  },

  paragraph: {
    content: 'inline*',
    group: 'block',
    parseDOM: [{ tag: 'p' }],
    toDOM() {
      return ['p', 0];
    },
  },

  blockquote: {
    content: 'block+',
    group: 'block',
    defining: true,
    parseDOM: [{ tag: 'blockquote' }],
    toDOM() {
      return ['blockquote', 0];
    },
  },

  horizontal_rule: {
    group: 'block',
    parseDOM: [{ tag: 'hr' }],
    toDOM() {
      return ['div', { class: 'pm-hr-wrapper', contenteditable: 'false' }, ['hr']];
    },
  },

  heading: {
    attrs: { level: { default: 1 } },
    content: 'inline*',
    group: 'block',
    defining: true,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
    toDOM(node) {
      return [`h${node.attrs.level}`, 0];
    },
  },

  code_block: {
    content: 'text*',
    marks: '',
    group: 'block',
    code: true,
    defining: true,
    isolating: true,
    attrs: {
      params: { default: '' },
    },
    parseDOM: [
      {
        tag: 'pre',
        preserveWhitespace: 'full',
        getAttrs: (node) => ({
          params: node.getAttribute('data-lang') || '',
        }),
      },
    ],
    toDOM(node) {
      return ['pre', { 'data-lang': node.attrs.params || '' }, ['code', 0]];
    },
  },

  math_block: {
    group: 'block',
    atom: true,
    isolating: true,
    attrs: {
      content: { default: '' },
    },
    parseDOM: [
      {
        tag: 'div[data-math-block]',
        getAttrs: (node) => ({
          content: node.getAttribute('data-math-block') || '',
        }),
      },
    ],
    toDOM(node) {
      return ['div', { class: 'pm-math-block', 'data-math-block': node.attrs.content }];
    },
  },

  ordered_list: {
    content: 'list_item+',
    group: 'block',
    attrs: { order: { default: 1 }, tight: { default: true } },
    parseDOM: [
      {
        tag: 'ol',
        getAttrs(dom) {
          const raw = dom.getAttribute('start');
          if (raw === null || raw.trim() === '') return { order: 1 };
          const parsed = Number(raw);
          return {
            order: Number.isInteger(parsed) && parsed >= 0 ? parsed : 1,
          };
        },
      },
    ],
    toDOM(node) {
      return ['ol', node.attrs.order === 1 ? {} : { start: node.attrs.order }, 0];
    },
  },

  bullet_list: {
    content: 'list_item+',
    group: 'block',
    attrs: { tight: { default: true } },
    parseDOM: [{ tag: 'ul:not([data-task-list])' }],
    toDOM() {
      return ['ul', 0];
    },
  },

  list_item: {
    content: 'paragraph block*',
    defining: true,
    parseDOM: [{ tag: 'li:not([data-task-item])' }],
    toDOM() {
      return ['li', 0];
    },
  },

  task_list: {
    content: 'task_item+',
    group: 'block',
    parseDOM: [{ tag: 'ul[data-task-list]' }],
    toDOM() {
      return ['ul', { class: 'pm-task-list', 'data-task-list': 'true' }, 0];
    },
  },

  task_item: {
    content: 'paragraph block*',
    defining: true,
    attrs: {
      checked: { default: false },
    },
    parseDOM: [
      {
        tag: 'li[data-task-item]',
        getAttrs: (dom) => ({
          checked: dom.getAttribute('data-checked') === 'true',
        }),
      },
    ],
    toDOM(node) {
      return [
        'li',
        {
          class: 'pm-task-item',
          'data-task-item': 'true',
          'data-checked': String(Boolean(node.attrs.checked)),
        },
        0,
      ];
    },
  },

  text: {
    group: 'inline',
  },

  image: {
    inline: true,
    attrs: {
      src: {},
      alt: { default: null },
      title: { default: null },
    },
    group: 'inline',
    draggable: true,
    parseDOM: [
      {
        tag: 'img[src]',
        getAttrs(dom) {
          return {
            src: dom.dataset?.rawSrc || dom.getAttribute('src'),
            title: dom.getAttribute('title'),
            alt: dom.getAttribute('alt'),
          };
        },
      },
    ],
    toDOM(node) {
      return ['img', { src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title }];
    },
  },

  math_inline: {
    inline: true,
    group: 'inline',
    atom: true,
    attrs: {
      content: { default: '' },
    },
    parseDOM: [
      {
        tag: 'span[data-math-inline]',
        getAttrs: (node) => ({
          content: node.getAttribute('data-math-inline') || '',
        }),
      },
    ],
    toDOM(node) {
      return ['span', { class: 'pm-math-inline', 'data-math-inline': node.attrs.content }];
    },
  },

  hard_break: {
    inline: true,
    group: 'inline',
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM() {
      return ['br'];
    },
  },

  ...baseTableNodes,
};

function sanitizeHref(href) {
  const value = String(href ?? '')
    .replace(/[\u0000-\u001F\u007F]+/g, '')
    .trim();
  if (!value || value.startsWith('//')) return '#';
  if (
    value.startsWith('#') ||
    value.startsWith('/') ||
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
  ) {
    return value;
  }
  return /^(https?:|mailto:)/i.test(value) ? value : '#';
}

const marks = {
  link: {
    attrs: {
      href: {},
      title: { default: null },
    },
    inclusive: false,
    parseDOM: [
      {
        tag: 'a[href]',
        getAttrs(dom) {
          return {
            href: sanitizeHref(dom.getAttribute('href')),
            title: dom.getAttribute('title'),
          };
        },
      },
    ],
    toDOM(node) {
      return ['a', { href: sanitizeHref(node.attrs.href), title: node.attrs.title }, 0];
    },
  },

  em: {
    parseDOM: [{ tag: 'i' }, { tag: 'em' }, { style: 'font-style=italic' }],
    toDOM() {
      return ['em', 0];
    },
  },

  strong: {
    parseDOM: [
      { tag: 'strong' },
      { tag: 'b', getAttrs: (node) => node.style.fontWeight !== 'normal' && null },
      { style: 'font-weight=400', clearMark: (m) => m.type.name === 'strong' },
      {
        style: 'font-weight',
        getAttrs: (value) => /^(bold(er)?|[5-9]\d{2,})$/.test(value) && null,
      },
    ],
    toDOM() {
      return ['strong', 0];
    },
  },

  strike: {
    parseDOM: [{ tag: 'del' }, { tag: 's' }, { style: 'text-decoration=line-through' }],
    toDOM() {
      return ['del', 0];
    },
  },

  code: {
    parseDOM: [{ tag: 'code' }],
    toDOM() {
      return ['code', 0];
    },
  },
};

export const editorSchema = new Schema({ nodes, marks });
