'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadConfig } = require('./config');
const { buildBootstrap } = require('./inject');
const { CdpClient, evaluate, fetchJson } = require('./cdp');
const { findEdge, launchDedicatedEdge, killProfileEdgeProcesses, sleep } = require('./edge');
const { loadProgress, saveProgress } = require('./store');

const PHASE_LABELS = {
  starting: '准备启动',
  idle: '等待开始',
  launching: '启动专用窗口',
  login: '等待登录',
  loading: '载入课程',
  waiting: '等待视频',
  playing: '正在播放',
  paused: '已暂停',
  blocked: '自动播放被拦截',
  halted: '已暂停当前集',
  complete: '全部完成',
  outside: '不在课程页面',
  closed: '课程窗口已关闭',
  error: '需要处理',
  stopped: '程序已退出'
};

const PROBE_SCRIPT = `(() => {
  const body = document.body;
  const isVisible = el => {
    try {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    } catch (e) { return false; }
  };
  const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]'));
  const visiblePasswords = passwordInputs.filter(isVisible).length;
  const loginInfoEl = body ? body.querySelector('.logininfo') : null;
  const loginInfo = loginInfoEl ? String(loginInfoEl.innerText || loginInfoEl.textContent || '') : '';
  const noticeEl = body ? body.querySelector('#notice') : null;
  const noticeText = noticeEl ? String(noticeEl.innerText || noticeEl.textContent || '') : '';
  const path = String(location.pathname || '');
  const guest = /访客帐号|尚未登录/.test(loginInfo) || /并不对学生开放/.test(noticeText);
  const authPage = path === '/login' || path.indexOf('/login/') === 0 || path === '/theme/lambda/qwlogin.php' ||
    path === '/auth' || path.indexOf('/auth/') === 0;
  const s = window.__SYSU_LMS_AUTO__ && typeof window.__SYSU_LMS_AUTO__.snapshot === 'function'
    ? window.__SYSU_LMS_AUTO__.snapshot() : null;
  return {
    href: String(location.href),
    title: String(document.title || ''),
    readyState: String(document.readyState || ''),
    hasPassword: visiblePasswords > 0,
    passwordInputs: passwordInputs.length,
    guest,
    authPage,
    bootError: window.__SYSU_LMS_AUTO_BOOT_ERROR__ ? String(window.__SYSU_LMS_AUTO_BOOT_ERROR__) : null,
    snapshot: s
  };
})()`;

function freshCourse() {
  return {
    id: null, index: -1, title: '', progress: null, videoCount: 0,
    paused: null, userPaused: false, halted: false, done: false,
    currentTime: null, duration: null, lastLog: '', lastLogAt: 0, lastPlayError: ''
  };
}

function finiteOrNull(value) {
  return (typeof value === 'number' && Number.isFinite(value)) ? value : null;
}

