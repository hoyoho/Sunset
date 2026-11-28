'use strict';

const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { WRITE_TIMEOUT_MS } = require('../constants');
const { createError } = require('../errors');

function createTicket(timeoutMs, owner) {
  let timer = null;
  let remaining = timeoutMs;
  let startedAt = Date.now();
  let paused = false;
  let finished = false;

  const ticket = {
    owner,
    onTimeout: null,
    get paused() {
      return paused;
    },
    get remaining() {
      return remaining;
    },
    start() {
      startedAt = Date.now();
      arm();
    },
    pause() {
      if (finished || paused) return;
      paused = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
        remaining -= Date.now() - startedAt;
        if (remaining < 0) remaining = 0;
      }
    },
    resume() {
      if (finished || !paused) return;
      paused = false;
      startedAt = Date.now();
      arm();
    },
    clear() {
      finished = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };

  function arm() {
    if (!ticket.onTimeout) return;
    if (remaining <= 0) {
      const handler = ticket.onTimeout;
      ticket.onTimeout = null;
      handler();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      const handler = ticket.onTimeout;
      ticket.onTimeout = null;
      if (handler) handler();
    }, remaining);
  }

  return ticket;
}

class WriteQueue {
  constructor(options = {}) {
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : WRITE_TIMEOUT_MS;
    this.chains = new Map();
    this.als = new AsyncLocalStorage();
    this.tickets = new Set();
  }

  /** 按 root 串行执行；同一 root 内的嵌套写直接在当前上下文执行 */
  run(root, task, options = {}) {
    const key = path.resolve(String(root)).toLowerCase();
    const store = this.als.getStore();
    if (store && store.key === key) {
      return Promise.resolve().then(() => task(store.ticket));
    }
    const previous = this.chains.get(key) || Promise.resolve();
    const execution = previous.catch(() => {}).then(() => this.execute(key, task, options));
    this.chains.set(key, execution.then(() => {}, () => {}));
    return execution;
  }

  execute(key, task, options) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : this.timeoutMs;
    const ticket = createTicket(timeoutMs, this);
    this.tickets.add(ticket);
    return new Promise((resolve, reject) => {
      let settled = false;
      ticket.onTimeout = () => {
        if (settled) return;
        settled = true;
        const error = createError('E_WRITE_TIMEOUT', `写操作超时（${timeoutMs}ms）`);
        error.skipAudit = true;
        reject(error);
      };
      ticket.start();
      this.als.run({ key, ticket }, () => {
        Promise.resolve()
          .then(() => task(ticket))
          .then(
            (value) => {
              if (settled) return;
              settled = true;
              ticket.clear();
              resolve(value);
            },
            (error) => {
              if (settled) return;
              settled = true;
              ticket.clear();
              reject(error);
            }
          );
      });
    }).finally(() => {
      ticket.clear();
      this.tickets.delete(ticket);
    });
  }

  get depth() {
    return this.chains.size;
  }

  shutdown() {
    for (const ticket of this.tickets) ticket.clear();
    this.tickets.clear();
    this.chains.clear();
  }
}

module.exports = { WriteQueue, createTicket };
