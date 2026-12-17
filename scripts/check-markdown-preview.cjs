const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-preview-')));
const source = [
  '# 中文标题', '## 二级标题', '正文 **粗体** *斜体* ~~删除~~ `code` [链接](#x)',
  '| 字段 | 内容 |\n|---|---|\n| ID | CHANGE-001 |\n| 原因 | ' + '长文本'.repeat(80) + ' |',
  '| A | B | C | D |\n|---|---|---|---|\n|' + Array(4).fill('abcdef'.repeat(16)).join('|') + '|',
  '> 引用', '- 外层\n  - 内层\n- [x] 已完成', '1. 第一\n2. 第二',
  '```js\nconst x = "' + 'x'.repeat(180) + '";\n```',
  '公式 $x^2$', '$$E=mc^2$$', '```mermaid\nflowchart LR\n A[开始] --> B[结束]\n```', '---'
].join('\n\n');

function inspectPreview() {
  const root = document.querySelector('#markdown');
  const selectors = ['h1','h2','strong','em','del','p code','a','blockquote','ul ul',
    'input:checked','ol','pre code.language-js','.katex',
    '.katex-display .katex','.mermaid-block svg','hr'];
  const [field, wide] = root.querySelectorAll('.markdown-table-scroll');
  return {
    viewport: innerWidth,
    missing: selectors.filter(selector => !root.querySelector(selector)),
    available: field.clientWidth,
    table: field.firstChild.offsetWidth,
    fieldColumn: field.querySelector('th').offsetWidth,
    wideScroll: wide.scrollWidth > wide.clientWidth,
    overflow: root.scrollWidth - root.clientWidth
  };
}

// Windows 下隐藏窗口可能暂停合成帧，后续读取布局本身也会触发重排。
const waitFrames = () =>
  'new Promise(resolve => { setTimeout(resolve, 150); requestAnimationFrame(() => requestAnimationFrame(resolve)); })';

function inspectPanelWidthPreset(expectedMaxWidth) {
  const root = document.querySelector('#markdown');
  const style = getComputedStyle(root);
  return {
    maxWidth: style.maxWidth,
    width: root.getBoundingClientRect().width,
    expectedMaxWidth,
  };
}

function inspectRawLogLayout() {
  const root = document.querySelector('#markdown');
  const lineEl = root.querySelector('.md-block-body.source-line');
  const toggleBtn = document.getElementById('source-toggle');
  const outlineEl = document.getElementById('outline');
  return {
    toggleHidden: Boolean(toggleBtn && toggleBtn.hidden),
    hasSourceViewClass: root.classList.contains('is-source-view'),
    hasRawLogClass: root.classList.contains('is-raw-log'),
    outlineText: outlineEl ? outlineEl.textContent.trim() : '',
    whiteSpace: lineEl ? getComputedStyle(lineEl).whiteSpace : '',
    rectWidth: root.getBoundingClientRect().width,
    clientWidth: root.clientWidth,
    scrollWidth: root.scrollWidth,
  };
}

