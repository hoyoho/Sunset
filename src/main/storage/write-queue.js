const { AsyncLocalStorage } = require('node:async_hooks');
const { WRITE_TIMEOUT_MS } = require('../constants');
const { pathKey } = require('./paths');

const tails = new Map();
const inflightActuals = new Map();
const context = new AsyncLocalStorage();

function createTimeoutController(timeoutMs) {
  let remaining = timeoutMs;
  let startedAt = 0;
  let timer = null;
  let settled = false;
  let timedOut = false;
  let rejectTimeout;

  const promise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });

  function start() {
    if (settled || timer || remaining <= 0) return;
    startedAt = Date.now();
    timer = setTimeout(() => {
      timer = null;
      settled = true;
      timedOut = true;
      rejectTimeout(timeoutError());
    }, remaining);
  }

  function pause() {
    if (settled || !timer) return;
    clearTimeout(timer);
    timer = null;
    remaining -= Date.now() - startedAt;
    if (remaining < 0) remaining = 0;
  }

  function resume() {
    if (settled || timer) return;
    if (remaining <= 0) {
      timedOut = true;
      settled = true;
      rejectTimeout(timeoutError());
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

  function isTimedOut() {
    return timedOut;
  }

  return { promise, start, pause, resume, stop, isTimedOut };
}

function timeoutError() {
  return Object.assign(new Error('写操作超时'), {
    code: 'WRITE_TIMEOUT', recovery: { outcome: 'unknown', instruction: '重新读取目标，核实结果后再决定是否重试' },
  });
}

function enqueueWrite(rootDir, operation, options = {}) {
  if (typeof operation !== 'function') {
    throw new Error('参数无效');
  }

  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : WRITE_TIMEOUT_MS;
  const key = pathKey(rootDir);

  // 同一 root 的嵌套写（例如 GUI 门面调用核心 workspace）直接在当前写操作内执行，
  // 否则内层会等待外层 tail，形成死锁。
  const active = context.getStore();
  if (active && active.key === key) {
    if (active.controller?.isTimedOut?.()) {
      return Promise.reject(timeoutError());
    }
    return Promise.resolve().then(operation);
  }

  const previous = tails.get(key) || Promise.resolve();

  let actual = null;

  const run = () => {
    if (!timeoutMs || timeoutMs <= 0) {
      actual = context.run({ key, controller: null }, () =>
        Promise.resolve().then(operation)
      );
      return actual;
    }

    const controller = createTimeoutController(timeoutMs);
    actual = context.run({ key, controller }, () =>
      Promise.resolve().then(operation)
    );
    controller.start();

    return Promise.race([actual, controller.promise]).finally(() =>
      controller.stop()
    );
  };

  const result = previous.then(run, run);
  const tail = result
    .then(
      () => undefined,
      (error) => {
        if (!actual) return undefined;
        const settled = actual.catch(() => {});
        const prevInflight = inflightActuals.get(key) || Promise.resolve();
        const combinedInflight = Promise.all([prevInflight, settled]).then(() => undefined);
        inflightActuals.set(key, combinedInflight);
        combinedInflight.finally(() => {
          if (inflightActuals.get(key) === combinedInflight) {
            inflightActuals.delete(key);
          }
        });
        if (error?.code !== 'WRITE_TIMEOUT') return settled;
        let graceTimer = null;
        return Promise.race([
          settled,
          new Promise((resolve) => {
            graceTimer = setTimeout(resolve, 500);
            graceTimer.unref?.();
          }),
        ]).finally(() => {
          if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
        });
      }
    )
    .then(() => undefined);

  tails.set(key, tail);
  tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });

  return result;
}

function pauseWriteTimeout() {
  const controller = context.getStore()?.controller;
  if (controller && typeof controller.pause === 'function') {
    controller.pause();
  }
}

function resumeWriteTimeout() {
  const controller = context.getStore()?.controller;
  if (controller && typeof controller.resume === 'function') {
    controller.resume();
  }
}

function isWriteTimedOut() {
  const controller = context.getStore()?.controller;
  return Boolean(
    controller &&
      typeof controller.isTimedOut === 'function' &&
      controller.isTimedOut()
  );
}

function assertNotTimedOut() {
  if (isWriteTimedOut()) {
    throw timeoutError();
  }
}

async function waitForInflightWrites(rootDir, maxWaitMs = 5000) {
  const key = pathKey(rootDir);
  const deadline = Date.now() + Math.max(200, Number(maxWaitMs) || 5000);
  while (Date.now() < deadline) {
    const tail = tails.get(key);
    const inflight = inflightActuals.get(key);
    const pending = [tail, inflight].filter(Boolean);
    if (pending.length === 0) break;
    const remaining = Math.max(50, deadline - Date.now());
    let timer = null;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => {
        timer = setTimeout(resolve, remaining);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
}

module.exports = {
  enqueueWrite,
  pauseWriteTimeout,
  resumeWriteTimeout,
  isWriteTimedOut,
  assertNotTimedOut,
  waitForInflightWrites,
};
