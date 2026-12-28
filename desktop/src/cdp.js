'use strict';

/** 极简 CDP 客户端：只用 Node 22 自带的全局 WebSocket，不引入 puppeteer/playwright。 */

function errorText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value.exception && value.exception.description) return String(value.exception.description);
  if (value.message) return String(value.message);
  try { return JSON.stringify(value); } catch (e) { return String(value); }
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.closeReason = '';
    const fail = reason => {
      if (this.closed) return;
      this.closed = true;
      this.closeReason = reason;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`CDP 连接已关闭：${reason}`));
      }
      this.pending.clear();
    };
    ws.addEventListener('message', ev => {
      let msg;
      try {
        const raw = typeof ev.data === 'string'
          ? ev.data
          : (ev.data instanceof ArrayBuffer ? Buffer.from(ev.data).toString('utf8') : Buffer.from(ev.data).toString('utf8'));
        msg = JSON.parse(raw);
      } catch (e) { return; }
      if (msg && msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`CDP ${msg.error.code || ''}: ${msg.error.message || errorText(msg.error)}`));
        else p.resolve(msg.result || {});
      }
    });
    ws.addEventListener('close', () => fail('连接被浏览器关闭'));
    ws.addEventListener('error', () => fail('WebSocket 出错'));
  }

  static connect(wsUrl, timeoutMs = 12000) {
    if (typeof WebSocket !== 'function') return Promise.reject(new Error('此 Node 版本没有内置 WebSocket（需要 Node 22+）'));
    return new Promise((resolve, reject) => {
      let ws;
      let settled = false;
      const finish = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { ws && ws.close(); } catch (e) {}
          reject(err);
        } else resolve(new CdpClient(ws));
      };
      const timer = setTimeout(() => finish(new Error('连接 CDP 超时')), timeoutMs);
      try { ws = new WebSocket(wsUrl); } catch (e) { finish(new Error(`无法连接 CDP：${e.message}`)); return; }
      ws.addEventListener('open', () => finish(null), { once: true });
      ws.addEventListener('error', () => finish(new Error('无法连接 CDP（WebSocket 握手失败）')), { once: true });
    });
  }

  send(method, params = {}, timeoutMs = 10000) {
    if (this.closed) return Promise.reject(new Error(`CDP 连接已关闭：${this.closeReason}`));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closeReason = '主动关闭';
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP 连接已关闭：主动关闭'));
    }
    this.pending.clear();
    try { this.ws.close(); } catch (e) {}
  }
}

async function evaluate(client, expression, options = {}) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: Boolean(options.awaitPromise),
    userGesture: Boolean(options.userGesture)
  }, options.timeoutMs || 10000);
  if (result.exceptionDetails) throw new Error(`页面脚本异常：${errorText(result.exceptionDetails)}`);
  return result.result ? result.result.value : undefined;
}

async function fetchJson(url, timeoutMs = 2000, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  let text = '';
  try { text = await response.text(); } catch (e) {}
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status} ${url}`);
    err.status = response.status;
    err.body = text;
    throw err;
  }
  try { return JSON.parse(text); } catch (e) { throw new Error(`无效 JSON 响应（${url}）`); }
}

module.exports = { CdpClient, evaluate, fetchJson, errorText };
