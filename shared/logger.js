'use strict';

/**
 * logger.js
 * Structured stdout/stderr logger with chain prefix.
 *
 * Format: [ISO-TIMESTAMP] [LEVEL] [CHAIN/MODULE] message {json-meta}
 *
 * Level is controlled by LOG_LEVEL env (debug|info|warn|error). Default: info.
 * systemd captures stdout+stderr via journalctl; we deliberately avoid any
 * file/rotation/winston dependency to keep memory under ~5MB.
 */

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const CURRENT = LEVELS[process.env.LOG_LEVEL?.toLowerCase()] ?? LEVELS.info;

function timestamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function write(level, tag, message, meta) {
  if (LEVELS[level] < CURRENT) return;
  const base = `[${timestamp()}] [${level.toUpperCase().padEnd(5)}] [${String(tag).toUpperCase().padEnd(14)}] ${message}`;
  const line = (meta && Object.keys(meta).length) ? `${base} ${safeStringify(meta)}` : base;
  (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
}

function safeStringify(obj) {
  try {
    return JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch (err) {
    return `[unserializable: ${err.message}]`;
  }
}

/**
 * Create a child logger bound to a chain or module tag.
 * Per-scanner usage: `const log = createLogger('base');`
 * Per-shared-module usage: `const log = createLogger('telegram');`
 *
 * @param {string} tag - chain name ('base','bsc','hyperliquid','ton','tron') or module name
 * @returns {{debug:Function, info:Function, warn:Function, error:Function, child:Function}}
 */
function createLogger(tag) {
  return {
    debug : (msg, meta = {}) => write('debug', tag, msg, meta),
    info  : (msg, meta = {}) => write('info',  tag, msg, meta),
    warn  : (msg, meta = {}) => write('warn',  tag, msg, meta),
    error : (msg, meta = {}) => write('error', tag, msg, meta),
    /** Nest a sub-tag, e.g. createLogger('base').child('scanner') → 'BASE/SCANNER' */
    child : (sub) => createLogger(`${tag}/${sub}`),
  };
}

module.exports = { createLogger };