function inspectNestedSubmenu() {
  const settingsMenu = document
    .querySelector('[data-submenu="editor"]')
    .closest('.menu');
  const editorParent = document
    .querySelector('[data-submenu="editor"]')
    .closest('.submenu-parent');
  const widthParent = document
    .querySelector('[data-submenu="content-width"]')
    .closest('.submenu-parent');
  const editorSub = editorParent.querySelector(':scope > .submenu');
  const widthSub = widthParent.querySelector(':scope > .submenu');

  settingsMenu.classList.add('open');
  editorParent.classList.add('open');
  const beforeHoverWidthDisplay = getComputedStyle(widthSub).display;
  const editorSubDisplay = getComputedStyle(editorSub).display;

  widthParent.classList.add('open');
  const afterOpenWidthDisplay = getComputedStyle(widthSub).display;
  const optionCount = widthSub.querySelectorAll('.width-option').length;
  const shortcutCount = widthSub.querySelectorAll('.menu-shortcut').length;

  widthParent.classList.remove('open');
  editorParent.classList.remove('open');
  settingsMenu.classList.remove('open');

  return {
    editorSubDisplay,
    beforeHoverWidthDisplay,
    afterOpenWidthDisplay,
    optionCount,
    shortcutCount,
  };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: 1440, height: 900,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  await win.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  const run = (script) => win.webContents.executeJavaScript(script);
  async function resize(width) {
    win.setContentSize(width, 900);
    for (let attempt = 0; attempt < 30; attempt++) {
      await run(waitFrames());
      if (await run('innerWidth') === width) return;
    }
    assert.equal(await run('innerWidth'), width, '渲染器视口未完成缩放');
  }

  // 1. Markdown 预览响应式表格 / Mermaid / KaTeX 验证（1440 / 1024 / 800）
  await run(
    'currentSnapshot={fileName:"test.md"};currentSource=' +
      JSON.stringify(source) +
      ';showSource=false;renderMarkdown()'
  );
  const results = [];
  for (const width of [1440, 1024, 800]) {
    await resize(width);
    results.push(await run('(' + inspectPreview.toString() + ')()'));
  }
  console.table(results);
  for (const result of results) {
    assert.deepEqual(result.missing, []);
    if (result.viewport >= 1024) {
      assert.ok(Math.abs(result.table - result.available) <= 1);
      assert.ok(result.fieldColumn >= 100 && result.fieldColumn < result.table / 2);
      assert.ok(result.wideScroll && result.overflow <= 1);
    } else {
      assert.ok(result.fieldColumn > 0);
      assert.ok(result.wideScroll);
    }
  }

  // 2. 1800px 宽窗口验证：隐藏评论栏并收窄侧栏后，面板宽度 4 档在 Markdown 预览下真实递进
  await resize(1800);
  await run(`
    document.documentElement.style.setProperty('--sidebar-width', '200px');
    document.body.classList.add('no-comments');
  `);
  await run(waitFrames());
  const previewWidths = [];
  for (const [preset, expectedCss] of [
    ['standard', '860px'],
    ['wide', '1120px'],
    ['extra-wide', '1440px'],
    ['full', 'none'],
  ]) {
    await run(`window.SunsetMarkdownView.setContentWidth(${JSON.stringify(preset)})`);
    await run(waitFrames());
    const info = await run(
      `(${inspectPanelWidthPreset.toString()})(${JSON.stringify(expectedCss)})`
    );
    assert.equal(info.maxWidth, expectedCss, `Markdown 预览 ${preset} maxWidth 不符`);
    previewWidths.push(info.width);
  }
  assert.ok(
    previewWidths[0] < previewWidths[1] &&
      previewWidths[1] < previewWidths[2] &&
      previewWidths[2] < previewWidths[3],
    `Markdown 预览宽度应严格递增，实际: ${previewWidths.join(', ')}`
  );

  // 3. 13_会话历史 (.jsonl) 只读锁定、wrapCode 开关与面板宽度 4 档联动验证
  const longJsonl = [
    JSON.stringify({ step_index: 0, role: 'user', type: 'USER_INPUT', content: 'start' }),
    JSON.stringify({ step_index: 1, role: 'tool', type: 'TOOL_RESULT', content: 'x'.repeat(2000) }),
  ].join('\n');
  await run(`
    currentSnapshot = { fileName: "transcript.jsonl", filePath: "D:/proj/13_会话历史/ses_1/transcript/transcript.jsonl" };
    currentCapabilities = { typeId: "session-archive", versioned: false, capabilities: { comment: false }, state: {}, mcpStatusTo: [] };
    currentSource = ${JSON.stringify(longJsonl)};
    showSource = false;
    applyCapabilitiesUi({ syncEditor: false });
    window.SunsetMarkdownView.setContentWidth("standard");
    renderMarkdown();
    renderOutline();
  `);
  await run(waitFrames());

  // 默认 wrapCode=false：校验只读状态、white-space: pre 与各档宽度递进
  const unwrappedWidths = [];
  for (const preset of ['standard', 'wide', 'extra-wide', 'full']) {
    await run(`window.SunsetMarkdownView.setContentWidth(${JSON.stringify(preset)})`);
    await run(waitFrames());
    const info = await run(`(${inspectRawLogLayout.toString()})()`);
    assert.equal(info.toggleHidden, true);
    assert.equal(info.hasSourceViewClass, true);
    assert.equal(info.hasRawLogClass, true);
    assert.equal(info.outlineText, '暂无大纲');
    assert.equal(info.whiteSpace, 'pre');
    unwrappedWidths.push(info.rectWidth);
  }
  assert.ok(
    unwrappedWidths[0] < unwrappedWidths[1] &&
      unwrappedWidths[1] < unwrappedWidths[2] &&
      unwrappedWidths[2] < unwrappedWidths[3],
    `13_会话历史 (wrapCode=false) 宽度应严格递增，实际: ${unwrappedWidths.join(', ')}`
  );

  // 切换 wrapCode=true：校验 white-space: pre-wrap 与面板宽度联动（且无横向溢出）
  await run(`window.SunsetMarkdownView.toggleRenderSetting("wrapCode")`);
  const wrappedWidths = [];
  for (const preset of ['standard', 'wide', 'extra-wide', 'full']) {
    await run(`window.SunsetMarkdownView.setContentWidth(${JSON.stringify(preset)})`);
    await run(waitFrames());
    const info = await run(`(${inspectRawLogLayout.toString()})()`);
    assert.equal(info.whiteSpace, 'pre-wrap');
    assert.ok(
      info.scrollWidth <= info.clientWidth + 2,
      `13_会话历史 (wrapCode=true, ${preset}) 不应横向溢出: ${info.scrollWidth} vs ${info.clientWidth}`
    );
    wrappedWidths.push(info.rectWidth);
  }
  assert.ok(
    wrappedWidths[0] < wrappedWidths[1] &&
      wrappedWidths[1] < wrappedWidths[2] &&
      wrappedWidths[2] < wrappedWidths[3],
    `13_会话历史 (wrapCode=true) 宽度应严格递增，实际: ${wrappedWidths.join(', ')}`
  );

  // 4. 嵌套子菜单「设置 → 编辑器 → 面板宽度 ›」验证（默认不提前展开、无 px 数值）
  const menuInfo = await run(`(${inspectNestedSubmenu.toString()})()`);
  assert.equal(menuInfo.editorSubDisplay, 'block');
  assert.equal(menuInfo.beforeHoverWidthDisplay, 'none');
  assert.equal(menuInfo.afterOpenWidthDisplay, 'block');
  assert.equal(menuInfo.optionCount, 4);
  assert.equal(menuInfo.shortcutCount, 0);

  console.log('Markdown、只读日志和菜单布局验证通过');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
