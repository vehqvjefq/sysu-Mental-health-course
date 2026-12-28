'use strict';

/**
 * 真实站行为回归（真实 Google Chrome）：
 * - 未登录访问课程 URL 时，LMS 返回 200 的“此课程目前并不对学生开放”访客页，
 *   页里含隐藏的 password 输入框，且没有 video；
 * - 旧逻辑会把访客页误判为登录页、原脚本还会把它当无视频页自动跳过；
 * - 新流程应当识别访客页 → 自动打开统一认证登录入口 → 用户手动提交 →
 *   登录后只回到 LMS 首页 → 自动返回课程 → 自动连播并完成。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AutoApp } = require('../src/app');
const { createLogger, loadProgress } = require('../src/store');
const { findEdge, listProfileEdgeProcesses, killProfileEdgeProcesses, sleep } = require('../src/edge');
const { CdpClient, evaluate, fetchJson } = require('../src/cdp');
const { startMockLms } = require('./mock-lms');
const embedded = require('../src/generated');

const ARTIFACTS = path.join(__dirname, '..', 'test-artifacts');
const EDGE = findEdge('', null);

async function waitFor(check, options = {}) {
  const timeout = options.timeout ?? 20000;
  const interval = options.interval ?? 100;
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

test('访客提示页：不自动跳过 → 自动去登录入口 → 手动登录 → 回首页后自动返回课程并连播完成', { timeout: 150000 }, async () => {
  assert.ok(EDGE, '本机应安装 Google Chrome');
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sysu-guest-home-'));
  const lms = await startMockLms({ videoRate: 135, noVideoIds: [105], guestNotice: true, homeAfterLogin: true });
  const logger = createLogger(home, { writeFile: true, console: false });
  const app = new AutoApp({ embedded, homeDir: home, logger, openDashboard: false });
  let failure = null;
  try {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      startId: 101, endId: 106, skipIds: [103], ...lms.configOverrides,
      jumpDelay: 250, maxMin: 1, noVideoWait: 250, mute: true
    }, null, 2), 'utf8');
    await app.start();

    // 与用户点击“登录并开始”走的是同一个入口。
    await app.login();
    const loginReached = await waitFor(() => {
      const s = app.getState();
      const text = s.logs.map(x => x.msg).join('\n');
      return s.phase === 'login' && /访客提示页/.test(text) && lms.loginVisits.length === 1 ? s : null;
    }, { timeout: 30000, label: '识别访客页并进入登录入口' });
    // 模拟登录页位于另一个 http 来源，因此走通用等待登录文案；真实站
    // 的 qwlogin 与课程同源，会显示带“NetID 登录或扫码”的提示。
    assert.match(loginReached.message, /统一身份认证登录/);
    assert.equal(lms.guestVisits.length, 1, '访客提示页只应停留一次，绝不能继续跳集');
    assert.deepEqual(lms.guestVisits.map(x => x.id), [101]);
    assert.equal(lms.visitedIds.length, 0, '未登录时不应加载任何课程视频页');
    assert.equal(lms.loginVisits[0].returnUrl, lms.courseOrigin + '/', '模拟场景：登录后只回到 LMS 首页');
    assert.ok(listProfileEdgeProcesses(app.edgeDir).length > 0, '应存在课程专用 Chrome 进程');

    const loginTarget = await waitFor(async () => {
      const list = await fetchJson(`${app.endpoint}/json/list`, 2000);
      return Array.isArray(list) ? list.find(p => p.type === 'page' && p.url.startsWith(lms.loginOrigin + '/login') && p.webSocketDebuggerUrl) : null;
    }, { timeout: 8000, label: '真实登录页' });
    const targetInfo = await waitFor(async () => {
      const c = await CdpClient.connect(loginTarget.webSocketDebuggerUrl, 5000);
      try {
        const info = await evaluate(c, `(() => {
          const pw = document.querySelector('input[type=password]');
          if (!pw) return null;
          const r = pw.getBoundingClientRect();
          return { href: location.href, ready: document.readyState, visiblePassword: r.width > 0 && r.height > 0 };
        })()`, { timeoutMs: 4000 });
        return info && info.ready === 'complete' && info.visiblePassword ? info : null;
      } finally { c.close(); }
    }, { timeout: 8000, label: '真实登录页的可见密码框' });
    assert.ok(targetInfo.href.startsWith(lms.loginOrigin + '/login'));
    assert.equal(lms.submitted.length, 0);

    // 模拟用户手动输入账密并点击登录（一个独立的实际 Chrome 登录页）。
    const manual = await CdpClient.connect(loginTarget.webSocketDebuggerUrl, 5000);
    try {
      const submitted = await evaluate(manual, `(() => {
        const input = document.getElementById('password');
        const button = document.getElementById('loginSubmit');
        if (!input || !button) return false;
        input.value = 'local-test-password';
        setTimeout(() => button.click(), 10);
        return true;
      })()`, { timeoutMs: 5000, userGesture: true });
      assert.equal(submitted, true);
    } finally { manual.close(); }
    assert.equal(await waitFor(() => lms.submitted.length === 1 ? true : null, { timeout: 8000, label: '提交模拟登录' }), true);

    const seenPhases = new Set();
    const playingState = await waitFor(() => {
      const s = app.getState(); seenPhases.add(s.phase);
      return s.phase === 'playing' && s.course.videoCount > 0 && s.course.paused === false ? s : null;
    }, { timeout: 20000, interval: 80, label: '登录后从首页自动返回课程并开始播放' });
    assert.equal(lms.homeVisits.length, 1, '登录后应先落到 LMS 首页');
    assert.equal(lms.visitedIds[0].id, 101, '应用应自动返回第一集并重新加载课程');
    assert.ok(logger.recent().some(x => /登录成功：自动返回课程页面/.test(x.msg)));

    const finalState = await waitFor(() => {
      const s = app.getState(); seenPhases.add(s.phase);
      return s.phase === 'complete' ? s : null;
    }, { timeout: 35000, interval: 150, label: '全部课程播放完成' });
    assert.equal(finalState.course.done, true);
    assert.equal(finalState.course.id, 106);
    assert.equal(finalState.course.progress, 100);
    assert.equal(finalState.saved.completed, true);
    assert.deepEqual(lms.visitedIds.map(x => x.id), [101, 102, 104, 105, 106]);
    assert.equal(lms.guestVisits.length, 1, '完成全流程后访客页不应再次出现或被当课程加载');
    assert.equal(lms.homeVisits.length, 1);
    assert.equal(loadProgress(home).lastId, 106);
    assert.ok(seenPhases.has('login') && seenPhases.has('playing') && seenPhases.has('complete'));
    fs.writeFileSync(path.join(ARTIFACTS, 'guest-flow-result.json'), JSON.stringify({
      ok: true, at: new Date().toISOString(), visited: lms.visitedIds.map(x => x.id),
      guestVisits: lms.guestVisits, homeVisits: lms.homeVisits.length, loginVisits: lms.loginVisits.length,
      seenPhases: [...seenPhases], saved: finalState.saved, logTail: logger.recent().slice(-28)
    }, null, 2));
    console.log('GUEST FLOW OK', JSON.stringify({ visited: lms.visitedIds.map(x => x.id), seenPhases: [...seenPhases] }));
  } catch (e) {
    failure = e;
    try {
      fs.writeFileSync(path.join(ARTIFACTS, 'guest-flow-failure.txt'),
        String((e && e.stack) || e) + '\n\n' + logger.recent().map(x => `[${x.level}] ${x.msg}`).join('\n'), 'utf8');
      fs.writeFileSync(path.join(ARTIFACTS, 'guest-flow-failure-state.json'), JSON.stringify({
        app: app.getState(), guestVisits: lms.guestVisits, homeVisits: lms.homeVisits,
        visitedIds: lms.visitedIds, loginVisits: lms.loginVisits, submitted: lms.submitted.length, log: logger.recent()
      }, null, 2));
    } catch (e2) {}
    throw e;
  } finally {
    if (app.running) { try { await app.stop(); } catch (e) {} }
    try { await lms.close(); } catch (e) {}
    await sleep(300);
    try { killProfileEdgeProcesses(app.edgeDir, null); } catch (e) {}
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) {}
    if (failure) console.error(String((failure && failure.stack) || failure));
  }
});
