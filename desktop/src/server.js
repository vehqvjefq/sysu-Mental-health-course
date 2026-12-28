'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

function send(res, status, contentType, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra
  });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(data));
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch (e) { return false; }
}

async function startDashboard(app) {
  const token = crypto.randomBytes(18).toString('hex');
  const html = app.embedded.dashboardHtml;
  const actions = {
    login: () => app.login(),
    pause: () => app.pause(),
    resume: () => app.resume(),
    restart: () => app.restart(),
    'open-course': () => app.openCourse()
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        send(res, 200, 'text/html; charset=utf-8', html, {
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          'X-Frame-Options': 'DENY'
        });
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        send(res, 404, 'text/plain; charset=utf-8', 'Not Found');
        return;
      }
      if (!sameToken(req.headers['x-auto-token'], token)) {
        sendJson(res, 403, { ok: false, error: '无效的本地控制令牌' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        sendJson(res, 200, app.getState());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, pid: process.pid });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/exit') {
        req.resume();
        sendJson(res, 200, { ok: true });
        setImmediate(() => app.requestExit());
        return;
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/action/')) {
        req.resume();
        const id = decodeURIComponent(url.pathname.slice('/api/action/'.length));
        const fn = actions[id];
        if (!fn) {
          sendJson(res, 404, { ok: false, error: '未知操作' });
          return;
        }
        await fn();
        sendJson(res, 200, { ok: true, state: app.getState() });
        return;
      }
      sendJson(res, 404, { ok: false, error: '未知接口' });
    } catch (e) {
      try {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e), state: app.getState ? app.getState() : null });
      } catch (e2) {}
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/#token=${token}`;
  return {
    port, url, token,
    close: () => new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try { server.close(finish); } catch (e) { finish(); }
      try { server.closeIdleConnections && server.closeIdleConnections(); } catch (e) {}
      const timer = setTimeout(() => {
        try { server.closeAllConnections && server.closeAllConnections(); } catch (e) {}
        finish();
      }, 700);
      if (timer.unref) timer.unref();
      server.once('close', () => { clearTimeout(timer); finish(); });
    })
  };
}

module.exports = { startDashboard };
