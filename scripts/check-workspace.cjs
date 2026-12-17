// 在隔离的用户目录中使用真实主进程、preload 和编辑器。只替换目录选择器和 MCP 网络监听。
const { app, dialog } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const mcp = require('../src/main/mcp');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-workflow-'));
const empty = path.join(profile, '空工程');
fs.mkdirSync(empty);
app.setPath('userData', profile);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [empty] });
let service;
const createService = mcp.createMcpService;
mcp.createMcpService = (options) => {
  service = createService(options);
  service.startFromSettings = service.switchWorkspace = async () => {};
  return service;
};

async function check(win) {
  const run = (script) => win.webContents.executeJavaScript(script);
  const wait = async (condition) => {
    for (let n = 0; n < 120; n++) {
      if (await run('Boolean(' + condition + ')')) return;
      await delay(40);
    }
    throw new Error('等待超时 ' + condition + '\n' + await run('document.body.innerText.slice(-800)'));
  };
  const click = (selector) => run('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const capture = async (name) => {
    if (!process.env.SUNSET_CHECK_SCREENSHOTS) return;
    await win.webContents.capturePage();
    await delay(200);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(profile, name + '.png'), img.toPNG());
  };
  const change = (from, to) => run(
    'editorCtrl.getActiveEditor().setValue(currentSource.replace(' +
    JSON.stringify(from) + ',' + JSON.stringify(to) + '),{silent:false})'
  );
  async function patch(from, to) {
    const response = await service.dispatch({
      id: 1, method: 'tools/call',
      params: { name: 'patch_source', arguments: {
        category: '04_架构设计', document: '支付网关设计', oldString: from, newString: to,
      } },
    });
    assert.ok(!response.result.isError, response.result.content[0].text);
  }

  await wait('document.querySelector(".workspace-home.welcome")');
  await capture('welcome');
  await click('.home-actions .btn:nth-child(2)');
  await wait('rootDirectory && !treeView.getNodes().length && markdownEl.innerText.includes("初始化当前目录")');
  await capture('empty');
  await click('.home-actions .primary');
  await wait('treeView.getNodes().length === 13 && markdownEl.innerText.includes("新建原始需求")');
  await capture('ready');
  await run('closeDirectory()');
  await wait('document.querySelector(".home-recent-item")');
  await click('.home-recent-item');
  await wait('treeView.getNodes().length === 13 && rootDirectory');
  assert.equal(await run('rootDirectory'), empty);
  await run('closeDirectory()');
  await click('.home-actions .btn:nth-child(3)');
  await wait('editorCtrl.getActiveEditor()?.kind === "wysiwyg"');
  await capture('edit');
  const file = await run('currentSnapshot.filePath');
  assert.ok(file.startsWith(empty + path.sep + 'Sunset-示例-'));
  assert.equal(await run('document.querySelector(".comment-pane").offsetWidth'), 0);
  assert.equal(await run('statusNextEl.textContent'), '提交评审');
  await click('[data-action="toggle-focus"]');
  assert.equal(await run('document.querySelector(".sidebar").offsetWidth'), 0);
  await run('document.dispatchEvent(new KeyboardEvent("keydown", { key: "F8" }))');
  assert.ok(await run('document.querySelector(".sidebar").offsetWidth > 0'));
  await click('#comment-toggle');
  await wait('document.querySelector(".comment-pane").offsetWidth > 0');
  await click('#comment-toggle');
  await change('体验一次评审', '所见即所得草稿');
  await patch('3000ms', '4000ms');
  assert.equal(await run('editorCtrl.save()'), true);
  assert.match(await run('editorCtrl.getActiveEditor().getValue()'), /4000ms[\s\S]*所见即所得草稿/);
  await click('#source-toggle');
  await wait('editorCtrl.getActiveEditor()?.kind === "source"');
  await change('所见即所得草稿', '本地编辑');
  await patch('4000ms', '5000ms');
  await wait('!document.getElementById("edit-notice").hidden');
  assert.equal(await run('editorCtrl.save()'), true);
  const merged = fs.readFileSync(file, 'utf8');
  assert.match(merged, /5000ms/);
  assert.match(merged, /本地编辑/);
  assert.equal(await run('editorCtrl.getActiveEditor().getValue()'), merged);
  await change('5000ms', '6000ms');
  await patch('5000ms', '7000ms');
  for (const action of ['button', 'escape', 'backdrop-escape']) {
    await click('#source-dirty');
    await wait('!document.getElementById("conflict-modal").hidden');
    assert.equal(await run('document.activeElement.id'), 'conflict-cancel');
    if (action === 'button') {
      await capture('conflict');
      await click('#conflict-cancel');
    } else {
      if (action === 'backdrop-escape') {
        // 用真实鼠标事件让焦点离开弹窗，element.click() 不会触发失焦。
        const point = { x: 12, y: 100, button: 'left', clickCount: 1 };
        win.webContents.sendInputEvent({ type: 'mouseDown', ...point });
        win.webContents.sendInputEvent({ type: 'mouseUp', ...point });
        await wait('document.activeElement === document.body');
      }
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    }
    await wait('document.getElementById("conflict-modal").hidden && !editorCtrl.isSaving()');
    assert.equal(await run('editorCtrl.isDirty()'), true);
    assert.match(await run('editorCtrl.getLiveSource()'), /6000ms/);
    assert.match(fs.readFileSync(file, 'utf8'), /7000ms/);
  }
  await click('#source-dirty');
  await wait('!document.getElementById("conflict-modal").hidden');
  await patch('7000ms', '8000ms');
  await click('#conflict-local');
  await wait('document.getElementById("conflict-diff").innerText.includes("8000ms")');
  // 直接触发文件刷新，不依赖 fs.watch 的防抖时间。
  await run('refreshAfterFilesystemChange()');
  assert.equal(await run('SunsetDialogs.top()?.id'), 'conflict-modal');
  assert.match(await run('editorCtrl.getLiveSource()'), /6000ms/);
  await click('#conflict-disk');
  await wait('!editorCtrl.isSaving() && !editorCtrl.isDirty()');
  assert.match(await run('currentSource'), /8000ms/);
  await click('#source-toggle');
  await wait('editorCtrl.getActiveEditor()?.kind === "wysiwyg"');
  await click('#status-next');
  await click('#confirm-ok');
  await wait('currentDocStatus === "review" && !editorCtrl.isEditing() && !changingStatus');
  assert.equal(await run('statusNextEl.textContent'), '确认基线');
  assert.ok(await run('document.querySelector(".comment-pane").offsetWidth > 0'));
  await capture('review');
  win.setContentSize(800, 560);
  await wait('innerWidth === 800');
  assert.equal(await run('docToolbar.scrollWidth > docToolbar.clientWidth'), false);
  assert.equal(await run('document.body.scrollWidth > innerWidth'), false);
  assert.equal(await run('document.querySelector(".sidebar").offsetWidth'), 0);
  await capture('narrow');
  await click('#show-sidebar');
  assert.ok(await run('document.querySelector(".sidebar").offsetWidth > 0'));
  await click('#comment-toggle');
  win.setContentSize(1200, 800);
  await wait('innerWidth === 1200');
  await click('#status-next');
  // 确认期间收到同一文件的刷新，仍应完成基线切换。
  await run('refreshAfterFilesystemChange()');
  await click('#confirm-ok');
  await wait('!changingStatus');
  assert.equal(await run('currentDocStatus'), 'baseline');
  assert.equal(await run('window.sunset.getDocumentState(rootDirectory, selectedFolder.path).then(s => s.status)'), 'baseline');
  await click('#source-toggle');
  await wait('markdownEl.classList.contains("is-source-view")');
  assert.equal(await run('editorCtrl.isEditing() || !statusNextEl.hidden'), false);
  await capture('baseline');
  await click('#iterate-button');
  await wait('currentSnapshot?.version === "0.2" && editorCtrl.isEditing()');
  assert.equal(await run('currentDocStatus'), 'editable');
  assert.match(fs.readFileSync(file, 'utf8'), /8000ms/);
  await change('8000ms', '9000ms');
  await service.dispatch({
    id: 2, method: 'tools/call',
    params: { name: 'set_status', arguments: {
      category: '04_架构设计', document: '支付网关设计', status: 'review',
    } },
  });
  await wait('currentDocStatus === "review" && !document.getElementById("edit-notice").hidden');
  await click('#source-toggle');
  assert.equal(await run('editorCtrl.isDirty()'), true);
  assert.match(await run('editorCtrl.getLiveSource()'), /9000ms/);
  assert.match(await run('currentSource'), /8000ms/);
  console.log('工程引导、并发保存、评审、基线与迭代验证通过');
}

let done = false;
function finish(code) {
  if (done) return;
  done = true;
  if (process.env.SUNSET_CHECK_SCREENSHOTS) console.log('截图目录', profile);
  app.exit(code);
}
setTimeout(() => { console.error('工作流检查超时'); finish(1); }, 30000);
app.once('browser-window-created', (_event, win) => {
  win.show = () => {};
  win.webContents.setBackgroundThrottling(false);
  win.webContents.once('did-finish-load', () => {
    check(win).then(() => finish(0)).catch((error) => { console.error(error); finish(1); });
  });
});
require('../src/main/index');
