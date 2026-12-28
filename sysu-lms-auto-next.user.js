// ==UserScript==
// @name         SYSU LMS 自动连播（fsresource）
// @namespace    local.sysu.lms
// @version      7.1.1
// @description  中山大学 LMS 的 fsresource 视频自动连播：播完重播一遍补足观看时长，进度到 100% 自动切下一集；访客/未登录提示页不会自动跳过
// @match        https://lms.sysu.edu.cn/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ==================== 配置区（只改这里） ==================== */

  const DEFAULTS = {
    mute: false,            // 自动播放被浏览器拦截时改成 true
    startId: 2144919,       // 第一集的 id
    endId: 2144985,         // 最后一集的 id
    skipIds: [2144930, 2144944, 2144966],   // 非视频页，直接跳过
    base: 'https://lms.sysu.edu.cn/mod/fsresource/view.php?id=',
    tail: '&forceview=1',
    jumpDelay: 3000,        // 进度满 100% 后等 3 秒再跳
    maxMin: 30,             // 单集超 30 分钟仍未满 100% 则暂停
    noVideoWait: 15000      // 无视频页面等 15 秒后跳过
  };

  // 桌面版外壳会注入同名覆盖配置；用 Tampermonkey 直接运行时为空，沿用 DEFAULTS。
  const EXT = (window.__SYSU_LMS_AUTO_CONFIG__ && typeof window.__SYSU_LMS_AUTO_CONFIG__ === 'object')
    ? window.__SYSU_LMS_AUTO_CONFIG__ : {};
  const opt = (key, fallback) => (EXT[key] !== undefined ? EXT[key] : fallback);
  const MUTE = Boolean(opt('mute', DEFAULTS.mute));
  const START_ID = Number(opt('startId', DEFAULTS.startId));
  const END_ID = Number(opt('endId', DEFAULTS.endId));
  const SKIP_IDS = Array.isArray(opt('skipIds', DEFAULTS.skipIds))
    ? opt('skipIds', DEFAULTS.skipIds).map(Number) : DEFAULTS.skipIds;
  const BASE = String(opt('base', DEFAULTS.base));
  const TAIL = String(opt('tail', DEFAULTS.tail));
  const JUMP_DELAY = Number(opt('jumpDelay', DEFAULTS.jumpDelay));
  const MAX_MIN = Number(opt('maxMin', DEFAULTS.maxMin));
  const NO_VIDEO_WAIT = Number(opt('noVideoWait', DEFAULTS.noVideoWait));

  /* ========================================================== */

  /* ---------- 生成集数序列（按 id 递增） ---------- */
  const EPISODES = [];
  for (let id = START_ID; id <= END_ID; id++) {
    if (!SKIP_IDS.includes(id)) EPISODES.push({ id, url: BASE + id + TAIL });
  }

  const isTop = window.top === window;

  const currentId = () => {
    const m = location.href.match(/[?？&]id=(\d+)/);   // 容错全角问号
    return m ? Number(m[1]) : NaN;
  };

  /* ---------- 右下角面板 ---------- */
  const box = document.createElement('div');
  box.style.cssText =
    'position:fixed;right:14px;bottom:14px;z-index:2147483647;' +
    'background:rgba(0,0,0,.78);color:#fff;font:12px/1.6 system-ui;' +
    'padding:8px 10px;border-radius:8px;max-width:360px;';
  const line = document.createElement('div');
  const btn = document.createElement('button');
  btn.textContent = '强制下一集';
  btn.style.cssText = 'margin-top:6px;font-size:12px;padding:2px 8px;cursor:pointer;';
  btn.onclick = () => goNext(true);
  box.append(line, btn);

  const runtime = { logSeq: 0, lastLog: '', lastLogAt: 0, lastPlayError: '', bootedAt: Date.now() };
  const log = m => {
    runtime.logSeq++;
    runtime.lastLog = m;
    runtime.lastLogAt = Date.now();
    line.textContent = m;
    console.log('[SYSU]', m);
  };

  /* ---------- 读取页面上的播放进度 ---------- */
  function readProgress() {
    const t = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ');
    let m = t.match(/播放进度[^0-9]{0,20}(\d+(?:\.\d+)?)\s*%/);
    if (!m) m = t.match(/(\d+(?:\.\d+)?)\s*%\s*我的观看时长/);
    if (!m) m = t.match(/观看进度[^0-9]{0,20}(\d+(?:\.\d+)?)\s*%/);
    return m ? parseFloat(m[1]) : NaN;
  }

  /* ---------- 递归查找 video（含同源 iframe） ---------- */
  function allVideos(root) {
    const out = [];
    try { out.push(...root.querySelectorAll('video')); } catch (e) {}
    try {
      root.querySelectorAll('iframe').forEach(f => {
        try { if (f.contentDocument) out.push(...allVideos(f.contentDocument)); } catch (e) {}
      });
    } catch (e) {}
    return out;
  }

  /* ---------- 未登录提示页保护 ----------
   * 真实 LMS 在未登录时不会跳转到登录页，而是返回一个含隐藏登录表单的访客页，
   * 主内容为“此课程目前并不对学生开放”。这种页面没有 video，若不拦截，
   * 原有的无视频自动跳过逻辑会把整段课程逐集掠过去，用户也来不及点“登录”。
   */
  function loginRequired() {
    try {
      if (!document.body) return false;
      if (document.body.classList && document.body.classList.contains('notloggedin')) return true;
      const info = document.querySelector('.logininfo');
      if (info && /访客帐号|尚未登录/.test(info.textContent || '')) return true;
      const notice = document.querySelector('#notice');
      if (notice && /并不对学生开放/.test(notice.textContent || '')) return true;
    } catch (e) {}
    return false;
  }

  /* ---------- 跳转下一集 ---------- */
  let jumped = false, halted = false, done = false, userPaused = false;

  function goNext(force) {
    if (halted && !force) return;
    if (jumped && !force) return;

    const id = currentId();
    const i = EPISODES.findIndex(e => e.id === id);
    if (i === -1) { log('id=' + id + ' 不在区间内'); return; }
    if (i + 1 >= EPISODES.length) {
      if (!done) log('已是最后一集，全部完成');
      done = true;
      halted = true;
      try {
        const v = allVideos(document)[0];
        if (v) { v.loop = false; v.pause(); }
      } catch (e) {}
      return;
    }

    jumped = true;
    const url = EPISODES[i + 1].url;
    log('第 ' + (i + 1) + '/' + EPISODES.length + ' 集达标 → 跳转');

    setTimeout(() => {
      if (isTop) location.href = url;
      else parent.postMessage({ __sysu_next: url }, '*');
    }, JUMP_DELAY);
  }

  /* ---------- 主循环 ---------- */
  const pageStart = Date.now();
  let noVideoSince = 0;

  function tick() {
    if (userPaused) return;
    if (halted) return;
    if (loginRequired()) {
      const m = '尚未登录：请先完成登录，脚本不会跳过此页';
      if (runtime.lastLog !== m) log(m);
      return;
    }

    const id = currentId();
    const idx = EPISODES.findIndex(e => e.id === id);
    const head = idx >= 0 ? '第 ' + (idx + 1) + '/' + EPISODES.length + ' 集' : 'id=' + id;

    /* 进度检查放最前：读不到 video 也能正常跳转 */
    const p = readProgress();
    if (isFinite(p) && p >= 100) { goNext(); return; }

    const vs = allVideos(document);
    if (!vs.length) {
      if (!noVideoSince) noVideoSince = Date.now();
      const w = Date.now() - noVideoSince;
      log(head + ' · 无视频 ' + Math.round(w / 1000) + 's');
      if (!document.querySelectorAll('iframe').length && w > NO_VIDEO_WAIT) {
        log('本页无视频，跳过');
        goNext(true);
      }
      return;
    }
    noVideoSince = 0;

    const v = vs[0];
    if (v.muted !== MUTE) v.muted = MUTE;

    /* 能读到进度才用 loop 补第二遍；读不到就靠 ended 跳转 */
    const hasP = isFinite(p);
    if (hasP && !v.loop) v.loop = true;
    if (!hasP && v.loop) v.loop = false;

    if (v.paused && !v.ended) {
      const played = v.play();
      if (played && typeof played.catch === 'function') {
        played.catch(err => { runtime.lastPlayError = String((err && err.message) || err); });
      }
    } else if (!v.paused) {
      runtime.lastPlayError = '';
    }

    if (!v.dataset.sysuEnd) {
      v.dataset.sysuEnd = '1';
      v.addEventListener('ended', () => {
        if (!isFinite(readProgress())) { log(head + ' · 播完，跳转'); goNext(); }
      });
    }

    /* 超时保护 */
    if (Date.now() - pageStart > MAX_MIN * 60000) {
      halted = true;
      v.loop = false;
      v.pause();
      log(head + ' · 超 ' + MAX_MIN + ' 分钟未满，已暂停，请手动处理');
      return;
    }

    log(head + ' · ' + (hasP ? p + '%' : '无进度元素') +
        ' · ' + Math.round(v.currentTime) + '/' + Math.round(v.duration) + 's');
  }

  /* ---------- 顶层接收 iframe 的跳转请求 ---------- */
  if (isTop) {
    window.addEventListener('message', e => {
      const u = e.data && e.data.__sysu_next;
      // 只接受脚本自己生成的下一集地址，避免页面里的其他 iframe 把页面带到任意地址。
      if (typeof u === 'string' && EPISODES.some(item => item.url === u)) location.href = u;
    });
    document.body.appendChild(box);
  }

  /* ---------- 可选的桌面版状态接口（Tampermonkey 直接使用时无副作用） ---------- */
  function snapshot() {
    const id = currentId();
    const idx = EPISODES.findIndex(e => e.id === id);
    const p = readProgress();
    let v = null;
    try { v = allVideos(document)[0] || null; } catch (e) {}
    const num = (value, digits) => (value !== null && value !== undefined && isFinite(value))
      ? (digits ? Math.round(value * Math.pow(10, digits)) / Math.pow(10, digits) : value) : null;
    return {
      href: location.href,
      title: document.title,
      id: isFinite(id) ? id : null,
      index: idx,
      total: EPISODES.length,
      progress: num(p, 2),
      currentTime: v ? num(v.currentTime, 2) : null,
      duration: v ? num(v.duration, 2) : null,
      paused: v ? Boolean(v.paused) : null,
      ended: v ? Boolean(v.ended) : null,
      muted: v ? Boolean(v.muted) : null,
      loop: v ? Boolean(v.loop) : null,
      videoCount: v ? 1 : 0,
      halted,
      jumped,
      done,
      userPaused,
      isTop,
      hasPasswordField: Boolean(document.querySelector('input[type="password"]')),
      lastLog: runtime.lastLog,
      lastLogAt: runtime.lastLogAt,
      logSeq: runtime.logSeq,
      lastPlayError: runtime.lastPlayError,
      bootedAt: runtime.bootedAt,
      now: Date.now()
    };
  }

  window.__SYSU_LMS_AUTO__ = {
    version: '7.1.0',
    snapshot,
    forceNext: () => goNext(true),
    setPaused: value => {
      userPaused = Boolean(value);
      let v = null;
      try { v = allVideos(document)[0] || null; } catch (e) {}
      if (userPaused) {
        if (v && !v.paused) { try { v.pause(); } catch (e) {} }
        log('已暂停（手动）');
      } else {
        runtime.lastPlayError = '';
        tick();
      }
      return userPaused;
    }
  };

  setInterval(tick, 1000);
})();
