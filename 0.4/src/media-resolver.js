// 自包含媒体安全下载与 QQNT 直链续期解析层。
//
// 职责：
//   1. SSRF 安全的图片/视频下载（DNS 固定 + 逐跳重定向校验 + 浏览锁定 + Fake-IP 域名放行）：
//      本机 Clash/Mihomo TUN Fake-IP 模式会把外部域名解析成 198.18.0.0/15；
//      本模块对合法外部域名的 DNS 解析结果放行 198.18.0.0/15，同时继续拦截字面量 IP 与真实内网/环回地址。
//   2. QQNT 媒体直链 rkey 过期自动续期：
//      - 图片：本地路径 / file:/// 受控收藏目录 → 原 URL → get_image → get_file → get_msg → 历史消息接口
//      - 视频：本地路径 / 缓存 → get_file → 原 URL → get_group_msg_history / get_friend_msg_history → 流式落盘
//   3. 图片/GIF 转模型多模态部件前的统一处理：静态大图缩放、无 videoModel 时禁用 video_url 路由。
//
// 注意：刻意不依赖 safe-fetch.js，使运行中进程热重载新插件时可直接加载本新模块并立即生效。
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { DATA_DIR, getConfig } from './config.js';
import { unquoteJsonString, formatClockTime } from './util.js';
import { skillManager } from './skills/manager.js';
import { detectMime, mimeToExt } from './image-type.js';
import { compressImage } from './image-compress.js';
import { isGifBuffer, gifToVideoDataUrl, resolveGifRoute, gifFirstFrameDataUrl } from './gif-to-video.js';
import { localStickerPath } from './sticker-manager.js';
import { locateFfmpeg, probeMediaInfo } from './ffmpeg-locator.js';

const dnsLookup = dns.promises.lookup;
const MAX_REDIRECTS = 5;

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  if (lower.startsWith('::ffff:') || lower.startsWith('::') || lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  return null;
}

/** 识别 Clash/Mihomo TUN Fake-IP 段（198.18.0.0/15，含内嵌 IPv4）。 */
export function isTunFakeIp(ip) {
  const raw = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return false;
  const h = raw.includes(':') ? parseEmbeddedIpv4(raw) : raw;
  if (!h || net.isIP(h) !== 4) return false;
  const parts = h.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

/** 判定内网 / 环回 / 链路本地 / 保留 IP（与 safe-fetch 口径一致）。 */
export function isPrivateIp(ip) {
  const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  const embedded = h.includes(':') ? parseEmbeddedIpv4(h) : null;
  if (embedded) return isPrivateIp(embedded);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }
  return false;
}

function normalizeDomain(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s.includes('://') ? s : `http://${s}`);
    return u.hostname.toLowerCase().replace(/^\.+|\.+$/g, '');
  } catch {
    return '';
  }
}

function currentBrowseLockState() {
  const lock = getConfig().security?.browseLock || {};
  const enabled = lock.enabled === true;
  const domains = (Array.isArray(lock.hosts) ? lock.hosts : []).map(normalizeDomain).filter(Boolean);
  return { enabled, domains };
}

function checkBrowseLockHost(rawUrl, state = currentBrowseLockState()) {
  if (!state.enabled) return { enabled: false, host: '', allowed: true };
  let host = '';
  try {
    host = new URL(String(rawUrl ?? '')).hostname.toLowerCase().replace(/^\.+|\.+$/g, '');
  } catch {
    return { enabled: true, host: '', allowed: false };
  }
  if (!host || !state.domains.length) return { enabled: true, host, allowed: false };
  const allowed = state.domains.some((d) => host === d || host.endsWith(`.${d}`));
  return { enabled: true, host, allowed };
}

async function lookupWithTimeout(hostname) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS 解析超时')), 5000);
  });
  return Promise.race([dnsLookup(hostname, { all: true, verbatim: true }), timeout]).finally(() => clearTimeout(timer));
}

async function resolveSafeHost(hostname, { allowPrivate = false } = {}) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) throw new Error('主机名为空');
  if (!allowPrivate && (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local'))) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (!allowPrivate && isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return h;
  }
  let addresses;
  try {
    addresses = await lookupWithTimeout(h);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  if (!allowPrivate) {
    for (const { address } of addresses) {
      if (isPrivateIp(address) && !isTunFakeIp(address)) {
        throw new Error('域名解析到内网/本机地址，已阻止');
      }
    }
  }
  return addresses[0].address;
}

async function validateMediaFetchUrl(raw, { allowPrivate = false } = {}) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const ip = await resolveSafeHost(url.hostname, { allowPrivate });
  return { url, ip };
}

/** 校验公共媒体地址（禁止内网与字面量 Fake-IP，允许外部域名经 TUN Fake-IP 解析）。 */
export async function validatePublicMediaUrl(raw, { allowPrivate = undefined } = {}) {
  const allow = allowPrivate !== undefined
    ? Boolean(allowPrivate)
    : (getConfig().security?.allowPrivateImageHosts === true);
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('图片地址不合法');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只允许 http(s) 图片地址');
  if (allow) return url.toString();
  const { url: safeUrl } = await validateMediaFetchUrl(url.toString(), { allowPrivate: false });
  return safeUrl.toString();
}

function readBoundedBinary(res, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    res.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      chunks.push(chunk);
      if (total >= maxBytes) {
        try { res.destroy(); } catch { /* ignore */ }
        finish(resolve, Buffer.concat(chunks).subarray(0, maxBytes));
      }
    });
    res.on('end', () => finish(resolve, Buffer.concat(chunks)));
    res.on('error', (err) => finish(reject, err));
  });
}

