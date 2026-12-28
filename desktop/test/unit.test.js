'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { normalize, buildEpisodes, loadConfig, makeRangeKey } = require('../src/config');
const { buildBootstrap } = require('../src/inject');
const { AutoApp } = require('../src/app');
const { startDashboard } = require('../src/server');
const { saveProgress, loadProgress, createLogger } = require('../src/store');
const { resolveHomeDir, acquireLock, checkAppHealth, LOCK_FILE } = require('../src/main');
const embedded = require('../src/generated');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) {}
}

test('内嵌脚本来自当前的用户脚本且保留原始配置', () => {
  assert.equal(embedded.meta.version, '7.1.1');
  assert.ok(embedded.meta.appVersion);
  assert.deepEqual(embedded.meta.allowedOrigins, ['https://lms.sysu.edu.cn']);
  assert.equal(embedded.defaults.startId, 2144919);
  assert.equal(embedded.defaults.endId, 2144985);
  assert.deepEqual(embedded.defaults.skipIds, [2144930, 2144944, 2144966]);
  assert.equal(embedded.userScript, fs.readFileSync(path.join(__dirname, '..', '..', 'sysu-lms-auto-next.user.js'), 'utf8'));
  assert.match(embedded.dashboardHtml, /id="primaryBtn"/);
  assert.match(embedded.dashboardHtml, /const HEADLINES = \{/);
  assert.match(embedded.dashboardHtml, /idle:\s*'准备好，就开始吧。'/);
});

test('默认生成 64 集且跳过指定 id', () => {
  const { config } = normalize({}, embedded);
  const episodes = buildEpisodes(config);
  assert.equal(episodes.length, 64);
  assert.deepEqual(episodes.filter(e => config.skipIds.includes(e.id)), []);
  assert.equal(episodes[0].id, 2144919);
  assert.equal(episodes[0].url, 'https://lms.sysu.edu.cn/mod/fsresource/view.php?id=2144919&forceview=1');
  assert.equal(episodes[episodes.length - 1].id, 2144985);
  for (const skipped of config.skipIds) assert.ok(!episodes.some(e => e.id === skipped));
});

test('配置校验：非法字段回退、有效字段生效、范围 key 稳定', () => {
  const { config, warnings } = normalize({
    startId: 101, endId: 106, skipIds: [106, 103, 103, 999],
    base: 'http://127.0.0.1:12345/mod/fsresource/view.php?id=',
    tail: '&forceview=1', jumpDelay: 50, maxMin: 1, noVideoWait: 100,
    mute: true, allowedOrigins: ['http://127.0.0.1:12345']
  }, embedded);
  assert.deepEqual(config.skipIds, [103, 106]);
  assert.equal(buildEpisodes(config).length, 4);
  assert.equal(config.allowedOrigins[0], 'http://127.0.0.1:12345');
  assert.equal(config.jumpDelay, 50);
  assert.equal(config.mute, true);
  assert.equal(warnings.length, 0);
  assert.equal(config.rangeKey, makeRangeKey({ ...config, skipIds: [106, 103] }));

  const bad = normalize({
    startId: 10, endId: 5, skipIds: 'oops', jumpDelay: -1, mute: 'yes',
    allowedOrigins: ['file:///etc/passwd']
  }, embedded);
  assert.equal(bad.config.startId, embedded.defaults.startId);
  assert.equal(bad.config.endId, embedded.defaults.endId);
  assert.deepEqual(bad.config.skipIds, embedded.defaults.skipIds);
  assert.equal(bad.config.jumpDelay, embedded.defaults.jumpDelay);
  assert.equal(bad.config.mute, false);
  assert.deepEqual(bad.config.allowedOrigins, ['https://lms.sysu.edu.cn']);
  assert.ok(bad.warnings.length >= 4);
});

test('loadConfig 首次创建配置文件并可重新读取；空区间拒绝启动', () => {
  const dir = tempDir('sysu-unit-');
  try {
    const first = loadConfig(dir, embedded);
    assert.equal(first.created, true);
    assert.equal(first.episodes.length, 64);
    assert.ok(fs.existsSync(first.file));
    const initial = JSON.parse(fs.readFileSync(first.file, 'utf8'));
    assert.equal(initial.startId, embedded.defaults.startId);
    assert.ok(!('jumpDelay' in initial));
    fs.writeFileSync(first.file, JSON.stringify({ startId: 101, endId: 104, skipIds: [103] }), 'utf8');
    const second = loadConfig(dir, embedded);
    assert.equal(second.created, false);
    assert.deepEqual(second.episodes.map(e => e.id), [101, 102, 104]);
    fs.writeFileSync(first.file, JSON.stringify({ startId: 101, endId: 104, skipIds: [101, 102, 103, 104] }), 'utf8');
    assert.throws(() => loadConfig(dir, embedded), /没有可播放的集数/);
  } finally { cleanup(dir); }
});

test('注入程序按来源门禁且只在允许的课程来源设置配置', () => {
  const { config } = normalize({ startId: 101, endId: 104, skipIds: [], allowedOrigins: ['https://lms.sysu.edu.cn'] }, embedded);
  const code = buildBootstrap(embedded, config);

  const blocked = {
    window: {}, location: { origin: 'https://evil.example' },
    document: { readyState: 'loading', addEventListener() { throw new Error('不应注册监听'); } },
    console, setTimeout() { throw new Error('不应调用定时器'); }
  };
  vm.runInNewContext(code, blocked);
  assert.equal(blocked.window.__SYSU_LMS_AUTO_CONFIG__, undefined);
  assert.equal(blocked.window.__SYSU_LMS_AUTO_BOOTING__, undefined);

  let registered = false;
  const allowed = {
    window: {}, location: { origin: 'https://lms.sysu.edu.cn', pathname: '/mod/fsresource/view.php' },
    document: { readyState: 'loading', addEventListener(type) { registered = type === 'DOMContentLoaded'; } },
    console, setTimeout() {}
  };
  vm.runInNewContext(code, allowed);
  assert.equal(registered, true);
  assert.equal(allowed.window.__SYSU_LMS_AUTO_CONFIG__.startId, 101);
  assert.equal(allowed.window.__SYSU_LMS_AUTO_CONFIG__.mute, false);
  assert.ok(Array.isArray(allowed.window.__SYSU_LMS_AUTO_CONFIG__.skipIds));

  // 登录页、统一认证页和 LMS 首页即使在同一来源也不能注入。
  for (const pathname of ['/login/index.php', '/theme/lambda/qwlogin.php', '/']) {
    const other = {
      window: {}, location: { origin: 'https://lms.sysu.edu.cn', pathname },
      document: { readyState: 'loading', addEventListener() { throw new Error('非课程路径不应注册监听'); } },
      console, setTimeout() {}
    };
    vm.runInNewContext(code, other);
    assert.equal(other.window.__SYSU_LMS_AUTO_CONFIG__, undefined, pathname + ' 不应设置脚本配置');
  }
});

test('真实站访客页/登录页/登录后回首页的探测状态机', () => {
  const logger = { info() {}, warn() {}, error() {} };
  const app = new AutoApp({ embedded, homeDir: tempDir('sysu-unit-'), logger, openDashboard: false });
  app.running = true;
  app.config = normalize({ startId: 101, endId: 106, skipIds: [], allowedOrigins: ['https://lms.sysu.edu.cn'] }, embedded).config;
  app.episodes = buildEpisodes(app.config);
  app.phase = 'login';
  const scheduled = [];
  app._scheduleNavigation = (url, reason) => { scheduled.push({ url, reason }); return true; };
  const courseUrl = app.episodes[0].url;

  // 关键回归：访客提示页有隐藏的 password 字段，但不是登录页；应自动去登录入口。
  app._applyProbe({ href: courseUrl, readyState: 'complete', guest: true, authPage: false, hasPassword: false, passwordInputs: 2, snapshot: null });
  assert.equal(app.phase, 'login');
  assert.match(app.detail, /尚未登录/);
  assert.deepEqual(scheduled.map(x => x.url), ['https://lms.sysu.edu.cn/login/index.php']);

  // 登录入口页等待用户操作，不能再次自动跳转。
  scheduled.length = 0;
  app._applyProbe({ href: 'https://lms.sysu.edu.cn/login/index.php', readyState: 'complete', guest: false, authPage: true, hasPassword: false, snapshot: null });
  assert.equal(app.phase, 'login');
  assert.match(app.detail, /NetID/);
  assert.equal(scheduled.length, 0);

  // 真正同一来源的带可见密码框登录页也不能被误判为访客页。
  app._applyProbe({ href: 'https://lms.sysu.edu.cn/other-login', readyState: 'complete', guest: false, authPage: false, hasPassword: true, snapshot: null });
  assert.equal(app.phase, 'login');
  assert.equal(scheduled.length, 0);

  // 登录成功但只回到首页：没有脚本快照时应自动返回上次课程，而不是报错。
  app._applyProbe({ href: 'https://lms.sysu.edu.cn/', readyState: 'complete', guest: false, authPage: false, hasPassword: false, snapshot: null });
  assert.equal(app.phase, 'login');
  assert.deepEqual(scheduled.map(x => x.url), [courseUrl]);
});

test('已完成集数由内嵌脚本自行连续跳集时，短暂无快照不应误报脚本未运行', () => {
  const dir = tempDir('sysu-unit-');
  try {
    const logger = { info() {}, warn() {}, error() {} };
    const app = new AutoApp({ embedded, homeDir: dir, logger, openDashboard: false });
    app.config = normalize({ startId: 101, endId: 106, skipIds: [], allowedOrigins: ['https://lms.sysu.edu.cn'] }, embedded).config;
    app.episodes = buildEpisodes(app.config);
    const [first, second] = [app.episodes[0].url, app.episodes[1].url];
    const probe = href => ({ href, readyState: 'loading', guest: false, authPage: false, hasPassword: false, bootError: null, snapshot: null });

    // 在旧页面已经停留超过 20 秒后，原脚本按自身逻辑跳到下一集。
    // 新页面刚提交、内嵌脚本还没就绪的一瞬应视为载入中，而不是错误。
    app.phase = 'waiting';
    app._lastProbeUrl = first;
    app._navStartedAt = Date.now() - 60000;
    app._applyProbe(probe(second));
    assert.equal(app.phase, 'loading');
    assert.match(app.detail, /等待自动脚本载入|载入课程页面/);
    assert.ok(Date.now() - app._navStartedAt < 2000, 'URL 变化应重置导航等候时间');
    assert.ok(Date.now() - app._noSnapshotSince < 2000);

    // 同一 URL 的手动刷新：没有 URL 变化，但从首次观察到无快照起仍有 20 秒宽限。
    app.phase = 'playing';
    app._navStartedAt = Date.now() - 60000;
    app._noSnapshotSince = 0;
    app._noSnapshotUrl = '';
    app._applyProbe(probe(second));
    assert.equal(app.phase, 'loading', '旧页面的启动时间不应影响刷新后的宽限期');
    // 同一 URL 连续 20 秒都没有任何脚本快照，仍必须报错（防止真正未注入时一直转圈）。
    app._noSnapshotSince = Date.now() - 21000;
    app._applyProbe(probe(second));
    assert.equal(app.phase, 'error');
    assert.match(app.detail, /自动脚本未在课程页面中运行/);

    // 脚本最终出现有效快照后立刻恢复正常。
    app._applyProbe({
      href: second, readyState: 'complete', guest: false, authPage: false, hasPassword: false, bootError: null,
      snapshot: { href: second, title: '测试课程', id: 102, index: 1, total: 5, progress: 33, currentTime: 10, duration: 30,
        paused: false, videoCount: 1, halted: false, jumped: false, done: false, userPaused: false, lastLog: '', lastLogAt: Date.now() }
    });
    assert.equal(app.phase, 'playing');
    assert.equal(app.course.id, 102);
    assert.equal(app._noSnapshotSince, 0);
  } finally { cleanup(dir); }
});

test('本地控制台：令牌门禁、页面 CSP、动作与退出接口', async () => {
  const home = tempDir('sysu-unit-');
  try {
    const logger = createLogger(home, { writeFile: true, console: false });
    let loginCalls = 0;
    let exited = false;
    const app = {
      embedded,
      getState: () => ({ phase: 'idle', actions: { primary: { id: 'login', label: '登录并开始' } }, logs: logger.recent() }),
      login: async () => { loginCalls++; },
      requestExit: () => { exited = true; }
    };
    const server = await startDashboard(app);
    try {
      const page = await fetch(server.url.split('#')[0]);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
      assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      assert.match(await page.text(), /SYSU LMS/);

      const denied = await fetch(`http://127.0.0.1:${server.port}/api/state`);
      assert.equal(denied.status, 403);
      const wrong = await fetch(`http://127.0.0.1:${server.port}/api/state`, { headers: { 'x-auto-token': 'x' } });
      assert.equal(wrong.status, 403);
      const state = await fetch(`http://127.0.0.1:${server.port}/api/state`, { headers: { 'x-auto-token': server.token } });
      assert.equal(state.status, 200);
      assert.equal((await state.json()).phase, 'idle');
      assert.equal(await checkAppHealth(server.url), true);
      assert.equal(await checkAppHealth(`http://127.0.0.1:${server.port}/#token=bad`), false);

      const unknown = await fetch(`http://127.0.0.1:${server.port}/api/action/nope`, { method: 'POST', headers: { 'x-auto-token': server.token } });
      assert.equal(unknown.status, 404);
      const action = await fetch(`http://127.0.0.1:${server.port}/api/action/login`, { method: 'POST', headers: { 'x-auto-token': server.token } });
      assert.equal(action.status, 200);
      assert.equal(loginCalls, 1);
      assert.equal((await action.json()).ok, true);
      const exit = await fetch(`http://127.0.0.1:${server.port}/api/exit`, { method: 'POST', headers: { 'x-auto-token': server.token } });
      assert.equal(exit.status, 200);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(exited, true);
    } finally { await server.close(); }
  } finally { cleanup(home); }
});

test('单实例锁：运行中拒绝第二实例，释放后可重入，陈旧锁可恢复', () => {
  const dir = tempDir('sysu-lock-');
  try {
    const first = acquireLock(dir);
    assert.equal(first.acquired, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
    const second = acquireLock(dir);
    assert.equal(second.acquired, false);
    assert.equal(second.holder.pid, process.pid);
    first.release();
    assert.equal(fs.existsSync(path.join(dir, LOCK_FILE)), false);
    const third = acquireLock(dir);
    assert.equal(third.acquired, true);
    // 模拟上次异常退出留下的死 PID 锁。
    third.release();
    fs.writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 2147483646, startedAt: 1 }), 'utf8');
    const fourth = acquireLock(dir);
    assert.equal(fourth.acquired, true);
    fourth.release();
  } finally { cleanup(dir); }
});

