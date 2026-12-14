'use strict';

const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const path = require('node:path');

const MAX_LOG_BYTES = 2 * 1024 * 1024;

let logFilePath = null;
let dirPrepared = false;
let writeChain = Promise.resolve();

function serializeMeta(meta) {
  if (!meta) return {};
  if (meta instanceof Error) {
    return {
      errorMessage: meta.message,
      ...(meta.code ? { errorCode: meta.code } : {}),
    };
  }
  if (typeof meta !== 'object') return { detail: String(meta) };
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v instanceof Error) {
      out[k] = v.message;
      if (v.code && !out.errorCode) out.errorCode = v.code;
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function init(logDir) {
  if (typeof logDir === 'string' && logDir.trim()) {
    logFilePath = path.join(path.resolve(logDir), 'sunset.log');
    dirPrepared = false;
  } else {
    logFilePath = null;
    dirPrepared = false;
  }
}

async function appendLine(line) {
  if (!logFilePath) return;
  if (!dirPrepared) {
    await fsPromises.mkdir(path.dirname(logFilePath), { recursive: true });
    dirPrepared = true;
  }
  try {
    const stat = await fsPromises.stat(logFilePath).catch(() => null);
    if (stat && stat.size >= MAX_LOG_BYTES) {
      const rotated = `${logFilePath}.1`;
      await fsPromises.unlink(rotated).catch(() => {});
      await fsPromises.rename(logFilePath, rotated).catch(() => {});
    }
  } catch {
    // ignore rotation stat failure
  }
  await fsPromises.appendFile(logFilePath, `${line}\n`, 'utf8');
}

function write(level, scope, message, meta) {
  try {
    const payload = {
      ts: new Date().toISOString(),
      level,
      scope: String(scope || 'app'),
      message: String(message || ''),
      ...serializeMeta(meta),
    };
    const line = JSON.stringify(payload);
    if (!logFilePath) {
      if (process.env.SUNSET_DEBUG === '1') {
        process.stderr.write(`${line}\n`);
      }
      return;
    }
    writeChain = writeChain.then(() => appendLine(line)).catch(() => {});
  } catch {
    // logger must never throw
  }
}

function flush() {
  return writeChain.catch(() => {});
}

function getLogPath() {
  return logFilePath;
}

module.exports = {
  init,
  flush,
  getLogPath,
  debug: (scope, message, meta) => write('debug', scope, message, meta),
  info: (scope, message, meta) => write('info', scope, message, meta),
  warn: (scope, message, meta) => write('warn', scope, message, meta),
  error: (scope, message, meta) => write('error', scope, message, meta),
};
