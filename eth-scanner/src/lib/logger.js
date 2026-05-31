'use strict';

/**
 * logger.js
 * Structured stdout/stderr logger with module prefix.
 *
 * Format: [ISO-TIMESTAMP] [LEVEL] [TAG] message {json-meta}
 *
 * Level is controlled by LOG_LEVEL env (debug|info|warn|error). Default: info.
 * systemd captures stdout+stderr via journalctl; we deliberately avoid any
 * file/rotation/winston dependency to keep memory under a few MB.
 *
 * Mirrors scanners/shared/logger.js byte-for-byte in behaviour, but lives
 * locally so eth-scanner has ZERO cross-scanner imports (federated design).
 */

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const CURRENT = LEVELS[process.env.LOG_LEVEL?.toLowerCase()] ?? LEVELS.info;

function timestamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function safeStringify(obj) {
  try {
    return JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch (err) {
    return `[unserializable: ${err.message}]`;
  }
}

function write(level, tag, message, meta) {
  if (LEVELS[level] < CURRENT) return;
  const base = `[${timestamp()}] [${level.toUpperCase().padEnd(5)}] [${String(tag).toUpperCase().padEnd(14)}] ${message}`;
  const line = (meta && Object.keys(meta).length) ? `${base} ${safeStringify(meta)}` : base;
  (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
}

function createLogger(tag) {
  return {
    debug : (msg, meta = {}) => write('debug', tag, msg, meta),
    info  : (msg, meta = {}) => write('info',  tag, msg, meta),
    warn  : (msg, meta = {}) => write('warn',  tag, msg, meta),
    error : (msg, meta = {}) => write('error', tag, msg, meta),
    child : (sub) => createLogger(`${tag}/${sub}`),
  };
}

module.exports = { createLogger };
