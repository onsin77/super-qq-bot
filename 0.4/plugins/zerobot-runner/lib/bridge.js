// ZeroBot-Plugin 双通道本地 OneBot v11 WebSocket 桥接器
//
// 架构：
//   ZeroBot-Plugin.exe 通过 config.ws[] 同时连接两条本地 WS 通道：
//     1) /ai   —— 隔离的 AI 合成调用通道。只接收 QQ Agent 工具注入的合成事件，
//                 ZeroBot 回传的 send_group_msg / send_private_msg / send_*_forward_msg
//                 全部被拦截并结构化返回给调用工具，不直接发往真实 QQ；
//                 只读查询 API（如 get_group_member_list / get_msg / get_image）
//                 透明代理到 OneBot HTTP API（带权限黑名单沙箱，严禁群管写操作）。
//     2) /live —— 真实群聊透明代理通道。双向转发 OneBot 真实 WS 流量，保证原本直接在
//                 QQ 里触发的 ZeroBot 指令照常秒回，同时旁路记录近期回复以防重复响应。
//
// 为什么这比直接发群消息触发更安全可靠：
//   · QQ 上发出的机器人自己消息会被 OneBot 忽略（ZeroBot 根本收不到自己发的话）；
//   · /ai 通道天然物理隔离，不会刷屏、支持纯文本提取再由小鲸鱼二次润色（如塔罗解读），
//     也能将生成的图片/语音交由 QQ Agent 统一限频留档发送。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';

export const BRIDGE_VERSION = 1;

const DEFAULT_PORT = 3002;
const SETTLE_QUIET_MS = 450;
const TRANSITIONAL_RE = /^(?:少女祈祷中|正在|加载中|请稍[候等]|生成中)[.…。!！~～]*$/;
const LIVE_HISTORY_TTL_MS = 30_000;

// 沙箱边界：AI 工具通道绝对禁止的危险/写操作 OneBot API
const BLOCKED_AI_ACTIONS = new Set([
  'set_group_kick',
  'set_group_ban',
  'set_group_anonymous_ban',
  'set_group_whole_ban',
  'set_group_admin',
  'set_group_anonymous',
  'set_group_card',
  'set_group_name',
  'set_group_leave',
  'set_group_special_title',
  'set_group_portrait',
  'delete_msg',
  'set_friend_add_request',
  'set_group_add_request',
  'send_group_notice',
  '_send_group_notice',
  'del_group_notice',
  'send_like'
]);

function unescapeCqText(s) {
  return String(s || '')
    .replaceAll('&#91;', '[')
    .replaceAll('&#93;', ']')
    .replaceAll('&amp;', '&');
}

function unescapeCqParam(s) {
  return String(s || '')
    .replaceAll('&#44;', ',')
    .replaceAll('&#91;', '[')
    .replaceAll('&#93;', ']')
    .replaceAll('&amp;', '&');
}

function escapeCqText(s) {
  return String(s || '')
    .replaceAll('&', '&amp;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;');
}

function escapeCqParam(s) {
  return String(s || '')
    .replaceAll('&', '&amp;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
    .replaceAll(',', '&#44;');
}

/** 将 CQ 码字符串或消息段数组统一解析为 OneBot 消息段数组。 */
export function normalizeMessageSegments(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter((s) => s && typeof s === 'object' && s.type)
      .map((s) => ({
        type: String(s.type),
        data: s.data && typeof s.data === 'object'
          ? Object.fromEntries(Object.entries(s.data).map(([k, v]) => [k, v == null ? '' : String(v)]))
          : {}
      }));
  }
  const str = String(raw ?? '');
  if (!str) return [];
  const segs = [];
  let i = 0;
  while (i < str.length) {
    const start = str.indexOf('[CQ:', i);
    if (start < 0) {
      const tail = unescapeCqText(str.slice(i));
      if (tail) segs.push({ type: 'text', data: { text: tail } });
      break;
    }
    if (start > i) {
      const head = unescapeCqText(str.slice(i, start));
      if (head) segs.push({ type: 'text', data: { text: head } });
    }
    const close = str.indexOf(']', start + 4);
    if (close < 0) {
      const rest = unescapeCqText(str.slice(start));
      if (rest) segs.push({ type: 'text', data: { text: rest } });
      break;
    }
    const inner = str.slice(start + 4, close);
    const parts = inner.split(',');
    const type = parts[0].trim();
    const data = {};
    for (let k = 1; k < parts.length; k++) {
      const eq = parts[k].indexOf('=');
      if (eq > 0) {
        const key = parts[k].slice(0, eq).trim();
        const val = unescapeCqParam(parts[k].slice(eq + 1));
        data[key] = val;
      }
    }
    if (type) segs.push({ type, data });
    i = close + 1;
  }
  return segs;
}

