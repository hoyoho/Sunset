// 用临时工程和实际 HTTP 监听验证启动恢复、端口占用及延迟停服。
const { app, BrowserWindow, dialog } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const database = require('../src/main/database');
const mcp = require('../src/main/mcp');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-lifecycle-'));
app.setPath('userData', profile);
const a = path.join(profile, '工程 A');
const b = path.join(profile, '工程 B');
fs.mkdirSync(a);
fs.mkdirSync(b);
fs.writeFileSync(path.join(profile, 'view-context.json'), JSON.stringify({ rootDir: a }));
const missing = path.join(profile, '不存在的工程');
process.argv.push('--directory=' + missing);
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [a] });

const services = [];
const createService = mcp.createMcpService;
mcp.createMcpService = options => {
  const service = createService(options);
  services.push(service);
  return service;
};

async function nextWindow() {
  const [, win] = await once(app, 'browser-window-created');
  win.show = () => {};
  win.webContents.setBackgroundThrottling(false);
  await once(win.webContents, 'did-finish-load');
  const run = script => win.webContents.executeJavaScript(script);
  for (let n = 0; n < 100; n++) {
    if (await run('!!rootDirectory && !!document.querySelector(".workspace-home")')) return { win, run };
    await delay(40);
  }
  throw new Error('等待工程首页超时');
}

async function check() {
  const busy = net.createServer().listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const port = busy.address().port;
  await database.setMcpSettings(a, { ip: '127.0.0.1', port, enabled: true });
  await database.setMcpSettings(b, { ip: '127.0.0.1', port, enabled: false });
  const firstWindow = nextWindow();
  require('../src/main/index');
  const first = await firstWindow;
  assert.equal(await first.run('rootDirectory'), a);
  assert.equal(fs.existsSync(missing), false);
  assert.deepEqual(await first.run('window.sunset.recentDirectories()'), [a]);
  const failed = await first.run('window.sunset.getMcpSettings()');
  assert.equal(failed.running, false);
  assert.equal(failed.port, port);
  assert.match(await first.run('document.getElementById("toast").textContent'), /MCP 未启动.*已被占用/);
  await new Promise(resolve => busy.close(resolve));
  const started = await first.run('window.sunset.saveMcpSettings("127.0.0.1", ' + port + ', true)');
  assert.equal(started.running, true);

  // 二次启动传入普通文件时，继续使用已有窗口，不改变工程或 MCP 地址。
  const reused = Promise.withResolvers();
  first.win.focus = reused.resolve;
  app.emit('second-instance', {}, ['Sunset', '--directory=view-context.json'], profile);
  await reused.promise;
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal(await first.run('rootDirectory'), a);
  assert.equal((await first.run('window.sunset.getMcpSettings()')).endpoint, started.endpoint);

  const secondWindow = nextWindow();
  app.emit('second-instance', {}, ['Sunset', '--directory=工程 B'], profile);
  const second = await secondWindow;
  assert.equal(await second.run('rootDirectory'), b);
  const focused = Promise.withResolvers();
  second.win.focus = focused.resolve;
  const alias = process.platform === 'win32' ? b.toUpperCase() : b;
  app.emit('second-instance', {}, ['Sunset', '--directory=' + alias], profile);
  await focused.promise;
  assert.equal(BrowserWindow.getAllWindows().length, 2);

  // 暂停 A 的服务队列，保证其旧端口在另一窗口开始重开时仍处于监听状态。
  const stopGate = Promise.withResolvers();
  services[0].enqueue(() => stopGate.promise);
  const closed = once(first.win, 'closed');
  first.win.close();
  await closed;
  assert.equal(services[0].port, port);
  assert.equal(services[1].isSiblingPort(port), true);
  const duringClose = await fetch(started.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(duringClose.status, 503);
  await duringClose.text();

  // B 的停服失败也必须清理数据库。模拟目录扫描阻塞，验证工程在扫描前已切换。
  const released = Promise.withResolvers();
  database.onDatabaseClose(key => { if (key === database.rootKey(b)) released.resolve(); });
  const stop = services[1].stop.bind(services[1]);
  services[1].stop = async () => {
    services[1].stop = stop;
    await stop();
    throw new Error('模拟停服失败');
  };
  await second.run(`{
    const refresh = treeView.refresh;
    window.scanGate = Promise.withResolvers();
    treeView.refresh = async () => {
      treeView.refresh = refresh;
      window.rootBeforeScan = (await window.sunset.getLastViewContext()).rootDir;
      await window.scanGate.promise;
      return refresh();
    };
    window.switchDone = openDirectory();
    void 0;
  }`);
  await released.promise;
  for (let n = 0; n < 100 && !(await second.run('!!window.rootBeforeScan')); n++) await delay(20);
  assert.equal(await second.run('window.rootBeforeScan'), a);
  assert.equal(services[0].port, port);
  stopGate.resolve();
  const reopened = await second.run('window.sunset.getMcpSettings()');
  assert.equal(reopened.rootDir, a);
  assert.equal(reopened.running, true, reopened.error);
  assert.equal(reopened.port, port);
  assert.equal(services[1].isSiblingPort(port), false);
  await second.run('window.scanGate.resolve(); window.switchDone');
  assert.equal(await second.run('rootDirectory'), a);
  console.log('启动目录校验、启动报错、二次启动、目录切换、异常清理与同工程重开验证通过');
}

setTimeout(() => { console.error('窗口生命周期验证超时'); app.exit(1); }, 30000);
check().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