function openExternalUrl(url) {
  return new Promise(resolve => {
    try {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch (e) { resolve(false); }
  });
}

class AutoApp {
  constructor(options) {
    this.embedded = options.embedded;
    this.homeDir = options.homeDir;
    this.log = options.logger;
    this.openDashboardWindow = options.openDashboard !== false;
    this.config = null;
    this.episodes = [];
    this.saved = null;
    this.warnings = [];
    this.phase = 'starting';
    this.detail = '正在初始化…';
    this.course = freshCourse();
    this.lastSnapshot = null;
    this.edgePath = null;
    this.edgeInfo = null;
    this.endpoint = null;
    this.cdp = null;
    this.targetId = null;
    this.injected = false;
    this.server = null;
    this.dashboardUrl = null;
    this.running = false;
    this._stopping = false;
    this._loopPromise = null;
    this.opLock = Promise.resolve();
    this._navStartedAt = Date.now();
    this._pollErrors = 0;
    this._loggedDone = false;
    this._lastLoggedId = null;
    this._loopStarted = false;
    this._everConnected = false;
    this._autoNavUrl = null;
    this._autoNavAt = 0;
    this._lastProbeUrl = '';
    this._noSnapshotUrl = '';
    this._noSnapshotSince = 0;
    this._exitResolve = null;
    this._exitPromise = new Promise(resolve => { this._exitResolve = resolve; });
    this.edgeDir = path.join(this.homeDir, 'edge-profile');
    this.uiProfileDir = path.join(this.homeDir, 'dashboard-profile');
  }

  withLock(fn) {
    const run = this.opLock.then(() => fn(), () => fn());
    this.opLock = run.then(() => undefined, () => undefined);
    return run;
  }

  _setPhase(phase, detail) {
    const changed = this.phase !== phase;
    this.phase = phase;
    this.detail = String(detail === undefined ? '' : detail).slice(0, 600);
    if (changed) this.log.info(`[${PHASE_LABELS[phase] || phase}] ${this.detail.slice(0, 300)}`);
  }

  _publicSaved() {
    if (!this.saved) return null;
    return {
      lastId: this.saved.lastId,
      lastIndex: this.saved.lastIndex,
      title: this.saved.title || '',
      progress: this.saved.progress,
      completed: Boolean(this.saved.completed),
      updatedAt: this.saved.updatedAt || null
    };
  }

  _actions() {
    const p = this.phase;
    let primary = null;
    if (p === 'idle') primary = { id: 'login', label: '登录并开始' };
    else if (p === 'login') primary = { id: 'login', label: '回到登录窗口' };
    else if (p === 'paused') primary = { id: 'resume', label: '继续播放' };
    else if (p === 'playing' || p === 'waiting' || p === 'blocked') primary = { id: 'pause', label: '暂停' };
    else if (p === 'complete') primary = { id: 'restart', label: '重新开始' };
    else if (p === 'halted') primary = { id: 'open-course', label: '重新载入当前集' };
    else if (p === 'error' && !this._everConnected) primary = { id: 'login', label: '重试登录' };
    else if (p === 'outside' || p === 'closed' || p === 'error') primary = { id: 'open-course', label: '打开课程页面' };
    let secondary = null;
    if (p === 'playing' || p === 'waiting' || p === 'blocked' || p === 'paused') {
      secondary = { id: 'open-course', label: '重新载入当前集' };
    }
    return { primary, secondary };
  }

  getState() {
    const total = this.episodes.length;
    const c = this.course;
    return {
      app: {
        name: this.embedded.meta.name,
        version: this.embedded.meta.appVersion,
        scriptVersion: this.embedded.meta.version,
        pid: process.pid
      },
      phase: this.phase,
      phaseLabel: PHASE_LABELS[this.phase] || this.phase,
      message: this.detail,
      range: this.config ? {
        startId: this.config.startId,
        endId: this.config.endId,
        episodeCount: total,
        skippedCount: Math.max(0, this.config.endId - this.config.startId + 1 - total)
      } : null,
      course: {
        ...c,
        total
      },
      saved: this._publicSaved(),
      actions: this._actions(),
      logs: this.log.recent().slice(-18),
      configWarnings: this.warnings.slice(),
      logFile: this.log.file
    };
  }

  _resumeUrl() {
    if (this.saved) {
      const found = this.episodes.find(e => e.id === this.saved.lastId);
      if (found) return found.url;
    }
    return this.episodes.length ? this.episodes[0].url : null;
  }

  _loginEntryUrl() {
    try { return new URL('/login/index.php', this.config.base).toString(); } catch (e) { return null; }
  }

  /**
   * 由轮询本身持有锁，这里只排队一次导航，避免在 _applyProbe 中重入。
   * 同一个目标 5 秒内只自动触发一次，防止页面还没跳走时重复触发。
   */
  _scheduleNavigation(url, reason) {
    if (!url || !this.running) return false;
    const now = Date.now();
    if (this._autoNavUrl === url && now - this._autoNavAt < 5000) return false;
    this._autoNavUrl = url;
    this._autoNavAt = now;
    this.log.info(reason);
    setImmediate(() => {
      if (!this.running) return;
      this.withLock(async () => {
        if (!this.running) return;
        try {
          await this._navigateUnlocked(url);
        } catch (e) {
          this.log.warn(`自动跳转失败：${e.message}`);
        }
      }).catch(() => {});
    });
    return true;
  }

  /**
   * 统一身份认证成功后，LMS 可能只把人送回首页而不是原课程页。
   * 仅在“等待登录”状态下、回到允许的 LMS 来源且确认不是访客/登录页时，
   * 才自动返回上次（或第一集）课程；避免干扰正常播放时的用户导航。
   */
  _returnToCourseAfterLogin(url) {
    if (this.phase !== 'login') return false;
    const resume = this._resumeUrl();
    if (!resume || url === resume) return false;
    this._setPhase('login', '已检测到登录成功，正在自动返回课程页面…');
    this._scheduleNavigation(resume, '登录成功：自动返回课程页面');
    return true;
  }

  async start() {
    this.log.info(`启动 ${this.embedded.meta.name} v${this.embedded.meta.appVersion}（内嵌脚本 v${this.embedded.meta.version}）`);
    const loaded = loadConfig(this.homeDir, this.embedded, this.log);
    this.config = loaded.config;
    this.episodes = loaded.episodes;
    this.warnings = loaded.warnings;
    this.configFile = loaded.file;

    const existing = loadProgress(this.homeDir);
    if (existing && existing.rangeKey === this.config.rangeKey && this.episodes.some(e => e.id === existing.lastId)) {
      this.saved = existing;
      this.log.info(`读取到上次进度：第 ${this.saved.lastIndex + 1}/${this.episodes.length} 集（id=${this.saved.lastId}，${this.saved.progress ?? '?'}%${this.saved.completed ? '，已完成' : ''}）`);
    } else if (existing) {
      this.log.info('检测到旧进度，但课程范围或地址已变化，本次从头开始');
    }

    const { startDashboard } = require('./server');
    this.server = await startDashboard(this);
    this.dashboardUrl = this.server.url;
    this.log.info(`控制台已启动：http://127.0.0.1:${this.server.port}/`);

    if (this.openDashboardWindow) this._openDashboardWindow();

    this.running = true;
    const ready = this.saved
      ? '已找到上次保存的进度。点击“登录并开始”，会弹出专用 Edge 窗口并继续上次的课程；如需登录，在窗口中手动完成即可。'
      : '点击“登录并开始”，会弹出专用 Edge 窗口并打开课程。首次使用请在窗口中完成统一身份认证登录，登录成功后会自动回到课程并开始播放。';
    this._setPhase('idle', ready);
  }

  _openDashboardWindow() {
    const edge = this.edgePath || findEdge(this.config.edgePath, this.log);
    if (!edge) return;
    try {
      const args = [
        `--app=${this.dashboardUrl}`,
        `--user-data-dir=${this.uiProfileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=msEdgeSidebarV2',
        '--window-size=1180,860'
      ];
      const child = spawn(edge, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', err => { this.log.warn(`打开控制台窗口失败：${err.message}`); openExternalUrl(this.dashboardUrl); });
      child.unref();
    } catch (e) {
      this.log.warn(`打开控制台窗口失败：${e.message}`);
      openExternalUrl(this.dashboardUrl);
    }
  }

  async _connectUnlocked(targetUrl) {
    this._setPhase('launching', '正在启动专用 Edge 窗口…');
    const edgePath = findEdge(this.config.edgePath, this.log);
    if (!edgePath) {
      throw new Error('未找到 Microsoft Edge。请先安装 Edge，或在 config.json 的 edgePath 中填写 msedge.exe 的完整路径。');
    }
    this.edgePath = edgePath;
    const launched = await launchDedicatedEdge({ edgePath, profileDir: this.edgeDir, log: this.log, timeoutMs: 30000 });
    this.edgeInfo = launched;
    this.endpoint = launched.endpoint;
    const version = await fetchJson(`${this.endpoint}/json/version`, 3000);
    this.edgeInfo.version = version;
    this.log.info(`专用 Edge 已就绪：${version.Browser || launched.browser}`);

    let pages = [];
    try { pages = await fetchJson(`${this.endpoint}/json/list`, 3000); } catch (e) { pages = []; }
    let page = Array.isArray(pages) ? pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl) : null;
    if (!page) page = await fetchJson(`${this.endpoint}/json/new?about:blank`, 7000, { method: 'PUT' });
    await this._attachPage(page);
    this._everConnected = true;
    await this._navigateUnlocked(targetUrl || this.episodes[0].url);
  }

  _closeCdp() {
    if (this.cdp) {
      try { this.cdp.close(); } catch (e) {}
    }
    this.cdp = null;
    this.injected = false;
  }

  async _attachPage(page) {
    if (!page || !page.webSocketDebuggerUrl) throw new Error('没有可附加的页面调试地址');
    this._closeCdp();
    this.targetId = page.id || null;
    try {
      this.cdp = await CdpClient.connect(page.webSocketDebuggerUrl, 12000);
      await this.cdp.send('Page.enable', {}, 5000);
      await this.cdp.send('Runtime.enable', {}, 5000);
      const source = buildBootstrap(this.embedded, this.config);
      await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, 8000);
      this.injected = true;
    } catch (e) {
      this._closeCdp();
      throw new Error(`连接专用 Edge 页面失败：${e.message}`);
    }
  }

  async _installInjection() {
    if (!this.cdp || this.cdp.closed) throw new Error('页面连接已断开');
    const source = buildBootstrap(this.embedded, this.config);
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, 8000);
    this.injected = true;
  }

  async _navigateUnlocked(url) {
    if (!this.cdp || this.cdp.closed) throw new Error('页面连接已断开');
    if (!this.injected) await this._installInjection();
    this._navStartedAt = Date.now();
    this._noSnapshotUrl = '';
    this._noSnapshotSince = 0;
    this._pollErrors = 0;
    this._setPhase('loading', '正在打开课程页面…');
    let result;
    try {
      result = await this.cdp.send('Page.navigate', { url }, 25000);
    } catch (e) {
      throw new Error(`无法打开课程页面：${e.message}`);
    }
    if (result && result.errorText) this.log.warn(`页面导航提示：${result.errorText}`);
  }

  async _loop() {
    while (this.running) {
      await sleep(700);
      if (!this.running) break;
      try {
        await this.withLock(() => this._poll());
      } catch (e) {
        this.log.error(`状态轮询异常：${e.message}`);
      }
    }
  }

  async _poll() {
    if (!this.running || this.phase === 'closed') return;
    if (!this.cdp || this.cdp.closed) {
      await this._handleConnectionLost();
      return;
    }
    let probe;
    try {
      probe = await evaluate(this.cdp, PROBE_SCRIPT, { timeoutMs: 6000 });
    } catch (e) {
      await this._handlePollError(e);
      return;
    }
    this._pollErrors = 0;
    if (!probe || typeof probe !== 'object') {
      this._setPhase('loading', '正在读取课程页面…');
      return;
    }
    this._applyProbe(probe);
  }

  _isAllowed(url) {
    try {
      return this.config.allowedOrigins.includes(new URL(url).origin);
    } catch (e) { return false; }
  }

  _applyProbe(probe) {
    const url = typeof probe.href === 'string' ? probe.href : '';
    // 已完成的集数很多时，内嵌脚本会自行连续跳集；这同样算一次新导航，
    // 不能沿用进入第一集时的启动时间，否则中间短暂无快照的页面会被误报为脚本未运行。
    if (url && url !== this._lastProbeUrl) {
      this._lastProbeUrl = url;
      this._navStartedAt = Date.now();
      this._noSnapshotUrl = '';
      this._noSnapshotSince = 0;
    }
    if (!this._isAllowed(url)) {
      const age = Date.now() - (this._navStartedAt || 0);
      if (url === 'about:blank' || url === '' || (age < 1200 && probe.readyState === 'loading')) {
        this._setPhase('loading', '正在打开课程页面…');
      } else {
        this._setPhase('login', '请在 Edge 窗口中完成统一身份认证登录。登录成功并回到课程页面后会自动继续，无需再次操作本程序。');
      }
      return;
    }

    if (probe.guest) {
      this._setPhase('login', '检测到尚未登录，正在打开统一身份认证登录页…');
      this._scheduleNavigation(this._loginEntryUrl(), '检测到 LMS 访客提示页：转到统一身份认证登录入口');
      return;
    }
    if (probe.authPage || probe.hasPassword) {
      this._setPhase('login', '请在 Edge 窗口中完成统一身份认证（NetID 登录或扫码）。登录成功后会自动回到课程并开始播放。');
      return;
    }
    if (probe.bootError) {
      this._setPhase('error', `自动脚本载入失败：${probe.bootError}`);
      return;
    }
    if (!probe.snapshot || typeof probe.snapshot !== 'object') {
      if (this._returnToCourseAfterLogin(url)) return;
      if (this.phase === 'login' && this._resumeUrl() === url) {
        this._setPhase('loading', '正在载入课程页面…');
        return;
      }
      // 同一 URL 的手动刷新没有 URL 变化可捕捉，从首次观察到“无快照”重新计时。
      if (this._noSnapshotUrl !== url) {
        this._noSnapshotUrl = url;
        this._noSnapshotSince = Date.now();
      }
      const age = Date.now() - Math.max(this._navStartedAt || 0, this._noSnapshotSince || 0);
      if (age > 20000) this._setPhase('error', '自动脚本未在课程页面中运行。请点击“打开课程页面”重试，仍失败请查看日志。');
      else this._setPhase('loading', '课程页面已打开，正在等待自动脚本载入…');
      return;
    }

    this._noSnapshotUrl = '';
    this._noSnapshotSince = 0;
    const snap = probe.snapshot;
    this.lastSnapshot = snap;
    const index = Number.isInteger(snap.index) ? snap.index : -1;
    const valid = index >= 0 && index < this.episodes.length;
    const title = (typeof snap.title === 'string' && snap.title.trim()) || (typeof probe.title === 'string' ? probe.title : '');
    this.course = {
      id: Number.isInteger(snap.id) ? snap.id : null,
      index,
      title,
      progress: finiteOrNull(snap.progress),
      videoCount: Number(snap.videoCount) || 0,
      paused: snap.paused === null || snap.paused === undefined ? null : Boolean(snap.paused),
      userPaused: Boolean(snap.userPaused),
      halted: Boolean(snap.halted),
      done: Boolean(snap.done),
      currentTime: finiteOrNull(snap.currentTime),
      duration: finiteOrNull(snap.duration),
      lastLog: typeof snap.lastLog === 'string' ? snap.lastLog : '',
      lastLogAt: Number(snap.lastLogAt) || 0,
      lastPlayError: typeof snap.lastPlayError === 'string' ? snap.lastPlayError : ''
    };

    if (!valid) {
      if (this._returnToCourseAfterLogin(url)) return;
      this._setPhase('outside', '当前 Edge 页面不在已配置的课程范围内，自动操作未运行。点击“打开课程页面”回到课程。');
      return;
    }

    if (this._lastLoggedId !== snap.id) {
      this._lastLoggedId = snap.id;
      this.log.info(`当前：第 ${index + 1}/${this.episodes.length} 集（id=${snap.id}）${title ? ' · ' + title.slice(0, 100) : ''}`);
    }
    this._saveIfChanged(snap, index);

    if (snap.userPaused) {
      this._setPhase('paused', '已暂停，视频不会自动切换。点击“继续播放”接着看。');
    } else if (snap.done) {
      if (!this._loggedDone) {
        this._loggedDone = true;
        this.log.info(`全部 ${this.episodes.length} 集已播放完成`);
      }
      this._setPhase('complete', '已经是最后一集，全部任务完成。你可以从头再来，或直接退出程序。');
    } else if (snap.halted) {
      this._setPhase('halted', `脚本已暂停当前集：${snap.lastLog || '达到单集等待上限'}。确认后可以重新载入当前集继续。`);
    } else if (snap.lastPlayError) {
      this._setPhase('blocked', `自动播放被 Edge 拦截（${snap.lastPlayError}）。请点击一次 Edge 窗口中的视频播放按钮，或在 config.json 设置 "mute": true 后重启本程序。`);
    } else if (!snap.videoCount) {
      this._setPhase('waiting', snap.lastLog || '正在等待视频加载…');
    } else if (snap.paused) {
      this._setPhase('waiting', '视频尚未开始播放，脚本正在重试…');
    } else {
      this._setPhase('playing', title || `正在播放第 ${index + 1} 集`);
    }
  }

  _saveIfChanged(snap, index) {
    const progress = finiteOrNull(snap.progress);
    const progressKey = progress === null ? null : Math.round(progress * 10) / 10;
    const next = {
      version: 1,
      rangeKey: this.config.rangeKey,
      lastId: snap.id,
      lastIndex: index,
      total: this.episodes.length,
      title: (typeof snap.title === 'string' ? snap.title : '').slice(0, 300),
      progress: progressKey,
      completed: Boolean(snap.done),
      updatedAt: Date.now()
    };
    const prev = this.saved;
    const changed = !prev || prev.lastId !== next.lastId || prev.lastIndex !== next.lastIndex ||
      prev.progress !== next.progress || Boolean(prev.completed) !== next.completed || prev.title !== next.title;
    if (!changed) return;
    try {
      saveProgress(this.homeDir, next);
      this.saved = next;
    } catch (e) {
      this.log.warn(`写入进度失败：${e.message}`);
    }
  }

  async _handlePollError(error) {
    this._pollErrors++;
    const msg = String((error && error.message) || error);
    if (msg.startsWith('页面脚本异常') && this._pollErrors < 3) {
      this._setPhase('error', msg);
      return;
    }
    const transient = /Execution context was destroyed|Cannot find default execution context|Inspected target navigated or closed|Cannot find context/i.test(msg);
    if (transient && this.cdp && !this.cdp.closed && this._pollErrors <= 6) return;
    if (this._pollErrors >= 3 || !this.cdp || this.cdp.closed) {
      await this._handleConnectionLost();
    }
  }

  async _handleConnectionLost() {
    this._pollErrors = 0;
    this._closeCdp();
    if (!this.endpoint) {
      this._setPhase('closed', '课程窗口已关闭。点击“打开课程页面”会重新打开 Edge 并恢复上次进度。');
      return;
    }
    let alive = false;
    try { await fetchJson(`${this.endpoint}/json/version`, 1500); alive = true; } catch (e) {}
    if (!alive) {
      this._setPhase('closed', '课程窗口已关闭。点击“打开课程页面”会重新打开 Edge 并恢复上次进度。');
      return;
    }
    try {
      let pages = await fetchJson(`${this.endpoint}/json/list`, 2500);
      let page = Array.isArray(pages) ? pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl) : null;
      if (!page) page = await fetchJson(`${this.endpoint}/json/new?about:blank`, 6000, { method: 'PUT' });
      await this._attachPage(page);
      await this._navigateUnlocked(this._resumeUrl());
    } catch (e) {
      this._setPhase('closed', `课程窗口已断开，自动重开页面失败：${e.message}`);
    }
  }

  async _goToUrlUnlocked(url) {
    let alive = false;
    if (this.endpoint) {
      try { await fetchJson(`${this.endpoint}/json/version`, 1500); alive = true; } catch (e) {}
    }
    if (!alive) {
      this._closeCdp();
      this.targetId = null;
      this.endpoint = null;
      await this._connectUnlocked(url);
      return;
    }
    if (this.cdp && !this.cdp.closed && this.targetId) {
      try {
        await this._navigateUnlocked(url);
        return;
      } catch (e) {
        this.log.warn(`当前标签页无法继续使用：${e.message}`);
        this._closeCdp();
      }
    }
    try {
      let pages = await fetchJson(`${this.endpoint}/json/list`, 2500);
      let page = Array.isArray(pages) ? pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl) : null;
      if (!page) page = await fetchJson(`${this.endpoint}/json/new?about:blank`, 6000, { method: 'PUT' });
      await this._attachPage(page);
      await this._navigateUnlocked(url);
    } catch (e) {
      this.log.warn(`复用课程标签页失败，重新启动专用 Edge：${e.message}`);
      this._closeCdp();
      this.targetId = null;
      this.endpoint = null;
      await this._connectUnlocked(url);
    }
  }

  _ensureLoop() {
    if (!this._loopStarted && this.running) {
      this._loopStarted = true;
      this._loopPromise = this._loop();
    }
  }

  async login() {
    return this.withLock(async () => {
      if (!this.running) throw new Error('程序正在退出');
      if (!this.cdp || this.cdp.closed) {
        try {
          this._loggedDone = false;
          await this._connectUnlocked(this._resumeUrl());
          this._ensureLoop();
        } catch (e) {
          this._setPhase('error', `打开登录窗口失败：${e.message}`);
          throw e;
        }
        return;
      }
      try {
        await this.cdp.send('Page.bringToFront', {}, 3000);
        await evaluate(this.cdp, 'window.focus(); true', { timeoutMs: 2000 });
      } catch (e) {
        this.log.warn(`将登录窗口置前失败：${e.message}`);
      }
    });
  }

  async openCourse() {
    return this.withLock(async () => {
      if (!this.running) throw new Error('程序正在退出');
      try {
        this._loggedDone = false;
        await this._goToUrlUnlocked(this._resumeUrl() || this.episodes[0].url);
        this._ensureLoop();
      } catch (e) {
        this._setPhase('error', `打开课程页面失败：${e.message}`);
        throw e;
      }
    });
  }

  async restart() {
    return this.withLock(async () => {
      if (!this.running) throw new Error('程序正在退出');
      try {
        this._loggedDone = false;
        await this._goToUrlUnlocked(this.episodes[0].url);
        this._ensureLoop();
      } catch (e) {
        this._setPhase('error', `重新开始失败：${e.message}`);
        throw e;
      }
    });
  }

  async pause() {
    return this.withLock(async () => {
      if (!this.cdp || this.cdp.closed || !this.injected) throw new Error('课程页面尚未就绪，暂时不能暂停');
      const result = await evaluate(this.cdp, `(() => {
        const a = window.__SYSU_LMS_AUTO__;
        if (!a || typeof a.setPaused !== 'function') return { ok: false };
        a.setPaused(true);
        return { ok: true };
      })()`, { timeoutMs: 5000 });
      if (!result || !result.ok) throw new Error('课程页面脚本尚未就绪，暂时不能暂停');
      this.log.info('用户点击暂停');
      await this._poll();
    });
  }

  async resume() {
    return this.withLock(async () => {
      if (!this.cdp || this.cdp.closed || !this.injected) throw new Error('课程页面尚未就绪，暂时不能继续');
      const result = await evaluate(this.cdp, `(() => {
        const a = window.__SYSU_LMS_AUTO__;
        if (!a || typeof a.setPaused !== 'function') return { ok: false };
        a.setPaused(false);
        return { ok: true };
      })()`, { timeoutMs: 5000, userGesture: true });
      if (!result || !result.ok) throw new Error('课程页面脚本尚未就绪，暂时不能继续');
      this.log.info('用户点击继续播放');
      await this._poll();
    });
  }

  async _shutdownEdge() {
    const wsUrl = this.edgeInfo && this.edgeInfo.version && this.edgeInfo.version.webSocketDebuggerUrl;
    if (wsUrl) {
      let browser = null;
      try {
        browser = await CdpClient.connect(wsUrl, 3000);
        const closing = browser.send('Browser.close', {}, 1200).catch(() => {});
        await Promise.race([closing, sleep(1500)]);
        browser.close();
      } catch (e) {
        if (browser) { try { browser.close(); } catch (e2) {} }
      }
    }
    await sleep(350);
    try { killProfileEdgeProcesses(this.edgeDir, this.log); } catch (e) {}
    this.edgeInfo = null;
    this.endpoint = null;
  }

  requestExit() {
    setImmediate(() => {
      this.stop().catch(e => this.log.error(`退出时清理失败：${e.message}`));
    });
  }

  async stop() {
    if (this._stopping) return this._exitPromise;
    this._stopping = true;
    this.running = false;
    try { if (this._loopPromise) await Promise.race([this._loopPromise, sleep(2500)]); } catch (e) {}
    try { await this.opLock; } catch (e) {}
    this._closeCdp();
    if (this.server) {
      const server = this.server;
      this.server = null;
      try { await server.close(); } catch (e) {}
    }
    try { await this._shutdownEdge(); } catch (e) { this.log.warn(`关闭专用 Edge 失败：${e.message}`); }
    if (this.openDashboardWindow) {
      try {
        await sleep(900);
        killProfileEdgeProcesses(this.uiProfileDir, this.log);
      } catch (e) { this.log.warn(`关闭控制台窗口失败：${e.message}`); }
    }
    this._setPhase('stopped', '程序已退出，可以关闭此窗口。');
    this.log.info('程序退出');
    this._exitResolve();
    return this._exitPromise;
  }

  waitForExit() { return this._exitPromise; }
}

module.exports = { AutoApp, PHASE_LABELS, freshCourse };
