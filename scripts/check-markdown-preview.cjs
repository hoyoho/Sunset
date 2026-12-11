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
    'input:checked','ol','pre code.language-js','mjx-container:not([display]) svg',
    'mjx-container[display] svg','.mermaid-block svg','hr'];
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

app.whenReady().then(async () => {
  const win = new BrowserWindow({show: false, width: 1440, height: 900});
  await win.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  const run = script => win.webContents.executeJavaScript(script);
  await run('currentSnapshot={fileName:"test.md"};currentSource=' + JSON.stringify(source) + ';showSource=false;renderMarkdown()');
  const results = [];
  for (const width of [1440, 1024, 800]) {
    win.setContentSize(width, 900);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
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
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
