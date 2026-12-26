const util = require('node:util');

/** What must not be kept in a log, in whatever way it got into a message: keys for other programs and signed headers. */
const scrub = (text) =>
  text
    .replace(/nnk_[A-Za-z0-9_-]+/g, 'nnk_[removed]')
    .replace(/(authorization\\?["']?\s*[:=]\s*\\?["']?)(?:(?:bearer|basic)\s+)?[^\s"',}\\]+/gi, '$1[removed]')
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[removed]');

function isJsonLogging() {
  return process.env.LOG_FORMAT === 'json' || process.env.NODE_ENV === 'production';
}

function formatArg(arg) {
  if (arg instanceof Error) {
    return {
      error: {
        name: arg.name || 'Error',
        message: arg.message,
        stack: arg.stack
      }
    };
  }
  return arg;
}

function formatJsonLog(level, args) {
  let message = '';
  const meta = [];

  for (const arg of args) {
    const formatted = formatArg(arg);
    if (typeof formatted === 'string') {
      message = message ? `${message} ${formatted}` : formatted;
    } else if (typeof formatted === 'object' && formatted !== null) {
      meta.push(formatted);
    } else {
      message = message ? `${message} ${String(formatted)}` : String(formatted);
    }
  }

  const logEntry = {
    timestamp: new Date().toISOString(),
    level,
    message: message || '',
    service: 'neronet-control-plane'
  };

  if (meta.length === 1 && typeof meta[0] === 'object' && !Array.isArray(meta[0])) {
    Object.assign(logEntry, meta[0]);
  } else if (meta.length > 0) {
    logEntry.meta = meta;
  }

  return scrub(JSON.stringify(logEntry));
}

const logger = {
  isJsonLogging,
  info: (...args) => {
    if (isJsonLogging()) {
      console.log(formatJsonLog('info', args));
    } else {
      console.log('\x1b[34m[INFO]\x1b[0m', scrub(util.format(...args)));
    }
  },
  warn: (...args) => {
    if (isJsonLogging()) {
      console.warn(formatJsonLog('warn', args));
    } else {
      console.warn('\x1b[33m[WARN]\x1b[0m', scrub(util.format(...args)));
    }
  },
  error: (...args) => {
    if (isJsonLogging()) {
      console.error(formatJsonLog('error', args));
    } else {
      console.error('\x1b[31m[ERROR]\x1b[0m', scrub(util.format(...args)));
    }
  },
  debug: (...args) => {
    if (process.env.DEBUG || process.env.NODE_ENV === 'development') {
      if (isJsonLogging()) {
        console.log(formatJsonLog('debug', args));
      } else {
        console.log('\x1b[35m[DEBUG]\x1b[0m', scrub(util.format(...args)));
      }
    }
  }
};

module.exports = logger;