function requestBinaryOnce(url, ip, { maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const port = url.port || (url.protocol === 'https:' ? 443 : 80);
    const req = mod.request({
      hostname: ip,
      port,
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        host: url.host,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) qq-agent/1.0',
        accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9'
      },
      servername: url.protocol === 'https:' ? url.hostname : undefined,
      rejectUnauthorized: url.protocol === 'https:',
      timeout: timeoutMs
    }, (res) => {
      const statusCode = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        res.resume();
        resolve({ statusCode, redirect: String(res.headers.location || '') });
        return;
      }
      if (statusCode !== 200) {
        // 读取少量错误体以便上层判断是否属于直链过期（如 -5503007）
        const dec = new StringDecoder('utf8');
        let preview = '';
        res.on('data', (c) => { if (preview.length < 300) preview += dec.write(c); });
        res.on('end', () => {
          preview += dec.end();
          resolve({ statusCode, errorText: preview.slice(0, 300), contentType: String(res.headers['content-type'] || '') });
        });
        res.on('error', () => resolve({ statusCode, errorText: '', contentType: '' }));
        return;
      }
      readBoundedBinary(res, maxBytes)
        .then((body) => resolve({ statusCode, body, contentType: String(res.headers['content-type'] || '') }))
        .catch(reject);
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时：${url.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

function requestToFileOnce(url, ip, dest, { limit, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const port = url.port || (url.protocol === 'https:' ? 443 : 80);
    const req = mod.request({
      hostname: ip,
      port,
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        host: url.host,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) qq-agent/1.0',
        accept: '*/*',
        'accept-language': 'zh-CN,zh;q=0.9'
      },
      servername: url.protocol === 'https:' ? url.hostname : undefined,
      rejectUnauthorized: url.protocol === 'https:',
      timeout: timeoutMs
    }, (res) => {
      const statusCode = res.statusCode || 0;
      const contentType = String(res.headers['content-type'] || '');
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        res.resume();
        resolve({ statusCode, redirect: String(res.headers.location || ''), bytes: 0, contentType });
        return;
      }
      if (statusCode !== 200) {
        res.resume();
        resolve({ statusCode, bytes: 0, contentType });
        return;
      }
      let total = 0;
      let settled = false;
      let overLimit = false;
      const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { res.destroy(); } catch { /* ignore */ }
        try { out.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      const out = fs.createWriteStream(dest, { flags: 'w' });
      res.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total >= limit) {
          overLimit = true;
          try { res.destroy(); } catch { /* ignore */ }
          out.end();
          finish({ statusCode, bytes: total, contentType, overLimit });
          return;
        }
        if (!out.write(chunk)) {
          res.pause();
          out.once('drain', () => res.resume());
        }
      });
      res.on('end', () => {
        if (!settled) out.end(() => finish({ statusCode, bytes: total, contentType, overLimit }));
      });
      res.on('error', fail);
      out.on('error', fail);
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时：${url.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 安全下载二进制数据到内存（支持 Fake-IP 域名解析放行 + 逐跳 SSRF 校验）。
 * 兼容两种传参形态：
 *   - safeDownloadBuffer(url, maxBytes, opts)
 *   - safeDownloadBuffer(url, { maxBytes, timeoutMs, browseLocked })
 */
export async function safeDownloadBuffer(urlString, maxOrOpts = {}, maybeOpts = {}) {
  const maxBytes = typeof maxOrOpts === 'number'
    ? Math.max(1, maxOrOpts)
    : Math.max(1, Number(maxOrOpts?.maxBytes) || 15 * 1024 * 1024);
  const opts = typeof maxOrOpts === 'number' ? (maybeOpts || {}) : (maxOrOpts || {});
  const timeoutMs = Math.max(3000, Number(opts.timeoutMs) || 25000);
  const browseLocked = opts.browseLocked === true;

  const lock = browseLocked ? checkBrowseLockHost(urlString) : { enabled: false, allowed: true, host: '' };
  if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);

  const allowPrivate = getConfig().security?.allowPrivateImageHosts === true;
  let { url, ip } = await validateMediaFetchUrl(urlString, { allowPrivate });
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestBinaryOnce(url, ip, { maxBytes, timeoutMs });
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      if (browseLocked) {
        const nl = checkBrowseLockHost(next);
        if (!nl.allowed) throw new Error(`浏览锁定：重定向目标 ${nl.host || '未知'} 不在允许的域名清单内`);
      }
      ({ url, ip } = await validateMediaFetchUrl(next, { allowPrivate }));
      continue;
    }
    if (result.statusCode !== 200) {
      throw new Error(`HTTP ${result.statusCode}${result.errorText ? `：${result.errorText}` : ''}`);
    }
    return { buffer: result.body, contentType: result.contentType, url: url.toString() };
  }
  throw new Error('重定向次数过多，已停止');
}

/**
 * 安全流式下载文件到磁盘（失败自动清理残留文件）。
 */
export async function safeDownloadToFile(urlString, destPath, maxBytes = 200 * 1024 * 1024, { timeoutMs = 45000, browseLocked = false } = {}) {
  const dest = String(destPath || '').trim();
  if (!dest) throw new Error('缺少目标文件路径');
  const limit = Math.max(1, Number(maxBytes) || 200 * 1024 * 1024);

  const lock = browseLocked ? checkBrowseLockHost(urlString) : { enabled: false, allowed: true, host: '' };
  if (!lock.allowed) throw new Error(`浏览锁定：${lock.host || '该地址'} 不在允许的域名清单内`);

  const allowPrivate = getConfig().security?.allowPrivateImageHosts === true;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let ok = false;
  try {
    let { url, ip } = await validateMediaFetchUrl(urlString, { allowPrivate });
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const r = await requestToFileOnce(url, ip, dest, { limit, timeoutMs });
      if (r.redirect !== undefined) {
        if (!r.redirect) throw new Error(`重定向缺少 Location: ${r.statusCode}`);
        const next = new URL(r.redirect, url).toString();
        if (browseLocked) {
          const nl = checkBrowseLockHost(next);
          if (!nl.allowed) throw new Error(`浏览锁定：重定向目标 ${nl.host || '未知'} 不在允许的域名清单内`);
        }
        ({ url, ip } = await validateMediaFetchUrl(next, { allowPrivate }));
        continue;
      }
      if (r.statusCode !== 200) throw new Error(`HTTP ${r.statusCode}`);
      if (r.bytes === 0) throw new Error('下载内容为空');
      if (r.overLimit || r.bytes >= limit) throw new Error(`文件达到大小上限（${limit} 字节），已中止`);
      ok = true;
      return { bytes: r.bytes, contentType: r.contentType, url: url.toString() };
    }
    throw new Error('重定向次数过多，已停止');
  } finally {
    if (!ok) {
      try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    }
  }
}