export function segmentsToCqString(segments) {
  return normalizeMessageSegments(segments).map((seg) => {
    if (seg.type === 'text') return escapeCqText(seg.data?.text || '');
    const kv = Object.entries(seg.data || {})
      .map(([k, v]) => `${k}=${escapeCqParam(v)}`)
      .join(',');
    return kv ? `[CQ:${seg.type},${kv}]` : `[CQ:${seg.type}]`;
  }).join('');
}

export function extractPlainText(segments) {
  return normalizeMessageSegments(segments)
    .filter((s) => s.type === 'text')
    .map((s) => s.data?.text || '')
    .join('')
    .trim();
}

function summarizeCapturedSegments(segments) {
  const parts = [];
  for (const seg of normalizeMessageSegments(segments)) {
    if (seg.type === 'text') {
      const t = String(seg.data?.text || '').trim();
      if (t) parts.push(t);
    } else {
      parts.push(`[${seg.type}]`);
    }
  }
  return parts.join(' ').slice(0, 120);
}

function stripBom(text) {
  return String(text || '').charCodeAt(0) === 0xFEFF ? String(text).slice(1) : String(text || '');
}

function parseBearerOrQueryToken(req) {
  const auth = String(req.headers?.authorization || '').trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    return String(u.searchParams.get('access_token') || '').trim();
  } catch {
    return '';
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

export function createZbpBridge({ dataDir, appRoot, getConfig, log = () => {}, warn = () => {} } = {}) {
  const state = {
    version: BRIDGE_VERSION,
    dataDir,
    appRoot,
    getConfig: typeof getConfig === 'function' ? getConfig : () => ({}),
    log,
    warn,
    server: null,
    wss: null,
    port: 0,
    bridgeToken: '',
    aiSocket: null,
    aiWaiters: [],
    liveSocket: null,
    upstreamLive: null,
    upstreamTimer: null,
    upstreamClosing: false,
    upstreamAttempts: 0,
    selfId: '',
    selfNickname: '',
    superUserId: 10000,
    midSeq: 1,
    activeCall: null,
    invokeQueue: Promise.resolve(),
    activatedTargets: new Set(),
    recentLiveReplies: new Map() // chatKey -> { at, summary }
  };

  function onebotCfg() {
    const cfgObj = state.getConfig() || {};
    const c = cfgObj.onebot || cfgObj.snowluma;
    if (c && (c.wsUrl || c.httpUrl)) return c;
    const disk = readJsonSafe(path.join(state.dataDir, 'config.json'));
    return disk?.onebot || disk?.snowluma || {
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      accessToken: '',
      httpAccessToken: ''
    };
  }

  function detectSelfIdFallback() {
    return state.selfId || '10000';
  }

  async function callOnebotHttp(action, params = {}, timeoutMs = 15_000) {
    const sl = onebotCfg();
    const httpUrl = String(sl.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = String(sl.httpAccessToken || sl.accessToken || '').trim();
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      throw new Error(`OneBot HTTP ${res.status}`);
    }
    return await res.json();
  }

  async function refreshSelfIdentity() {
    try {
      const rsp = await callOnebotHttp('get_login_info', {}, 2000);
      if (rsp?.data?.user_id) {
        state.selfId = String(rsp.data.user_id);
        state.selfNickname = String(rsp.data.nickname || state.selfNickname || '');
        return state.selfId;
      }
    } catch { /* fallback below */ }
    if (!state.selfId) state.selfId = detectSelfIdFallback();
    return state.selfId;
  }

  function nextMid() {
    state.midSeq += 1;
    return 910_000_000 + state.midSeq;
  }

  function sendLifecycle(ws, selfIdStr) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({
      time: Math.floor(Date.now() / 1000),
      self_id: Number(selfIdStr || state.selfId || detectSelfIdFallback()),
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
      sub_type: 'connect'
    }));
  }

  function scheduleSettle(call) {
    if (!call || call.done) return;
    if (call.settleTimer) {
      clearTimeout(call.settleTimer);
      call.settleTimer = null;
    }
    const hasPayload = call.messages.length > 0 || call.forwardMessages.length > 0;
    if (!hasPayload || call.pendingReads > 0) return;
    call.settleTimer = setTimeout(() => {
      finishActiveCall(call, { ok: true });
    }, call.quietMs ?? SETTLE_QUIET_MS);
    call.settleTimer.unref?.();
  }

  function finishActiveCall(call, outcome) {
    if (!call || call.done) return;
    call.done = true;
    if (call.timeoutTimer) { clearTimeout(call.timeoutTimer); call.timeoutTimer = null; }
    if (call.settleTimer) { clearTimeout(call.settleTimer); call.settleTimer = null; }
    if (state.activeCall === call) state.activeCall = null;
    call.resolve({
      ok: Boolean(outcome?.ok),
      timedOut: Boolean(outcome?.timedOut),
      error: outcome?.error || '',
      elapsedMs: Date.now() - call.startedAt,
      messages: call.messages,
      forwardMessages: call.forwardMessages
    });
  }

  function sendApiResp(ws, echo, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const msg = {
      status: payload.status || 'ok',
      retcode: payload.retcode ?? 0,
      data: payload.data === undefined ? null : payload.data,
      message: payload.message || '',
      wording: payload.wording || ''
    };
    if (echo !== undefined) msg.echo = echo;
    ws.send(JSON.stringify(msg));
  }

  async function handleAiApiRequest(ws, req) {
    const action = String(req?.action || '').trim();
    const params = req?.params && typeof req.params === 'object' ? req.params : {};
    const echo = req?.echo;

    if (action === 'mark_msg_as_read') {
      sendApiResp(ws, echo, { status: 'ok', retcode: 0, data: null });
      return;
    }

    if (BLOCKED_AI_ACTIONS.has(action)) {
      state.warn(`AI 脚本通道拦截越权 OneBot 调用：${action}`);
      sendApiResp(ws, echo, {
        status: 'failed',
        retcode: 1403,
        data: null,
        message: `安全策略拦截：禁止在 AI 脚本通道调用 ${action}`,
        wording: `安全策略拦截：禁止在 AI 脚本通道调用 ${action}`
      });
      return;
    }

    if (action === 'send_group_msg' || action === 'send_private_msg') {
      const mid = nextMid();
      const segs = normalizeMessageSegments(params.message);
      const plain = extractPlainText(segs);
      const nonTextCount = segs.filter((s) => s.type !== 'text').length;
      const isTransitional = nonTextCount === 0 && TRANSITIONAL_RE.test(plain);

      const call = state.activeCall;
      if (call && !call.done) {
        if (call.suppressResponseNotice && /将开始在此工作啦|already in response/.test(plain)) {
          // 静默激活响应状态时的内部回包：立刻结束激活等待
          sendApiResp(ws, echo, { status: 'ok', retcode: 0, data: { message_id: mid } });
          finishActiveCall(call, { ok: true });
          return;
        }
        if (!isTransitional) {
          call.messages.push({
            kind: 'message',
            action,
            chatType: action === 'send_private_msg' ? 'private' : 'group',
            groupId: params.group_id ?? null,
            userId: params.user_id ?? null,
            messageId: mid,
            segments: segs,
            plainText: plain
          });
          scheduleSettle(call);
        }
      }
      sendApiResp(ws, echo, { status: 'ok', retcode: 0, data: { message_id: mid } });
      return;
    }

    if (action === 'send_group_forward_msg' || action === 'send_private_forward_msg') {
      const mid = nextMid();
      const rawNodes = Array.isArray(params.messages) ? params.messages : [];
      const nodes = rawNodes.map((n) => {
        const d = n?.data && typeof n.data === 'object' ? n.data : {};
        return {
          type: 'node',
          data: {
            ...d,
            ...(d.content !== undefined ? { content: normalizeMessageSegments(d.content) } : {})
          }
        };
      });
      const call = state.activeCall;
      if (call && !call.done) {
        call.forwardMessages.push({
          kind: 'forward',
          action,
          chatType: action === 'send_private_forward_msg' ? 'private' : 'group',
          groupId: params.group_id ?? null,
          userId: params.user_id ?? null,
          messageId: mid,
          nodes
        });
        scheduleSettle(call);
      }
      sendApiResp(ws, echo, { status: 'ok', retcode: 0, data: { message_id: mid } });
      return;
    }

    // 合成事件本身的 get_msg 查询直接返回本地合成消息
    if (action === 'get_msg' && state.activeCall && Number(params.message_id) === Number(state.activeCall.eventMessageId)) {
      const c = state.activeCall;
      sendApiResp(ws, echo, {
        status: 'ok',
        retcode: 0,
        data: {
          message_id: c.eventMessageId,
          message_type: c.kind,
          time: c.time,
          sender: c.sender,
          message: c.segments,
          raw_message: c.rawMessage
        }
      });
      return;
    }

    // 只读查询 API 透明代理到 OneBot HTTP API
    const call = state.activeCall;
    if (call && !call.done) {
      call.pendingReads += 1;
      if (call.settleTimer) { clearTimeout(call.settleTimer); call.settleTimer = null; }
    }
    try {
      const rsp = await callOnebotHttp(action, params, 15_000);
      sendApiResp(ws, echo, {
        status: rsp?.status || 'ok',
        retcode: rsp?.retcode ?? 0,
        data: rsp?.data ?? null,
        message: rsp?.message || '',
        wording: rsp?.wording || ''
      });
    } catch (error) {
      if (action === 'get_login_info') {
        sendApiResp(ws, echo, {
          status: 'ok',
          retcode: 0,
          data: {
            user_id: Number(state.selfId || detectSelfIdFallback()),
            nickname: state.selfNickname || state.getConfig()?.persona?.botName || '小鲸鱼'
          }
        });
      } else {
        sendApiResp(ws, echo, {
          status: 'failed',
          retcode: 1500,
          data: null,
          message: String(error?.message ?? error),
          wording: String(error?.message ?? error)
        });
      }
    } finally {
      if (call && !call.done) {
        call.pendingReads = Math.max(0, call.pendingReads - 1);
        scheduleSettle(call);
      }
    }
  }

  function recordLiveReply(req) {
    const action = String(req?.action || '');
    if (!/^(send_group_msg|send_private_msg|send_group_forward_msg|send_private_forward_msg)$/.test(action)) return;
    const p = req?.params || {};
    const chatKey = action.includes('private')
      ? (p.user_id != null ? `private:${p.user_id}` : '')
      : (p.group_id != null ? `group:${p.group_id}` : '');
    if (!chatKey) return;
    const summary = action.includes('forward')
      ? '[合并转发]'
      : summarizeCapturedSegments(p.message);
    const now = Date.now();
    state.recentLiveReplies.set(chatKey, { at: now, summary });
    for (const [k, v] of state.recentLiveReplies) {
      if (now - Number(v?.at || 0) > LIVE_HISTORY_TTL_MS) state.recentLiveReplies.delete(k);
    }
  }

  function scheduleUpstreamReconnect() {
    if (state.upstreamClosing || !state.liveSocket || state.liveSocket.readyState !== WebSocket.OPEN) return;
    if (state.upstreamTimer) return;
    state.upstreamAttempts += 1;
    const delay = Math.min(15_000, 2000 * (2 ** Math.min(3, state.upstreamAttempts - 1)));
    state.upstreamTimer = setTimeout(() => {
      state.upstreamTimer = null;
      connectUpstreamLive();
    }, delay);
    state.upstreamTimer.unref?.();
  }

  function connectUpstreamLive() {
    if (state.upstreamClosing) return;
    if (state.upstreamLive && (state.upstreamLive.readyState === WebSocket.OPEN || state.upstreamLive.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const sl = onebotCfg();
    const rawUrl = String(sl.wsUrl || 'ws://127.0.0.1:3001').trim();
    const token = String(sl.accessToken || '').trim();
    let url = rawUrl;
    if (token && !url.includes('access_token=')) {
      url += (url.includes('?') ? '&' : '?') + `access_token=${encodeURIComponent(token)}`;
    }
    let upstream;
    try {
      upstream = new WebSocket(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {}
      });
    } catch {
      scheduleUpstreamReconnect();
      return;
    }
    state.upstreamLive = upstream;

    upstream.on('open', () => {
      if (state.upstreamLive !== upstream) return;
      state.upstreamAttempts = 0;
      state.log('本地桥接 /live 已连上 OneBot 上游 WebSocket');
    });

    upstream.on('message', (data) => {
      if (state.upstreamLive !== upstream) return;
      const text = String(data);
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* forward raw */ }
      if (parsed && parsed.self_id) {
        state.selfId = String(parsed.self_id);
      }
      // 本地已于 accept 时即时发过 lifecycle/connect，避免重复触发
      if (parsed && parsed.post_type === 'meta_event' && parsed.meta_event_type === 'lifecycle') {
        return;
      }
      if (state.liveSocket && state.liveSocket.readyState === WebSocket.OPEN) {
        state.liveSocket.send(text);
      }
    });

    upstream.on('close', () => {
      if (state.upstreamLive !== upstream) return;
      state.upstreamLive = null;
      scheduleUpstreamReconnect();
    });

    upstream.on('error', () => {
      if (state.upstreamLive !== upstream) return;
      try { upstream.close(); } catch { /* ignore */ }
    });
  }

  function closeUpstreamLive() {
    if (state.upstreamTimer) { clearTimeout(state.upstreamTimer); state.upstreamTimer = null; }
    const u = state.upstreamLive;
    state.upstreamLive = null;
    try { u?.close(); } catch { /* ignore */ }
  }

  function handleLiveSocketMessage(ws, rawData) {
    const text = String(rawData);
    let req = null;
    try { req = JSON.parse(text); } catch { /* ignore */ }
    if (req) recordLiveReply(req);

    if (state.upstreamLive && state.upstreamLive.readyState === WebSocket.OPEN) {
      state.upstreamLive.send(text);
      return;
    }
    // 上游暂时断开：尽量走 OneBot HTTP API 兜底发送/查询，避免 CallAPI 超时卡死 60s
    if (req?.action) {
      callOnebotHttp(req.action, req.params || {}, 15_000)
        .then((rsp) => sendApiResp(ws, req.echo, rsp || { status: 'ok', retcode: 0, data: null }))
        .catch((err) => sendApiResp(ws, req.echo, {
          status: 'failed',
          retcode: 1500,
          data: null,
          message: `OneBot 未连接：${err?.message ?? err}`,
          wording: `OneBot 未连接：${err?.message ?? err}`
        }));
    }
  }

  function bindServerListeners(server, wss) {
    server.on('upgrade', (req, socket, head) => {
      let pathname = '/';
      try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { pathname = '/'; }
      if (pathname !== '/ai' && pathname !== '/live') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      if (state.bridgeToken) {
        const tok = parseBearerOrQueryToken(req);
        if (tok !== state.bridgeToken) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (pathname === '/ai') {
          const prev = state.aiSocket;
          state.aiSocket = ws;
          if (prev && prev !== ws) { try { prev.close(); } catch { /* ignore */ } }
          sendLifecycle(ws, state.selfId);
          state.log('ZeroBot-Plugin 已连接本地桥接 /ai 隔离通道');
          while (state.aiWaiters.length) {
            const resolve = state.aiWaiters.shift();
            try { resolve(true); } catch { /* ignore */ }
          }
          ws.on('message', (d) => {
            let parsed = null;
            try { parsed = JSON.parse(String(d)); } catch { return; }
            handleAiApiRequest(ws, parsed).catch((e) => {
              state.warn(`处理 /ai API 请求异常：${e?.message ?? e}`);
            });
          });
          ws.on('close', () => {
            if (state.aiSocket === ws) state.aiSocket = null;
          });
          ws.on('error', () => {
            if (state.aiSocket === ws) state.aiSocket = null;
          });
        } else {
          const prev = state.liveSocket;
          state.liveSocket = ws;
          if (prev && prev !== ws) { try { prev.close(); } catch { /* ignore */ } }
          sendLifecycle(ws, state.selfId);
          state.log('ZeroBot-Plugin 已连接本地桥接 /live 透明代理通道');
          state.upstreamClosing = false;
          connectUpstreamLive();
          ws.on('message', (d) => handleLiveSocketMessage(ws, d));
          ws.on('close', () => {
            if (state.liveSocket === ws) {
              state.liveSocket = null;
              closeUpstreamLive();
            }
          });
          ws.on('error', () => {
            if (state.liveSocket === ws) state.liveSocket = null;
          });
        }
      });
    });
  }

  function listenOnPort(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'zerobot-bridge' }));
      });
      const wss = new WebSocketServer({ noServer: true });
      bindServerListeners(server, wss);
      const onErr = (e) => {
        try { wss.close(); } catch { /* ignore */ }
        try { server.close(); } catch { /* ignore */ }
        reject(e);
      };
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onErr);
        const addr = server.address();
        resolve({ server, wss, port: addr?.port || port });
      });
    });
  }

  async function ensureStarted() {
    await refreshSelfIdentity();
    const sl = onebotCfg();
    if (!state.bridgeToken) {
      state.bridgeToken = String(sl.accessToken || '').trim() || `zbp_bridge_${process.pid}`;
    }
    if (state.server && state.port > 0) {
      return { port: state.port, token: state.bridgeToken };
    }
    let bound;
    try {
      bound = await listenOnPort(DEFAULT_PORT);
    } catch {
      bound = await listenOnPort(0);
    }
    state.server = bound.server;
    state.wss = bound.wss;
    state.port = bound.port;
    state.log(`ZeroBot 双通道本地桥接已监听 ws://127.0.0.1:${state.port}（/ai + /live）`);
    return { port: state.port, token: state.bridgeToken };
  }

  function writeRuntimeConfig(zbpDir) {
    const srcCfgPath = path.join(zbpDir, 'config.json');
    const baseCfg = readJsonSafe(srcCfgPath) || {};
    const supers = Array.isArray(baseCfg?.zero?.super_users) ? baseCfg.zero.super_users : [];
    if (supers.length && Number(supers[0]) > 0) {
      state.superUserId = Number(supers[0]);
    }
    const token = state.bridgeToken || String(onebotCfg().accessToken || '').trim() || `zbp_bridge_${process.pid}`;
    state.bridgeToken = token;

    const runtimeCfg = {
      ...baseCfg,
      zero: {
        nickname: ['小鲸鱼', 'ATRI', 'atri', '亚托莉', 'アトリ'],
        command_prefix: '/',
        super_users: supers.length ? supers : [state.superUserId],
        ring_len: 4096,
        max_process_time: 240000000000,
        mark_message: true,
        keep_at_me_message: false,
        at_space: false,
        ...(baseCfg.zero || {}),
        // 缩短事件处理延迟为 50ms，减少 AI 脚本工具往返等待
        latency: 50_000_000
      },
      ws: [
        { URL: `ws://127.0.0.1:${state.port}/ai`, AccessToken: token },
        { URL: `ws://127.0.0.1:${state.port}/live`, AccessToken: token }
      ],
      wss: null
    };
    const outPath = path.join(state.dataDir, 'zerobot-runtime-config.json');
    fs.mkdirSync(state.dataDir, { recursive: true });
    const tmp = `${outPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(runtimeCfg, null, 2), 'utf8');
    fs.renameSync(tmp, outPath);
    return outPath;
  }

  function waitForAiSocket(timeoutMs = 5000) {
    if (state.aiSocket && state.aiSocket.readyState === WebSocket.OPEN) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer = null;
      const done = (v) => {
        if (timer) { clearTimeout(timer); timer = null; }
        const idx = state.aiWaiters.indexOf(done);
        if (idx >= 0) state.aiWaiters.splice(idx, 1);
        resolve(v);
      };
      state.aiWaiters.push(done);
      timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
    });
  }

  function dispatchSyntheticEvent({ kind, chatId, actorUserId, actorName, actorRole = 'member', segments, timeoutMs = 15_000, quietMs = SETTLE_QUIET_MS, suppressResponseNotice = false }) {
    return new Promise((resolve) => {
      if (!state.aiSocket || state.aiSocket.readyState !== WebSocket.OPEN) {
        resolve({ ok: false, timedOut: false, error: 'ZeroBot /ai 通道未连接', messages: [], forwardMessages: [] });
        return;
      }
      const eventMessageId = nextMid();
      const time = Math.floor(Date.now() / 1000);
      const selfIdNum = Number(state.selfId || detectSelfIdFallback());
      const userIdNum = Number(actorUserId || state.superUserId);
      const nick = String(actorName || userIdNum);
      const sender = {
        user_id: userIdNum,
        nickname: nick,
        card: nick,
        role: actorRole
      };
      const eventSegs = normalizeMessageSegments(segments);
      const rawMessage = segmentsToCqString(eventSegs);

      const call = {
        done: false,
        startedAt: Date.now(),
        eventMessageId,
        kind: kind === 'private' ? 'private' : 'group',
        time,
        sender,
        segments: eventSegs,
        rawMessage,
        messages: [],
        forwardMessages: [],
        pendingReads: 0,
        quietMs,
        suppressResponseNotice,
        timeoutTimer: null,
        settleTimer: null,
        resolve
      };
      state.activeCall = call;

      call.timeoutTimer = setTimeout(() => {
        const hasPayload = call.messages.length > 0 || call.forwardMessages.length > 0;
        finishActiveCall(call, { ok: hasPayload, timedOut: !hasPayload });
      }, Math.max(800, Number(timeoutMs) || 15_000));
      call.timeoutTimer.unref?.();

      const eventPayload = {
        time,
        self_id: selfIdNum,
        post_type: 'message',
        message_type: call.kind,
        sub_type: call.kind === 'private' ? 'friend' : 'normal',
        message_id: eventMessageId,
        user_id: userIdNum,
        ...(call.kind === 'group' ? { group_id: Number(chatId) } : {}),
        raw_message: rawMessage,
        message: eventSegs,
        sender
      };
      try {
        state.aiSocket.send(JSON.stringify(eventPayload));
      } catch (err) {
        finishActiveCall(call, { ok: false, error: `发送合成事件失败：${err?.message ?? err}` });
      }
    });
  }

  async function ensureTargetActivated(kind, chatId) {
    const cleanKind = kind === 'private' ? 'private' : 'group';
    const targetKey = `${cleanKind}:${chatId}`;
    if (state.activatedTargets.has(targetKey)) return;
    const selfIdStr = state.selfId || detectSelfIdFallback();
    // 私聊时 rule.go 用 -ctx.Event.UserID 作为 grp，因此私聊必须以目标用户身份发送 /响应
    const actor = cleanKind === 'private' ? Number(chatId) : state.superUserId;
    await dispatchSyntheticEvent({
      kind: cleanKind,
      chatId,
      actorUserId: actor,
      actorName: cleanKind === 'private' ? String(chatId) : 'Master',
      actorRole: 'owner',
      segments: [
        { type: 'at', data: { qq: String(selfIdStr) } },
        { type: 'text', data: { text: '/响应' } }
      ],
      timeoutMs: 1800,
      quietMs: 150,
      suppressResponseNotice: true
    });
    state.activatedTargets.add(targetKey);
  }

  async function invoke({ kind = 'group', chatId, command, actorUserId, actorName, extraSegments = [], timeoutMs = 15_000 } = {}) {
    const run = async () => {
      const connected = await waitForAiSocket(5000);
      if (!connected) {
        return { ok: false, timedOut: false, error: 'ZeroBot /ai 桥接通道未就绪（请确认脚本机器人已启动）', messages: [], forwardMessages: [] };
      }
      const cleanKind = kind === 'private' ? 'private' : 'group';
      const targetId = cleanKind === 'private'
        ? String(chatId || actorUserId || state.superUserId)
        : String(chatId || '');
      if (!/^\d+$/.test(targetId)) {
        return { ok: false, timedOut: false, error: `非法会话目标 ID：${targetId}`, messages: [], forwardMessages: [] };
      }

      await ensureTargetActivated(cleanKind, targetId);

      const selfIdStr = state.selfId || detectSelfIdFallback();
      const eventSegments = [
        { type: 'at', data: { qq: String(selfIdStr) } },
        { type: 'text', data: { text: String(command || '').trim() } },
        ...normalizeMessageSegments(extraSegments)
      ];
      return await dispatchSyntheticEvent({
        kind: cleanKind,
        chatId: targetId,
        actorUserId: actorUserId || targetId,
        actorName: actorName || String(actorUserId || targetId),
        actorRole: 'member',
        segments: eventSegments,
        timeoutMs
      });
    };

    const next = state.invokeQueue.then(run, run);
    state.invokeQueue = next.catch(() => {});
    return next;
  }

  function recentLiveFor(chatKey, withinMs = 8000) {
    const rec = state.recentLiveReplies.get(String(chatKey || ''));
    if (!rec) return null;
    if (Date.now() - rec.at > withinMs) return null;
    return rec;
  }

  function getStatus() {
    return {
      running: Boolean(state.server),
      port: state.port,
      aiConnected: Boolean(state.aiSocket && state.aiSocket.readyState === WebSocket.OPEN),
      liveConnected: Boolean(state.liveSocket && state.liveSocket.readyState === WebSocket.OPEN),
      upstreamOnebotConnected: Boolean(state.upstreamLive && state.upstreamLive.readyState === WebSocket.OPEN),
      selfId: state.selfId || detectSelfIdFallback(),
      activatedCount: state.activatedTargets.size
    };
  }

  function updateDeps(deps = {}) {
    if (deps.dataDir) state.dataDir = deps.dataDir;
    if (deps.appRoot) state.appRoot = deps.appRoot;
    if (typeof deps.getConfig === 'function') state.getConfig = deps.getConfig;
    if (typeof deps.log === 'function') state.log = deps.log;
    if (typeof deps.warn === 'function') state.warn = deps.warn;
  }

  function close() {
    state.upstreamClosing = true;
    closeUpstreamLive();
    if (state.activeCall) {
      finishActiveCall(state.activeCall, { ok: false, error: '桥接器已关闭' });
    }
    try { state.aiSocket?.close(); } catch { /* ignore */ }
    try { state.liveSocket?.close(); } catch { /* ignore */ }
    state.aiSocket = null;
    state.liveSocket = null;
    try { state.wss?.close(); } catch { /* ignore */ }
    try { state.server?.close(); } catch { /* ignore */ }
    state.wss = null;
    state.server = null;
    state.port = 0;
  }

  return {
    version: BRIDGE_VERSION,
    ensureStarted,
    writeRuntimeConfig,
    invoke,
    recentLiveFor,
    getStatus,
    updateDeps,
    close
  };
}
