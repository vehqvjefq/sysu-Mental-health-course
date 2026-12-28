'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { AutoApp } = require('./app');
const { createLogger, loadProgress } = require('./store');
const { findEdge } = require('./edge');

const APP_NAME = 'SYSU LMS Auto';
const LOCK_FILE = 'app.lock';
const RUNTIME_FILE = 'runtime.json';

function resolveHomeDir(env = process.env) {
  if (env.SYSU_LMS_AUTO_HOME && env.SYSU_LMS_AUTO_HOME.trim()) return path.resolve(env.SYSU_LMS_AUTO_HOME.trim());
  return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SYSU-LMS-Auto');
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; }
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function showMessageBox(title, text, kind = 'error') {
  if (process.env.SYSU_LMS_AUTO_NO_DIALOGS === '1') return;
  try {
    const icon = kind === 'info' ? 'Information' : 'Error';
    const script = "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show(" +
      `${psQuote(text)}, ${psQuote(title)}, [System.Windows.Forms.MessageBoxButtons]::OK, ` +
      `[System.Windows.Forms.MessageBoxIcon]::${icon}) | Out-Null`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded], {
      stdio: 'ignore', windowsHide: false, timeout: 30000
    });
  } catch (e) { /* 没有可用的桌面会话时保持静默，错误仍写入日志 */ }
}

/**
 * 用单独的锁文件保证一个用户会话只运行一个实例。
 * 只有锁里 PID 已不存在时才清理陈旧锁；绝不删除其他实例正在持有的锁。
 */
function acquireLock(homeDir) {
  const file = path.resolve(homeDir, LOCK_FILE);
  if (path.dirname(file).toLowerCase() !== path.resolve(homeDir).toLowerCase()) throw new Error('无效的锁路径');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
      fs.closeSync(fd);
      let released = false;
      return {
        acquired: true,
        file,
        release() {
          if (released) return;
          released = true;
          try {
            const holder = readJsonFile(file);
            if (!holder || holder.pid === process.pid) fs.rmSync(file, { force: true });
          } catch (e) {}
        }
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    const holder = readJsonFile(file);
    if (holder && isProcessAlive(holder.pid)) return { acquired: false, holder, file };
    try { fs.rmSync(file, { force: true }); } catch (e) {}
  }
  return { acquired: false, holder: readJsonFile(file), file };
}

async function checkAppHealth(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') return false;
    const token = new URLSearchParams(parsed.hash.slice(1)).get('token') || '';
    const response = await fetch(`${parsed.origin}/api/health`, {
      headers: { 'x-auto-token': token },
      signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) return false;
    const body = await response.json();
    return Boolean(body && body.ok === true);
  } catch (e) { return false; }
}

function launchDashboardWindow(edgePath, profileDir, url, log) {
  if (!edgePath) {
    try {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => {}); child.unref();
    } catch (e) {}
    return;
  }
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    const child = spawn(edgePath, [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=msEdgeSidebarV2',
      '--window-size=1180,860'
    ], { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', err => {
      if (log) log.warn(`打开控制台窗口失败：${err.message}`);
      try {
        const fallback = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
        fallback.unref();
      } catch (e) {}
    });
    child.unref();
  } catch (e) {
    if (log) log.warn(`打开控制台窗口失败：${e.message}`);
  }
}

async function reopenExisting(homeDir) {
  const runtime = readJsonFile(path.join(homeDir, RUNTIME_FILE));
  if (runtime && typeof runtime.url === 'string' && await checkAppHealth(runtime.url)) {
    const edge = findEdge('', null);
    launchDashboardWindow(edge, path.join(homeDir, 'dashboard-profile'), runtime.url, null);
    return true;
  }
  showMessageBox(APP_NAME,
    '程序已经在运行，但控制台暂时没有响应。\n\n请稍等几秒后再双击一次；如果仍然没有反应，请在任务管理器中结束 SYSU-LMS-Auto.exe 后重试。',
    'info');
  return false;
}

function writeRuntime(homeDir, data) {
  const file = path.join(homeDir, RUNTIME_FILE);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

async function run() {
  const homeDir = resolveHomeDir();
  fs.mkdirSync(homeDir, { recursive: true });
  const lock = acquireLock(homeDir);
  if (!lock.acquired) {
    await reopenExisting(homeDir);
    process.exit(0);
  }

  const consoleOn = process.argv.includes('--console') || process.env.SYSU_LMS_AUTO_CONSOLE === '1';
  const logger = createLogger(homeDir, { writeFile: true, console: consoleOn });
  let app = null;
  let runtimeFile = null;
  const cleanup = () => {
    try { if (runtimeFile) fs.rmSync(runtimeFile, { force: true }); } catch (e) {}
    try { lock.release(); } catch (e) {}
  };
  try {
    // 打包环境里由 tools/build.js 生成 src/generated.js；单独运行源码时也同样需要它。
    const embedded = require('./generated');
    const noWindow = process.argv.includes('--no-window') || process.env.SYSU_LMS_AUTO_NO_DASHBOARD === '1';
    app = new AutoApp({ embedded, homeDir, logger, openDashboard: !noWindow });
    await app.start();
    runtimeFile = writeRuntime(homeDir, {
      pid: process.pid, url: app.dashboardUrl, startedAt: Date.now(),
      version: embedded.meta.appVersion, scriptVersion: embedded.meta.version
    });
    logger.info(`运行数据目录：${homeDir}`);
    await app.waitForExit();
    try { if (runtimeFile) fs.rmSync(runtimeFile, { force: true }); runtimeFile = null; } catch (e) {}
    cleanup();
    process.exit(0);
  } catch (e) {
    try { logger.error(`启动失败：${(e && e.stack) || e}`); } catch (e2) {}
    try { if (app) await app.stop(); } catch (e2) {}
    cleanup();
    showMessageBox(APP_NAME, `启动失败：${(e && e.message) || e}\n\n详细日志位于：${logger.file}`);
    process.exit(1);
  }
}

module.exports = {
  APP_NAME, LOCK_FILE, RUNTIME_FILE, resolveHomeDir, acquireLock, checkAppHealth,
  showMessageBox, launchDashboardWindow, reopenExisting, writeRuntime, run
};