function readLocalFileIfValid(p) {
  const s = String(p || '').trim();
  if (!s) return null;
  try {
    if (fs.existsSync(s) && fs.statSync(s).isFile()) {
      const buf = fs.readFileSync(s);
      return buf.length ? buf : null;
    }
  } catch { /* ignore */ }
  return null;
}

function decodeDataImageUrl(raw) {
  const s = String(raw || '').trim();
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
  if (!m) return null;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  return buf.length ? { buffer: buf, contentType: m[1].toLowerCase() } : null;
}

function pickSegmentsFromMsg(msg, kind, fileHint = '') {
  const segs = Array.isArray(msg?.message) ? msg.message : [];
  const matched = segs
    .filter((s) => s && s.type === kind && s.data)
    .map((s) => ({
      file: String(s.data.file ?? '').trim(),
      url: String(s.data.url ?? '').trim(),
      path: String(s.data.path ?? '').trim()
    }));
  if (!fileHint || matched.length <= 1) return matched;
  const exact = matched.filter((x) => x.file === fileHint);
  const rest = matched.filter((x) => x.file !== fileHint);
  return [...exact, ...rest];
}

function parseChatKey(chatKey) {
  const m = /^(group|private):(\d+)$/.exec(String(chatKey || '').trim());
  if (!m) return null;
  return { kind: m[1], id: Number(m[2]) };
}

async function fetchHistoryMessages(onebot, chatKey, messageId = null) {
  if (!onebot?.call) return [];
  const chat = parseChatKey(chatKey);
  if (!chat) return [];
  const action = chat.kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
  const idField = chat.kind === 'group' ? { group_id: chat.id } : { user_id: chat.id };

  const extractList = (ret) => {
    if (Array.isArray(ret)) return ret;
    if (Array.isArray(ret?.messages)) return ret.messages;
    if (Array.isArray(ret?.list)) return ret.list;
    return [];
  };

  const midNum = messageId !== null && messageId !== undefined && String(messageId).trim() !== ''
    ? Number(messageId)
    : NaN;

  if (Number.isFinite(midNum)) {
    try {
      const ret = await onebot.call(action, { ...idField, message_id: midNum, count: 3, reverse_order: true });
      const list = extractList(ret);
      if (list.length) return list;
    } catch { /* fallback below */ }
  }
  try {
    const ret = await onebot.call(action, { ...idField, count: 20, reverse_order: true });
    return extractList(ret);
  } catch {
    return [];
  }
}

/**
 * 解析并下载图片（自动兼容本地文件、受控收藏路径及 QQNT rkey 过期续期）。
 * @returns {Promise<{buffer: Buffer, contentType: string, resolvedUrl: string, refreshed: boolean}>}
 */
