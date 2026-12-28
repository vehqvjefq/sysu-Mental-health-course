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
  add(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  add(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  add(path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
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
  if (process.platform !== 'win32') return [];
  try {
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$procs = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir') } | Select-Object ProcessId, CommandLine",
      'if ($procs) { $procs | ConvertTo-Json -Compress -Depth 3 }'
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
    }).trim();
    if (!output) return [];
    let parsed;
    try { parsed = JSON.parse(output); } catch (e) { return []; }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const wanted = path.resolve(profileDir).toLowerCase();
    const escaped = profileDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`--user-data-dir=(?:"${escaped}"|${escaped}(?=\\s|$|"))`, 'i');
    return rows.filter(row => row && typeof row.CommandLine === 'string' && pattern.test(row.CommandLine)).map(row => Number(row.ProcessId)).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function killProfileEdgeProcesses(profileDir, log) {
  const pids = listProfileEdgeProcesses(profileDir);
  if (!pids.length) return 0;
  if (log) log.warn(`发现上次未退出的专用 Edge（PID: ${pids.join(', ')}），正在关闭以恢复调试端口`);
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
 * 为应用启动一个使用独立 profile、带本机随机 CDP 端口的 Edge。
 * 不会碰用户日常 Edge 的配置目录；清理旧进程时只会匹配本应用的 --user-data-dir。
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
    '--disable-features=msEdgeSidebarV2',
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
    throw new Error(spawnError ? `启动 Edge 失败：${spawnError.message}` : `Edge 专用窗口已启动但调试端口 ${port} 在 ${Math.round(timeoutMs / 1000)} 秒内没有就绪。请关闭所有本程序打开的 Edge 窗口后重试，或在 config.json 设置 edgePath。`);
  }
  if (log) log.info(`已启动专用 Edge：${edgePath}（调试端口 ${port}，PID ${child.pid || '未知'}）`);
  return { port, pid: child.pid, browser: info.Browser || 'Edge', endpoint: `http://127.0.0.1:${port}`, version: info };
}

module.exports = { findEdge, getFreePort, launchDedicatedEdge, probeEndpoint, waitForEndpoint, listProfileEdgeProcesses, killProfileEdgeProcesses, sleep };
