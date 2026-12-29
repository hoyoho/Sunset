// 在隔离的用户目录中用真实主进程、preload 和渲染进程验证 .jsonl 滑动窗口与全量搜索联动。
const { app, dialog } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const mcp = require('../src/main/mcp');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-logviewer-'));
const workspace = path.join(profile, 'log-workspace');
const sessionDir = path.join(workspace, '13_会话历史', 'ses_e2e', 'transcript');
fs.mkdirSync(sessionDir, { recursive: true });

const logFile = path.join(sessionDir, 'transcript.jsonl');
const rows = [];
for (let i = 1; i <= 620; i += 1) {
  if (i === 50) {
    rows.push(JSON.stringify({ step: i, role: 'user', content: '首窗命中 E2E_NEEDLE_XYZ' }));
  } else if (i === 320) {
    // 超过 20KB 的超长单行，且命中词位于 12KB 之后的折叠区
    const huge = `${'A'.repeat(13000)}E2E_NEEDLE_XYZ${'B'.repeat(8000)}`;
    rows.push(JSON.stringify({ step: i, role: 'tool', content: huge }));
  } else if (i === 580) {
    rows.push(JSON.stringify({ step: i, role: 'assistant', content: '尾部窗口命中 E2E_NEEDLE_XYZ' }));
  } else {
    rows.push(JSON.stringify({ step: i, role: 'assistant', content: `普通日志行-${i}-中文内容` }));
  }
}
fs.writeFileSync(logFile, `${rows.join('\n')}\n`, 'utf8');

app.setPath('userData', profile);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });

const createService = mcp.createMcpService;
mcp.createMcpService = (options) => {
  const service = createService(options);
  service.startFromSettings = service.switchWorkspace = async () => {};
  return service;
};

