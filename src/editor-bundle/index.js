import renderMathInElement from 'katex/dist/contrib/auto-render.mjs';
import { createMarkedCjkTokenizer } from './cjk-emphasis.js';
import { highlightPreviewCode } from './highlight.js';
import { parseMarkdownToDoc, serializeDocToMarkdown } from './markdown.js';
import { createSourceEditor } from './source-editor.js';
import { createWysiwygEditor } from './wysiwyg.js';

function renderPreviewMath(containerEl) {
  if (!containerEl) return;
  renderMathInElement(containerEl, {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\[', right: '\\]', display: true },
      { left: '$', right: '$', display: false },
      { left: '\\(', right: '\\)', display: false },
    ],
    ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'svg'],
    ignoredClasses: ['tex2jax_ignore', 'mermaid-block', 'pm-mermaid-preview'],
    throwOnError: false,
  });
}

window.SunsetEditor = {
  createWysiwygEditor,
  createSourceEditor,
  highlightPreviewCode,
  renderPreviewMath,
  parseMarkdownToDoc,
  serializeDocToMarkdown,
  createMarkedCjkTokenizer,
};
