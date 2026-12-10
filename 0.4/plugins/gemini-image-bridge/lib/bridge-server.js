// 本地 Gemini Chrome 桥接服务（127.0.0.1 HTTP + WebSocket）
//
// 职责：
//   1. 在 127.0.0.1:<port> 暴露 /ws/extension 供配套 Chrome MV3 扩展长连接；
//   2. 维护 20s 心跳，确保 Chrome MV3 Service Worker 常驻不断连；
//   3. 串行 FIFO 任务队列，避免多位群友同时让画画时在 Gemini 页面打架；
//   4. 统一调度 transportMode（auto / extension / cdp）：优先走已连接的 Chrome 扩展，
//      未连接时可选自动回退 CDP 调试端口；
//   5. 提供 127.0.0.1 本地 HTTP 状态与测试接口（GET /status, GET /health, POST /api/generate）。

import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { generateViaCdp, probeCdp } from './cdp-client.js';

export const BRIDGE_VERSION = '1.0.0';
const HEARTBEAT_MS = 20_000;
const MAX_QUEUE_LENGTH = 5;
const MAX_HISTORY = 20;

export function createGeminiBridge({
  port = 3219,
  getSettings = () => ({}),
  log = () => {},
  warn = () => {},
  onStateChange = () => {}
} = {}) {
  const state = {
    port: Number(port) || 3219,
    started: false,
    starting: null,
    httpServer: null,
    wss: null,
    extSocket: null,
    extMeta: null,
    extConnectedAt: 0,
    lastPongAt: 0,
    heartbeatTimer: null,
    // 当前正在跑与排队的生图任务
    activeJob: null,
    queue: [],
    pendingExtJobs: new Map(), // jobId -> { resolve, reject, timer, onProgress }
    pendingChecks: new Map(),  // requestId -> { resolve, timer }
    stats: {
      totalJobs: 0,
      succeeded: 0,
      failed: 0,
      lastJobAt: 0,
      lastError: '',
      lastTransport: ''
    },
    history: []
  };

  function notifyState() {
    try { onStateChange(getStatus()); } catch { /* ignore */ }
  }

  function recordHistory(entry) {
    state.history.push(entry);
    if (state.history.length > MAX_HISTORY) {
      state.history.splice(0, state.history.length - MAX_HISTORY);
    }
  }

  function isExtensionConnected() {
    return Boolean(state.extSocket && state.extSocket.readyState === WebSocket.OPEN);
  }

  function sendExt(payload) {
    if (!isExtensionConnected()) return false;
    try {
      state.extSocket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function failAllPendingExt(reason) {
    for (const [jobId, item] of state.pendingExtJobs) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
      state.pendingExtJobs.delete(jobId);
    }
    for (const [reqId, item] of state.pendingChecks) {
      clearTimeout(item.timer);
      item.resolve(null);
      state.pendingChecks.delete(reqId);
    }
  }

  function handleExtensionMessage(raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') {
      state.extMeta = {
        client: String(msg.client || 'chrome-extension'),
        version: String(msg.version || 'unknown'),
        browser: String(msg.browser || 'Chrome'),
        geminiTabs: Array.isArray(msg.geminiTabs) ? msg.geminiTabs : []
      };
      state.lastPongAt = Date.now();
      log(`Chrome 扩展已握手（v${state.extMeta.version}，当前 Gemini 标签页 ${state.extMeta.geminiTabs.length} 个）`);
      sendExt({ type: 'welcome', serverVersion: BRIDGE_VERSION, heartbeatMs: HEARTBEAT_MS });
      notifyState();
      return;
    }

    if (msg.type === 'pong') {
      state.lastPongAt = Date.now();
      if (Array.isArray(msg.geminiTabs)) {
        state.extMeta = state.extMeta || { client: 'chrome-extension', version: '?', browser: 'Chrome', geminiTabs: [] };
        state.extMeta.geminiTabs = msg.geminiTabs;
      }
      return;
    }

    if (msg.type === 'ping') {
      state.lastPongAt = Date.now();
      if (Array.isArray(msg.geminiTabs)) {
        state.extMeta = state.extMeta || { client: 'chrome-extension', version: '?', browser: 'Chrome', geminiTabs: [] };
        state.extMeta.geminiTabs = msg.geminiTabs;
      }
      sendExt({ type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'tabs_info' && msg.requestId && state.pendingChecks.has(msg.requestId)) {
      const item = state.pendingChecks.get(msg.requestId);
      state.pendingChecks.delete(msg.requestId);
      clearTimeout(item.timer);
      if (Array.isArray(msg.geminiTabs)) {
        state.extMeta = state.extMeta || { client: 'chrome-extension', version: '?', browser: 'Chrome', geminiTabs: [] };
        state.extMeta.geminiTabs = msg.geminiTabs;
      }
      item.resolve(msg);
      return;
    }

    if (msg.type === 'job_progress' && msg.jobId && state.pendingExtJobs.has(msg.jobId)) {
      const item = state.pendingExtJobs.get(msg.jobId);
      if (state.activeJob && state.activeJob.jobId === msg.jobId) {
        state.activeJob.stage = String(msg.stage || '');
        state.activeJob.detail = String(msg.detail || '');
      }
      try { item.onProgress?.(msg.stage, msg.detail); } catch { /* ignore */ }
      return;
    }

    if (msg.type === 'job_result' && msg.jobId && state.pendingExtJobs.has(msg.jobId)) {
      const item = state.pendingExtJobs.get(msg.jobId);
      state.pendingExtJobs.delete(msg.jobId);
      clearTimeout(item.timer);
      item.resolve({ ...msg, transport: 'extension' });
    }
  }

  function runViaExtension(job, { onProgress }) {
    if (!isExtensionConnected()) {
      return Promise.reject(new Error('Chrome 扩展未连接'));
    }
    const timeoutMs = Math.max(20_000, Number(job.timeoutMs) || 120_000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pendingExtJobs.delete(job.jobId);
        reject(new Error(`等待 Chrome Gemini 出图超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs + 20_000);

      state.pendingExtJobs.set(job.jobId, { resolve, reject, timer, onProgress });
      const sent = sendExt({
        type: 'generate',
        jobId: job.jobId,
        prompt: job.prompt,
        geminiUrl: job.geminiUrl,
        tabStrategy: job.tabStrategy,
        newChat: job.newChat,
        tryClickCreateImageTool: job.tryClickCreateImageTool,
        timeoutMs,
        referenceImage: job.referenceImage || null
      });
      if (!sent) {
        clearTimeout(timer);
        state.pendingExtJobs.delete(job.jobId);
        reject(new Error('向 Chrome 扩展下发任务失败（连接已断开）'));
      }
    });
  }

  async function executeJob(task) {
    const { job, onProgress, resolve } = task;
    const startedAt = Date.now();
    const conf = getSettings() || {};
    const mode = String(job.transportMode || conf.transportMode || 'auto').toLowerCase();
    const cdpUrl = String(job.cdpUrl || conf.cdpUrl || 'http://127.0.0.1:9225').trim();

    state.activeJob = {
      jobId: job.jobId,
      startedAt,
      promptPreview: String(job.prompt || '').slice(0, 80),
      stage: 'dispatching',
      detail: '准备调度 Chrome Gemini'
    };
    state.stats.totalJobs += 1;
    state.stats.lastJobAt = startedAt;
    notifyState();

    let result;
    try {
      if (mode === 'extension') {
        if (!isExtensionConnected()) {
          result = {
            ok: false,
            code: 'BRIDGE_NOT_CONNECTED',
            error: `Chrome Gemini 桥接扩展尚未连接（本地端口 ${state.port}）。请在 Chrome 地址栏打开 chrome://extensions 加载本插件自带的 chrome-extension 扩展目录。`
          };
        } else {
          result = await runViaExtension(job, { onProgress });
        }
      } else if (mode === 'cdp') {
        const probe = await probeCdp(cdpUrl);
        if (!probe.reachable) {
          result = {
            ok: false,
            code: 'CDP_UNREACHABLE',
            error: `CDP 调试端口不可达（${cdpUrl}：${probe.reason}）。请用 scripts/start-chrome-gemini-cdp.bat 启动调试 Chrome，或把连接模式改为 auto/extension 并加载配套 Chrome 扩展。`
          };
        } else {
          result = await generateViaCdp(cdpUrl, job, { onProgress });
        }
      } else {
        // auto：优先已连接的 Chrome 扩展；未连接时自动探测 CDP 回退
        if (isExtensionConnected()) {
          result = await runViaExtension(job, { onProgress });
        } else {
          const probe = await probeCdp(cdpUrl);
          if (probe.reachable) {
            result = await generateViaCdp(cdpUrl, job, { onProgress });
          } else {
            result = {
              ok: false,
              code: 'BRIDGE_NOT_CONNECTED',
              error: `尚未连接到 Chrome 浏览器（扩展未连上端口 ${state.port}，且 CDP ${cdpUrl} 不可达）。请在 Chrome 打开 chrome://extensions 加载插件目录里的 chrome-extension 扩展，点一下扩展图标确认显示“已连接”即可使用。`
            };
          }
        }
      }
    } catch (error) {
      result = {
        ok: false,
        code: 'BRIDGE_ERROR',
        error: String(error?.message ?? error)
      };
    }

    const durationMs = Date.now() - startedAt;
    const finalRes = { ...result, jobId: job.jobId, durationMs };
    if (finalRes.ok) {
      state.stats.succeeded += 1;
      state.stats.lastError = '';
      state.stats.lastTransport = String(finalRes.transport || '');
    } else {
      state.stats.failed += 1;
      state.stats.lastError = String(finalRes.error || '未知错误').slice(0, 240);
    }
    recordHistory({
      jobId: job.jobId,
      ok: Boolean(finalRes.ok),
      code: finalRes.code || (finalRes.ok ? 'OK' : 'ERROR'),
      transport: finalRes.transport || '',
      durationMs,
      imageCount: Array.isArray(finalRes.images) ? finalRes.images.length : 0,
      error: finalRes.ok ? '' : String(finalRes.error || '').slice(0, 160),
      at: Date.now()
    });
    state.activeJob = null;
    notifyState();
    resolve(finalRes);
  }

  function pumpQueue() {
    if (state.activeJob || !state.queue.length) return;
    const next = state.queue.shift();
    executeJob(next).finally(() => {
      pumpQueue();
    });
  }

  /** 提交一次生图任务（自动排队串行执行）。 */
  function generate(jobOpts = {}, { onProgress = () => {} } = {}) {
    if (!state.started) {
      return Promise.resolve({
        ok: false,
        code: 'BRIDGE_STOPPED',
        error: '本地桥接服务尚未启动，请确认 gemini-image-bridge 插件已启用。'
      });
    }
    if (state.queue.length >= MAX_QUEUE_LENGTH) {
      return Promise.resolve({
        ok: false,
        code: 'QUEUE_FULL',
        error: `当前生图队列较忙（已有 ${state.queue.length} 个任务排队），请稍后再试。`
      });
    }
    const conf = getSettings() || {};
    const job = {
      jobId: `gem-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      prompt: String(jobOpts.prompt || '').trim(),
      geminiUrl: String(jobOpts.geminiUrl || conf.geminiUrl || 'https://gemini.google.com/app').trim(),
      tabStrategy: String(jobOpts.tabStrategy || conf.tabStrategy || 'dedicated').trim(),
      newChat: jobOpts.newChat !== undefined ? Boolean(jobOpts.newChat) : (conf.newChatEachTime !== false),
      tryClickCreateImageTool: jobOpts.tryClickCreateImageTool !== undefined
        ? Boolean(jobOpts.tryClickCreateImageTool)
        : (conf.tryClickCreateImageTool !== false),
      timeoutMs: Math.min(300_000, Math.max(20_000, Number(jobOpts.timeoutMs) || (Number(conf.timeoutSec) || 120) * 1000)),
      transportMode: jobOpts.transportMode || conf.transportMode || 'auto',
      cdpUrl: jobOpts.cdpUrl || conf.cdpUrl || 'http://127.0.0.1:9225',
      referenceImage: jobOpts.referenceImage || null
    };
    return new Promise((resolve) => {
      state.queue.push({ job, onProgress, resolve });
      pumpQueue();
    });
  }

  function checkExtensionTabs(timeoutMs = 2500) {
    if (!isExtensionConnected()) return Promise.resolve(null);
    const requestId = `chk-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.pendingChecks.delete(requestId);
        resolve(null);
      }, timeoutMs);
      state.pendingChecks.set(requestId, { resolve, timer });
      if (!sendExt({ type: 'check_tabs', requestId })) {
        clearTimeout(timer);
        state.pendingChecks.delete(requestId);
        resolve(null);
      }
    });
  }

  function getStatus() {
    return {
      version: BRIDGE_VERSION,
      running: state.started,
      port: state.port,
      wsUrl: `ws://127.0.0.1:${state.port}/ws/extension`,
      extensionConnected: isExtensionConnected(),
      extensionConnectedAt: state.extConnectedAt || 0,
      extensionMeta: state.extMeta ? { ...state.extMeta } : null,
      activeJob: state.activeJob ? { ...state.activeJob } : null,
      queueLength: state.queue.length,
      stats: { ...state.stats },
      recentHistory: state.history.slice(-5)
    };
  }

  async function getDetailedStatus() {
    const base = getStatus();
    if (base.extensionConnected) {
      await checkExtensionTabs(1500).catch(() => null);
      base.extensionMeta = state.extMeta ? { ...state.extMeta } : null;
    }
    const conf = getSettings() || {};
    base.transportMode = String(conf.transportMode || 'auto');
    base.cdpUrl = String(conf.cdpUrl || 'http://127.0.0.1:9225');
    base.cdp = await probeCdp(base.cdpUrl);
    return base;
  }

  function readRequestBody(req, maxBytes = 12 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error('请求体过大'));
          try { req.destroy(); } catch { /* ignore */ }
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj, null, 2);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(body);
  }

  async function handleHttpRequest(req, res) {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${state.port}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }
    if (req.method === 'GET' && (urlObj.pathname === '/health' || urlObj.pathname === '/status')) {
      const detailed = urlObj.searchParams.get('detailed') === '1';
      const data = detailed ? await getDetailedStatus() : getStatus();
      sendJson(res, 200, { ok: true, ...data });
      return;
    }
    if (req.method === 'POST' && urlObj.pathname === '/api/generate') {
      try {
        const raw = await readRequestBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const prompt = String(body.prompt || '').trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: 'prompt 不能为空' });
          return;
        }
        const out = await generate({
          prompt,
          newChat: body.newChat,
          timeoutMs: body.timeoutMs,
          tabStrategy: body.tabStrategy,
          tryClickCreateImageTool: body.tryClickCreateImageTool,
          transportMode: body.transportMode,
          referenceImage: body.referenceImage || null
        });
        sendJson(res, out.ok ? 200 : 502, out);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
  }

  function start(listenPort = state.port) {
    const targetPort = Number(listenPort) || state.port;
    if (state.started && state.port === targetPort) return Promise.resolve(getStatus());
    if (state.starting) return state.starting;

    state.starting = (async () => {
      if (state.started) await stop();
      state.port = targetPort;

      const server = http.createServer((req, res) => {
        handleHttpRequest(req, res).catch((err) => {
          sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
        });
      });

      const wss = new WebSocketServer({
        noServer: true,
        maxPayload: 64 * 1024 * 1024
      });

      server.on('upgrade', (req, socket, head) => {
        const u = new URL(req.url || '/', `http://127.0.0.1:${state.port}`);
        if (u.pathname !== '/ws/extension' && u.pathname !== '/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      });

      wss.on('connection', (ws) => {
        if (state.extSocket && state.extSocket !== ws) {
          try { state.extSocket.close(1000, 'replaced'); } catch { /* ignore */ }
        }
        state.extSocket = ws;
        state.extConnectedAt = Date.now();
        state.lastPongAt = Date.now();
        log('Chrome 扩展已建立 WebSocket 连接');
        sendExt({ type: 'welcome', serverVersion: BRIDGE_VERSION, heartbeatMs: HEARTBEAT_MS });
        notifyState();

        ws.on('message', (data) => handleExtensionMessage(data));
        ws.on('close', (code, reason) => {
          if (state.extSocket === ws) {
            state.extSocket = null;
            state.extMeta = null;
            warn(`Chrome 扩展 WebSocket 已断开（code=${code} ${String(reason || '')}）`);
            failAllPendingExt('Chrome 扩展连接在生图过程中断开');
            notifyState();
          }
        });
        ws.on('error', (err) => {
          warn(`Chrome 扩展 WebSocket 异常：${err?.message ?? err}`);
        });
      });

      await new Promise((resolve, reject) => {
        const onErr = (err) => {
          server.removeListener('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.removeListener('error', onErr);
          const addr = server.address();
          if (addr && typeof addr === 'object' && addr.port) {
            state.port = addr.port;
          }
          resolve();
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(targetPort, '127.0.0.1');
      });

      state.httpServer = server;
      state.wss = wss;
      state.started = true;

      state.heartbeatTimer = setInterval(() => {
        if (!isExtensionConnected()) return;
        const staleMs = Date.now() - (state.lastPongAt || state.extConnectedAt || 0);
        if (staleMs > HEARTBEAT_MS * 3.5) {
          warn('Chrome 扩展心跳超时，主动断开等待重连');
          try { state.extSocket?.terminate(); } catch { /* ignore */ }
          return;
        }
        sendExt({ type: 'ping', ts: Date.now() });
      }, HEARTBEAT_MS);
      state.heartbeatTimer.unref?.();

      log(`Gemini Chrome 本地桥接已监听 ws://127.0.0.1:${state.port}/ws/extension`);
      notifyState();
      return getStatus();
    })().finally(() => {
      state.starting = null;
    });

    return state.starting;
  }

  async function stop() {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    failAllPendingExt('桥接服务正在关闭');
    while (state.queue.length) {
      const q = state.queue.shift();
      q.resolve({ ok: false, code: 'BRIDGE_STOPPED', error: '桥接服务已停止' });
    }
    if (state.extSocket) {
      try { state.extSocket.close(1000, 'server-stop'); } catch { /* ignore */ }
      state.extSocket = null;
      state.extMeta = null;
    }
    if (state.wss) {
      try { state.wss.close(); } catch { /* ignore */ }
      state.wss = null;
    }
    if (state.httpServer) {
      const srv = state.httpServer;
      state.httpServer = null;
      await new Promise((resolve) => {
        try { srv.close(() => resolve()); } catch { resolve(); }
      });
    }
    state.started = false;
    state.activeJob = null;
    notifyState();
  }

  return {
    start,
    stop,
    generate,
    getStatus,
    getDetailedStatus,
    checkExtensionTabs
  };
}
