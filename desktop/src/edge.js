'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { fetchJson } = require('./cdp');

function findEdge(configuredPath, log) {
  const candidates = [];
  const add = p => { if (p && !candidates.some(x => x.toLowerCase() === p.toLowerCase())) candidates.push(p); };
  if (configuredPath) add(path.resolve(configuredPath));
  for (const root of ['/Applications', path.join(require('node:os').homedir(), 'Applications')]) {
    add(path.join(root, 'Google Chrome.app/Contents/MacOS/Google Chrome'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        if (configuredPath && path.resolve(configuredPath).toLowerCase() !== candidate.toLowerCase()) {
          if (log) log.warn(`config.json 中 edgePath 不存在：${configuredPath}，改用 ${candidate}`);
        }
        return candidate;
      }
    } catch (e) {}
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function listProfileEdgeProcesses(profileDir) {
  // Only consider the Chrome owner of this private profile, never other sessions.
  try {
    const lock = fs.readlinkSync(path.join(profileDir, 'SingletonLock'));
    const pid = Number(lock.match(/-(\d+)$/)[1]);
    if (!Number.isSafeInteger(pid) || pid < 2) return [];
    const args = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], {encoding:'utf8'}).trim();
    if (!args.includes('/Contents/MacOS/Google Chrome ')) return [];
    const flag = '--user-data-dir=' + path.resolve(profileDir);
    return (args.includes(' '+flag+' --') || args.endsWith(' '+flag) || args.includes(' '+flag+' about:blank')) ? [pid] : [];
  } catch { return []; }
}

function killProfileEdgeProcesses(profileDir, log) {
  const pids = listProfileEdgeProcesses(profileDir);
  if (!pids.length) return 0;
  if (log) log.warn(`发现上次未退出的专用 Chrome（PID: ${pids.join(', ')}），正在关闭以恢复调试端口`);
  for (const pid of pids) {
    try { process.kill(pid); } catch (e) {}
  }
  return pids.length;
}

async function probeEndpoint(port, timeoutMs = 1200) {
  try {
    const info = await fetchJson(`http://127.0.0.1:${port}/json/version`, timeoutMs);
    if (info && (info.Browser || info.webSocketDebuggerUrl)) return info;
    return null;
  } catch (e) { return null; }
}

async function waitForEndpoint(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await probeEndpoint(port);
    if (info) return info;
    await sleep(300);
  }
  return null;
}

/**
 * 为应用启动一个使用独立 profile、带本机随机 CDP 端口的 Chrome。
 * 不会碰用户日常 Chrome 的配置目录；清理旧进程时只会匹配本应用的 --user-data-dir。
 */
async function launchDedicatedEdge({ edgePath, profileDir, log, timeoutMs = 30000 }) {
  fs.mkdirSync(profileDir, { recursive: true });
  const cleaned = killProfileEdgeProcesses(profileDir, log);
  if (cleaned) await sleep(500);
  const port = await getFreePort();
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1280,880',
    'about:blank'
  ];
  let spawnError = null;
  const child = spawn(edgePath, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.once('error', err => { spawnError = err; });
  child.unref();
  const info = await waitForEndpoint(port, timeoutMs);
  if (!info) {
    throw new Error(spawnError ? `启动 Chrome 失败：${spawnError.message}` : `Chrome 专用窗口已启动但调试端口 ${port} 在 ${Math.round(timeoutMs / 1000)} 秒内没有就绪。请关闭所有本程序打开的 Chrome 窗口后重试，或在 config.json 设置 edgePath。`);
  }
  if (log) log.info(`已启动专用 Chrome：${edgePath}（调试端口 ${port}，PID ${child.pid || '未知'}）`);
  return { port, pid: child.pid, browser: info.Browser || 'Chrome', endpoint: `http://127.0.0.1:${port}`, version: info };
}

module.exports = { findEdge, getFreePort, launchDedicatedEdge, probeEndpoint, waitForEndpoint, listProfileEdgeProcesses, killProfileEdgeProcesses, sleep };
