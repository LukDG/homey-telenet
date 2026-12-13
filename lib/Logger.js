'use strict';

const MAX_LINES = 500;
const SECRET_PATTERNS = [
  /("?(?:refreshToken|accessToken|token|password)"?\s*[:=]\s*"?)([^",\s}]+)/gi,
];

/**
 * Ring-buffer logger. Errors and normal log lines are always kept;
 * debug lines (MQTT traffic) only when the debug log is switched on in the app settings.
 */
class Logger {
  constructor(homey) {
    this.homey = homey;
    this.lines = [];
  }

  get debugEnabled() {
    return !!this.homey.settings.get('debug_log');
  }

  _fmt(args) {
    let text = args.map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object') {
        try { return JSON.stringify(a); } catch (e) { return String(a); }
      }
      return String(a);
    }).join(' ');
    for (const re of SECRET_PATTERNS) text = text.replace(re, '$1***');
    return text;
  }

  _push(level, args) {
    const line = `${new Date().toISOString()} ${level} ${this._fmt(args)}`;
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    return line;
  }

  log(...args) {
    this._push('INFO ', args);
    this.homey.log(...args);
  }

  error(...args) {
    this._push('ERROR', args);
    this.homey.error(...args);
  }

  debug(...args) {
    if (!this.debugEnabled) return;
    this._push('DEBUG', args);
  }

  get() { return this.lines.join('\n'); }

  clear() { this.lines = []; }
}

module.exports = Logger;
