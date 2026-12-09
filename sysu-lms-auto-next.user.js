// ==UserScript==
// @name         SYSU LMS 自动连播（fsresource）
// @namespace    local.sysu.lms
// @version      7.0
// @description  中山大学 LMS 的 fsresource 视频自动连播：播完重播一遍补足观看时长，进度到 100% 自动切下一集
// @match        https://lms.sysu.edu.cn/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ==================== 配置区（只改这里） ==================== */

  const MUTE = false;           // 自动播放被浏览器拦截时改成 true

  const START_ID = 2144919;     // 第一集的 id
  const END_ID   = 2144985;     // 最后一集的 id
  const SKIP_IDS = [2144930, 2144944, 2144966];   // 非视频页，直接跳过

  const BASE = 'https://lms.sysu.edu.cn/mod/fsresource/view.php?id=';
  const TAIL = '&forceview=1';

  const JUMP_DELAY    = 3000;   // 进度满 100% 后等 3 秒再跳
  const MAX_MIN       = 30;     // 单集超 30 分钟仍未满 100% 则暂停
  const NO_VIDEO_WAIT = 15000;  // 无视频页面等 15 秒后跳过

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

  const log = m => { line.textContent = m; console.log('[SYSU]', m); };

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

  /* ---------- 跳转下一集 ---------- */
  let jumped = false, halted = false;

  function goNext(force) {
    if (halted && !force) return;
    if (jumped && !force) return;

    const id = currentId();
    const i = EPISODES.findIndex(e => e.id === id);
    if (i === -1) { log('id=' + id + ' 不在区间内'); return; }
    if (i + 1 >= EPISODES.length) { log('已是最后一集，全部完成'); return; }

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
    if (halted) return;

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

    if (v.paused && !v.ended) v.play().catch(() => {});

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
      if (typeof u === 'string') location.href = u;
    });
    document.body.appendChild(box);
  }

  setInterval(tick, 1000);
})();
