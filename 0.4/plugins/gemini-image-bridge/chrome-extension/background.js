// QQ Agent · Gemini 生图桥接 Chrome MV3 Service Worker
//
// 职责：
//   1. 长连本机 QQ Agent 插件的 ws://127.0.0.1:<bridgePort>/ws/extension，20s 心跳保活 + 1 分钟 alarm 自愈；
//   2. 收到生图任务后选择/创建 Gemini 标签页（默认独立后台标签页，不打扰你的日常对话），
//      按需动态注入驱动脚本（无需手动刷新已开页面）；
//   3. 监听内容脚本回传的生成图 URL，凭借扩展的 host_permissions 直接拉取高清原图字节（尝试 =s0 原图并自动回退），
//      转 base64 回传 QQ Agent，由机器人 QQ 账号发出。

'use strict';

const EXT_VERSION = '1.0.0';
const DEFAULT_PORT = 3219;
const ALARM_KEEPALIVE = 'qq-agent-gemini-bridge-keepalive';

let ws = null;
let wsConnected = false;
let currentPort = DEFAULT_PORT;
let reconnectTimer = null;
let reconnectDelayMs = 2000;
let heartbeatTimer = null;
let activeJobId = null;

// jobId -> { tabId, resolve, reject, timer }
const activeContentJobs = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadPort() {
  try {
    const data = await chrome.storage.local.get({ bridgePort: DEFAULT_PORT });
    const p = Number(data.bridgePort);
    currentPort = (Number.isFinite(p) && p >= 1024 && p <= 65535) ? Math.round(p) : DEFAULT_PORT;
  } catch {
    currentPort = DEFAULT_PORT;
  }
  return currentPort;
}

async function getDedicatedTabId() {
  try {
    const data = await chrome.storage.session.get({ dedicatedTabId: null });
    return typeof data.dedicatedTabId === 'number' ? data.dedicatedTabId : null;
  } catch {
    return null;
  }
}

async function setDedicatedTabId(tabId) {
  try {
    await chrome.storage.session.set({ dedicatedTabId: typeof tabId === 'number' ? tabId : null });
  } catch { /* ignore */ }
}

function updateBadge(mode) {
  try {
    if (mode === 'busy') {
      chrome.action.setBadgeText({ text: '画' });
      chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
    } else if (mode === 'online') {
      chrome.action.setBadgeText({ text: 'ON' });
      chrome.action.setBadgeBackgroundColor({ color: '#16A34A' });
    } else {
      chrome.action.setBadgeText({ text: 'OFF' });
      chrome.action.setBadgeBackgroundColor({ color: '#64748B' });
    }
  } catch { /* ignore */ }
}

async function listGeminiTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    return tabs.map((t) => ({
      id: t.id,
      windowId: t.windowId,
      url: t.url || '',
      title: t.title || '',
      active: Boolean(t.active)
    }));
  } catch {
    return [];
  }
}

function sendWs(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function clearHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(15_000, Math.round(reconnectDelayMs * 1.5));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delay);
}

async function connectBridge(force = false) {
  await loadPort();
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    if (!force) return;
    try { ws.close(1000, 'reconnect'); } catch { /* ignore */ }
  }

  const wsUrl = `ws://127.0.0.1:${currentPort}/ws/extension`;
  let socket;
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    wsConnected = false;
    updateBadge('offline');
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.addEventListener('open', async () => {
    if (ws !== socket) return;
    wsConnected = true;
    reconnectDelayMs = 2000;
    updateBadge(activeJobId ? 'busy' : 'online');
    const geminiTabs = await listGeminiTabs();
    sendWs({
      type: 'hello',
      client: 'chrome-extension',
      version: EXT_VERSION,
      browser: 'Chrome',
      geminiTabs
    });

    clearHeartbeat();
    heartbeatTimer = setInterval(async () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const tabs = await listGeminiTabs();
      sendWs({ type: 'ping', ts: Date.now(), geminiTabs: tabs });
    }, 20_000);
  });

  socket.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    handleServerMessage(msg).catch((err) => {
      console.warn('[qq-agent-gemini] 处理消息失败:', err);
    });
  });

  socket.addEventListener('close', () => {
    if (ws !== socket) return;
    ws = null;
    wsConnected = false;
    clearHeartbeat();
    updateBadge('offline');
    scheduleReconnect();
  });

  socket.addEventListener('error', () => {
    // close 事件随后会触发重连
  });
}