test('进度存储：原子写入后可恢复，损坏文件被忽略', () => {
  const dir = tempDir('sysu-progress-');
  try {
    assert.equal(loadProgress(dir), null);
    const data = { version: 1, rangeKey: 'a|b', lastId: 101, lastIndex: 0, progress: 12.5, completed: false };
    saveProgress(dir, data);
    assert.deepEqual(loadProgress(dir), data);
    assert.equal(fs.existsSync(path.join(dir, 'progress.json.tmp')), false);
    fs.writeFileSync(path.join(dir, 'progress.json'), '{broken', 'utf8');
    assert.equal(loadProgress(dir), null);
  } finally { cleanup(dir); }
});

test('数据目录规则与日志缓冲', () => {
  assert.equal(resolveHomeDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), path.join('C:\\Users\\x\\AppData\\Local', 'SYSU-LMS-Auto'));
  assert.equal(resolveHomeDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', SYSU_LMS_AUTO_HOME: 'D:\\custom' }), path.resolve('D:\\custom'));
  const dir = tempDir('sysu-log-');
  try {
    const log = createLogger(dir, { writeFile: true, console: false });
    log.info('一'); log.warn('二'); log.error('三');
    assert.deepEqual(log.recent().map(e => e.level), ['INFO', 'WARN', 'ERROR']);
    assert.match(fs.readFileSync(log.file, 'utf8'), /\[ERROR\] 三/);
  } finally { cleanup(dir); }
});

test('控制台页面包含完整的空闲→登录→播放状态机与按钮契约', () => {
  const html = embedded.dashboardHtml;
  for (const id of ['primaryBtn', 'secondaryBtn', 'exitBtn', 'phaseLabel', 'headline', 'progressNumber', 'eventLogs', 'liveLog', 'toast']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(html, /\/api\/action\//);
  assert.match(html, /x-auto-token/);
  assert.match(html, /const state = await api\('\/api\/state'\)/);
  assert.match(html, /function renderState\(state\)/);
  assert.match(html, /primary\.dataset\.action = p\.id/);
  assert.match(html, /window\.addEventListener\('hashchange'/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=/i);
});