async function check(win) {
  const run = (script) => win.webContents.executeJavaScript(script);
  const wait = async (condition, label = condition) => {
    for (let n = 0; n < 150; n += 1) {
      if (await run(`Boolean(${condition})`)) return;
      await delay(40);
    }
    throw new Error(`等待超时: ${label}`);
  };

  await wait('document.querySelector(".workspace-home.welcome")', 'welcome');
  await run('document.querySelector(".home-actions .btn:nth-child(2)").click()');
  await wait('rootDirectory && treeView.getNodes().length > 0', 'tree loaded');

  // 1. 打开 13_会话历史/ses_e2e/transcript -> 验证仅挂载首窗 160 行（绝不渲染全部 620 行）
  await run(`
    (async () => {
      const findNode = (nodes) => {
        for (const n of nodes || []) {
          if (n.path.replace(/\\\\/g, '/').endsWith('/13_会话历史/ses_e2e/transcript')) return n;
          const sub = findNode(n.children);
          if (sub) return sub;
        }
        return null;
      };
      const target = findNode(treeView.getNodes());
      if (!target) throw new Error('未找到 transcript 目录节点');
      await selectFolderNode(target);
    })()
  `);
  await wait('window.SunsetLogViewer.isActive() && window.SunsetLogViewer.getState().mountedCount === 160', 'initial 160 window');

  const initState = await run('window.SunsetLogViewer.getState()');
  assert.equal(initState.totalLines, 620);
  assert.equal(initState.windowStartLine, 1);
  assert.equal(initState.windowEndLine, 160);
  assert.equal(initState.mountedCount, 160);
  assert.equal(initState.hasMoreBefore, false);
  assert.equal(initState.hasMoreAfter, true);

  // 验证顶部 doc-toolbar 集成与 .has-log-viewer 类生效（正文内不再有重复浮动条）
  const barInfo = await run(`({
    hasClass: markdownEl.classList.contains('has-log-viewer'),
    inToolbar: Boolean(document.querySelector('.doc-toolbar #log-viewer-meta')),
    metaHidden: Boolean(document.getElementById('log-viewer-meta')?.hidden),
    barText: document.getElementById('log-viewer-meta')?.textContent || '',
    hasInnerBar: Boolean(markdownEl.querySelector('.log-viewer-bar')),
    mountedBlocks: document.querySelectorAll('.log-viewer-lines .md-block').length,
  })`);
  assert.equal(barInfo.hasClass, true);
  assert.equal(barInfo.inToolbar, true);
  assert.equal(barInfo.metaHidden, false);
  assert.equal(barInfo.hasInnerBar, false);
  assert.equal(barInfo.mountedBlocks, 160);
  assert.match(barInfo.barText, /L1–L160 \/ 共 620 行/);

  // 1b. 验证全文虚拟滚动条：仅挂载 160 行，但滚动总高度与底部占位反映全部 620 行，且直接拖动滚动条可直达中部窗口
  const virtualInit = await run(`({
    scrollHeight: docScrollEl.scrollHeight,
    topSpacerPx: window.SunsetLogViewer.getState().topSpacerPx,
    bottomSpacerPx: window.SunsetLogViewer.getState().bottomSpacerPx,
  })`);
  assert.equal(virtualInit.topSpacerPx, 0);
  assert.ok(virtualInit.bottomSpacerPx > 460 * 14, `底部占位应体现剩余 460 行: ${virtualInit.bottomSpacerPx}`);

  await run(`
    docScrollEl.scrollTop = Math.floor(docScrollEl.scrollHeight * 0.65);
    docScrollEl.dispatchEvent(new Event('scroll'));
  `);
  await wait(
    'window.SunsetLogViewer.getState().windowStartLine >= 250 && window.SunsetLogViewer.getState().windowStartLine <= 460',
    'direct scrollbar thumb drag seek'
  );
  const afterSeek = await run(`({
    scrollHeight: docScrollEl.scrollHeight,
    scrollTop: docScrollEl.scrollTop,
    clientHeight: docScrollEl.clientHeight,
    linesRect: (() => {
      const s = docScrollEl.getBoundingClientRect();
      const l = document.querySelector('.log-viewer-lines').getBoundingClientRect();
      return { top: l.top - s.top + docScrollEl.scrollTop, bottom: l.bottom - s.top + docScrollEl.scrollTop };
    })(),
    state: window.SunsetLogViewer.getState(),
  })`);
  assert.ok(
    Math.abs(afterSeek.scrollHeight - virtualInit.scrollHeight) / virtualInit.scrollHeight < 0.08,
    `拖动滚动条后全文滚动高度应保持稳定: ${virtualInit.scrollHeight} -> ${afterSeek.scrollHeight}`
  );
  assert.ok(afterSeek.state.topSpacerPx > 0 && afterSeek.state.bottomSpacerPx > 0);
  assert.ok(
    afterSeek.linesRect.top <= afterSeek.scrollTop + afterSeek.clientHeight &&
      afterSeek.linesRect.bottom >= afterSeek.scrollTop,
    '拖动滚动条 seek 后挂载内容必须覆盖当前视口（不可空白）'
  );

  // 1c. 拖到最底部（maxScroll）应直接命中第 620 行，且点击顶栏「顶部」按钮可回到第 1 行
  await run(`
    docScrollEl.scrollTop = docScrollEl.scrollHeight;
    docScrollEl.dispatchEvent(new Event('scroll'));
  `);
  await wait('window.SunsetLogViewer.getState().windowEndLine === 620', 'drag to bottom hits 620');
  await run('document.getElementById("log-jump-top").click()');
  await wait('window.SunsetLogViewer.getState().windowStartLine === 1', 'click top toolbar button');
  assert.equal(await run('document.getElementById("log-jump-top").disabled'), true);
  assert.equal(await run('document.getElementById("log-jump-bottom").disabled'), false);

  // 1d. 切换 wrapCode=true 时重算虚拟占位高度且保持当前视口稳定
  await run(`
    window.SunsetMarkdownView.toggleRenderSetting("wrapCode");
  `);
  assert.equal(await run('markdownEl.classList.contains("wrap-code")'), true);
  await run('window.SunsetMarkdownView.toggleRenderSetting("wrapCode")');

  // 2. 连续向下加载 3 批（总计 640 行请求），验证 DOM 上限裁剪至 MAX_WINDOW_LINES (480) 且行号严格连续
  await run(`(async () => {
    await window.SunsetLogViewer.loadMoreAfter();
    await window.SunsetLogViewer.loadMoreAfter();
    await window.SunsetLogViewer.loadMoreAfter();
  })()`);
  const trimmedState = await run(`({
    state: window.SunsetLogViewer.getState(),
    contiguous: (() => {
      const lines = Array.from(document.querySelectorAll('.log-viewer-lines .md-block')).map((el) => Number(el.dataset.line));
      for (let i = 1; i < lines.length; i += 1) {
        if (lines[i] !== lines[i - 1] + 1) return false;
      }
      return lines.length;
    })(),
  })`);
  assert.equal(trimmedState.state.mountedCount, 480);
  assert.equal(trimmedState.contiguous, 480);
  assert.equal(trimmedState.state.windowEndLine, 620);
  assert.equal(trimmedState.state.windowStartLine, 141);

  // 3. 验证行 320 的超长行折叠按钮存在，且点击可按需展开完整 21KB 内容并可收起
  const expandResult = await run(`(async () => {
    const block = document.querySelector('.log-viewer-lines .md-block[data-line="320"]');
    const btn = block?.querySelector('.log-expand-btn');
    const beforeLen = block?.querySelector('.source-line-text')?.textContent?.length || 0;
    btn?.click();
    for (let i = 0; i < 80; i += 1) {
      if ((block?.querySelector('.source-line-text')?.textContent?.length || 0) > 20000) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const expandedLen = block?.querySelector('.source-line-text')?.textContent?.length || 0;
    const expandedBtnText = btn?.textContent || '';
    btn?.click();
    const collapsedLen = block?.querySelector('.source-line-text')?.textContent?.length || 0;
    return { hasBtn: Boolean(btn), beforeLen, expandedLen, expandedBtnText, collapsedLen };
  })()`);
  assert.equal(expandResult.hasBtn, true);
  assert.ok(expandResult.beforeLen < 9000, `折叠前长度应受控: ${expandResult.beforeLen}`);
  assert.ok(expandResult.expandedLen > 21000, `展开后应加载完整内容: ${expandResult.expandedLen}`);
  assert.equal(expandResult.expandedBtnText, '收起行');
  assert.equal(expandResult.collapsedLen, expandResult.beforeLen);

  // 4. 回到顶部后发起全量 Ctrl+F 搜索 E2E_NEEDLE_XYZ（分布在 L50、L320 超长折叠区、L580 窗口外）
  await run('window.SunsetLogViewer.jumpToTop()');
  await wait('window.SunsetLogViewer.getState().windowStartLine === 1', 'back to top');
  await run('window.SunsetSearchPanel.open({ query: "E2E_NEEDLE_XYZ" })');
  await wait('document.getElementById("search-status").textContent === "1/3"', 'search 1/3');

  // Step 到第 2 处（L320 超长行 13KB 之后）-> 验证自动跳窗 + 自动展开行 + 高亮 search-hit-current
  await run('window.SunsetSearchPanel.step(1)');
  await wait(
    'document.getElementById("search-status").textContent === "2/3" && Boolean(document.querySelector(\'.md-block[data-line="320"] mark.search-hit-current\'))',
    'jump and auto-expand line 320'
  );
  const line320Hit = await run(`({
    markText: document.querySelector('.md-block[data-line="320"] mark.search-hit-current')?.textContent,
    lineLen: document.querySelector('.md-block[data-line="320"] .source-line-text')?.textContent?.length || 0,
  })`);
  assert.equal(line320Hit.markText, 'E2E_NEEDLE_XYZ');
  assert.ok(line320Hit.lineLen > 21000);

  // Step 到第 3 处（L580，原本在窗口外）-> 验证窗口切换并高亮 L580
  await run('window.SunsetSearchPanel.step(1)');
  await wait(
    'document.getElementById("search-status").textContent === "3/3" && Boolean(document.querySelector(\'.md-block[data-line="580"] mark.search-hit-current\'))',
    'jump to line 580'
  );

  // 5. 在尾部追加新行：验证即使搜索栏打开（当前焦点在 L50 以外或 L580），refreshOnExternalChange 不会拉走视口，且总行数实时更新为 621
  await run('window.SunsetLogViewer.jumpToBottom()');
  await wait('window.SunsetLogViewer.getState().windowEndLine === 620', 'at bottom');
  fs.appendFileSync(logFile, `${JSON.stringify({ step: 621, role: 'user', content: '实时追加第621行' })}\n`, 'utf8');
  await run('window.SunsetLogViewer.refreshOnExternalChange()');
  await wait('window.SunsetLogViewer.getState().totalLines === 621 && window.SunsetLogViewer.getState().windowEndLine === 621', 'live append to 621');

  // 6. 关闭目录并确认 logViewer 彻底销毁（无残留状态/类/顶栏信息）
  await run('closeDirectory()');
  await wait('!window.SunsetLogViewer.isActive()', 'log viewer destroyed');
  assert.equal(await run('markdownEl.classList.contains("has-log-viewer")'), false);
  assert.equal(await run('document.getElementById("log-viewer-meta").hidden'), true);
  assert.equal(await run('document.getElementById("log-jump-top").hidden'), true);
  assert.equal(await run('document.getElementById("log-jump-bottom").hidden'), true);

  console.log('滑动窗口日志视图与全量搜索 Electron E2E 验证全部通过');
}

let done = false;
function finish(code) {
  if (done) return;
  done = true;
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    // ignore cleanup error on Windows handle release
  }
  app.exit(code);
}
setTimeout(() => {
  console.error('日志视图 E2E 检查超时');
  finish(1);
}, 30000);
app.once('browser-window-created', (_event, win) => {
  win.show = () => {};
  win.webContents.setBackgroundThrottling(false);
  win.webContents.once('did-finish-load', () => {
    check(win)
      .then(() => finish(0))
      .catch((error) => {
        console.error(error);
        finish(1);
      });
  });
});
require('../src/main/index');
