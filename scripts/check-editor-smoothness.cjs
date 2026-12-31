const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');

const tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-editor-smooth-'));
app.setPath('userData', tempProfileDir);

function cleanupAndExit(code) {
  try {
    fs.rmSync(tempProfileDir, { recursive: true, force: true });
  } catch {
    // ignore Windows file lock during shutdown
  }
  app.exit(code);
}

const sampleMarkdown = [
  '# 综合笔记总览',
  '',
  '这是一段正文，包含 [外部链接](https://example.com) 与 **强调文本**。',
  '',
  '## 代码示例',
  '',
  '```js',
  'const answer = 42;',
  'console.log(answer);',
  '```',
  '',
  '## 结尾段落',
  '',
  '用于验证快捷键和大纲跳转。',
].join('\n');

const waitFrames =
  'new Promise(resolve => { setTimeout(resolve, 120); requestAnimationFrame(() => requestAnimationFrame(resolve)); })';

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 840,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  win.webContents.on('console-message', (event) => {
    if (event.level === 'error') console.error('[renderer]', event.message);
  });
  await win.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  win.focusOnWebView();
  win.webContents.focus();
  const run = async (script, label = '') => {
    try {
      return await win.webContents.executeJavaScript(script);
    } catch (err) {
      throw new Error(`executeJavaScript failed (${label || script.slice(0, 80)}): ${err.message}`);
    }
  };

  // 初始化为 12_综合目录 下的自由文本可编辑文档
  await run(`
    document.documentElement.dataset.theme = 'dark';
    currentSnapshot = {
      fileName: '笔记.md',
      filePath: 'D:/proj/12_综合目录/笔记/笔记.md',
      version: '0.1',
    };
    documentVersions = [currentSnapshot];
    currentDocStatus = 'editable';
    currentCapabilities = {
      typeId: 'general',
      versioned: false,
      editMode: 'free-text',
      capabilities: { guiSourceEdit: true, comment: true },
      state: {},
      mcpStatusTo: [],
    };
    currentSource = ${JSON.stringify(sampleMarkdown)};
    showSource = false;
    editorCtrl.resetDraft();
    editorCtrl.destroy();
    renderMarkdown();
    editorCtrl.updateEditControls();
  `);
  await run(waitFrames);

  assert.equal(await run('editorCtrl.getActiveEditor()?.kind'), 'wysiwyg');

  // 1. 切换到源码模式，验证 drawSelection 光标闪烁、主题强调色、活动行高亮与 O(1) 脏状态
  await run('document.getElementById("source-toggle").click()');
  await run(waitFrames);
  assert.equal(await run('editorCtrl.getActiveEditor()?.kind'), 'source');

  const darkCursor = await run(`(() => {
    const editor = editorCtrl.getActiveEditor();
    editor.focus();
    const wrap = document.querySelector('.cm-source-wrap');
    const cmEditor = wrap.querySelector('.cm-editor');
    const layer = wrap.querySelector('.cm-cursorLayer');
    const cursor = wrap.querySelector('.cm-cursor');
    const activeLine = wrap.querySelector('.cm-activeLine');
    const activeGutter = wrap.querySelector('.cm-activeLineGutter');
    const layerStyle = layer ? getComputedStyle(layer) : null;
    const cursorStyle = cursor ? getComputedStyle(cursor) : null;
    return {
      focused: Boolean(cmEditor && cmEditor.classList.contains('cm-focused')),
      hasLayer: Boolean(layer),
      hasCursor: Boolean(cursor),
      hasActiveLine: Boolean(activeLine),
      hasActiveGutter: Boolean(activeGutter),
      animationName: layerStyle?.animationName || '',
      animationDuration: layerStyle?.animationDuration || '',
      cursorDisplay: cursorStyle?.display || '',
      borderLeftWidth: cursorStyle?.borderLeftWidth || '',
      borderLeftColor: cursorStyle?.borderLeftColor || '',
    };
  })()`, 'darkCursor');
  assert.equal(darkCursor.focused, true, '源码编辑器应处于聚焦态');
  assert.equal(darkCursor.hasLayer, true, '应启用 drawSelection 光标层');
  assert.equal(darkCursor.hasCursor, true, '应渲染自定义 .cm-cursor');
  assert.equal(darkCursor.hasActiveLine, true, '应启用活动行高亮');
  assert.equal(darkCursor.hasActiveGutter, true, '应启用活动行号高亮');
  assert.match(darkCursor.animationName, /^cm-blink2?$/, '光标层应运行闪烁动画');
  assert.equal(darkCursor.animationDuration, '1.2s');
  assert.equal(darkCursor.cursorDisplay, 'block', '聚焦时光标应可见');
  assert.equal(darkCursor.borderLeftWidth, '2px');
  assert.equal(darkCursor.borderLeftColor, 'rgb(232, 161, 91)', '深色主题下光标应为主题强调色而非纯黑');

  // 切换全部 4 套主题验证光标色动态跟随主题强调色变量
  for (const [theme, expectedRgb] of [
    ['light', 'rgb(180, 95, 6)'],
    ['eye', 'rgb(47, 125, 70)'],
    ['warm', 'rgb(154, 107, 31)'],
    ['dark', 'rgb(232, 161, 91)'],
  ]) {
    await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);
    await run(waitFrames);
    const color = await run(
      `getComputedStyle(document.querySelector('.cm-source-wrap .cm-cursor')).borderLeftColor`
    );
    assert.equal(color, expectedRgb, `${theme} 主题下光标应跟随主题强调色`);
  }

  // 验证源码模式编辑与撤销回原文后脏状态准确恢复
  await run(`(() => {
    const v = editorCtrl.getActiveEditor().view;
    v.dispatch({ changes: { from: 0, insert: 'X' } });
  })()`);
  assert.equal(await run('editorCtrl.isDirty()'), true, '输入后应标记为未保存');
  await run(`(() => {
    const v = editorCtrl.getActiveEditor().view;
    v.dispatch({ changes: { from: 0, to: 1, insert: '' } });
  })()`);
  assert.equal(await run('editorCtrl.isDirty()'), false, '改回原文后应恢复干净状态');

  // 验证脏草稿跨 WYSIWYG <-> Source 切换后改回原文仍能准确清除脏状态
  await run('document.getElementById("source-toggle").click()');
  await run(waitFrames);
  await run(`(() => {
    const pmView = editorCtrl.getActiveEditor().view;
    pmView.dispatch(pmView.state.tr.insertText('TEMP', 2));
  })()`);
  assert.equal(await run('editorCtrl.isDirty()'), true);
  await run('document.getElementById("source-toggle").click()');
  await run(waitFrames);
  assert.equal(await run('editorCtrl.getActiveEditor()?.kind'), 'source');
  await run(`(() => {
    const v = editorCtrl.getActiveEditor().view;
    const text = v.state.doc.toString();
    const idx = text.indexOf('TEMP');
    v.dispatch({ changes: { from: idx, to: idx + 4, insert: '' } });
  })()`);
  assert.equal(await run('editorCtrl.isDirty()'), false, '跨模式改回原文后脏状态应恢复干净');

  // 2. 切回 WYSIWYG 模式，验证内嵌代码块闪烁光标、零冗余 CodeMirror dispatch 与 AST 大纲
  await run('document.getElementById("source-toggle").click()');
  await run(waitFrames);
  assert.equal(await run('editorCtrl.getActiveEditor()?.kind'), 'wysiwyg');

  await run(`document.querySelector('.pm-fences-cm .cm-content').focus();`);
  await run(waitFrames);
  const codeCursor = await run(`(() => {
    const wrap = document.querySelector('.pm-fences-cm');
    const layer = wrap.querySelector('.cm-cursorLayer');
    const cursor = wrap.querySelector('.cm-cursor');
    return {
      focused: Boolean(wrap.querySelector('.cm-editor.cm-focused')),
      animationName: layer ? getComputedStyle(layer).animationName : '',
      cursorDisplay: cursor ? getComputedStyle(cursor).display : '',
      borderLeftColor: cursor ? getComputedStyle(cursor).borderLeftColor : '',
    };
  })()`);
  assert.equal(codeCursor.focused, true, '内嵌代码块应可聚焦');
  assert.match(codeCursor.animationName, /^cm-blink2?$/, '内嵌代码块光标应闪烁');
  assert.equal(codeCursor.cursorDisplay, 'block');
  assert.equal(codeCursor.borderLeftColor, 'rgb(232, 161, 91)');

  // 在内嵌代码块中段打字，光标应留在新输入位置而不会被 ProseMirror setSelection 拉回 0；
  // 修改语言输入框也不应被 setSelection 抢走焦点
  const codeBlockInteraction = await run(`(() => {
    const pmView = editorCtrl.getActiveEditor().view;
    let cb = null;
    const visit = (desc) => {
      if (!desc) return;
      if (desc.spec && desc.spec.cm) { cb = desc.spec; return; }
      for (const ch of desc.children || []) visit(ch);
    };
    visit(pmView.docView);
    if (!cb) return null;
    const pos = cb.getPos();
    // 模拟方向键进入代码块首部（触发 ProseMirror setSelection(0, 0)）
    pmView.dispatch(pmView.state.tr.setSelection(pmView.state.selection.constructor.create(pmView.state.doc, pos + 1, pos + 1)));
    // 移动 CodeMirror 光标到第 10 个字符后并键入文本
    cb.cm.dispatch({ selection: { anchor: 10, head: 10 } });
    cb.cm.dispatch({ changes: { from: 10, insert: 'XYZ' }, selection: { anchor: 13, head: 13 } });
    const headAfterType = cb.cm.state.selection.main.head;
    const pmTextAfterType = cb.node.textContent;
    // 重新聚焦编辑器（模拟关闭搜索栏/弹窗），光标应保持在 13 而非被拉回 0
    editorCtrl.getActiveEditor().focus();
    const headAfterRefocus = cb.cm.state.selection.main.head;

    // 聚焦语言输入框并修改语言，不应被 setSelection 抢走焦点
    cb.langInput.focus();
    cb.langInput.value = 'ts';
    cb.langInput.dispatchEvent(new Event('input', { bubbles: true }));
    const langStillFocused = document.activeElement === cb.langInput;
    const langAttr = cb.node.attrs.params;
    return { headAfterType, headAfterRefocus, pmTextAfterType, langStillFocused, langAttr };
  })()`);
  assert.ok(codeBlockInteraction, '应找到 CodeBlockNodeView');
  assert.equal(codeBlockInteraction.headAfterType, 13, '代码块内打字后光标不应跳回起点');
  assert.equal(codeBlockInteraction.headAfterRefocus, 13, '失焦后重新聚焦编辑器光标不应跳回旧偏移');
  assert.ok(codeBlockInteraction.pmTextAfterType.includes('XYZ'), '代码块输入应同步到 ProseMirror');
  assert.equal(codeBlockInteraction.langStillFocused, true, '编辑代码块语言名时焦点不应被抢走');
  assert.equal(codeBlockInteraction.langAttr, 'ts');

  // 未开启搜索时在正文段落输入，内嵌代码块不应收到多余 dispatch
  const extraDispatches = await run(`(() => {
    const pmView = editorCtrl.getActiveEditor().view;
    let codeBlockView = null;
    const visit = (desc) => {
      if (!desc) return;
      if (desc.spec && desc.spec.cm) { codeBlockView = desc.spec; return; }
      for (const ch of desc.children || []) visit(ch);
    };
    visit(pmView.docView);
    if (!codeBlockView) return -1;
    let count = 0;
    const orig = codeBlockView.cm.dispatch.bind(codeBlockView.cm);
    codeBlockView.cm.dispatch = (...args) => { count += 1; return orig(...args); };
    pmView.dispatch(pmView.state.tr.insertText('abc', 2));
    codeBlockView.cm.dispatch = orig;
    return count;
  })()`);
  assert.equal(extraDispatches, 0, '搜索关闭时正文打字不应向内嵌代码块派发冗余事务');

  // 验证 WYSIWYG 快捷键 (Ctrl+2 标题切换、Alt+Shift+Q 引用切换、Ctrl+Shift+K 代码块双向切换)
  const shortcutResult = await run(`(() => {
    const pmView = editorCtrl.getActiveEditor().view;
    // 把光标定位到最后一段正文并聚焦正文编辑器
    const endPos = pmView.state.doc.content.size - 2;
    const sel = pmView.state.selection.constructor.near(pmView.state.doc.resolve(endPos));
    pmView.dispatch(pmView.state.tr.setSelection(sel));
    pmView.focus();
    const fire = (opts) => pmView.dom.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...opts }));
    fire({ key: '2', ctrlKey: true });
    const afterH2 = pmView.state.selection.$from.parent.type.name + ':' + (pmView.state.selection.$from.parent.attrs.level || 0);
    fire({ key: '2', ctrlKey: true });
    const afterToggleBack = pmView.state.selection.$from.parent.type.name;
    fire({ key: 'Q', altKey: true, shiftKey: true });
    let inQuote = false;
    for (let d = pmView.state.selection.$from.depth; d > 0; d -= 1) {
      if (pmView.state.selection.$from.node(d).type.name === 'blockquote') inQuote = true;
    }
    fire({ key: 'Q', altKey: true, shiftKey: true });
    let stillInQuote = false;
    for (let d = pmView.state.selection.$from.depth; d > 0; d -= 1) {
      if (pmView.state.selection.$from.node(d).type.name === 'blockquote') stillInQuote = true;
    }
    // Ctrl+Shift+K 转为代码块，再在代码块内部按 Ctrl+Shift+K 切回段落且保留文字
    fire({ key: 'K', ctrlKey: true, shiftKey: true });
    const inCodeBlock = pmView.state.selection.$from.parent.type.name === 'code_block';
    const activeCm = document.activeElement;
    activeCm.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'K', ctrlKey: true, shiftKey: true }));
    const backToParagraph = pmView.state.selection.$from.parent.type.name === 'paragraph';
    const preservedText = pmView.state.selection.$from.parent.textContent;
    return { afterH2, afterToggleBack, inQuote, stillInQuote, inCodeBlock, backToParagraph, preservedText };
  })()`);
  assert.equal(shortcutResult.afterH2, 'heading:2');
  assert.equal(shortcutResult.afterToggleBack, 'paragraph');
  assert.equal(shortcutResult.inQuote, true);
  assert.equal(shortcutResult.stillInQuote, false);
  assert.equal(shortcutResult.inCodeBlock, true);
  assert.equal(shortcutResult.backToParagraph, true, '代码块内按 Ctrl+Shift+K 应切回段落而非删行');
  assert.ok(
    shortcutResult.preservedText.includes('用于验证快捷键'),
    `切回段落应完整保留代码块正文，实际: ${JSON.stringify(shortcutResult)}`
  );

  // 3. 大纲在 WYSIWYG 下走 AST (data-pos)，切源码后自动同步为行号 (data-line)
  await run(`setSidebarView('outline');`);
  await run(waitFrames);
  const astOutline = await run(`
    [...document.querySelectorAll('#outline .outline-item')].map(el => ({
      text: el.textContent,
      pos: el.dataset.pos,
      line: el.dataset.line,
    }))
  `);
  assert.equal(astOutline.length, 3);
  assert.ok(astOutline.every((item) => item.pos !== undefined && item.line === undefined));

  // 点击 AST 大纲项应正常跳转并高亮 aria-current
  await run(`document.querySelectorAll('#outline .outline-item')[2].click();`);
  await run(waitFrames);
  assert.equal(
    await run(`document.querySelectorAll('#outline .outline-item')[2].getAttribute('aria-current')`),
    'location'
  );

  await run('document.getElementById("source-toggle").click()');
  await run(waitFrames);
  const lineOutline = await run(`
    [...document.querySelectorAll('#outline .outline-item')].map(el => ({
      text: el.textContent,
      pos: el.dataset.pos,
      line: el.dataset.line,
    }))
  `);
  assert.equal(lineOutline.length, 3);
  assert.ok(lineOutline.every((item) => item.line !== undefined && item.pos === undefined));

  // 4. 外部 MCP 修改当前查看文档时就地增量渲染，保持滚动条与编辑器实例不跳回开头
  const longLines = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 段：用于验证滚动条保持在原位不被 MCP 刷新重置。`);
  const longDocV1 = ['# 长文档标题', '', ...longLines, '', '尾部标记-OLD'].join('\n\n');
  const longDocV2 = longDocV1.replace('尾部标记-OLD', '尾部标记-NEW-BY-MCP');
  const longDocV3 = longDocV2.replace('尾部标记-NEW-BY-MCP', '尾部标记-V3-SOURCE');
  const longDocV4 = longDocV3.replace('尾部标记-V3-SOURCE', '尾部标记-V4-READONLY');

  await run(`(() => {
    const filePath = 'D:/proj/12_综合目录/长文档/长文档.md';
    const snap = { fileName: '长文档.md', filePath, version: '0.1' };
    window.__mockDiskContent = ${JSON.stringify(longDocV1)};
    window.sunset = {
      scanFolder: async () => ({ exists: true, versions: [snap] }),
      readMarkdown: async () => ({ content: window.__mockDiskContent, comments: [] }),
      getDocumentState: async () => ({ status: currentDocStatus }),
      getCapabilities: async () => currentCapabilities,
      reportViewContext: () => {},
    };
    rootDirectory = 'D:/proj';
    selectedFolder = { name: '长文档', path: 'D:/proj/12_综合目录/长文档', children: [] };
    treeView.findNodeByPath = () => selectedFolder;
    currentSnapshot = snap;
    documentVersions = [snap];
    currentDocStatus = 'editable';
    currentSource = window.__mockDiskContent;
    showSource = false;
    editorCtrl.resetDraft();
    editorCtrl.destroy();
    renderMarkdown();
  })()`);
  await run(waitFrames);

  // 4a. WYSIWYG 模式：滚动到 600px，模拟 MCP 改写尾部，校验同一 EditorView 实例、首标题 DOM 节点未重建且滚动条保持原位
  const wysiwygRefresh = await run(`(async () => {
    const editorBefore = editorCtrl.getActiveEditor();
    const h1Before = markdownEl.querySelector('h1');
    docScrollEl.scrollTop = 600;
    const targetTop = docScrollEl.scrollTop;
    window.__mockDiskContent = ${JSON.stringify(longDocV2)};
    await refreshAfterFilesystemChange();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      targetTop,
      afterTop: docScrollEl.scrollTop,
      sameEditor: editorCtrl.getActiveEditor() === editorBefore,
      sameH1Node: markdownEl.querySelector('h1') === h1Before,
      hasNewText: editorCtrl.getActiveEditor().getValue().includes('尾部标记-NEW-BY-MCP'),
      dirty: editorCtrl.isDirty(),
    };
  })()`);
  assert.ok(wysiwygRefresh.targetTop >= 400, `长文档应可向下滚动，实际: ${wysiwygRefresh.targetTop}`);
  assert.equal(wysiwygRefresh.sameEditor, true, 'WYSIWYG 模式下 MCP 刷新应就地更新而非销毁重建编辑器');
  assert.equal(wysiwygRefresh.sameH1Node, true, '未改动区块的 DOM 节点应原地保留');
  assert.ok(Math.abs(wysiwygRefresh.afterTop - wysiwygRefresh.targetTop) <= 2, `WYSIWYG 滚动条不应跳回开头: ${wysiwygRefresh.targetTop} -> ${wysiwygRefresh.afterTop}`);
  assert.equal(wysiwygRefresh.hasNewText, true);
  assert.equal(wysiwygRefresh.dirty, false);

  // 4b. 源码模式：滚动到 600px，模拟 MCP 改写尾部，校验同一 CodeMirror 实例且滚动条不重置
  await run('document.getElementById("source-toggle").click()');
  await run(waitFrames);
  const sourceRefresh = await run(`(async () => {
    const editorBefore = editorCtrl.getActiveEditor();
    const scroller = editorBefore.view.scrollDOM;
    const useCmScroll = scroller.scrollHeight > scroller.clientHeight + 20;
    const scrollTarget = useCmScroll ? scroller : docScrollEl;
    scrollTarget.scrollTop = 600;
    const targetTop = scrollTarget.scrollTop;
    window.__mockDiskContent = ${JSON.stringify(longDocV3)};
    await refreshAfterFilesystemChange();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      targetTop,
      afterTop: scrollTarget.scrollTop,
      sameEditor: editorCtrl.getActiveEditor() === editorBefore,
      hasNewText: editorCtrl.getActiveEditor().getValue().includes('尾部标记-V3-SOURCE'),
      dirty: editorCtrl.isDirty(),
    };
  })()`);
  assert.ok(sourceRefresh.targetTop >= 400, `源码模式长文档应可向下滚动，实际: ${sourceRefresh.targetTop}`);
  assert.equal(sourceRefresh.sameEditor, true, '源码模式下 MCP 刷新应就地增量更新');
  assert.ok(Math.abs(sourceRefresh.afterTop - sourceRefresh.targetTop) <= 2, `源码模式滚动条不应跳回开头: ${sourceRefresh.targetTop} -> ${sourceRefresh.afterTop}`);
  assert.equal(sourceRefresh.hasNewText, true);
  assert.equal(sourceRefresh.dirty, false);

  // 4c. 只读预览模式：滚动到 600px，模拟 MCP 改写，校验滚动条保持原位
  const readonlyRefresh = await run(`(async () => {
    currentDocStatus = 'baseline';
    showSource = false;
    editorCtrl.leave();
    renderMarkdown();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    docScrollEl.scrollTop = 600;
    const targetTop = docScrollEl.scrollTop;
    window.__mockDiskContent = ${JSON.stringify(longDocV4)};
    await refreshAfterFilesystemChange();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      targetTop,
      afterTop: docScrollEl.scrollTop,
      hasNewText: markdownEl.textContent.includes('尾部标记-V4-READONLY'),
    };
  })()`);
  assert.ok(readonlyRefresh.targetTop >= 400);
  assert.ok(Math.abs(readonlyRefresh.afterTop - readonlyRefresh.targetTop) <= 2, `只读预览滚动条不应跳回开头: ${readonlyRefresh.targetTop} -> ${readonlyRefresh.afterTop}`);
  assert.equal(readonlyRefresh.hasNewText, true);

  console.log('源码闪烁光标、4主题配色、代码块双向交互、零冗余派发、AST大纲与MCP就地刷新验证通过');
  cleanupAndExit(0);
}).catch((error) => {
  console.error(error);
  cleanupAndExit(1);
});
