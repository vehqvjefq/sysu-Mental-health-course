'use strict';

const fs = require('node:fs');
const path = require('node:path');

function createLogger(homeDir, options = {}) {
  const writeFile = options.writeFile !== false;
  const consoleOn = options.console !== false;
  const file = path.join(homeDir, 'logs', 'app.log');
  if (writeFile) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {}
  }
  const recent = [];
  let seq = 0;

  function put(level, args) {
    const msg = args.map(a => (a instanceof Error ? (a.stack || a.message) : (typeof a === 'string' ? a : JSON.stringify(a)))).join(' ');
    const now = new Date();
    const entry = { seq: ++seq, time: now.getTime(), level, msg };
    recent.push(entry);
    while (recent.length > 250) recent.shift();
    const line = `[${now.toISOString()}] [${level}] ${msg}`;
    if (writeFile) {
      try { fs.appendFileSync(file, line + '\n', 'utf8'); } catch (e) {}
    }
    if (consoleOn) {
      try {
        if (level === 'ERROR') console.error(line);
        else if (level === 'WARN') console.warn(line);
        else console.log(line);
      } catch (e) {}
    }
    return msg;
  }

  return {
    file,
    info: (...args) => put('INFO', args),
    warn: (...args) => put('WARN', args),
    error: (...args) => put('ERROR', args),
    recent: () => recent.slice()
  };
}

function progressFile(homeDir) {
  return path.join(homeDir, 'progress.json');
}

function loadProgress(homeDir) {
  try {
    const file = progressFile(homeDir);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.rangeKey !== 'string' || !Number.isFinite(parsed.lastId)) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

function saveProgress(homeDir, progress) {
  const file = progressFile(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  const payload = JSON.stringify(progress, null, 2) + '\n';
  fs.writeFileSync(tmp, payload, 'utf8');
  fs.renameSync(tmp, file);
}

module.exports = { createLogger, progressFile, loadProgress, saveProgress };
