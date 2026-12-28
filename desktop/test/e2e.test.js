'use strict';

/**
 * 端到端验收（真实 Google Chrome，非模拟浏览器）：
 * 1. 启动 AutoApp，只显示本地控制台，停留 idle（不自动开课程窗口）；
 * 2. 用 Chrome 打开控制台，真实点击“登录并开始”；
 * 3. 程序弹出专用 Chrome 窗口，进入跨来源登录页；
 * 4. 在登录页的密码框中“手动”填密码并点击登录；
 * 5. 返回课程后自动连续播放：跳过 103（配置）与 105（无视频）、自动换集，直到最后一集完成；
 * 6. 检查控制台变为“全部完成”，最终进度落盘，关闭后无专用 Chrome 残留。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { AutoApp } = require('../src/app');
const { createLogger, loadProgress } = require('../src/store');
const { findEdge, getFreePort, waitForEndpoint, listProfileEdgeProcesses, killProfileEdgeProcesses, sleep } = require('../src/edge');
const { CdpClient, evaluate, fetchJson } = require('../src/cdp');
const { startMockLms } = require('./mock-lms');
const embedded = require('../src/generated');

const ARTIFACTS = path.join(__dirname, '..', 'test-artifacts');
const EDGE = findEdge('', null);

async function waitFor(check, options = {}) {
  const timeout = options.timeout ?? 20000;
  const interval = options.interval ?? 120;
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
    readyState: document.readyState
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
  if (!version) throw new Error('无法启动用于检查控制台的 headless Chrome');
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
    client, endpoint, profileDir, port,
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
      await sleep(700);
      try { killProfileEdgeProcesses(profileDir, null); } catch (e) {}
    }
  };
}

test('端到端：点击登录 → 弹出 Chrome → 手动登录 → 自动连播 → 全部完成', { timeout: 150000 }, async () => {
  assert.ok(EDGE, '本机应安装 Google Chrome');
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sysu-e2e-home-'));
  const uiProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'sysu-e2e-ui-'));
  const lms = await startMockLms({ videoRate: 135, noVideoIds: [105] });
  const logger = createLogger(home, { writeFile: true, console: false });
  const app = new AutoApp({ embedded, homeDir: home, logger, openDashboard: false });
  let ui = null;
  let failure = null;

  try {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      startId: 101, endId: 106, skipIds: [103],
      ...lms.configOverrides,
      jumpDelay: 250, maxMin: 1, noVideoWait: 250, mute: true
    }, null, 2), 'utf8');

    await app.start();
    const idle = app.getState();
    assert.equal(idle.phase, 'idle');
    assert.equal(idle.actions.primary.id, 'login');
    assert.equal(idle.actions.primary.label, '登录并开始');
    assert.equal(idle.range.episodeCount, 5);
    assert.equal(listProfileEdgeProcesses(app.edgeDir).length, 0, '空闲态不应提前打开课程 Chrome');

    // 用真实 Chrome 引擎加载控制台页面，验证页面脚本并真实点击按钮。
    ui = await openDashboardInHeadlessEdge(app.dashboardUrl, uiProfile);
    const idleUi = await pageSummary(ui.client);
    assert.equal(idleUi.phase, '等待开始');
    assert.equal(idleUi.headline, '准备好，就开始吧。');
    assert.equal(idleUi.primary, '登录并开始');
    assert.equal(idleUi.total, '5');
    await sleep(250);
    await capture(ui.client, path.join(ARTIFACTS, '01-idle-dashboard.png'));
    await evaluate(ui.client, `document.getElementById('primaryBtn').click(); true`);
    fs.writeFileSync(path.join(ARTIFACTS, 'e2e-clicked.txt'), `clicked primaryBtn at ${new Date().toISOString()}\n`, 'utf8');

    // 点击后，真实弹出专用 Chrome 窗口，并停在要求手动登录的登录页。
    const loginState = await waitFor(() => {
      const s = app.getState();
      return s.phase === 'login' && s.actions.primary && s.actions.primary.label === '回到登录窗口' ? s : null;
    }, { timeout: 30000, label: '弹出 Chrome 并进入登录状态' });
    assert.ok(app.cdp && !app.cdp.closed, '应用应已连上专用 Chrome 窗口');
    assert.ok(listProfileEdgeProcesses(app.edgeDir).length > 0, '应存在课程专用 Chrome 进程');
    const loginInfo = await waitFor(async () => {
      const info = await evaluate(app.cdp, `({ href: location.href, ready: document.readyState, hasPassword: !!document.querySelector('input[type=password]'), title: document.title })`);
      return info.ready === 'complete' && info.hasPassword ? info : null;
    }, { timeout: 8000, label: '出现含密码输入框的登录页' });
    assert.ok(loginInfo.href.startsWith(lms.loginOrigin + '/login'), '应停在跨来源登录页');
    assert.equal(lms.loginVisits.length, 1);
    assert.equal(lms.visitedIds.length, 0, '未登录时不应加载课程视频页');
    await sleep(300);
    await capture(app.cdp, path.join(ARTIFACTS, '02-login-window.png'));
    fs.writeFileSync(path.join(ARTIFACTS, 'e2e-login.json'), JSON.stringify({ phase: loginState.phase, loginInfo, pidCount: listProfileEdgeProcesses(app.edgeDir).length }, null, 2));
    // 控制台应同步显示“等待登录”，主按钮变为“回到登录窗口”。
    await waitFor(async () => {
      const s = await pageSummary(ui.client);
      return s.phase === '等待登录' && s.primary === '回到登录窗口' ? s : null;
    }, { timeout: 5000, label: '控制台显示等待登录' });

    // 模拟用户手动填密码并点击登录（只连接登录页这一个页面）。
    const loginTargets = await waitFor(async () => {
      const list = await fetchJson(`${app.endpoint}/json/list`, 2000);
      const item = Array.isArray(list) ? list.find(p => p.type === 'page' && p.url.startsWith(lms.loginOrigin)) : null;
      return item ? [item] : null;
    }, { timeout: 5000, label: '登录页调试目标' });
    const manual = await CdpClient.connect(loginTargets[0].webSocketDebuggerUrl, 5000);
    const passwordInput = await evaluate(manual, `(() => {
      const input = document.getElementById('password');
      const button = document.getElementById('loginSubmit');
      if (!input || !button) return false;
      input.value = 'local-test-password';
      setTimeout(() => button.click(), 10);
      return true;
    })()`, { timeoutMs: 5000, userGesture: true });
    assert.equal(passwordInput, true);
    manual.close();

    assert.equal(await waitFor(() => lms.submitted.length === 1 ? true : null, { timeout: 8000, label: '提交模拟登录' }), true);

    // 登录后轮询状态，捕捉到真实的 playing 状态和播放截图。
    const seenPhases = new Set();
    const apiState = async () => {
      const s = app.getState();
      seenPhases.add(s.phase);
      return s;
    };
    const playingState = await waitFor(async () => {
      const s = await apiState();
      return s.phase === 'playing' && s.course.videoCount > 0 && s.course.paused === false ? s : null;
    }, { timeout: 20000, interval: 90, label: '登录后自动进入播放状态' });
    assert.ok(playingState.course.progress !== null && playingState.course.progress < 100, 'playing 快照应包含中间进度');
    await capture(app.cdp, path.join(ARTIFACTS, '03-playing.png'));
    await sleep(200);
    await waitFor(async () => {
      const s = await pageSummary(ui.client);
      return s.phase === '正在播放' && s.primary === '暂停' && s.episode !== '—' ? s : null;
    }, { timeout: 5000, label: '控制台显示正在播放' });

    const finalState = await waitFor(async () => {
      const s = await apiState();
      return s.phase === 'complete' ? s : null;
    }, { timeout: 35000, interval: 200, label: '全部课程播放完成' });

    assert.equal(finalState.course.done, true);
    assert.equal(finalState.course.halted, true);
    assert.equal(finalState.course.id, 106);
    assert.equal(finalState.course.index, 4);
    assert.equal(finalState.course.progress, 100);
    assert.equal(finalState.course.total, 5);
    assert.equal(finalState.saved.completed, true);
    assert.equal(finalState.saved.lastId, 106);

    const visited = lms.visitedIds.map(x => x.id);
    assert.deepEqual(visited, [101, 102, 104, 105, 106], '应按顺序访问全部 5 页，跳过 103（配置）且跳过无视频页 105 后继续 106');
    assert.equal(lms.loginVisits.length, 1);
    assert.equal(lms.submitted.length, 1);
    assert.ok(seenPhases.has('login'));
    assert.ok(seenPhases.has('playing'));
    assert.ok(seenPhases.has('complete'));

    const savedProgress = loadProgress(home);
    assert.equal(savedProgress.completed, true);
    assert.equal(savedProgress.lastId, 106);
    assert.equal(savedProgress.total, 5);

    const messages = logger.recent().map(x => x.msg);
    assert.ok(messages.some(m => m.includes('当前：第 1/5 集（id=101）')));
    assert.ok(messages.some(m => m.includes('当前：第 5/5 集（id=106）')));
    assert.ok(messages.some(m => m.includes('全部 5 集已播放完成')));

    // 控制台轮询到最终状态，页面显示完成并给出重新开始按钮。
    const finalUi = await waitFor(async () => {
      const s = await pageSummary(ui.client);
      return s.phase === '全部完成' && s.primary === '重新开始' ? s : null;
    }, { timeout: 8000, label: '控制台展示全部完成' });
    assert.equal(finalUi.headline, '这一轮，全部完成。');
    assert.equal(finalUi.progress, '100');
    assert.equal(finalUi.episode, '5');
    assert.equal(finalUi.total, '5');
    await sleep(300);
    await capture(ui.client, path.join(ARTIFACTS, '04-complete.png'));

    fs.writeFileSync(path.join(ARTIFACTS, 'e2e-result.json'), JSON.stringify({
      ok: true, at: new Date().toISOString(), edge: EDGE, visited, seenPhases: [...seenPhases],
      finalPhase: finalState.phase, finalUi, savedProgress, logTail: logger.recent().slice(-24)
    }, null, 2));

    // 收尾：关闭控制台检查窗口和课程窗口；不留下专用 Chrome 进程。
    await ui.close(); ui = null;
    await app.stop();
    assert.equal(app.getState().phase, 'stopped');
    await waitFor(() => listProfileEdgeProcesses(app.edgeDir).length === 0 ? true : null, { timeout: 8000, label: '退出后无课程 Chrome 残留' });
    await waitFor(() => listProfileEdgeProcesses(uiProfile).length === 0 ? true : null, { timeout: 8000, label: '退出后无控制台 Chrome 残留' });
    logger.info('端到端自检完成：全部断言通过');
    console.log('E2E OK', JSON.stringify({ visited, phases: [...seenPhases], screenshots: fs.readdirSync(ARTIFACTS).filter(f => f.endsWith('.png')) }));
  } catch (e) {
    failure = e;
    try {
      if (app && app.cdp && !app.cdp.closed) await capture(app.cdp, path.join(ARTIFACTS, 'e2e-failure.png'));
      if (ui && ui.client) await capture(ui.client, path.join(ARTIFACTS, 'e2e-failure-ui.png'));
    } catch (e2) {}
    try {
      fs.writeFileSync(path.join(ARTIFACTS, 'e2e-failure.txt'), String((e && e.stack) || e) + '\n\n' + logger.recent().map(x => `[${x.level}] ${x.msg}`).join('\n'), 'utf8');
      fs.writeFileSync(path.join(ARTIFACTS, 'e2e-failure-state.json'), JSON.stringify({ app: app ? app.getState() : null, visited: lms.visitedIds, submitted: lms.submitted.length, loginVisits: lms.loginVisits.length, log: logger.recent() }, null, 2));
    } catch (e3) {}
    throw e;
  } finally {
    if (ui) { try { await ui.close(); } catch (e) {} }
    if (app && app.running) { try { await app.stop(); } catch (e) {} }
    try { await lms.close(); } catch (e) {}
    await sleep(300);
    for (const dir of [home, uiProfile]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) {}
    }
  }
});
