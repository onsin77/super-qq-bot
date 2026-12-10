// 可选 CDP（Chrome DevTools Protocol）传输层：
// 当 Chrome 扩展未连接、但用户启动了带 --remote-debugging-port 的 Chrome 时自动作为回退使用；
// 或在插件设置中把 transportMode 设为 "cdp" 时作为主通道。
// 与 Chrome 扩展共用同一份 DOM 驱动脚本（chrome-extension/gemini-driver.js），保证两套通道行为一致。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIVER_PATH = path.resolve(LIB_DIR, '..', 'chrome-extension', 'gemini-driver.js');

function readDriverSource() {
  return fs.readFileSync(DRIVER_PATH, 'utf8');
}

async function fetchJson(url, timeoutMs = 4000, method = 'GET') {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** 探测 CDP 端点是否可达（不产生噪音错误）。 */
export async function probeCdp(cdpUrl) {
  const base = String(cdpUrl || '').trim().replace(/\/+$/, '');
  if (!base) return { reachable: false, reason: '未配置 cdpUrl' };
  try {
    const ver = await fetchJson(`${base}/json/version`, 1800);
    const list = await fetchJson(`${base}/json/list`, 1800).catch(() => []);
    const pages = Array.isArray(list) ? list.filter((t) => t.type === 'page') : [];
    const geminiTabs = pages.filter((t) => String(t.url || '').includes('gemini.google.com'));
    return {
      reachable: true,
      browser: String(ver?.Browser || ''),
      pageCount: pages.length,
      geminiTabCount: geminiTabs.length
    };
  } catch (error) {
    return { reachable: false, reason: String(error?.message ?? error) };
  }
}

/** 最小化 CDP 会话封装（基于已安装的 ws 包，零外部依赖）。 */
class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('连接 CDP WebSocket 超时'));
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const item = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else item.resolve(msg.result);
        }
      });
      ws.on('close', () => {
        for (const [, item] of this.pending) {
          clearTimeout(item.timer);
          item.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 未连接'));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用 ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 60_000 } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true
    }, timeoutMs);
    if (r?.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description
        || r.exceptionDetails.text
        || '页面脚本执行异常';
      throw new Error(desc);
    }
    return r?.result?.value;
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}

async function openOrPickGeminiTarget(cdpBase, { geminiUrl, tabStrategy }) {
  const list = await fetchJson(`${cdpBase}/json/list`, 4000);
  const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  let target = null;

  if (tabStrategy === 'reuse_any') {
    target = pages.find((t) => String(t.url || '').startsWith('https://gemini.google.com'));
  } else {
    // dedicated：优先找之前打开过的 gemini.google.com/app 页面（不抢正在打开的特定对话页）
    target = pages.find((t) => /^https:\/\/gemini\.google\.com\/(u\/\d+\/)?app\/?(\?.*)?$/i.test(String(t.url || '')));
  }

  if (!target) {
    // 通过 CDP HTTP API 创建新标签页（Chrome 新版支持 PUT /json/new?url，旧版支持 GET）
    const enc = encodeURIComponent(geminiUrl);
    try {
      target = await fetchJson(`${cdpBase}/json/new?${enc}`, 5000, 'PUT');
    } catch {
      target = await fetchJson(`${cdpBase}/json/new?${enc}`, 5000, 'GET');
    }
  }
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('无法从 CDP 获取 Gemini 标签页调试地址');
  }
  return target;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 通过 CDP 在 Chrome Gemini 页面执行一次生图并返回图片字节（base64）。
 */
export async function generateViaCdp(cdpUrl, job, { onProgress = () => {} } = {}) {
  const cdpBase = String(cdpUrl || '').trim().replace(/\/+$/, '');
  if (!cdpBase) throw new Error('未配置 CDP 地址');
  const geminiUrl = String(job.geminiUrl || 'https://gemini.google.com/app').trim();
  const timeoutMs = Math.max(20_000, Number(job.timeoutMs) || 120_000);

  onProgress('opening_tab', '正在通过 CDP 连接 Chrome Gemini 标签页');
  const target = await openOrPickGeminiTarget(cdpBase, {
    geminiUrl,
    tabStrategy: job.tabStrategy || 'dedicated'
  });

  const session = new CdpSession(target.webSocketDebuggerUrl);
  await session.connect(10_000);
  try {
    await session.send('Page.enable');
    await session.send('Runtime.enable');

    const curUrl = await session.evaluate('location.href', { awaitPromise: false, timeoutMs: 8000 });
    const needNav = !String(curUrl || '').startsWith('https://gemini.google.com')
      || (job.newChat !== false && !/^https:\/\/gemini\.google\.com\/(u\/\d+\/)?app\/?(\?.*)?$/i.test(String(curUrl || '')));

    if (needNav) {
      onProgress('navigating', `正在打开 ${geminiUrl}`);
      await session.send('Page.navigate', { url: geminiUrl }, 15_000);
      // 等待页面基本加载完成
      const navDeadline = Date.now() + 20_000;
      while (Date.now() < navDeadline) {
        await sleep(500);
        try {
          const rs = await session.evaluate('document.readyState', { awaitPromise: false, timeoutMs: 5000 });
          if (rs === 'complete' || rs === 'interactive') break;
        } catch { /* 页面切换瞬态忽略 */ }
      }
      await sleep(1200);
    }

    // 注入共用 DOM 驱动脚本
    const driverSrc = readDriverSource();
    await session.evaluate(driverSrc, { awaitPromise: false, timeoutMs: 15_000 });

    onProgress('generating', '已注入提示词，正在等待 Gemini 生成图片');
    const payload = {
      prompt: String(job.prompt || ''),
      tryClickCreateImageTool: job.tryClickCreateImageTool !== false,
      timeoutMs,
      extractInPage: true,
      referenceImage: job.referenceImage || null
    };

    const result = await session.evaluate(
      `window.__QQAgentGeminiDriver.runGenerateJob(${JSON.stringify(payload)})`,
      { awaitPromise: true, timeoutMs: timeoutMs + 25_000 }
    );

    if (!result || typeof result !== 'object') {
      return { ok: false, code: 'DOM_ERROR', error: 'CDP 页面脚本未返回有效结果' };
    }

    // 若页面内因跨域未拿到图片 base64，尝试在页面上下文外或截图兜底
    if (result.ok && Array.isArray(result.images)) {
      for (const img of result.images) {
        if (!img.base64 && img.rect && img.rect.width > 50 && img.rect.height > 50) {
          try {
            const shot = await session.send('Page.captureScreenshot', {
              format: 'png',
              clip: {
                x: Math.max(0, img.rect.x),
                y: Math.max(0, img.rect.y),
                width: img.rect.width,
                height: img.rect.height,
                scale: 1
              }
            }, 15_000);
            if (shot?.data) {
              img.base64 = shot.data;
              img.mime = 'image/png';
              img.captureMethod = 'cdp-clip';
            }
          } catch { /* 留给上层报错或其它图 */ }
        }
      }
    }

    return { ...result, transport: 'cdp' };
  } finally {
    session.close();
  }
}