// ── 标签页管理与脚本注入 ────────────────────────────────────────────────

function waitForTabComplete(tabId, timeoutMs = 22_000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(ok);
    };
    const onUpdated = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === 'complete') finish(true);
    }).catch(() => finish(false));
  });
}

async function ensureContentReady(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    if (pong?.ok) return true;
  } catch { /* 页面可能早于扩展加载，下面按需注入 */ }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['gemini-driver.js', 'content.js']
  });
  await sleep(250);
  const pong2 = await chrome.tabs.sendMessage(tabId, { type: 'ping' });
  return Boolean(pong2?.ok);
}

function isFreshGeminiAppUrl(url) {
  return /^https:\/\/gemini\.google\.com\/(u\/\d+\/)?app\/?(\?.*)?$/i.test(String(url || '').trim());
}

async function acquireGeminiTab({ geminiUrl, tabStrategy, newChat }) {
  const targetUrl = String(geminiUrl || 'https://gemini.google.com/app').trim();
  let tab = null;

  if (tabStrategy === 'reuse_any') {
    const existing = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    tab = existing.find((t) => isFreshGeminiAppUrl(t.url)) || existing[0] || null;
  } else {
    // dedicated：尽量只操作本扩展专用后台标签页，不打扰用户当前正在看的 Gemini 标签页
    const savedId = await getDedicatedTabId();
    if (savedId !== null) {
      try {
        const t = await chrome.tabs.get(savedId);
        if (t && /^https:\/\/(gemini|accounts)\.google\.com\//i.test(String(t.url || ''))) {
          tab = t;
        }
      } catch {
        await setDedicatedTabId(null);
      }
    }
  }

  let navigated = false;
  if (!tab) {
    try {
      tab = await chrome.tabs.create({ url: targetUrl, active: false });
    } catch {
      const win = await chrome.windows.create({ url: targetUrl, focused: false });
      tab = win?.tabs?.[0] || null;
    }
    if (!tab?.id) throw new Error('无法在 Chrome 中创建 Gemini 标签页');
    navigated = true;
    if (tabStrategy !== 'reuse_any') await setDedicatedTabId(tab.id);
  } else {
    const curUrl = String(tab.url || '');
    const needReset = !curUrl.startsWith('https://gemini.google.com')
      || (newChat && !isFreshGeminiAppUrl(curUrl));
    if (needReset) {
      await chrome.tabs.update(tab.id, { url: targetUrl });
      navigated = true;
    }
  }

  if (navigated || tab.status !== 'complete') {
    await waitForTabComplete(tab.id, 22_000);
    await sleep(1000);
  }

  // 若重定向到 Google 登录页，直接返回明确提示
  const latest = await chrome.tabs.get(tab.id).catch(() => tab);
  if (String(latest?.url || '').includes('accounts.google.com')) {
    throw Object.assign(
      new Error('Chrome 中的 Gemini 跳转到了 Google 登录页，请先在 Chrome 登录 https://gemini.google.com/app 后重试。'),
      { code: 'NOT_LOGGED_IN' }
    );
  }

  const ready = await ensureContentReady(tab.id);
  if (!ready) {
    throw new Error('未能向 Gemini 页面注入桥接驱动脚本，请检查 Chrome 扩展站点权限设置。');
  }
  return tab.id;
}

