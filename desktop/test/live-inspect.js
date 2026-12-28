'use strict';
// 调试辅助：只读查看实机专用 Edge 当前页面，不会发送点击或导航。
const { CdpClient, fetchJson, evaluate } = require('../src/cdp');
(async () => {
  const port = Number(process.argv[2]);
  const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 3000);
  for (const p of list.filter(x => x.type === 'page')) console.log('TARGET', p.title, p.url);
  const page = list.find(x => x.type === 'page' && /^https:\/\/lms\.sysu\.edu\.cn\//.test(x.url));
  if (!page) return;
  const client = await CdpClient.connect(page.webSocketDebuggerUrl, 5000);
  const info = await evaluate(client, `(() => ({
    href: location.href, title: document.title, ready: document.readyState,
    passwordInputs: document.querySelectorAll('input[type=password]').length,
    hasAuto: !!window.__SYSU_LMS_AUTO__, bootError: window.__SYSU_LMS_AUTO_BOOT_ERROR__ || null,
    snapshot: window.__SYSU_LMS_AUTO__ && window.__SYSU_LMS_AUTO__.snapshot ? window.__SYSU_LMS_AUTO__.snapshot() : null,
    bodyText: (document.body ? document.body.innerText : '').slice(0, 1500),
    frames: [...document.querySelectorAll('iframe')].map(f => f.src).slice(0, 10),
    buttons: [...document.querySelectorAll('button, input[type=submit], .btn, a.btn, input[type=button]')].slice(0, 30).map(b => ({ tag: b.tagName, type: b.type || '', id: b.id || '', name: b.name || '', text: (b.innerText || b.value || '').trim().slice(0, 100), href: b.getAttribute('href') || '', visible: !!(b.offsetWidth || b.offsetHeight || b.getClientRects().length) })),
    forms: [...document.querySelectorAll('form')].slice(0, 10).map(f => ({ id: f.id, action: f.getAttribute('action'), method: f.method, html: f.outerHTML.slice(0, 1200) })),
    htmlAround: (() => { const h = document.documentElement.outerHTML; const i = h.indexOf('并不对学生开放'); return i < 0 ? '' : h.slice(Math.max(0, i - 800), i + 1200); })()
  }))()`, { timeoutMs: 5000 });
  console.log(JSON.stringify(info, null, 2));
  client.close();
})().catch(e => { console.error(e.stack || e); process.exit(1); });
