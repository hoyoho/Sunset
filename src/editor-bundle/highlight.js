import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { classHighlighter, highlightTree, tags as t } from '@lezer/highlight';

function legacy(parser) {
  return new LanguageSupport(StreamLanguage.define(parser));
}

export const sunsetLanguages = [
  LanguageDescription.of({
    name: 'JavaScript',
    alias: ['js', 'node', 'ecmascript'],
    extensions: ['js', 'mjs', 'cjs'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  }),
  LanguageDescription.of({
    name: 'JSX',
    extensions: ['jsx'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  }),
  LanguageDescription.of({
    name: 'TypeScript',
    alias: ['ts'],
    extensions: ['ts', 'mts', 'cts'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  }),
  LanguageDescription.of({
    name: 'TSX',
    extensions: ['tsx'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true, typescript: true })),
  }),
  LanguageDescription.of({
    name: 'JSON',
    alias: ['json5', 'jsonc'],
    extensions: ['json', 'jsonc', 'map'],
    load: () => import('@codemirror/lang-json').then((m) => m.json()),
  }),
  LanguageDescription.of({
    name: 'HTML',
    alias: ['xhtml'],
    extensions: ['html', 'htm'],
    load: () => import('@codemirror/lang-html').then((m) => m.html()),
  }),
  LanguageDescription.of({
    name: 'CSS',
    extensions: ['css'],
    load: () => import('@codemirror/lang-css').then((m) => m.css()),
  }),
  LanguageDescription.of({
    name: 'SCSS',
    alias: ['sass'],
    extensions: ['scss', 'sass'],
    load: () => import('@codemirror/lang-sass').then((m) => m.sass()),
  }),
  LanguageDescription.of({
    name: 'Less',
    extensions: ['less'],
    load: () => import('@codemirror/lang-less').then((m) => m.less()),
  }),
  LanguageDescription.of({
    name: 'Python',
    alias: ['py'],
    extensions: ['py', 'pyw'],
    load: () => import('@codemirror/lang-python').then((m) => m.python()),
  }),
  LanguageDescription.of({
    name: 'Go',
    alias: ['golang'],
    extensions: ['go'],
    load: () => import('@codemirror/lang-go').then((m) => m.go()),
  }),
  LanguageDescription.of({
    name: 'Rust',
    alias: ['rs'],
    extensions: ['rs'],
    load: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  }),
  LanguageDescription.of({
    name: 'Java',
    extensions: ['java'],
    load: () => import('@codemirror/lang-java').then((m) => m.java()),
  }),
  LanguageDescription.of({
    name: 'C',
    extensions: ['c', 'h'],
    load: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  }),
  LanguageDescription.of({
    name: 'C++',
    alias: ['cpp', 'cc', 'cxx'],
    extensions: ['cpp', 'c++', 'cc', 'cxx', 'hpp', 'hh', 'hxx'],
    load: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  }),
  LanguageDescription.of({
    name: 'SQL',
    alias: ['mysql', 'postgres', 'postgresql', 'sqlite'],
    extensions: ['sql'],
    load: () => import('@codemirror/lang-sql').then((m) => m.sql()),
  }),
  LanguageDescription.of({
    name: 'YAML',
    alias: ['yml'],
    extensions: ['yaml', 'yml'],
    load: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  }),
  LanguageDescription.of({
    name: 'XML',
    alias: ['svg', 'plist'],
    extensions: ['xml', 'svg', 'xsd', 'xsl'],
    load: () => import('@codemirror/lang-xml').then((m) => m.xml()),
  }),
  LanguageDescription.of({
    name: 'Markdown',
    alias: ['md'],
    extensions: ['md', 'markdown', 'mkd'],
    load: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  }),
  LanguageDescription.of({
    name: 'PHP',
    extensions: ['php'],
    load: () => import('@codemirror/lang-php').then((m) => m.php()),
  }),
  LanguageDescription.of({
    name: 'Vue',
    extensions: ['vue'],
    load: () => import('@codemirror/lang-vue').then((m) => m.vue()),
  }),
  LanguageDescription.of({
    name: 'Shell',
    alias: ['bash', 'sh', 'zsh'],
    extensions: ['sh', 'bash', 'zsh', 'ksh'],
    load: () => import('@codemirror/legacy-modes/mode/shell').then((m) => legacy(m.shell)),
  }),
  LanguageDescription.of({
    name: 'PowerShell',
    alias: ['ps1', 'pwsh'],
    extensions: ['ps1', 'psd1', 'psm1'],
    load: () => import('@codemirror/legacy-modes/mode/powershell').then((m) => legacy(m.powerShell)),
  }),
  LanguageDescription.of({
    name: 'Dockerfile',
    alias: ['docker'],
    filename: /^Dockerfile$/,
    load: () => import('@codemirror/legacy-modes/mode/dockerfile').then((m) => legacy(m.dockerFile)),
  }),
  LanguageDescription.of({
    name: 'Diff',
    alias: ['patch'],
    extensions: ['diff', 'patch'],
    load: () => import('@codemirror/legacy-modes/mode/diff').then((m) => legacy(m.diff)),
  }),
  LanguageDescription.of({
    name: 'TOML',
    extensions: ['toml'],
    load: () => import('@codemirror/legacy-modes/mode/toml').then((m) => legacy(m.toml)),
  }),
  LanguageDescription.of({
    name: 'ProtoBuf',
    alias: ['proto', 'protobuf'],
    extensions: ['proto'],
    load: () => import('@codemirror/legacy-modes/mode/protobuf').then((m) => legacy(m.protobuf)),
  }),
  LanguageDescription.of({
    name: 'C#',
    alias: ['csharp', 'cs'],
    extensions: ['cs'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.csharp)),
  }),
  LanguageDescription.of({
    name: 'Kotlin',
    alias: ['kt'],
    extensions: ['kt', 'kts'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.kotlin)),
  }),
  LanguageDescription.of({
    name: 'Scala',
    extensions: ['scala', 'sbt'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.scala)),
  }),
  LanguageDescription.of({
    name: 'Ruby',
    alias: ['rb'],
    extensions: ['rb'],
    load: () => import('@codemirror/legacy-modes/mode/ruby').then((m) => legacy(m.ruby)),
  }),
  LanguageDescription.of({
    name: 'Swift',
    extensions: ['swift'],
    load: () => import('@codemirror/legacy-modes/mode/swift').then((m) => legacy(m.swift)),
  }),
  LanguageDescription.of({
    name: 'Properties',
    alias: ['ini', 'conf', 'env'],
    extensions: ['properties', 'ini', 'conf', 'env'],
    load: () => import('@codemirror/legacy-modes/mode/properties').then((m) => legacy(m.properties)),
  }),
  LanguageDescription.of({
    name: 'Nginx',
    filename: /nginx.*\.conf$/i,
    load: () => import('@codemirror/legacy-modes/mode/nginx').then((m) => legacy(m.nginx)),
  }),
];