export async function resolveAndDownloadImage(mediaOrUrl, { onebot = null, chatKey = '', messageId = null } = {}) {
  const item = (typeof mediaOrUrl === 'string' || !mediaOrUrl)
    ? { url: String(mediaOrUrl || '').trim(), file: '', path: '' }
    : {
        url: String(mediaOrUrl.url || '').trim(),
        file: String(mediaOrUrl.file || '').trim(),
        path: String(mediaOrUrl.path || '').trim(),
        localFile: String(mediaOrUrl.localFile || '').trim()
      };

  // 0. 显式 data:image/ 内联图片
  const inline = decodeDataImageUrl(item.url);
  if (inline) return { ...inline, resolvedUrl: item.url, refreshed: false };

  // 1. 消息携带的本地缓存 path 或受控收藏表情 file:/// 目录
  if (item.path) {
    const buf = readLocalFileIfValid(item.path);
    if (buf) return { buffer: buf, contentType: detectMime(buf) || 'image/jpeg', resolvedUrl: item.url, refreshed: false };
  }
  for (const uri of [item.url, item.localFile]) {
    if (uri && uri.toLowerCase().startsWith('file:///')) {
      const healed = localStickerPath(uri);
      const buf = healed ? readLocalFileIfValid(healed) : null;
      if (buf) {
        return {
          buffer: buf,
          contentType: detectMime(buf) || 'image/jpeg',
          resolvedUrl: `file:///${healed.replace(/\\/g, '/')}`,
          refreshed: false
        };
      }
    }
  }

  let firstError = null;
  const triedUrls = new Set();
  const tryHttp = async (candidateUrl, refreshed = false) => {
    const u = String(candidateUrl || '').trim();
    if (!/^https?:\/\//i.test(u) || triedUrls.has(u)) return null;
    triedUrls.add(u);
    try {
      const { buffer, contentType, url } = await safeDownloadBuffer(u, 15 * 1024 * 1024);
      if (buffer?.length) {
        return { buffer, contentType: contentType || detectMime(buffer) || 'image/jpeg', resolvedUrl: url || u, refreshed };
      }
    } catch (error) {
      if (!firstError) firstError = error;
    }
    return null;
  };

  // 2. 先试当前记录里的 http(s) 直链
  if (item.url) {
    if (item.url.toLowerCase().startsWith('file:///')) {
      firstError = new Error('本地收藏表情图片文件不存在或不在受控目录中');
    } else {
      const hit = await tryHttp(item.url, false);
      if (hit) return hit;
    }
  }

  // 3. 直链失效（如 rkey 过期）→ 通过 OneBot 协议端刷新
  if (onebot?.call) {
    const probeFileKey = async (fileKey) => {
      if (!fileKey) return null;
      for (const action of ['get_image', 'get_file']) {
        try {
          const ret = await onebot.call(action, { file: String(fileKey) });
          const localBuf = readLocalFileIfValid(ret?.file);
          if (localBuf) {
            return {
              buffer: localBuf,
              contentType: detectMime(localBuf) || 'image/jpeg',
              resolvedUrl: String(ret?.url || item.url || ''),
              refreshed: true
            };
          }
          if (ret?.url) {
            const hit = await tryHttp(ret.url, true);
            if (hit) return hit;
          }
        } catch { /* 试下一个接口 */ }
      }
      return null;
    };

    if (item.file) {
      const hit = await probeFileKey(item.file);
      if (hit) return hit;
    }

    const inspectMsg = async (msg) => {
      for (const seg of pickSegmentsFromMsg(msg, 'image', item.file)) {
        const localBuf = readLocalFileIfValid(seg.path);
        if (localBuf) {
          return {
            buffer: localBuf,
            contentType: detectMime(localBuf) || 'image/jpeg',
            resolvedUrl: seg.url || item.url,
            refreshed: true
          };
        }
        if (seg.url) {
          const hit = await tryHttp(seg.url, true);
          if (hit) return hit;
        }
        if (seg.file && seg.file !== item.file) {
          const hit = await probeFileKey(seg.file);
          if (hit) return hit;
        }
      }
      return null;
    };

    if (messageId !== null && messageId !== undefined && String(messageId).trim() !== '') {
      try {
        const msg = await onebot.call('get_msg', { message_id: Number(messageId) });
        const hit = await inspectMsg(msg);
        if (hit) return hit;
      } catch { /* fallback to history */ }

      const history = await fetchHistoryMessages(onebot, chatKey, messageId);
      const exact = history.find((m) => String(m?.message_id) === String(messageId));
      if (exact) {
        const hit = await inspectMsg(exact);
        if (hit) return hit;
      }
      if (item.file) {
        for (const m of history) {
          const segs = pickSegmentsFromMsg(m, 'image', item.file).filter((s) => s.file === item.file);
          for (const seg of segs) {
            if (seg.url) {
              const hit = await tryHttp(seg.url, true);
              if (hit) return hit;
            }
          }
        }
      }
    }
  }

  throw firstError || new Error('无法获取图片内容（直链已过期且协议端未提供有效缓存）');
}

/**
 * 解析并流式下载视频到本地路径（自动走 get_file / 历史消息接口续期 QQNT rkey）。
 * 任何失败抛出 Error。
 */
export async function resolveAndDownloadVideo(media, {
  onebot = null,
  chatKey = '',
  messageId = null,
  cacheDir = '',
  maxBytes = 200 * 1024 * 1024,
  timeoutMs = 45000
} = {}) {
  const m = media || {};
  const dir = cacheDir || path.join(DATA_DIR, 'video-cache');

  // 0. 消息直接带本地 path
  if (m.path && fs.existsSync(String(m.path)) && fs.statSync(String(m.path)).isFile()) {
    return String(m.path);
  }

  // 确定性缓存键（存在且有效时直接复用；剔除易变的 ?rkey= 参数）
  const baseUrlId = m.url ? String(m.url).split('?')[0] : '';
  const cacheIdentity = `${chatKey || ''}|${messageId ?? ''}|${m.file || baseUrlId || ''}`;
  const hash = createHash('sha1').update(cacheIdentity).digest('hex').slice(0, 16);
  const cachedPath = path.join(dir, `v_${hash}.mp4`);
  try {
    if ((m.file || messageId != null) && fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 1024) {
      return cachedPath;
    }
  } catch { /* ignore */ }

  const downloadToCache = async (candidateUrl) => {
    const u = String(candidateUrl || '').trim();
    if (!/^https?:\/\//i.test(u)) return null;
    fs.mkdirSync(dir, { recursive: true });
    const tmpDest = path.join(dir, `v_${hash}_${Date.now().toString(36)}.part`);
    try {
      await safeDownloadToFile(u, tmpDest, maxBytes, { timeoutMs });
      if (fs.existsSync(tmpDest) && fs.statSync(tmpDest).size > 0) {
        try {
          fs.renameSync(tmpDest, cachedPath);
          return cachedPath;
        } catch {
          return tmpDest;
        }
      }
    } catch {
      try { fs.rmSync(tmpDest, { force: true }); } catch { /* ignore */ }
    }
    return null;
  };

  // 1. OneBot get_file 尝试本地缓存（部分协议端支持）
  if (onebot?.call && m.file) {
    for (const action of ['get_file', 'get_video', 'get_image']) {
      try {
        const ret = await onebot.call(action, { file: String(m.file) });
        const local = ret?.file && fs.existsSync(String(ret.file)) && fs.statSync(String(ret.file)).isFile()
          ? String(ret.file)
          : '';
        if (local) return local;
        if (ret?.url) {
          const dl = await downloadToCache(ret.url);
          if (dl) {
            m.url = String(ret.url);
            return dl;
          }
        }
      } catch { /* try next */ }
    }
  }

  // 2. 尝试现有 url 直链下载
  const triedUrls = new Set();
  if (m.url && /^https?:\/\//i.test(String(m.url))) {
    triedUrls.add(String(m.url));
    const dl = await downloadToCache(m.url);
    if (dl) return dl;
  }

  // 3. 直链失效（如 rkey 过期）→ OneBot 协议端 历史消息接口触发 populateUrl 刷新最新视频链接
  if (onebot?.call) {
    const inspectVideoMsg = async (msg) => {
      for (const seg of pickSegmentsFromMsg(msg, 'video', m.file)) {
        if (seg.path && fs.existsSync(seg.path) && fs.statSync(seg.path).isFile()) return seg.path;
        if (seg.url && !triedUrls.has(seg.url)) {
          triedUrls.add(seg.url);
          const dl = await downloadToCache(seg.url);
          if (dl) {
            m.url = seg.url;
            return dl;
          }
        }
      }
      return null;
    };

    const history = await fetchHistoryMessages(onebot, chatKey, messageId);
    if (messageId !== null && messageId !== undefined && String(messageId).trim() !== '') {
      const exact = history.find((item) => String(item?.message_id) === String(messageId));
      if (exact) {
        const hit = await inspectVideoMsg(exact);
        if (hit) return hit;
      }
    }
    if (m.file) {
      for (const item of history) {
        const matched = pickSegmentsFromMsg(item, 'video', m.file).filter((s) => s.file === m.file);
        for (const seg of matched) {
          if (seg.url && !triedUrls.has(seg.url)) {
            triedUrls.add(seg.url);
            const dl = await downloadToCache(seg.url);
            if (dl) {
              m.url = seg.url;
              return dl;
            }
          }
        }
      }
    }
    if (messageId !== null && messageId !== undefined && String(messageId).trim() !== '') {
      try {
        const msg = await onebot.call('get_msg', { message_id: Number(messageId) });
        const hit = await inspectVideoMsg(msg);
        if (hit) return hit;
      } catch { /* ignore */ }
    }
  }

  throw new Error('无法获取视频文件（OneBot 无缓存且 url 下载失败）');
}

function runFfmpegBuffer(ffmpeg, args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch {
      return finish(false);
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(false); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); finish(false); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

async function fallbackCompressWithFfmpeg(buffer, { maxDim = 1568, quality = 4 } = {}) {
  const ffmpeg = locateFfmpeg();
  if (!ffmpeg) return null;
  const mime = detectMime(buffer) || 'image/jpeg';
  const stamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpIn = path.join(os.tmpdir(), `qqa_mr_in_${stamp}${mimeToExt(mime)}`);
  const tmpOut = path.join(os.tmpdir(), `qqa_mr_out_${stamp}.jpg`);
  try {
    fs.writeFileSync(tmpIn, buffer);
    const info = await probeMediaInfo(tmpIn);
    const isGif = isGifBuffer(buffer);
    const tooBig = buffer.length > 4 * 1024 * 1024 || (info.width > maxDim || info.height > maxDim);
    if (!tooBig && !isGif) return null;
    const args = ['-y'];
    if (isGif) args.push('-ignore_loop', '0');
    args.push('-i', tmpIn, '-frames:v', '1',
      '-vf', `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
      '-q:v', String(quality), tmpOut);
    const ok = await runFfmpegBuffer(ffmpeg, args, 25000);
    if (ok && fs.existsSync(tmpOut)) {
      const out = fs.readFileSync(tmpOut);
      if (out.length && (out.length < buffer.length || out.length <= 4 * 1024 * 1024)) {
        return { buffer: out, mime: 'image/jpeg', compressed: true };
      }
    }
  } catch { /* ignore */ }
  finally {
    try { fs.unlinkSync(tmpIn); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
  }
  return null;
}

/**
 * 把下载到的图片字节转为适合多模态模型读取的 dataUrl 或 video 部件描述。
 * 规则：仅当开启 api.video 且配置了非空 api.videoModel 时，才把 GIF 转为 mp4 video_url。
 */
export async function loadImageBufferForModel(buffer, contentType = 'image/jpeg') {
  if (!buffer || !buffer.length) throw new Error('图片内容为空');
  const cfg = getConfig();
  const hasVideoModel = Boolean(String(cfg.api?.videoModel || '').trim());
  const route = resolveGifRoute({
    vision: cfg.api?.vision !== false,
    video: cfg.api?.video === true && hasVideoModel
  });

  if (isGifBuffer(buffer) && route === 'video') {
    const video = await gifToVideoDataUrl(buffer);
    if (video) {
      return {
        dataUrl: '',
        gifVideo: {
          dataUrl: video.dataUrl,
          frames: video.frames,
          width: video.width,
          height: video.height
        }
      };
    }
  }

  // 超大 GIF（>4MB）若直接发 base64 易被网关拒收，抽取首帧压缩成 JPEG；普通 GIF 按 image/gif 原样保留
  if (isGifBuffer(buffer)) {
    if (buffer.length > 4 * 1024 * 1024) {
      const jpg = await fallbackCompressWithFfmpeg(buffer, { maxDim: 1024, quality: 4 });
      if (jpg) {
        return {
          dataUrl: `data:${jpg.mime};base64,${jpg.buffer.toString('base64')}`,
          isGif: false,
          gifBuffer: buffer
        };
      }
      const pngUrl = await gifFirstFrameDataUrl(buffer);
      if (pngUrl) {
        return { dataUrl: pngUrl, isGif: false, gifBuffer: buffer };
      }
    }
    return {
      dataUrl: `data:image/gif;base64,${buffer.toString('base64')}`,
      isGif: true,
      gifBuffer: buffer
    };
  }

  let compressed = await compressImage(buffer);
  // 若旧进程内 image-compress 未找到 ffmpeg 而未压缩超大图，再用新定位器兜底压缩
  if (!compressed.compressed && buffer.length > 512 * 1024) {
    const fallback = await fallbackCompressWithFfmpeg(buffer);
    if (fallback) compressed = fallback;
  }

  const ctRaw = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ctMime = /^image\/[a-z0-9.+-]+$/.test(ctRaw) ? ctRaw : '';
  const mime = compressed.compressed ? compressed.mime : (detectMime(buffer) || ctMime || 'image/jpeg');
  return {
    dataUrl: `data:${mime};base64,${compressed.buffer.toString('base64')}`,
    isGif: mime === 'image/gif',
    gifBuffer: null
  };
}

// ───────────────────────────── 工具与视频执行共享实现 ─────────────────────────────

export const VIDEO_MODES = ['auto', 'native', 'frames', 'off'];

/** 决定视频读取路由（纯函数）。 */
export function resolveVideoRoute({ mode = 'auto', videoModel = '', framesOk = false, hasUrl = false } = {}) {
  const m = VIDEO_MODES.includes(String(mode)) ? String(mode) : 'auto';
  const omni = Boolean(String(videoModel || '').trim());

  if (m === 'off') return { route: 'meta', reason: 'videoMode=off：只读元信息，不喂画面' };

  if (m === 'native') {
    return hasUrl
      ? { route: 'native', reason: 'videoMode=native：按原生视频输入发送' }
      : { route: 'meta', reason: 'videoMode=native，但这条视频没有可用的 http(s) 地址' };
  }

  if (m === 'frames') {
    return framesOk
      ? { route: 'frames', reason: 'videoMode=frames：抽帧成图片' }
      : { route: 'meta', reason: 'videoMode=frames，但抽帧不可用（未见 ffmpeg 或 Skill 已关闭）' };
  }

  if (omni && hasUrl) return { route: 'native', reason: 'auto：已配置视频专用模型，按原生视频输入发送' };
  if (framesOk) return { route: 'frames', reason: 'auto：未配置视频专用模型，改用抽帧' };
  return { route: 'meta', reason: 'auto：既没有视频专用模型，抽帧也不可用，只读元信息' };
}

function okResult(payload) {
  return { content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 1) };
}

function errResult(message) {
  return { content: `错误：${message}`, isError: true };
}

function midHintFor(ctx) {
  const mids = (ctx?.store?.recent?.(ctx.chatKey, { limit: 60 }) || [])
    .map((m) => m.mid)
    .filter((v) => v !== null && v !== undefined && String(v) !== '');
  const uniq = [...new Set(mids.map(String))].slice(-8);
  return uniq.length
    ? `消息 id 只能用聊天记录里每条消息前的 #数字（最近可见：${uniq.join(' ')}），不要自己编`
    : '聊天记录里还没有带 #id 的消息';
}

function imagePartsList(text, dataUrls) {
  const parts = [{ type: 'text', text }];
  for (const url of dataUrls) parts.push({ type: 'image_url', image_url: { url } });
  return parts;
}

/** 把图片/GIF-video 结果封装成多模态工具输出 parts。 */
export function buildImageOrVideoToolResult(text, results) {
  const parts = [{ type: 'text', text }];
  const gifAsImage = [];
  for (const r of results) {
    if (r?.gifVideo) {
      parts.push({ type: 'video_url', video_url: { url: r.gifVideo.dataUrl } });
    } else {
      parts.push({ type: 'image_url', image_url: { url: r.dataUrl } });
      if (r?.isGif) gifAsImage.push(r);
    }
  }
  if (gifAsImage.length) {
    parts[0].text += `\n（其中 ${gifAsImage.length} 张是 GIF 动图，按原图发送：部分模型只能看到第一帧，读不了时会自动换成首帧重试）`;
  }
  return { content: parts, videoCount: parts.filter((p) => p.type === 'video_url').length };
}

async function transcodeVideoMax480(filePath) {
  const ffmpeg = locateFfmpeg();
  if (!ffmpeg) return null;
  const stamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpOut = path.join(os.tmpdir(), `qqa_vt_${stamp}.mp4`);
  try {
    const ok = await runFfmpegBuffer(ffmpeg, [
      '-y',
      '-i', filePath,
      '-vf', "scale='min(480,iw)':'min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=24",
      '-an',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-fs', '20M',
      tmpOut
    ], 120000);
    if (!ok || !fs.existsSync(tmpOut)) return null;
    const out = fs.readFileSync(tmpOut);
    if (!out.length || out.length > 20 * 1024 * 1024) return null;
    return `data:video/mp4;base64,${out.toString('base64')}`;
  } catch {
    return null;
  } finally {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { /* ignore */ }
  }
}

function buildVideoNote(out, { hasFile }) {
  if (!hasFile) {
    return '无法获取视频文件（OneBot 无缓存且 url 下载失败）。只能告诉你这条消息带了一个视频。';
  }
  const bits = [];
  if (out.durationSec) bits.push(`时长 ${out.durationSec.toFixed(1)} 秒`);
  if (out.width && out.height) bits.push(`${out.width}×${out.height}`);
  if (out.sizeBytes) bits.push(`${(out.sizeBytes / 1024 / 1024).toFixed(1)}MB`);
  const head = bits.length ? `视频信息：${bits.join('，')}。` : '已获取视频文件，但读不到详细元信息。';

  if (out.route === 'native') {
    return `${head}画面已作为**视频**发给多模态模型（原生视频输入）。`;
  }
  if (out.route === 'frames' && out.frames?.length) {
    return `${head}已从中抽取 ${out.frames.length} 张画面截图供你查看。注意这是截图不是连续视频，帧与帧之间的过程你看不到。`;
  }
  if (out.route === 'meta') {
    const why = out.routeReason || '当前配置不喂画面';
    return `${head}本次不提供画面（${why}）。`;
  }
  return head;
}

/**
 * 统一视频探测实现（供 VideoReader.prototype.probe 与热补丁共用）。
 */
export async function probeVideoWithReader(videoReader, media, { count = 0, chatKey = '', messageId = null } = {}) {
  const cfg = getConfig();
  const out = { note: '', route: 'meta', routeReason: '' };

  const filePath = await resolveAndDownloadVideo(media, {
    onebot: videoReader?.onebot || null,
    chatKey,
    messageId
  }).catch(() => null);
  const hasFile = Boolean(filePath && fs.existsSync(filePath));

  if (hasFile) {
    const meta = await probeMediaInfo(filePath);
    Object.assign(out, meta);
  }

  const framesOk = hasFile && Boolean(await videoReader?.framesAvailable?.());
  const hasUrl = /^https?:\/\//i.test(String(media?.url || ''));
  const routeInfo = resolveVideoRoute({
    mode: cfg.api?.videoMode,
    videoModel: cfg.api?.videoModel,
    framesOk,
    hasUrl
  });
  out.route = routeInfo.route;
  out.routeReason = routeInfo.reason;

  if (routeInfo.route === 'native') {
    if (cfg.api?.video === true) {
      const transcoded = hasFile ? await transcodeVideoMax480(filePath).catch(() => null) : null;
      if (transcoded) {
        out.nativeUrl = transcoded;
        out.routeReason += '；已转码 ≤480p/24fps';
      } else {
        out.nativeUrl = String(media.url);
      }
    } else {
      out.nativeUrl = String(media.url);
    }
  } else if (routeInfo.route === 'frames') {
    const providers = skillManager.getCapabilityProviders('video.frames', {});
    let extracted = { frames: [], times: [], error: providers.length ? '抽帧没有产出画面' : '抽帧 Skill 未启用' };
    for (const p of providers) {
      try {
        const r = await p.fn({ filePath, count: count || undefined, durationSec: out.durationSec });
        if (r && Array.isArray(r.frames) && r.frames.length) {
          extracted = { frames: r.frames, times: r.times || [], error: '' };
          break;
        }
        if (r?.error) {
          extracted = { frames: [], times: [], error: r.error };
          break;
        }
      } catch (error) {
        extracted = { frames: [], times: [], error: error?.message ?? String(error) };
        break;
      }
    }
    if (extracted.frames.length) {
      out.frames = extracted.frames;
      out.frameTimes = extracted.times;
    } else {
      out.route = 'meta';
      out.routeReason = `${routeInfo.reason}；但抽帧未成功：${extracted.error || '未知原因'}`;
    }
  }

  out.note = buildVideoNote(out, { hasFile });
  return out;
}

/** 统一执行：get_sticker_image */
export async function executeGetStickerImage(ctx, args) {
  try {
    let sticker = await ctx.stickers.find(args.stickerId);
    if (!sticker) return errResult(`找不到表情 ${args.stickerId}`);
    if (!sticker.url) return errResult('该表情没有图片地址');

    let dl;
    try {
      dl = await resolveAndDownloadImage(sticker, { onebot: ctx.onebot });
    } catch (firstErr) {
      // 远端 QQ 收藏直链可能过期：强制 sync(true) 拉取最新列表再重试一次
      if (!String(sticker.url).toLowerCase().startsWith('file:///') && typeof ctx.stickers.sync === 'function') {
        try {
          await ctx.stickers.sync(true);
          const refreshedSticker = await ctx.stickers.find(args.stickerId);
          if (refreshedSticker?.url) {
            sticker = refreshedSticker;
            dl = await resolveAndDownloadImage(sticker, { onebot: ctx.onebot });
          }
        } catch { /* fall through */ }
      }
      if (!dl) throw firstErr;
    }

    const r = await loadImageBufferForModel(dl.buffer, dl.contentType);
    const built = buildImageOrVideoToolResult(`表情 ${sticker.id}（备注：${sticker.desc || '无'}）：`, [r]);
    if (r.gifVideo) {
      built.content[0].text += `\n（这是 GIF 动图，已转成 ${r.gifVideo.frames} 帧、最长边 ${Math.max(r.gifVideo.width, r.gifVideo.height) || '≤480'}px 的视频输入，画面按视频发给模型）`;
    }
    return built;
  } catch (error) {
    return errResult(error?.message ?? error);
  }
}

/** 统一执行：get_message_images */
export async function executeGetMessageImages(ctx, args) {
  try {
    const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
    if (!entry) return errResult(`当前会话找不到消息 ${args.messageId}。${midHintFor(ctx)}`);
    const mediaList = (entry.media || []).filter((m) => m.kind === 'image' && (m.url || m.file || m.path));
    if (!mediaList.length) return okResult(`消息 ${args.messageId} 没有可查看的图片`);
    const results = [];
    const failed = [];
    for (const m of mediaList) {
      try {
        const dl = await resolveAndDownloadImage(m, {
          onebot: ctx.onebot,
          chatKey: ctx.chatKey,
          messageId: entry.mid
        });
        if (dl.resolvedUrl && /^https?:\/\//i.test(dl.resolvedUrl) && m.url !== dl.resolvedUrl) {
          m.url = dl.resolvedUrl;
        }
        results.push(await loadImageBufferForModel(dl.buffer, dl.contentType));
      } catch (e) {
        failed.push(String(e?.message ?? e));
      }
    }
    if (!results.length) return errResult(`图片获取失败：${failed.join('；')}`);
    const note = failed.length ? `（另有 ${failed.length} 张获取失败）` : '';
    const videoCount = results.filter((r) => r?.gifVideo).length;
    const imageCount = results.length - videoCount;
    const what = [
      imageCount ? `${imageCount} 张图片` : '',
      videoCount ? `${videoCount} 段视频（由 GIF 动图转换，≤480px/≤24帧）` : ''
    ].filter(Boolean).join(' + ');
    return buildImageOrVideoToolResult(`消息 ${args.messageId} 的内容${note}：${what}。`, results);
  } catch (error) {
    return errResult(error?.message ?? error);
  }
}

/** 统一执行：read_video */
export async function executeReadVideo(ctx, args) {
  try {
    const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
    if (!entry) return errResult(`在当前会话找不到消息 ${args.messageId}。${midHintFor(ctx)}`);
    const videoMedia = (entry.media || []).find((m) => m.kind === 'video');
    if (!videoMedia) return errResult('该消息没有视频（媒体里没有 video 段）');
    if (!ctx.videoReader) return errResult('视频读取服务未启用');
    const info = await ctx.videoReader.probe(videoMedia, {
      count: Number(args.frames) || 0,
      chatKey: ctx.chatKey,
      messageId: entry.mid
    });

    const metaOut = {
      messageId: entry.mid,
      durationSec: info.durationSec,
      width: info.width,
      height: info.height,
      sizeBytes: info.sizeBytes,
      format: info.format,
      route: info.route,
      routeReason: info.routeReason,
      frameCount: Array.isArray(info.frames) ? info.frames.length : 0,
      frameTimes: info.frameTimes,
      note: info.note || '已读取视频信息。'
    };
    const metaText = JSON.stringify(metaOut, null, 1);

    if (info.route === 'native' && info.nativeUrl) {
      return {
        content: [
          { type: 'text', text: `${metaText}\n\n（画面已作为视频输入发送）` },
          { type: 'video_url', video_url: { url: info.nativeUrl } }
        ]
      };
    }

    if (info.route === 'frames' && Array.isArray(info.frames) && info.frames.length) {
      return {
        content: [
          { type: 'text', text: `${metaText}\n\n（以下 ${info.frames.length} 张是抽帧截图，不是连续视频）` },
          ...info.frames.map((url) => ({ type: 'image_url', image_url: { url } }))
        ]
      };
    }

    return okResult(metaOut);
  } catch (error) {
    return errResult(error?.message ?? error);
  }
}

/** 统一执行：send_sticker */
export async function executeSendSticker(ctx, args) {
  try {
    let sticker = await ctx.stickers.find(unquoteJsonString(args.stickerId));
    if (!sticker) return errResult(`找不到表情 ${args.stickerId}，请先用 list_stickers 获取有效 id`);
    if (!sticker.url) return errResult(`表情 ${sticker.id} 没有可发送的图片地址`);
    if (typeof ctx.stickers.ensureSendable === 'function') {
      sticker = await ctx.stickers.ensureSendable(sticker);
    }
    const isLocalFile = String(sticker.url).startsWith('file:///');
    if (isLocalFile) {
      const healed = localStickerPath(sticker.url);
      if (!healed) {
        return errResult(`表情 ${sticker.id} 的本地图片已丢失（受控收藏目录里找不到它），已拒绝发送`);
      }
      sticker.url = `file:///${healed.replace(/\\/g, '/')}`;
    } else {
      try {
        await validatePublicMediaUrl(sticker.url);
      } catch (error) {
        return errResult(`表情 ${sticker.id} 的图片地址不合法，已拒绝发送：${error?.message ?? error}`);
      }
    }
    const result = await ctx.sender.sendSticker(ctx.chatKey, sticker, {
      replyToMessageId: args.replyToMessageId ?? null,
      atUserId: args.atUserId ?? null
    });
    ctx.stickers.markUsed(sticker.id, String(ctx.session.triggerText || '').slice(0, 100));
    ctx.session.sent.push({ type: 'sticker', text: `[表情包:${sticker.desc || sticker.localNote || sticker.id}]`, at: formatClockTime() });
    ctx.emit('session-update', ctx.session.id);
    return okResult({ sent: true, messageId: result?.message_id ?? null, note: '表情已发送。' });
  } catch (error) {
    return errResult(error?.message ?? error);
  }
}

/** 统一执行：send_image */
export async function executeSendImage(ctx, args) {
  try {
    const cfg = getConfig();
    const opt = cfg.security?.imageSend || {};

    const url = String(args.url ?? '').trim();
    if (!url) return errResult('url 不能为空');
    if (!/^https?:\/\//i.test(url)) {
      return errResult('只支持 http(s) 图片直链。本地文件路径不能发（那会暴露宿主文件系统）。');
    }
    ctx.sendImageState = ctx.sendImageState || { previewed: [], previews: 0, sent: 0 };
    const st = ctx.sendImageState;

    const isPreview = args.preview === true;
    const lock = cfg.security?.browseLock || {};
    const lockCheck = checkBrowseLockHost(url, currentBrowseLockState());
    const trusted = lockCheck.enabled && lockCheck.allowed && opt.skipPreviewForLockedHosts !== false;

    if (!isPreview) {
      if (opt.requirePreview !== false && !trusted && !st.previewed.includes(url)) {
        return errResult('发图前要先看一眼：先调 send_image(url, preview=true) 确认这张图合适，再调 send_image(url) 发送。');
      }
      if (st.sent >= Math.max(1, Number(opt.maxPerRun) || 3)) {
        return errResult(`本次运行已经发了 ${st.sent} 张图，达到上限（设置里可调）。`);
      }
    } else if (st.previews >= Math.max(1, Number(opt.maxPreviewsPerRun) || 5)) {
      return errResult(`本次运行预览次数已达上限（${st.previews} 次）。挑最有把握的一张直接发。`);
    }

    const maxBytes = Math.max(1, Number(opt.maxBytesMB) || 5) * 1024 * 1024;
    let buffer;
    let contentType;
    try {
      ({ buffer, contentType } = await safeDownloadBuffer(url, maxBytes, { browseLocked: !!lock.enabled }));
    } catch (error) {
      const msg = String(error?.message ?? error);
      const hint = /HTTP 404/.test(msg)
        ? '（地址可能抄错了：请从 web_fetch / search_images 返回的 images 里原样复制，不要改动路径字符；也可能是图已删除）'
        : '';
      return errResult(`图片下载失败：${msg}${hint}`);
    }
    if (!buffer || !buffer.length) return errResult('图片内容为空');

    const mime = detectMime(buffer);
    if (!mime) {
      const head = buffer.subarray(0, 200).toString('utf8').trim().toLowerCase();
      if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
        return errResult('这个地址返回的是网页（HTML），不是图片直链。先用 web_fetch 抓那页，再从它返回的 images 里挑一条直链。');
      }
      return errResult(`这个地址返回的不是图片（Content-Type: ${contentType || '未知'}）。只支持 png/jpg/gif/webp 直链。`);
    }

    const b64 = buffer.toString('base64');
    if (isPreview) {
      st.previews += 1;
      if (!st.previewed.includes(url)) st.previewed.push(url);
      let supported = true;
      try {
        for (const p of skillManager.getCapabilityProviders('image.mime-support', {})) {
          const r = p.fn({ mime });
          if (r && r.supported === false) supported = false;
          break;
        }
      } catch { /* ignore */ }

      if (!supported) {
        return okResult(`这张图是 ${mime}（约 ${Math.round(buffer.length / 1024)}KB）。当前视觉接口不支持 ${mime}，看不到画面内容，但字节已校验过是真图、QQ 里能正常显示。你觉得合适就直接调 send_image(url) 发出去（URL 照抄：${url}）。`);
      }
      return { content: imagePartsList(`这张图（${mime}，约 ${Math.round(buffer.length / 1024)}KB）——觉得合适就立刻调 send_image(url) 发出去：`, [`data:${mime};base64,${b64}`]) };
    }

    const result = await ctx.sender.sendImage(ctx.chatKey, { url, dataUrl: `base64://${b64}` }, {
      note: args.note,
      replyToMessageId: args.replyToMessageId ?? null,
      atUserId: args.atUserId ?? null
    });
    st.sent += 1;
    ctx.session.sent.push({
      type: 'image',
      text: `[图片${args.note ? `:${String(args.note).slice(0, 40)}` : ''}]`,
      at: formatClockTime()
    });
    ctx.emit('session-update', ctx.session.id);
    return okResult({ sent: true, messageId: result?.message_id ?? null, note: '图片已发送。' });
  } catch (error) {
    return errResult(error?.message ?? error);
  }
}

