'use strict';

/**
 * 最终成品验收：直接启动 release/SYSU-LMS-Auto.exe（SEA 单文件），不再 require 应用源码。
 * 校验：exe 自动打开真实控制台窗口 → 点击登录 → 弹出专用 Edge → 出现跨来源登录页
 *       → 手动填密码并登录 → 自动播放并跳过指定集 → 全部完成 → 点击退出 → exe 退出且无 Edge 残留。
 * 使用本机 mock LMS（两个 loopback origin）和真实 Microsoft Edge。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const { findEdge, getFreePort, waitForEndpoint, listProfileEdgeProcesses, killProfileEdgeProcesses, sleep } = require('../src/edge');
const { CdpClient, evaluate, fetchJson } = require('../src/cdp');
const { startMockLms } = require('./mock-lms');

const ARTIFACTS = path.join(__dirname, '..', 'test-artifacts');
const EXE = path.join(__dirname, '..', 'release', 'SYSU-LMS-Auto.exe');
const EDGE = findEdge('', null);

async function waitFor(check, options = {}) {
  const timeout = options.timeout ?? 20000;
  const interval = options.interval ?? 150;
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (e) { lastError = e; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${options.label || '条件'}${lastError ? `（最后一次错误：${lastError.message}）` : ''}`);
}

async function capture(client, file) {
  const result = await client.send('Page.captureScreenshot', { format: 'png' }, 15000);
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
}

function pageSummary(client) {
  return evaluate(client, `(() => ({
    title: document.title,
    phase: (document.getElementById('phaseLabel') || {}).textContent || '',
    headline: (document.getElementById('headline') || {}).textContent || '',
    message: (document.getElementById('message') || {}).textContent || '',
    primary: (document.getElementById('primaryBtn') || {}).textContent || '',
    primaryHidden: !!(document.getElementById('primaryBtn') || {}).hidden,
    progress: (document.getElementById('progressNumber') || {}).textContent || '',
    episode: (document.getElementById('episodeNow') || {}).textContent || '',
    total: (document.getElementById('episodeTotal') || {}).textContent || '',
    conn: (document.getElementById('connText') || {}).textContent || '',
    readyState: document.readyState,
    origin: location.origin
  }))()`);
}

async function openDashboardInHeadlessEdge(url, profileDir) {
  const port = await getFreePort();
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, '--window-size=1180,1080', 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  child.unref();
  const version = await waitForEndpoint(port, 20000);
  if (!version) throw new Error('无法启动用于检查控制台的 headless Edge');
  const endpoint = `http://127.0.0.1:${port}`;
  const page = await waitFor(async () => {
    const list = await fetchJson(`${endpoint}/json/list`, 2000);
    return Array.isArray(list) ? list.find(p => p.type === 'page' && p.webSocketDebuggerUrl) : null;
  }, { timeout: 8000, label: '控制台调试页面' });
  const client = await CdpClient.connect(page.webSocketDebuggerUrl, 10000);
  await client.send('Runtime.enable', {}, 5000);
  await client.send('Page.enable', {}, 5000);
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 1080, deviceScaleFactor: 1, mobile: false }, 5000);
  await client.send('Page.navigate', { url }, 10000);
  await waitFor(async () => {
    const s = await pageSummary(client);
    return s.readyState === 'complete' && s.phase === '等待开始' && s.primary === '登录并开始' && !s.primaryHidden ? s : null;
  }, { timeout: 20000, label: '控制台首次渲染完成' });
  return {
    client,
    async close() {
      try { client.close(); } catch (e) {}
      try {
        const v = await fetchJson(`${endpoint}/json/version`, 1500);
        if (v.webSocketDebuggerUrl) {
          const browser = await CdpClient.connect(v.webSocketDebuggerUrl, 3000);
          await browser.send('Browser.close', {}, 1500).catch(() => {});
          browser.close();
        }
      } catch (e) {}
      await sleep(600);
      try { killProfileEdgeProcesses(profileDir, null); } catch (e) {}
    }
  };
}

function psQuote(value) { return "'" + String(value).replace(/'/g, "''") + "'"; }

/** 成品运行在另一个进程里；从专用 Edge 的命令行读出它随机分配的调试端口。 */
function readCourseEndpoint(home) {
  // Chromium 通常会在 user-data-dir 里写 DevToolsActivePort，先读文件（毫秒级且无子进程）。
  try {
    const lines = fs.readFileSync(path.join(home, 'edge-profile', 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    const port = Number(lines[0]);
    if (Number.isInteger(port) && port > 0) return `http://127.0.0.1:${port}`;
  } catch (e) {}
  try {
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      `$profile=${psQuote(path.join(home, 'edge-profile').toLowerCase())}`,
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | ForEach-Object {",
      "  $line = [string]$_.CommandLine",
      "  if ($line.ToLower().Contains($profile) -and $line -match '--remote-debugging-port=(\\d+)') { $Matches[1] }",
      "} | Select-Object -First 1"
    ].join('\n');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
    const port = Number(out.split(/\s+/)[0]);
    if (Number.isInteger(port) && port > 0) return `http://127.0.0.1:${port}`;
  } catch (e) {}
  return null;
}

test('最终 exe：自动打开控制台 → 登录 → 弹出 Edge → 手动登录 → 自动连播 → 完成 → 退出', { timeout: 150000 }, async () => {
  assert.ok(fs.existsSync(EXE), `找不到成品 ${EXE}`);
  assert.ok(EDGE, '本机应安装 Microsoft Edge');
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sysu-pkg-home-'));
  const uiProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'sysu-pkg-ui-'));
  const screenshotUiProfile = uiProfile;
  // 复现实机未登录场景：200 访客提示页（带隐藏密码框）→ 登录入口 → 登录后回 LMS 首页。
  const lms = await startMockLms({ videoRate: 135, noVideoIds: [105], guestNotice: true, homeAfterLogin: true });
  let child = null;
  let ui = null;
  let api = null;
  let exitResult = null;
  let failure = null;
  const seenPhases = new Set();

  const cleanupChild = async () => {
    if (!child || exitResult) return;
    try { if (api) await api('/api/exit', { method: 'POST' }).catch(() => {}); } catch (e) {}
    await sleep(2500);
    if (!exitResult) {
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 8000 }); } catch (e) {}
    }
    try { killProfileEdgeProcesses(path.join(home, 'edge-profile'), null); } catch (e) {}
    try { killProfileEdgeProcesses(path.join(home, 'dashboard-profile'), null); } catch (e) {}
  };

  try {
    assert.equal(child, null);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      startId: 101, endId: 106, skipIds: [103],
      ...lms.configOverrides,
      jumpDelay: 250, maxMin: 1, noVideoWait: 250, mute: true
    }, null, 2), 'utf8');

    const env = { ...process.env, SYSU_LMS_AUTO_HOME: home, SYSU_LMS_AUTO_NO_DIALOGS: '1' };
    delete env.SYSU_LMS_AUTO_NO_DASHBOARD;
    delete env.SYSU_LMS_AUTO_CONSOLE;
    child = spawn(EXE, [], { env, stdio: 'ignore', windowsHide: false });
    child.once('error', () => {});
    const exitPromise = new Promise(resolve => {
      child.once('exit', (code, signal) => { exitResult = { code, signal }; resolve(exitResult); });
    });
    exitPromise.catch(() => {});

    // exe 启动后写入 runtime.json；同时应自动打开控制台 Edge --app 窗口。
    const runtime = await waitFor(() => {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
        return r && r.url && r.pid === child.pid ? r : null;
      } catch (e) { return null; }
    }, { timeout: 20000, label: 'exe 启动并写入 runtime.json' });
    assert.equal(runtime.version, '1.0.0');
    assert.equal(runtime.scriptVersion, '7.1.1');
    const dashProcesses = await waitFor(() => {
      const found = listProfileEdgeProcesses(path.join(home, 'dashboard-profile'));
      return found.length > 0 ? found : null;
    }, { timeout: 12000, label: 'exe 自动弹出控制台 Edge 窗口' });
    assert.ok(dashProcesses.length > 0);

    const parsed = new URL(runtime.url);
    const token = new URLSearchParams(parsed.hash.slice(1)).get('token');
    api = (pathname, options = {}) => fetchJson(`${parsed.origin}${pathname}`, 5000, {
      ...options, headers: { 'x-auto-token': token, ...(options.headers || {}) }
    });
    const initialState = await waitFor(async () => {
      const s = await api('/api/state');
      seenPhases.add(s.phase);
      return s.phase === 'idle' ? s : null;
    }, { timeout: 8000, label: 'exe 进入空闲态' });
    assert.equal(initialState.actions.primary.label, '登录并开始');
    assert.equal(initialState.range.episodeCount, 5);
    assert.equal(listProfileEdgeProcesses(path.join(home, 'edge-profile')).length, 0, '未点击登录前不启动课程 Edge');

    // 用独立 headless Edge 打开同一个本地控制台 URL，点击“登录并开始”。
    ui = await openDashboardInHeadlessEdge(runtime.url, screenshotUiProfile);
    const idleUi = await pageSummary(ui.client);
    assert.equal(idleUi.phase, '等待开始');
    assert.equal(idleUi.primary, '登录并开始');
    assert.equal(idleUi.headline, '准备好，就开始吧。');
    await sleep(250);
    await capture(ui.client, path.join(ARTIFACTS, 'pkg-01-idle-dashboard.png'));
    await evaluate(ui.client, `document.getElementById('primaryBtn').click(); true`);

    const loginState = await waitFor(async () => {
      const s = await api('/api/state');
      seenPhases.add(s.phase);
      return s.phase === 'login' && s.actions.primary && s.actions.primary.label === '回到登录窗口' ? s : null;
    }, { timeout: 30000, interval: 150, label: '成品弹出课程 Edge 并进入登录状态' });
    assert.equal(loginState.range.episodeCount, 5);
    assert.equal(lms.guestVisits.length, 1, '访客提示页只应出现一次，不能被原脚本自动跳过集数');
    assert.deepEqual(lms.guestVisits.map(x => x.id), [101]);
    assert.equal(lms.visitedIds.length, 0, '未登录前不应加载课程视频页');

    const courseEdge = await waitFor(async () => {
      const endpoint = readCourseEndpoint(home);
      if (!endpoint) return null;
      try {
        const list = await fetchJson(`${endpoint}/json/list`, 2000);
        const page = Array.isArray(list) ? list.find(p => p.type === 'page' && p.url.startsWith(lms.loginOrigin) && p.webSocketDebuggerUrl) : null;
        return page ? { endpoint, page } : null;
      } catch (e) { return null; }
    }, { timeout: 9000, label: '成品课程 Edge 的调试端口与登录页' });
    const edgeVersion = (await fetchJson(`${courseEdge.endpoint}/json/version`, 2000)).Browser;
    const courseClient = await CdpClient.connect(courseEdge.page.webSocketDebuggerUrl, 8000);
    try {
      const loginInfo = await waitFor(async () => {
        const info = await evaluate(courseClient, `({ href: location.href, ready: document.readyState, hasPassword: !!document.querySelector('input[type=password]'), title: document.title })`);
        return info.ready === 'complete' && info.hasPassword ? info : null;
      }, { timeout: 8000, label: '出现含密码输入框的登录页' });
      assert.ok(loginInfo.href.startsWith(lms.loginOrigin + '/login'));
      assert.equal(lms.loginVisits.length, 1);
      assert.equal(lms.visitedIds.length, 0);
      assert.equal(lms.homeVisits.length, 0);
      await sleep(300);
      await capture(courseClient, path.join(ARTIFACTS, 'pkg-02-login-window.png'));

      const uiLogin = await waitFor(async () => {
        const s = await pageSummary(ui.client);
        return s.phase === '等待登录' && s.primary === '回到登录窗口' ? s : null;
      }, { timeout: 5000, label: '控制台显示等待登录' });

      // 模拟人在登录页中填密码并按登录。
      const filled = await evaluate(courseClient, `(() => {
        const input = document.getElementById('password');
        const button = document.getElementById('loginSubmit');
        if (!input || !button) return false;
        input.value = 'local-test-password';
        setTimeout(() => button.click(), 10);
        return true;
      })()`, { timeoutMs: 5000, userGesture: true });
      assert.equal(filled, true);
      assert.equal(await waitFor(() => lms.submitted.length === 1 ? true : null, { timeout: 8000, label: '提交模拟登录' }), true);

      const playing = await waitFor(async () => {
        const s = await api('/api/state');
        seenPhases.add(s.phase);
        return s.phase === 'playing' && s.course.videoCount > 0 && s.course.paused === false ? s : null;
      }, { timeout: 20000, interval: 100, label: '登录后自动播放' });
      assert.ok(playing.course.progress !== null && playing.course.progress < 100);
      // 用当前课程页连接抓一张播放截图（成品页面会从登录 origin 跳回课程 origin）。
      const playingPages = await waitFor(async () => {
        const list = await fetchJson(`${courseEdge.endpoint}/json/list`, 2000);
        const page = Array.isArray(list) ? list.find(p => p.type === 'page' && p.url.startsWith(lms.courseOrigin)) : null;
        return page ? list : null;
      }, { timeout: 5000, label: '回到课程页' });
      const playingPage = playingPages.find(p => p.type === 'page' && p.url.startsWith(lms.courseOrigin));
      const shot = await CdpClient.connect(playingPage.webSocketDebuggerUrl, 5000);
      try { await capture(shot, path.join(ARTIFACTS, 'pkg-03-playing.png')); } finally { shot.close(); }
      await waitFor(async () => {
        const s = await pageSummary(ui.client);
        return s.phase === '正在播放' && s.primary === '暂停' ? s : null;
      }, { timeout: 5000, label: '控制台显示正在播放' });

      const finalState = await waitFor(async () => {
        const s = await api('/api/state');
        seenPhases.add(s.phase);
        return s.phase === 'complete' ? s : null;
      }, { timeout: 35000, interval: 200, label: '全部播放完成' });
      assert.equal(finalState.course.done, true);
      assert.equal(finalState.course.halted, true);
      assert.equal(finalState.course.id, 106);
      assert.equal(finalState.course.index, 4);
      assert.equal(finalState.course.progress, 100);
      assert.equal(finalState.course.total, 5);
      assert.equal(finalState.saved.completed, true);
      assert.equal(finalState.saved.lastId, 106);

      const visited = lms.visitedIds.map(x => x.id);
      assert.deepEqual(visited, [101, 102, 104, 105, 106]);
      assert.equal(visited[0], 101, '登录后应从 LMS 首页自动回到原课程 URL');
      assert.equal(lms.guestVisits.length, 1);
      assert.equal(lms.homeVisits.length, 1, '登录后应只回到 LMS 首页一次');
      assert.equal(lms.loginVisits.length, 1);
      assert.equal(lms.submitted.length, 1);
      assert.ok(seenPhases.has('login'));
      assert.ok(seenPhases.has('playing'));
      assert.ok(seenPhases.has('complete'));

      const saved = JSON.parse(fs.readFileSync(path.join(home, 'progress.json'), 'utf8'));
      assert.equal(saved.completed, true);
      assert.equal(saved.lastId, 106);
      assert.equal(saved.total, 5);
      const messages = finalState.logs.map(x => x.msg).join('\n');
      assert.ok(messages.includes('全部 5 集已播放完成'));

      const finalUi = await waitFor(async () => {
        const s = await pageSummary(ui.client);
        return s.phase === '全部完成' && s.primary === '重新开始' ? s : null;
      }, { timeout: 8000, label: '控制台展示全部完成' });
      assert.equal(finalUi.headline, '这一轮，全部完成。');
      assert.equal(finalUi.progress, '100');
      assert.equal(finalUi.episode, '5');
      assert.equal(finalUi.total, '5');
      await sleep(300);
      await capture(ui.client, path.join(ARTIFACTS, 'pkg-04-complete.png'));

      // 点击控制台“退出程序”（无头自动化环境下把 confirm 视为确认）。
      await evaluate(ui.client, `window.confirm = () => true; document.getElementById('exitBtn').click(); true`);
      exitResult = await Promise.race([exitPromise, sleep(15000).then(() => null)]);
      assert.ok(exitResult, '点击退出后 exe 应自行结束');
      assert.equal(exitResult.code, 0, 'exe 正常退出码应为 0');
      await waitFor(() => !fs.existsSync(path.join(home, 'app.lock')) && !fs.existsSync(path.join(home, 'runtime.json')) ? true : null, { timeout: 5000, label: '退出后清理锁文件与 runtime.json' });
      let stillAlive = false;
      try { await fetchJson(`${parsed.origin}/api/state`, 1000, { headers: { 'x-auto-token': token } }); stillAlive = true; } catch (e) {}
      assert.equal(stillAlive, false, '退出后本地控制台服务应停止');
      await waitFor(() => listProfileEdgeProcesses(path.join(home, 'edge-profile')).length === 0 ? true : null, { timeout: 8000, label: '退出后无课程 Edge 残留' });
      await waitFor(() => listProfileEdgeProcesses(path.join(home, 'dashboard-profile')).length === 0 ? true : null, { timeout: 8000, label: '退出后无自动打开的控制台 Edge 残留' });

      fs.writeFileSync(path.join(ARTIFACTS, 'pkg-e2e-result.json'), JSON.stringify({
        ok: true, at: new Date().toISOString(), exe: EXE, exeSizeBytes: fs.statSync(EXE).size,
        exePid: runtime.pid, edgeVersion,
        dashboardAutoOpenedProcessCount: dashProcesses.length,
        visited, seenPhases: [...seenPhases], exit: exitResult,
        idleUi, uiLogin, finalUi, finalState, saved
      }, null, 2));
      console.log('PACKAGED E2E OK', JSON.stringify({ visited, phases: [...seenPhases], exit: exitResult, screenshots: fs.readdirSync(ARTIFACTS).filter(f => f.startsWith('pkg-')).sort() }));
    } finally {
      try { courseClient.close(); } catch (e) {}
    }
  } catch (e) {
    failure = e;
    try {
      let stateText = '';
      try { if (api) stateText = JSON.stringify(await api('/api/state'), null, 2); } catch (eState) { stateText = '(无法读取状态：' + eState.message + ')'; }
      fs.writeFileSync(path.join(ARTIFACTS, 'pkg-e2e-failure.txt'), String((e && e.stack) || e) + '\n\n' + stateText, 'utf8');
      if (ui && ui.client) await capture(ui.client, path.join(ARTIFACTS, 'pkg-e2e-failure-ui.png'));
      fs.writeFileSync(path.join(ARTIFACTS, 'pkg-e2e-failure-meta.json'), JSON.stringify({ home, exe: EXE, runtime: fs.existsSync(path.join(home, 'runtime.json')) ? fs.readFileSync(path.join(home, 'runtime.json'), 'utf8') : null, visited: lms.visitedIds, loginVisits: lms.loginVisits, submitted: lms.submitted, seenPhases: [...seenPhases], exitResult }, null, 2));
    } catch (e2) {}
    throw e;
  } finally {
    if (ui) { try { await ui.close(); } catch (e) {} }
    await cleanupChild();
    try { await lms.close(); } catch (e) {}
    await sleep(300);
    try {
      const logFile = path.join(home, 'logs', 'app.log');
      if (fs.existsSync(logFile)) fs.copyFileSync(logFile, path.join(ARTIFACTS, 'pkg-e2e-app.log'));
      if (failure && fs.existsSync(home)) {
        // 失败时把运行目录（配置、日志、进度）保留在 test-artifacts 便于追查。
        fs.cpSync(home, path.join(ARTIFACTS, 'pkg-e2e-failure-home'), { recursive: true });
      }
    } catch (e) {}
    for (const dir of [home, uiProfile]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) {}
    }
  }
});