// ── 高清图片拉取（Service Worker 直拉 googleusercontent.com，无页面 CORS 限制）──

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function buildDownloadCandidates(src) {
  const s = String(src || '').trim();
  const list = [];
  if (/googleusercontent\.com/i.test(s)) {
    // 尝试把尺寸后缀（如 =s1024-rj / =w512-h512）升级为 =s0 拉取完整高清原图；失败立即回退原地址
    const upgraded = s.replace(/=(?:s\d+|w\d+(?:-h\d+)?)(?:-[a-z0-9]+)*$/i, '=s0');
    if (upgraded !== s) list.push(upgraded);
  }
  list.push(s);
  return list;
}

async function fetchImageAsBase64(src) {
  const candidates = buildDownloadCandidates(src);
  for (const url of candidates) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 18_000);
    try {
      const res = await fetch(url, { credentials: 'include', signal: ac.signal });
      if (!res.ok) continue;
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      if (!ct.startsWith('image/')) continue;
      const ab = await res.arrayBuffer();
      if (ab.byteLength < 2048) continue;
      return {
        mime: ct.split(';')[0],
        base64: arrayBufferToBase64(ab),
        captureMethod: url !== src ? 'sw-fetch-s0' : 'sw-fetch'
      };
    } catch {
      // 尝试下一个候选 URL
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// ── 执行一次生图任务 ───────────────────────────────────────────────────

async function handleGenerateMessage(msg) {
  const jobId = String(msg.jobId || '');
  if (!jobId) return;

  activeJobId = jobId;
  updateBadge('busy');
  const sendProgress = (stage, detail) => {
    sendWs({ type: 'job_progress', jobId, stage, detail });
  };

  try {
    sendProgress('opening_tab', '正在准备 Chrome 中的 Gemini 页面');
    const tabId = await acquireGeminiTab({
      geminiUrl: msg.geminiUrl,
      tabStrategy: msg.tabStrategy || 'dedicated',
      newChat: msg.newChat !== false
    });

    const timeoutMs = Math.min(300_000, Math.max(20_000, Number(msg.timeoutMs) || 120_000));

    // 向内容脚本派发任务并等待 content_job_done 事件
    const domResult = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        activeContentJobs.delete(jobId);
        reject(new Error(`等待 Gemini 页面响应超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs + 15_000);

      activeContentJobs.set(jobId, { tabId, resolve, reject, timer });

      chrome.tabs.sendMessage(tabId, {
        type: 'start_job',
        jobId,
        options: {
          prompt: msg.prompt,
          tryClickCreateImageTool: msg.tryClickCreateImageTool !== false,
          timeoutMs,
          extractInPage: false,
          referenceImage: msg.referenceImage || null
        }
      }).then((ack) => {
        if (!ack?.accepted) {
          clearTimeout(timer);
          activeContentJobs.delete(jobId);
          reject(new Error(ack?.error || 'Gemini 页面未接受生图任务'));
        }
      }).catch((err) => {
        clearTimeout(timer);
        activeContentJobs.delete(jobId);
        reject(new Error(`无法向 Gemini 页面发送指令：${err?.message ?? err}`));
      });
    });

    if (!domResult?.ok) {
      sendWs({
        type: 'job_result',
        jobId,
        ok: false,
        code: domResult?.code || 'DOM_ERROR',
        text: domResult?.text || '',
        error: domResult?.error || 'Gemini 未生成图片'
      });
      return;
    }

    // 下载完整图片字节
    sendProgress('downloading_image', '正在下载 Gemini 生成的高清原图');
    const finalImages = [];
    for (const img of (domResult.images || [])) {
      if (img.base64) {
        finalImages.push(img);
        continue;
      }
      if (img.src && /^https?:\/\//i.test(img.src)) {
        const fetched = await fetchImageAsBase64(img.src);
        if (fetched) {
          finalImages.push({ ...img, ...fetched });
          continue;
        }
        // 回退页面内 canvas 读取
        try {
          const fb = await chrome.tabs.sendMessage(tabId, { type: 'canvas_fallback', src: img.src });
          if (fb?.ok && fb.base64) {
            finalImages.push({ ...img, base64: fb.base64, mime: fb.mime || 'image/png', captureMethod: 'canvas-fallback' });
            continue;
          }
        } catch { /* ignore */ }
      }
    }

    if (!finalImages.length) {
      sendWs({
        type: 'job_result',
        jobId,
        ok: false,
        code: 'DOWNLOAD_FAILED',
        error: 'Gemini 已生成图片，但扩展下载图片字节失败（可能是网络代理中断或登录 Cookie 失效）。'
      });
      return;
    }

    sendWs({
      type: 'job_result',
      jobId,
      ok: true,
      tabId,
      images: finalImages,
      text: domResult.text || '',
      durationMs: domResult.durationMs || 0
    });
  } catch (error) {
    sendWs({
      type: 'job_result',
      jobId,
      ok: false,
      code: error?.code || 'EXT_ERROR',
      error: String(error?.message ?? error)
    });
  } finally {
    activeJobId = null;
    updateBadge(wsConnected ? 'online' : 'offline');
  }
}

async function handleServerMessage(msg) {
  if (msg.type === 'welcome') {
    updateBadge(activeJobId ? 'busy' : 'online');
    return;
  }
  if (msg.type === 'ping') {
    const geminiTabs = await listGeminiTabs();
    sendWs({ type: 'pong', ts: Date.now(), geminiTabs });
    return;
  }
  if (msg.type === 'check_tabs') {
    const geminiTabs = await listGeminiTabs();
    sendWs({ type: 'tabs_info', requestId: msg.requestId, geminiTabs });
    return;
  }
  if (msg.type === 'generate') {
    await handleGenerateMessage(msg);
  }
}

// ── 接收内容脚本 & Popup 消息 ───────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'content_job_progress' && msg.jobId) {
    sendWs({
      type: 'job_progress',
      jobId: msg.jobId,
      stage: msg.stage || '',
      detail: msg.detail || ''
    });
    return false;
  }

  if (msg.type === 'content_job_done' && msg.jobId) {
    const pending = activeContentJobs.get(msg.jobId);
    if (pending) {
      activeContentJobs.delete(msg.jobId);
      clearTimeout(pending.timer);
      pending.resolve(msg.result);
    }
    return false;
  }

  if (msg.type === 'popup_status') {
    Promise.all([loadPort(), listGeminiTabs()]).then(([port, geminiTabs]) => {
      sendResponse({
        connected: wsConnected,
        port,
        busy: Boolean(activeJobId),
        version: EXT_VERSION,
        geminiTabs
      });
    });
    return true;
  }

  if (msg.type === 'popup_reconnect') {
    const nextPort = Number(msg.port);
    const savePromise = (Number.isFinite(nextPort) && nextPort >= 1024 && nextPort <= 65535)
      ? chrome.storage.local.set({ bridgePort: Math.round(nextPort) })
      : Promise.resolve();
    savePromise
      .then(() => connectBridge(true))
      .then(() => sendResponse({ ok: true, port: currentPort }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  }

  if (msg.type === 'popup_open_gemini') {
    chrome.tabs.create({ url: 'https://gemini.google.com/app', active: true })
      .then((tab) => sendResponse({ ok: true, tabId: tab?.id }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  }

  return false;
});

// ── Service Worker 保活与自启 ───────────────────────────────────────────

function ensureAlarm() {
  try {
    chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 1 });
  } catch { /* ignore */ }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_KEEPALIVE) {
    if (!wsConnected) connectBridge();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  connectBridge(true);
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  connectBridge(true);
});

// 标签页关闭时清理专用标签 ID
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const saved = await getDedicatedTabId();
  if (saved === tabId) await setDedicatedTabId(null);
});

ensureAlarm();
updateBadge('offline');
connectBridge();
