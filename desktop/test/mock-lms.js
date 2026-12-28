'use strict';

/**
 * 本地模拟 LMS + 跨端口登录页，仅用于自动化验收。
 * - 课程页（course origin，允许注入）与登录页（login origin，禁止注入）是不同来源；
 * - 未登录访问课程 → 302 到登录页 → 手动填写密码并提交 → 写 Cookie 后回到课程；
 * - 课程页里的 <video> 用可控的 HTMLMediaElement 实例模拟真实媒体播放进度。
 */
const http = require('node:http');

function html(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function coursePage(id, { withVideo, videoRate }) {
  const video = withVideo ? `
    <p class="hint">模拟视频 · 用于本地验收</p>
    <video id="mock-video" width="640" height="360" controls muted playsinline></video>
    <div id="progress">播放进度 0%</div>
    <script>
      (() => {
        const v = document.getElementById('mock-video');
        const bar = document.getElementById('progress');
        const state = { t: 0, started: false, finished: false };
        Object.defineProperties(v, {
          paused: { configurable: true, get: () => !state.started || state.finished },
          ended: { configurable: true, get: () => state.finished },
          duration: { configurable: true, get: () => 100 },
          currentTime: { configurable: true, get: () => state.t }
        });
        v.play = () => { if (!state.finished) state.started = true; return Promise.resolve(); };
        v.pause = () => { state.started = false; };
        let last = performance.now();
        setInterval(() => {
          const now = performance.now();
          if (!state.started || state.finished) { last = now; return; }
          const dt = Math.min(0.2, (now - last) / 1000);
          last = now;
          state.t = Math.min(100, state.t + dt * ${Number(videoRate)});
          bar.textContent = '播放进度 ' + state.t.toFixed(1) + '%';
          if (state.t >= 100) state.finished = true;
        }, 40);
      })();
    </script>` : '<div id="progress">播放进度 0%</div>';

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>模拟课程 · 第 ${id} 页</title>
<style>body{font-family:Segoe UI,Microsoft YaHei,sans-serif;background:#f5f7fb;color:#1e293b;padding:40px}main{max-width:860px;margin:auto;background:white;border-radius:18px;padding:32px;box-shadow:0 10px 40px #0001}#mock-video{display:block;background:#111;border-radius:12px;margin:20px 0 12px}.hint{color:#64748b}#progress{font-weight:700;font-size:20px;color:#0f766e}</style></head>
<body><main><h1>模拟课程 · 第 ${id} 页</h1><p>这是供 SYSU LMS Auto 本地端到端测试使用的假课程。${withVideo ? '' : '本页故意不放置视频，用于验证自动跳过。'}</p>${video}</main></body></html>`;
}

function loginPage(returnUrl) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>统一身份认证 · 模拟登录</title>
<style>body{font-family:Segoe UI,Microsoft YaHei,sans-serif;background:#eaf1f7;display:grid;place-items:center;min-height:100vh;margin:0}form{background:white;padding:36px;border-radius:18px;width:340px;box-shadow:0 16px 60px #00132822}h1{font-size:21px;margin:0 0 8px}p{color:#5b6c7e;font-size:13px}label{display:block;font-size:13px;color:#334155;margin:18px 0 6px}input{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:9px;font:inherit}button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:9px;background:#176b55;color:white;font:inherit;font-weight:700;cursor:pointer}.tip{font-size:12px;line-height:1.5;color:#6b7280;margin-top:14px}</style></head>
<body><form id="loginForm" method="post" action="/do-login?return=${encodeURIComponent(returnUrl)}">
<h1>统一身份认证</h1><p>模拟登录页（不连接任何真实账号系统）</p>
<label for="password">密码</label><input id="password" name="password" type="password" autocomplete="current-password" autofocus>
<button id="loginSubmit" type="submit">登录</button>
<div class="tip">此页仅用于本地自动化验收：提交后会设置本地 mock Cookie 并返回课程页。</div>
</form></body></html>`;
}

/**
 * 复刻真实 LMS 的未登录访客页：HTTP 200、不是登录页、页内有隐藏登录表单，
 * 主内容是“此课程目前并不对学生开放”，另有可见的“登录”链接。
 */
function guestNoticePage(id) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>注意</title>
<style>body{font-family:Segoe UI,Microsoft YaHei,sans-serif;background:#f5f7fb;color:#1e293b;padding:40px}#block-login{display:none}main{max-width:860px;margin:auto;background:white;border-radius:18px;padding:32px;box-shadow:0 10px 40px #0001}#notice{font-size:20px;font-weight:700}.logininfo{margin-top:24px;color:#475569}#loginLink{color:#176b55;font-weight:700}</style></head>
<body id="page-mod-fsresource-view" class="format-site path-mod path-mod-fsresource lang-zh_cn">
<div id="block-login"><form method="post" action="/login/index.php"><input type="text" name="username"><input id="guestPassword" type="password" name="password"><button type="submit">登录</button></form></div>
<main><h1>注意</h1><div id="notice" class="box py-3 generalbox">此课程目前并不对学生开放</div>
<form method="get" action="/"><button type="submit" class="btn btn-primary">继续</button></form>
<p>这是模仿真实 LMS 的访客提示页${id === undefined || id === null ? '' : `（请求的课程 id=${id}）`}：没有视频，也不应该被自动跳过。</p></main>
<div class="logininfo">您正在用访客帐号访问 (<a id="loginLink" href="/login/index.php">登录</a>)</div>
</body></html>`;
}

function homePage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>中山大学在线教学平台: 首页</title>
<style>body{font-family:Segoe UI,Microsoft YaHei,sans-serif;background:#f5f7fb;color:#1e293b;padding:40px}main{max-width:860px;margin:auto;background:white;border-radius:18px;padding:32px;box-shadow:0 10px 40px #0001}</style></head>
<body class="loggedin"><main><h1>登录成功 · 课程平台首页</h1><p>模拟统一认证后只回到 LMS 首页的常见情况；应用应自动返回原课程。</p></main>
<div class="logininfo">您正在以 测试用户 身份登录</div></body></html>`;
}

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}

async function startMockLms(options = {}) {
  const videoRate = options.videoRate || 135;
  const noVideoIds = new Set(options.noVideoIds || [105]);
  const guestNotice = Boolean(options.guestNotice);
  const homeAfterLogin = Boolean(options.homeAfterLogin);
  const visitedIds = [];
  const loginVisits = [];
  const guestVisits = [];
  const homeVisits = [];
  const submitted = [];
  let courseOrigin = '';
  let loginOrigin = '';
  let lastGuestReturnUrl = '';

  const course = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', courseOrigin);
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const cookie = String(req.headers.cookie || '');
      const ok = /(?:^|;\s*)mock_session=ok(?:;|$)/.test(cookie);
      if (url.pathname === '/login/index.php') {
        const returnUrl = homeAfterLogin ? courseOrigin + '/' : (lastGuestReturnUrl || courseOrigin + '/');
        res.writeHead(302, { Location: `${loginOrigin}/login?return=${encodeURIComponent(returnUrl)}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (url.pathname === '/') {
        if (ok) {
          homeVisits.push({ at: Date.now() });
          html(res, 200, homePage());
        } else if (guestNotice) {
          html(res, 200, guestNoticePage(null));
        } else {
          res.writeHead(302, { Location: `${loginOrigin}/login?return=${encodeURIComponent(courseOrigin + '/')}`, 'Cache-Control': 'no-store' });
          res.end();
        }
        return;
      }
      if (url.pathname !== '/mod/fsresource/view.php') { html(res, 404, '<h1>404</h1>'); return; }
      if (!ok) {
        const returnUrl = courseOrigin + url.pathname + url.search;
        if (guestNotice) {
          guestVisits.push({ id: Number(url.searchParams.get('id')), at: Date.now() });
          lastGuestReturnUrl = returnUrl;
          html(res, 200, guestNoticePage(Number(url.searchParams.get('id'))));
          return;
        }
        res.writeHead(302, { Location: `${loginOrigin}/login?return=${encodeURIComponent(returnUrl)}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const id = Number(url.searchParams.get('id'));
      visitedIds.push({ id, at: Date.now() });
      html(res, 200, coursePage(id, { withVideo: !noVideoIds.has(id), videoRate }));
    } catch (e) { html(res, 500, 'mock error: ' + e.message); }
  });

  const login = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', loginOrigin);
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (req.method === 'GET' && url.pathname === '/login') {
        const returnUrl = url.searchParams.get('return') || '';
        if (!returnUrl.startsWith(courseOrigin + '/')) { html(res, 400, 'bad return'); return; }
        loginVisits.push({ at: Date.now(), returnUrl });
        html(res, 200, loginPage(returnUrl));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/do-login') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const returnUrl = url.searchParams.get('return') || '';
          if (!returnUrl.startsWith(courseOrigin + '/')) { html(res, 400, 'bad return'); return; }
          submitted.push({ at: Date.now(), passwordLength: body.length });
          res.writeHead(302, {
            Location: returnUrl,
            'Set-Cookie': 'mock_session=ok; Path=/; Max-Age=3600; HttpOnly',
            'Cache-Control': 'no-store'
          });
          res.end();
        });
        return;
      }
      html(res, 404, 'not found');
    } catch (e) { html(res, 500, 'mock error: ' + e.message); }
  });

  const loginPort = await listen(login);
  loginOrigin = `http://127.0.0.1:${loginPort}`;
  const coursePort = await listen(course);
  courseOrigin = `http://127.0.0.1:${coursePort}`;

  return {
    courseOrigin, loginOrigin, visitedIds, loginVisits, guestVisits, homeVisits, submitted,
    configOverrides: {
      base: `${courseOrigin}/mod/fsresource/view.php?id=`,
      tail: '&forceview=1',
      allowedOrigins: [courseOrigin]
    },
    close: async () => {
      for (const server of [course, login]) {
        await new Promise(resolve => {
          try { server.close(resolve); } catch (e) { resolve(); }
          try { server.closeAllConnections && server.closeAllConnections(); } catch (e) {}
        });
      }
    }
  };
}

module.exports = { startMockLms };
