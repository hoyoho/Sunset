// 隔离应用数据和两个示例工程，使用实际的窗口、文件监听器和本机 MCP 服务。
const { app, dialog } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-windows-'));
app.setPath('userData', profile);
const history = path.join(profile, '历史工程');
const requested = path.join(profile, '指定工程');
fs.mkdirSync(history);
fs.mkdirSync(requested);
fs.writeFileSync(path.join(profile, 'view-context.json'), JSON.stringify({ rootDir: history }));
process.argv.push('--directory=' + requested);
let selected = profile;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });

app.on('browser-window-created', (_event, win) => {
  win.show = () => {};
  win.webContents.setBackgroundThrottling(false);
});

async function nextWindow(welcome = true) {
  const [, win] = await once(app, 'browser-window-created');
  await once(win.webContents, 'did-finish-load');
  const run = script => win.webContents.executeJavaScript(script);
  const click = selector => run('document.querySelector(' + JSON.stringify(selector) + ').click()');
  async function wait(condition) {
    for (let n = 0; n < 100; n++) {
      if (await run(condition)) return;
      await delay(40);
    }
    throw new Error('等待超时 ' + condition);
  }
  if (welcome) await wait('!!document.querySelector(".workspace-home.welcome")');
  return { win, run, click, wait };
}

async function sample(page) {
  await page.run('initDirectory(true)');
  await page.wait('!!editorCtrl.getActiveEditor()');
  const root = await page.run('rootDirectory');
  assert.equal(path.dirname(root), profile);
  assert.ok((await page.run('document.title')).includes(path.basename(root)));
  await page.wait('window.sunset.getMcpSettings().then(s => s.rootDir === rootDirectory && (s.running || !!s.error))');
  const status = await page.run('window.sunset.getMcpSettings()');
  assert.ok(status.running, status.error);
  assert.equal(status.rootDir, root);
  return { root, endpoint: status.endpoint };
}

async function readSource(endpoint) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'read_source', arguments: { category: '04_架构设计', document: '支付网关设计' } },
    }),
  });
  const reply = await res.json();
  assert.ok(!reply.result.isError, reply.result.content[0].text);
  return reply.result.content[0].text;
}

async function check() {
  const first = await nextWindow(false);
  await first.wait('!!rootDirectory && !!document.querySelector(".workspace-home")');
  assert.equal(await first.run('rootDirectory'), requested);
  assert.ok((await first.run('window.sunset.recentDirectories()')).includes(history));
  await first.run('closeDirectory()');
  await first.wait('!!document.querySelector(".workspace-home.welcome")');
  const a = await sample(first);
  await first.run('editorCtrl.getActiveEditor().setValue(currentSource + "保留草稿", {silent:false})');
  const opened = nextWindow();
  await first.click('.menu-trigger');
  assert.ok(await first.run('document.querySelector("[data-action=new-window]").offsetWidth > 0'));
  await first.click('[data-action="new-window"]');
  const second = await opened;
  assert.equal(await first.run('!!document.querySelector(".menu.open")'), false);
  assert.equal(await first.run('SunsetDialogs.top()?.id'), undefined);
  assert.equal(await second.run('rootDirectory'), null);
  assert.equal(await second.run('window.sunset.getLastViewContext()'), null);
  await second.run('openDirectory(' + JSON.stringify(a.root) + ')');
  assert.equal(await second.run('rootDirectory'), null);
  const b = await sample(second);
  assert.notEqual(a.root, b.root);
  assert.notEqual(a.endpoint, b.endpoint);
  await second.run('window.sunset.reportViewContext({rootDir:' + JSON.stringify(a.root) + '})');
  assert.equal((await second.run('window.sunset.getLastViewContext()')).rootDir, b.root);
  await first.run('window.foreignRefresh = false; window.sunset.onWorkspaceChanged(p => { if (p.kind === "fs" && p.rootDir !== rootDirectory) window.foreignRefresh = true; }); void 0');
  const refreshCount = await second.run('assetCacheBust');
  await second.run('editorCtrl.getActiveEditor().setValue(currentSource.replace("3000ms", "4567ms"), {silent:false})');
  assert.equal(await second.run('editorCtrl.save()'), true);
  await second.wait('assetCacheBust > ' + refreshCount);
  assert.equal(await first.run('window.foreignRefresh'), false);
  assert.match(await readSource(a.endpoint), /3000ms/);
  assert.match(await readSource(b.endpoint), /4567ms/);
  assert.equal(await first.run('rootDirectory'), a.root);
  assert.match(await first.run('editorCtrl.getLiveSource()'), /保留草稿/);

  // 从有未保存修改的窗口切换工程后取消，目录应能由其他窗口正常打开。
  selected = path.join(profile, '第三个工程');
  fs.mkdirSync(selected);
  await first.click('[data-action="open-directory"]');
  await first.wait('SunsetDialogs.top()?.id === "unsaved-modal"');
  await first.click('#unsaved-cancel');
  const shortcut = nextWindow();
  const key = { keyCode: 'N', modifiers: ['control', 'shift'] };
  second.win.webContents.sendInputEvent({ type: 'keyDown', ...key });
  second.win.webContents.sendInputEvent({ type: 'keyUp', ...key });
  const third = await shortcut;
  await third.run('openDirectory()');
  assert.equal(await third.run('rootDirectory'), selected);
  const closed = once(second.win, 'closed');
  await second.click('#win-close');
  await closed;
  await third.run('openDirectory(' + JSON.stringify(b.root) + ')');
  assert.equal(await third.run('rootDirectory'), b.root);
  await third.wait('window.sunset.getMcpSettings().then(s => s.running && s.endpoint === ' + JSON.stringify(b.endpoint) + ')');
  assert.match(await readSource(b.endpoint), /4567ms/);
  assert.match(await readSource(a.endpoint), /3000ms/);
  assert.equal(await first.run('editorCtrl.isDirty()'), true);
  await first.click('#win-close');
  await first.wait('SunsetDialogs.top()?.id === "unsaved-modal"');
  assert.equal(await third.run('SunsetDialogs.top()?.id'), undefined);
  await first.click('#unsaved-cancel');
  assert.match(await first.run('editorCtrl.getLiveSource()'), /保留草稿/);
  console.log('新建窗口、快捷键、工程隔离、草稿保留与 MCP 端口复用验证通过');
}

setTimeout(() => { console.error('多窗口验证超时'); app.exit(1); }, 30000);
check().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
require('../src/main/index');
