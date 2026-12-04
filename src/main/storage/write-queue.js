const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { WRITE_TIMEOUT_MS } = require('../constants');

// root -> 当前队尾 Promise，保证同一工作区内的写操作串行
const tails = new Map();
// 当前写操作的上下文：{ key, controller }
const context = new AsyncLocalStorage();

/**
 * 可暂停的超时控制器。
 * pause 会扣除已消耗时间，resume 时按剩余时间重新计时。
 */
function createTimeoutController(timeoutMs) {
  const total = Number(timeoutMs);
  let remaining = Number.isFinite(total) && total > 0 ? total : 0;
  let startedAt = Date.now();
  let timer = null;
  let paused = false;
  let settled = false;
  let timedOut = false;
  let rejectTimeout = null;

  const promise = new Promise((resolve, reject) => {
    rejectTimeout = reject;
  });

  function fire() {
    if (settled) return;
    settled = true;
    timedOut = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    rejectTimeout(new Error('写操作超时'));
  }

  function start() {
    if (settled || paused) return;
    startedAt = Date.now();
    if (remaining <= 0) {
      fire();
      return;
    }
    timer = setTimeout(fire, remaining);
  }

  function pause() {
    if (settled || paused) return;
    paused = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    remaining -= Date.now() - startedAt;
    if (remaining < 0) remaining = 0;
  }

  function resume() {
    if (settled || !paused) return;
    paused = false;
    if (remaining <= 0) {
      fire();
      return;
    }
    start();
  }

  function stop() {
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    promise,
    start,
    pause,
    resume,
    stop,
    isTimedOut: () => timedOut
  };
}

/**
 * 按 root 串行执行写操作。
 * 同一 root 内的嵌套写直接在当前上下文执行，避免自锁；
 * timeoutMs <= 0 表示不启用超时。
 */
function enqueueWrite(root, operation, options = {}) {
  if (typeof operation !== 'function') {
    throw new Error('写操作必须为函数');
  }
  const key = path.resolve(String(root ?? '')).toLowerCase();
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : WRITE_TIMEOUT_MS;

  const store = context.getStore();
  if (store && store.key === key) {
    return Promise.resolve().then(operation);
  }

  const run = () => {
    if (timeoutMs <= 0) {
      return context.run({ key, controller: null }, () => Promise.resolve().then(operation));
    }
    const controller = createTimeoutController(timeoutMs);
    const actual = context.run({ key, controller }, () => Promise.resolve().then(operation));
    controller.start();
    return Promise.race([actual, controller.promise]).finally(() => controller.stop());
  };

  const previous = tails.get(key) || Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.catch(() => {});
  tails.set(key, tail);
  tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return result;
}

/** 长时间 IO 期间暂停当前写操作的超时计时 */
function pauseWriteTimeout() {
  const controller = context.getStore()?.controller;
  if (controller) controller.pause();
}

/** 恢复当前写操作的超时计时 */
function resumeWriteTimeout() {
  const controller = context.getStore()?.controller;
  if (controller) controller.resume();
}

/** 当前写操作是否已超时（供上层跳过审计/补偿） */
function isWriteTimedOut() {
  const controller = context.getStore()?.controller;
  return controller ? controller.isTimedOut() : false;
}

module.exports = {
  enqueueWrite,
  pauseWriteTimeout,
  resumeWriteTimeout,
  isWriteTimedOut
};