export const sunsetHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.moduleKeyword], class: 'tok-keyword' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: 'tok-comment' },
  { tag: [t.string, t.special(t.string), t.regexp], class: 'tok-string' },
  { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom], class: 'tok-number' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: 'tok-function' },
  { tag: [t.typeName, t.className, t.namespace], class: 'tok-typeName' },
  { tag: [t.propertyName, t.attributeName], class: 'tok-propertyName' },
  { tag: [t.tagName, t.angleBracket], class: 'tok-tagName' },
  { tag: [t.heading, t.heading1, t.heading2, t.heading3], class: 'tok-heading' },
  { tag: [t.strong], class: 'tok-strong' },
  { tag: [t.emphasis], class: 'tok-emphasis' },
  { tag: [t.strikethrough], class: 'tok-strikethrough' },
  { tag: [t.link, t.url], class: 'tok-link' },
  { tag: [t.monospace], class: 'tok-monospace' },
  { tag: [t.meta, t.processingInstruction, t.punctuation], class: 'tok-meta' },
  { tag: [t.operator], class: 'tok-operator' },
]);

export const sunsetSyntaxHighlighting = syntaxHighlighting(sunsetHighlightStyle, {
  fallback: true,
});

export const sunsetCodeMirrorTheme = EditorView.theme({
  '&': {
    color: 'var(--text)',
  },
  '.cm-content': {
    caretColor: 'var(--accent)',
  },
  '&.cm-focused > .cm-scroller > .cm-cursorLayer .cm-cursor, .cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
    marginLeft: '-1px',
  },
  '.cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent)',
  },
  '&.cm-focused .cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--text) 6%, transparent)',
  },
  '&.cm-focused .cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--text) 6%, transparent)',
    color: 'var(--text)',
  },
});

const loadedLanguageCache = new Map();

export async function loadLanguageSupport(langName) {
  const key = String(langName || '').trim().toLowerCase();
  if (!key) return null;
  if (loadedLanguageCache.has(key)) return loadedLanguageCache.get(key);

  const desc = LanguageDescription.matchLanguageName(sunsetLanguages, key, true);
  if (!desc) {
    loadedLanguageCache.set(key, null);
    return null;
  }

  try {
    const support = await desc.load();
    loadedLanguageCache.set(key, support);
    return support;
  } catch {
    loadedLanguageCache.set(key, null);
    return null;
  }
}

export async function highlightPreviewCode(codeEl, langName, isCurrentRender = () => true) {
  if (!codeEl || !langName) return;
  const support = await loadLanguageSupport(langName);
  if (!support || !isCurrentRender() || !codeEl.isConnected) return;

  const source = codeEl.textContent || '';
  if (!source) return;

  try {
    const tree = support.language.parser.parse(source);
    const fragment = document.createDocumentFragment();
    let cursor = 0;

    highlightTree(tree, classHighlighter, (from, to, classes) => {
      if (from > cursor) {
        fragment.append(document.createTextNode(source.slice(cursor, from)));
      }
      const span = document.createElement('span');
      span.className = classes;
      span.textContent = source.slice(from, to);
      fragment.append(span);
      cursor = to;
    });

    if (cursor < source.length) {
      fragment.append(document.createTextNode(source.slice(cursor)));
    }

    codeEl.replaceChildren(fragment);
  } catch {
    // Keep original plain text if parsing fails
  }
}
