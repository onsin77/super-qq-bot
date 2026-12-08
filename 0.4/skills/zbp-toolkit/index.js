// ZeroBot 趣味脚本与表情合成工具箱（LLM 型技能 / skills/zbp-toolkit）
//
// 让模型听懂自然语言并直接调用：
//   1. zbp-toolkit__run_script    —— 通过 zerobot-runner 的 /ai 隔离桥接执行 ZBP 趣味脚本
//   2. zbp-toolkit__make_meme     —— 智能适配 meme-generator（295+ 模板）或回退 ZBP 制图
//   3. zbp-toolkit__list_features —— 检索可用脚本指令与表情模板
//
// 另附 before-llm-messages 热兼容钩子：即使宿主 Electron 未重启（仍缓存旧版 prompt.js），
// 也能在热重载后立刻把旧版"反AI味阴阳怪气 / 拍一拍怼人"替换为温柔软萌引导。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.TZ !== 'Asia/Shanghai') process.env.TZ = 'Asia/Shanghai';

const BEIJING_OFFSET_MS = 8 * 3600_000;
const BJ_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad2 = (n) => String(n).padStart(2, '0');
function formatBeijingNow(ts = Date.now()) {
  const d = new Date((Number(ts) || Date.now()) + BEIJING_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}（${BJ_WEEKDAYS[d.getUTCDay()]}）`;
}
function formatBeijingClock(ts = Date.now()) {
  const d = new Date((Number(ts) || Date.now()) + BEIJING_OFFSET_MS);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

const {
  checkCommandSafety,
  normalizeZbpCommand,
  MEME_ALIASES,
  ZBP_GIF_KEYWORDS,
  searchFeatureCatalog
} = await import(`./lib/catalog.js?t=${Date.now()}`);

const TMP_MEDIA_DIR = path.join(os.tmpdir(), 'qq-agent-zbp-toolkit');
const CACHE_TTL_MS = 5 * 60_000;
const TMP_FILE_MAX_AGE_MS = 30 * 60_000;

let apiRef = null;
const memeCache = {
  port: 0,
  keysAt: 0,
  keys: [],
  infoMap: new Map() // key -> { key, keywords, params_type }
};

function cfg() {
  try { return (typeof apiRef?.config === 'function' ? apiRef.config() : apiRef?.config) || {}; } catch { return {}; }
}

function log(...args) {
  try { apiRef?.log?.(...args); } catch { /* ignore */ }
}

function ok(payload) {
  return { content: typeof payload === 'string' ? payload : JSON.stringify(payload) };
}

function err(message) {
  return { content: `错误：${message}`, isError: true };
}

function detectExt(buf) {
  if (!buf || buf.length < 12) return '.png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '.png';
}

function sweepTmpFiles() {
  try {
    if (!fs.existsSync(TMP_MEDIA_DIR)) return;
    const now = Date.now();
    for (const f of fs.readdirSync(TMP_MEDIA_DIR)) {
      const p = path.join(TMP_MEDIA_DIR, f);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > TMP_FILE_MAX_AGE_MS) fs.unlinkSync(p);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function saveTempMedia(buffer, prefix = 'zbp') {
  fs.mkdirSync(TMP_MEDIA_DIR, { recursive: true });
  sweepTmpFiles();
  const ext = detectExt(buffer);
  const file = path.join(TMP_MEDIA_DIR, `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  fs.writeFileSync(file, buffer);
  return file;
}

function fileUriToPath(uri) {
  let s = String(uri || '').trim();
  if (!s.toLowerCase().startsWith('file://')) return s;
  s = s.slice(7);
  if (s.startsWith('/') && /^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
  try { s = decodeURIComponent(s); } catch { /* ignore */ }
  return process.platform === 'win32' ? s.replace(/\//g, '\\') : s;
}

function resolveChatIdentity(ctx) {
  const kind = ctx?.kind === 'private' ? 'private' : 'group';
  let chatId = String(ctx?.chatId || '').trim();
  if (!chatId && ctx?.chatKey) {
    const parts = String(ctx.chatKey).split(':');
    chatId = parts[1] || '';
  }
  return { kind, chatId };
}

function inferActor(ctx, explicitActorId) {
  const recent = typeof ctx?.store?.recent === 'function'
    ? ctx.store.recent(ctx.chatKey, { limit: 15 })
    : [];
  const others = (Array.isArray(recent) ? recent : []).filter((m) => m && !m.self && m.senderId);
  const exp = String(explicitActorId || '').trim();
  if (/^\d{5,15}$/.test(exp)) {
    const hit = [...others].reverse().find((m) => String(m.senderId) === exp);
    return { userId: exp, name: hit?.senderName || exp };
  }
  if (ctx?.kind === 'private' && /^\d{5,15}$/.test(String(ctx?.chatId || ''))) {
    const last = others[others.length - 1];
    return { userId: String(ctx.chatId), name: last?.senderName || String(ctx.chatId) };
  }
  const atMsg = [...others].reverse().find((m) => m.atMe === true);
  const picked = atMsg || others[others.length - 1];
  return {
    userId: String(picked?.senderId || ctx?.chatId || ''),
    name: String(picked?.senderName || picked?.senderId || '群友')
  };
}

function findRecentImage(ctx, messageId) {
  if (messageId !== undefined && messageId !== null && String(messageId).trim() !== '') {
    const entry = ctx?.store?.findByMid?.(ctx.chatKey, messageId);
    const img = (entry?.media || []).find((m) => m?.kind === 'image' && (m.url || m.file));
    if (img) return img;
  }
  const recent = typeof ctx?.store?.recent === 'function'
    ? ctx.store.recent(ctx.chatKey, { limit: 15 })
    : [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    if (!m || m.self) continue;
    const img = (m.media || []).find((x) => x?.kind === 'image' && (x.url || x.file));
    if (img) return img;
  }
  return null;
}

async function callBridge(req) {
  if (!apiRef?.hasCapability?.('zerobot.bridge')) {
    return { ok: false, error: 'ZeroBot 脚本桥接（zerobot-runner）未启用，请先在插件页打开「ZeroBot 脚本机器人挂载」。' };
  }
  try {
    return await apiRef.capability('zerobot.bridge', req);
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

async function sendCapturedImageRef(ctx, ref, note) {
  const s = String(ref || '').trim();
  if (!s) return false;
  if (s.startsWith('base64://')) {
    const b64 = s.slice(9);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return false;
    const file = saveTempMedia(buf, 'zbp_img');
    await ctx.sender.sendImage(ctx.chatKey, { file, dataUrl: s }, { note });
    return true;
  }
  if (s.toLowerCase().startsWith('file://')) {
    const localPath = fileUriToPath(s);
    if (!localPath || !fs.existsSync(localPath)) return false;
    let dataUrl = '';
    try {
      const buf = fs.readFileSync(localPath);
      if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
        dataUrl = `base64://${buf.toString('base64')}`;
      }
    } catch { /* ignore */ }
    await ctx.sender.sendImage(ctx.chatKey, { file: localPath, ...(dataUrl ? { dataUrl } : {}) }, { note });
    return true;
  }
  if (/^https?:\/\//i.test(s)) {
    await ctx.sender.sendImage(ctx.chatKey, { url: s }, { note });
    return true;
  }
  // 本地绝对路径兜底
  if (fs.existsSync(s)) {
    let dataUrl = '';
    try {
      const buf = fs.readFileSync(s);
      if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
        dataUrl = `base64://${buf.toString('base64')}`;
      }
    } catch { /* ignore */ }
    await ctx.sender.sendImage(ctx.chatKey, { file: s, ...(dataUrl ? { dataUrl } : {}) }, { note });
    return true;
  }
  return false;
}

function summarizeForwardNodes(nodes) {
  const lines = [];
  for (const n of Array.isArray(nodes) ? nodes : []) {
    const content = n?.data?.content;
    if (Array.isArray(content)) {
      const segText = content.map((s) => (s.type === 'text' ? String(s.data?.text || '') : `[${s.type}]`)).join('').trim();
      if (segText) lines.push(segText);
    } else if (typeof content === 'string' && content.trim()) {
      lines.push(content.trim());
    }
  }
  return lines.join('\n').slice(0, 1200);
}

async function deliverZbpResult(ctx, res, label, { sendTextDirectly = false, autoSendMedia = true } = {}) {
  const capturedTexts = [];
  const forwardSummaries = [];
  let sentImages = 0;
  let sentMedia = 0;
  let sentForwards = 0;
  let sentTexts = 0;

  for (const msg of res.messages || []) {
    const textParts = [];
    for (const seg of msg.segments || []) {
      if (seg.type === 'text') {
        const t = String(seg.data?.text || '').trim();
        if (t) textParts.push(t);
      } else if (seg.type === 'image') {
        const ref = seg.data?.url || seg.data?.file || '';
        if (autoSendMedia && ref && typeof ctx?.sender?.sendImage === 'function') {
          try {
            const did = await sendCapturedImageRef(ctx, ref, label);
            if (did) {
              sentImages += 1;
              try {
                ctx.session?.sent?.push({ type: 'image', text: `[图片:${label}]`, at: formatBeijingClock() });
                ctx.emit?.('session-update', ctx.session?.id);
              } catch { /* ignore */ }
            }
          } catch (e) {
            log(`发送脚本产出图片失败：${e?.message ?? e}`);
          }
        }
      } else if (seg.type === 'record' || seg.type === 'music' || seg.type === 'json' || seg.type === 'video') {
        let sentOk = false;
        if (autoSendMedia && typeof ctx?.sender?.sendMedia === 'function') {
          try {
            await ctx.sender.sendMedia(ctx.chatKey, [seg], { label: `[${seg.type}:${label}]` });
            sentMedia += 1;
            sentOk = true;
            try {
              ctx.session?.sent?.push({ type: 'media', text: `[${seg.type}:${label}]`, at: formatBeijingClock() });
              ctx.emit?.('session-update', ctx.session?.id);
            } catch { /* ignore */ }
          } catch (e) {
            log(`发送脚本产出媒体(${seg.type})失败，降级文本：${e?.message ?? e}`);
          }
        }
        if (!sentOk && seg.type === 'music') {
          const d = seg.data || {};
          const songLine = [d.title, d.content, d.url || d.audio].filter(Boolean).join(' - ');
          if (songLine) textParts.push(`点歌结果：${songLine}`);
        }
      }
    }
    const joined = textParts.join('\n').trim();
    if (joined) capturedTexts.push(joined);
  }

  for (const fwd of res.forwardMessages || []) {
    const summary = summarizeForwardNodes(fwd.nodes);
    if (summary) forwardSummaries.push(summary);
    if (autoSendMedia && typeof ctx?.onebot?.call === 'function' && Array.isArray(fwd.nodes) && fwd.nodes.length) {
      try {
        const { kind, chatId } = resolveChatIdentity(ctx);
        const action = kind === 'private' ? 'send_private_forward_msg' : 'send_group_forward_msg';
        const params = kind === 'private'
          ? { user_id: Number(chatId), messages: fwd.nodes }
          : { group_id: Number(chatId), messages: fwd.nodes };
        await ctx.onebot.call(action, params);
        sentForwards += 1;
        ctx.store?.appendSelf?.(ctx.chatKey, { text: `[合并转发:${label}]`, ts: Date.now() });
        try {
          ctx.session?.sent?.push({ type: 'forward', text: `[合并转发:${label}]`, at: formatBeijingClock() });
          ctx.emit?.('session-update', ctx.session?.id);
        } catch { /* ignore */ }
      } catch (e) {
        log(`转发脚本合并消息失败：${e?.message ?? e}`);
      }
    }
  }

  const combinedText = capturedTexts.join('\n\n').trim();
  if (sendTextDirectly && combinedText && typeof ctx?.sender?.sendTextBatch === 'function') {
    const r = await ctx.sender.sendTextBatch(ctx.chatKey, [combinedText], {});
    sentTexts = r?.sent?.length || 0;
    try {
      ctx.session?.sent?.push(...(r?.sent || []).map((s) => ({ type: 'text', text: s.text, at: s.at })));
      ctx.emit?.('session-update', ctx.session?.id);
    } catch { /* ignore */ }
  }

  return {
    sentImages,
    sentMedia,
    sentForwards,
    sentTextsDirectly: sentTexts,
    capturedTexts: sendTextDirectly ? [] : capturedTexts,
    forwardSummaries
  };
}

// ── meme-generator HTTP 适配 ─────────────────────────────────────────────

async function httpFetchJson(url, options = {}) {
  const fn = typeof apiRef?.fetch === 'function' ? apiRef.fetch : globalThis.fetch;
  const res = await fn(url, { signal: AbortSignal.timeout(12_000), ...options });
  if (!res.ok) {
    let detail = '';
    try {
      const txt = await res.text();
      const j = JSON.parse(txt);
      detail = j?.detail || txt;
    } catch { /* ignore */ }
    throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
  }
  return await res.json();
}

async function httpFetchBinary(url, options = {}) {
  const fn = typeof apiRef?.fetch === 'function' ? apiRef.fetch : globalThis.fetch;
  const res = await fn(url, { signal: AbortSignal.timeout(15_000), ...options });
  if (!res.ok) {
    let detail = '';
    try {
      const txt = await res.text();
      const j = JSON.parse(txt);
      detail = j?.detail || txt;
    } catch { /* ignore */ }
    throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function ensureMemeKeys(port) {
  const now = Date.now();
  if (memeCache.port === port && memeCache.keys.length && now - memeCache.keysAt < CACHE_TTL_MS) {
    return memeCache.keys;
  }
  const keys = await httpFetchJson(`http://127.0.0.1:${port}/memes/keys`);
  if (Array.isArray(keys)) {
    memeCache.port = port;
    memeCache.keys = keys;
    memeCache.keysAt = now;
  }
  return memeCache.keys;
}

async function getMemeInfo(port, key) {
  const cacheKey = `${port}:${key}`;
  if (memeCache.infoMap.has(cacheKey)) return memeCache.infoMap.get(cacheKey);
  const info = await httpFetchJson(`http://127.0.0.1:${port}/memes/${encodeURIComponent(key)}/info`);
  memeCache.infoMap.set(cacheKey, info);
  return info;
}

async function resolveMemeKey(port, rawTemplate) {
  const raw = String(rawTemplate || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  let keys = [];
  try { keys = await ensureMemeKeys(port); } catch { keys = []; }
  const keySet = new Set(keys);

  if (MEME_ALIASES[raw] && (!keySet.size || keySet.has(MEME_ALIASES[raw]))) {
    return MEME_ALIASES[raw];
  }
  if (MEME_ALIASES[lower] && (!keySet.size || keySet.has(MEME_ALIASES[lower]))) {
    return MEME_ALIASES[lower];
  }
  if (keySet.has(raw)) return raw;
  if (keySet.has(lower)) return lower;

  // 在 meme-generator 已加载模板的 keywords 中精确/模糊匹配
  const matches = keys.filter((k) => k.toLowerCase().includes(lower));
  if (matches.length === 1) return matches[0];

  // 逐个排查关键字缓存（先命中常见词表，未命中再小批量探测 info）
  if (keys.length) {
    // 并行拉取尚未缓存的 info（限批并发 24，仅首次冷启动约 0.3s）
    const missing = keys.filter((k) => !memeCache.infoMap.has(`${port}:${k}`));
    for (let i = 0; i < missing.length; i += 24) {
      await Promise.all(missing.slice(i, i + 24).map((k) => getMemeInfo(port, k).catch(() => null)));
    }
    for (const k of keys) {
      const info = memeCache.infoMap.get(`${port}:${k}`);
      const kws = Array.isArray(info?.keywords) ? info.keywords.map((w) => String(w).toLowerCase()) : [];
      if (kws.includes(lower)) return k;
    }
    for (const k of keys) {
      const info = memeCache.infoMap.get(`${port}:${k}`);
      const kws = Array.isArray(info?.keywords) ? info.keywords.map((w) => String(w).toLowerCase()) : [];
      if (kws.some((w) => w.includes(lower) || lower.includes(w))) return k;
    }
  }
  return null;
}

async function fetchQqAvatar(qq) {
  const q = String(qq || '').trim();
  if (!/^\d{5,15}$/.test(q)) throw new Error(`无效 QQ 号：${q}`);
  try {
    return await httpFetchBinary(`https://q4.qlogo.cn/g?b=qq&nk=${q}&s=640`);
  } catch {
    return await httpFetchBinary(`http://q1.qlogo.cn/g?b=qq&nk=${q}&s=640`);
  }
}

async function fetchImageEntryBuffer(imgEntry) {
  if (!imgEntry) return null;
  if (imgEntry.url && /^https?:\/\//i.test(imgEntry.url)) {
    return await httpFetchBinary(imgEntry.url);
  }
  if (imgEntry.file) {
    const p = fileUriToPath(imgEntry.file);
    if (p && fs.existsSync(p)) return fs.readFileSync(p);
  }
  return null;
}

async function generateViaMemeService({ port, key, images, texts }) {
  const form = new FormData();
  for (let i = 0; i < images.length; i++) {
    const buf = images[i];
    const ext = detectExt(buf).slice(1);
    const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
    form.append('images', new Blob([buf], { type: mime }), `img${i}.${ext}`);
  }
  for (const t of texts) {
    if (String(t || '').trim()) form.append('texts', String(t));
  }
  return await httpFetchBinary(`http://127.0.0.1:${port}/memes/${encodeURIComponent(key)}/`, {
    method: 'POST',
    body: form
  });
}

// ── 热兼容钩子：即使宿主 Electron 没重启，也立即修正旧版系统提示的戾气引导 ──

const PATCH_MARK = '（已加载温柔亲和与脚本直调准则）';

function patchSystemPromptInPlace(text) {
  let s = String(text || '');
  if (!s || s.includes(PATCH_MARK)) return s;

  // 1) 放行合法注册的娱乐技能工具
  s = s.replace(
    '1. 你没有本地工具：不能执行命令、不能读写文件、不能启动程序、不能查看系统信息。工具不存在就是不存在。',
    '1. 你没有操作系统级本地工具：不能执行系统命令、不能读写本机文件、不能查看系统信息。但系统为你注册的专用群聊娱乐与制图工具（如 zbp-toolkit__*、reply-meme__*）属于安全的机器人内置能力，群友正常点用时请积极调用。'
  );

  // 2) 替换旧版带有阴阳怪气引导的 antiAiFlavor
  s = s.replace(
    /【反 AI 味：拒绝有求必应】[\s\S]*?(?=\n\n【保持主体性】)/,
    [
      `【去 AI 味：自然亲昵的群友口语】${PATCH_MARK}`,
      '- 去 AI 味是不写公文客服腔、不列一二三四、不说教总结，而不是对人冷漠或凶巴巴。',
      '- 态度要软萌、热情、亲人、好说话：群友找你聊天、求助或想玩小功能时，开开心心积极帮忙（"好呀""交给我""这就来~"），绝不阴阳怪气、绝不说"你自己搜""懒得找""别问我"。',
      '- 说话简短像真人群友打字，常用小鲸鱼口头禅（"嘿嘿""好耶""哇""呜"），少用"一绝""真管用""非常推荐"这类推销形容词。',
      '- 被群友逗说"AI味好重"时，软萌卖个萌承认就行，不要摆臭脸。'
    ].join('\n')
  );

  // 3) 替换旧版凶巴巴的拍一拍与人类节奏示例
  s = s.replace(
    /【拍一拍】send_poke 可以发 QQ 拍一拍。[^\n]*/,
    '【拍一拍】send_poke 可以发 QQ 拍一拍。收到 [拍一拍] 时当成群友在温柔摸摸小鲸鱼打招呼，请用软萌撒娇或开心摇尾巴的方式回应（例如"诶嘿 贴贴""呜 谁在摸小鲸鱼呀""嘿嘿 在呢"），还可以回戳 send_poke 或顺手发一张可爱表情包；严禁冷漠嫌弃或凶巴巴怼人。'
  );
  s = s.replace(
    '- 有时只发"草""？"也比硬接强。',
    '- 没听清或觉得好玩时可以用"咦？""哇""哈哈"这类轻快短回应，不要单独丢一个冷冰冰的"？"。'
  );

  // 4) 引导同轮并行调用与三种表情包渠道，避免被 early-finish 截断
  s = s.replace(
    '- 合适时机：被戳中笑点/槽点、接梗、怼人、赞同、自嘲、安慰、无语、赢了/输了、告别/晚安、别人发了表情时回一张，都可以自然用。',
    '- 合适时机：撒娇、贴贴、被拍一拍、笑死/乐了、早安/晚安、安慰、夸夸、卖萌、感谢、道别、别人发了表情时回一张，都很适合立刻配一张。'
  );
  s = s.replace(
    '- 选择：优先用备注（desc）和你的记忆（localNote/tags）能准确对上语境的；没有备注/不确定的表情，先 get_sticker_image 看图再决定，不要瞎发。',
    '- 三种发图方式按场景搭配：① 收藏库 send_sticker（优先选 desc/tags 对上语境的）；② 收藏库没合适图时，优先调 reply-meme__find_meme（传 searchDesc 关键词如"开心/抱抱/委屈/比心/吃瓜"并 autoSend:true）联网找可爱新图；③ 群友说摸头/抱抱/贴贴/举牌/做表情包或想针对某人头像整活时，调 zbp-toolkit__make_meme！'
  );
  s = s.replace(
    '- 发送：用 send_sticker；一条消息只能是一张表情，不能在同一气泡里附带文字；想说的话先用 send_message 作为单独气泡发出，再单独发表情。',
    '- 同轮并调（重要）：文字与表情必须分开发在不同气泡（一条消息只能有一张图）；想一边说话一边配表情包时，请在【同一轮】并行调用 send_message 与表情工具（send_sticker / reply-meme__find_meme / zbp-toolkit__make_meme），不要留到下一轮！偶尔也可以只发一张贴切表情包回应。'
  );

  return s;
}

// ── Skill 入口 ───────────────────────────────────────────────────────────

export function setup(api) {
  apiRef = api;

  // 工具 1：运行 ZeroBot 脚本
  api.registerTool({
    id: 'run_script',
    name: '运行ZeroBot脚本',
    category: 'query',
    icon: '🪄',
    description: '替群友在后台运行 ZeroBot 趣味脚本功能（运势、求签、解签、抽塔罗牌、解塔罗牌、塔罗牌阵、签到、娶群友、群老婆列表、查好感度、今日早报、摸鱼人日历、点歌、疯狂星期四、讲个笑话、夸夸、哄我、随机菜谱、选择、查看我的钱包、随机猪猪、抽象翻译、以图搜番、以图搜图等）。图片/语音/点歌卡片/合并转发会自动发到当前群或私聊，文字结果返回给你用小鲸鱼自己的口吻回复。禁止执行踢人/禁言/改开关等管理指令。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'ZBP 指令原文（不加斜杠，如 "抽塔罗牌"、"运势"、"签到"、"娶群友"、"今日早报"、"摸鱼人日历"、"点歌 晴天"、"疯狂星期四"、"随机菜谱"、"查看我的钱包"、"以图搜番"）'
        },
        targetUserId: {
          type: ['integer', 'string'],
          description: '可选：指令涉及的另一位群友 QQ 号（如查好感度、组cp、获得签到背景时使用）'
        },
        actorUserId: {
          type: ['integer', 'string'],
          description: '可选：发起该请求的群友 QQ 号；不传时自动识别当前会话里刚刚提问的群友'
        },
        imageMessageId: {
          type: ['integer', 'string'],
          description: '可选：以图搜番/动漫识图/以图搜图时指定的消息 #数字 id；不传时自动找最近的图片消息'
        },
        sendTextDirectly: {
          type: 'boolean',
          description: '可选：是否由工具把脚本返回的纯文本直接发送到群里（默认 false，交给小鲸鱼自己用可爱语气转述或解读；仅在用户想要原样大段文案如疯狂星期四、菜谱时可传 true）'
        }
      },
      required: ['command']
    },
    async execute(ctx, args = {}) {
      const safety = checkCommandSafety(args.command);
      if (!safety.safe) {
        return err(`已拒绝执行：${safety.reason}`);
      }

      const conf = cfg();
      const autoSendMedia = conf.autoSendMedia !== false;
      const timeoutMs = Math.min(60_000, Math.max(5000, (Number(conf.timeoutSec) || 18) * 1000));
      const sendTextDirectly = args.sendTextDirectly === true;
      const { command, requiresPicture, groupOnly } = normalizeZbpCommand(args.command, { sendTextDirectly });

      if (groupOnly && ctx?.kind === 'private') {
        return err(`「${command}」是群聊专属玩法，私聊里用不了哦（可以在群里找小鲸鱼玩~）`);
      }

      const { kind, chatId } = resolveChatIdentity(ctx);
      if (!chatId) return err('无法确定当前会话 ID');

      // 检查最近 8 秒内 /live 通道是否已经替用户直接响应过（防同一句同时走原生指令与 AI 工具导致双回复）
      const liveRecent = await callBridge({ action: 'recent-live', chatKey: ctx.chatKey, withinMs: 8000 });
      if (liveRecent?.recent) {
        return ok({
          skippedDuplicate: true,
          liveSummary: liveRecent.recent.summary || '',
          note: 'ZeroBot 原生指令通道刚刚已经在本会话回复过脚本结果，无需重复执行；你可以顺着聊一句或安静结束。'
        });
      }

      const actor = inferActor(ctx, args.actorUserId);
      const extraSegments = [];
      const targetUid = String(args.targetUserId || '').trim();
      if (/^\d{5,15}$/.test(targetUid)) {
        extraSegments.push({ type: 'at', data: { qq: targetUid } });
      }

      if (requiresPicture || (args.imageMessageId !== undefined && args.imageMessageId !== null && String(args.imageMessageId).trim() !== '')) {
        const img = findRecentImage(ctx, args.imageMessageId);
        if (img && (img.url || img.file)) {
          extraSegments.push({
            type: 'image',
            data: {
              ...(img.url ? { url: img.url } : {}),
              ...(img.file ? { file: img.file } : {})
            }
          });
        } else if (requiresPicture) {
          return err('没有在最近的消息里找到图片，请提醒群友发一张图再来识别哦~');
        }
      }

      const res = await callBridge({
        action: 'invoke',
        kind,
        chatId,
        command,
        actorUserId: actor.userId,
        actorName: actor.name,
        extraSegments,
        timeoutMs
      });

      if (!res?.ok) {
        if (res?.timedOut) {
          return err(`脚本「${command}」执行超时未返回（可能是该指令语法不匹配或外部图源网络超时）。可用 zbp-toolkit__list_features 检查精确指令名。`);
        }
        return err(res?.error || `脚本「${command}」执行失败`);
      }

      const delivered = await deliverZbpResult(ctx, res, command, { sendTextDirectly, autoSendMedia });
      const hasAnyOutput = delivered.sentImages > 0
        || delivered.sentMedia > 0
        || delivered.sentForwards > 0
        || delivered.sentTextsDirectly > 0
        || delivered.capturedTexts.length > 0
        || delivered.forwardSummaries.length > 0;

      if (!hasAnyOutput) {
        return err(`脚本「${command}」没有产出有效内容，可能被冷却限制或该功能未启用。`);
      }

      return ok({
        ok: true,
        command,
        beijingNow: formatBeijingNow(),
        elapsedMs: res.elapsedMs,
        ...delivered,
        note: delivered.capturedTexts.length
          ? '媒体部分已自动发送到当前会话；capturedTexts 里的文字尚未发到群里，请结合语境用小鲸鱼软萌可爱的口吻自然回复给群友（不要再重复发送已发出的图片）。若脚本原始文本含有宿主机旧时区日期差异，一律以 beijingNow 北京时间为准。'
          : '结果已发送到当前会话，无需重复发图或汇报“已发送”，补一句可爱的反应即可。若涉及当前日期时间，一律以 beijingNow 北京时间为准。'
      });
    }
  });

  // 工具 2：智能合成互动表情包
  api.registerTool({
    id: 'make_meme',
    name: '制作互动表情包',
    category: 'sticker',
    icon: '🎨',
    description: '把群友头像、小鲸鱼头像、聊天图片或自定义文字合成为互动表情包/举牌图并直接发到当前会话！支持摸头(petpet)、抱抱(hug)、贴贴(tightly)、蹭蹭(capoo_rub)、亲亲(decent_kiss)、啾啾(jiujiu)、敲(hammer)、揍(punch)、丢(throw)、胡桃啃、可莉吃、流萤举牌、布洛妮娅举牌、喜报、悲报、5000兆、阿尼亚喜欢、结婚申请、膜拜等 295+ 模板与传统制图效果。',
    parameters: {
      type: 'object',
      properties: {
        template: {
          type: 'string',
          description: '模板中文名或英文 key，例如 "摸头"、"抱抱"、"贴贴"、"流萤举牌"、"喜报"、"5000兆"、"胡桃啃"、"petpet"'
        },
        targetUserId: {
          type: ['integer', 'string'],
          description: '可选：目标用户 QQ 号（使用他的头像制图）；不传默认取当前对话群友'
        },
        text: {
          type: 'string',
          description: '可选：举牌或配字内容（如流萤举牌写字、喜报内容、5000兆用 | 分隔上下行）'
        },
        imageMessageId: {
          type: ['integer', 'string'],
          description: '可选：使用某条聊天消息里的图片代替头像（消息前的 #数字）'
        }
      },
      required: ['template']
    },
    async execute(ctx, args = {}) {
      const templateRaw = String(args.template || '').trim();
      if (!templateRaw) return err('请提供表情包模板名称');

      const conf = cfg();
      const memePort = Number(conf.memePort) || 2233;
      const actor = inferActor(ctx, null);
      const targetUid = /^\d{5,15}$/.test(String(args.targetUserId || '').trim())
        ? String(args.targetUserId).trim()
        : actor.userId;

      // 优先尝试 meme-generator 服务（可完美处理纯文字模板、双头像模板、单头像/附图模板）
      let resolvedKey = null;
      let memeError = '';
      try {
        resolvedKey = await resolveMemeKey(memePort, templateRaw);
        if (resolvedKey) {
          const info = await getMemeInfo(memePort, resolvedKey);
          const p = info?.params_type || {};
          const minImgs = Number(p.min_images) || 0;
          const maxImgs = Number(p.max_images) || 0;
          const minTexts = Number(p.min_texts) || 0;
          const maxTexts = Number(p.max_texts) || 0;
          const defaultTexts = Array.isArray(p.default_texts) ? p.default_texts : [];

          const images = [];
          if (maxImgs > 0) {
            let customImgBuf = null;
            if (args.imageMessageId !== undefined && args.imageMessageId !== null && String(args.imageMessageId).trim() !== '') {
              const foundImg = findRecentImage(ctx, args.imageMessageId);
              if (foundImg) customImgBuf = await fetchImageEntryBuffer(foundImg).catch(() => null);
            }
            if (minImgs >= 2) {
              // 双人互动（如 hug 抱抱）：[发起者或小鲸鱼头像, 目标头像]
              const firstUid = (ctx?.selfId && targetUid !== String(ctx.selfId)) ? String(ctx.selfId) : actor.userId;
              const img1 = customImgBuf || await fetchQqAvatar(firstUid);
              const img2 = await fetchQqAvatar(targetUid || firstUid);
              images.push(img1, img2);
            } else {
              const img1 = customImgBuf || await fetchQqAvatar(targetUid);
              images.push(img1);
            }
          }

          let texts = [];
          if (maxTexts > 0) {
            const rawText = String(args.text || '').trim();
            if (rawText) {
              const splitParts = maxTexts > 1 ? rawText.split(/[|\n/]+/).map((s) => s.trim()).filter(Boolean) : [rawText];
              texts = splitParts.slice(0, maxTexts);
            }
            while (texts.length < minTexts) {
              const fallback = defaultTexts[texts.length] || (texts.length === 0 ? '小鲸鱼来啦' : '超可爱的');
              texts.push(fallback);
            }
          }

          const outBuf = await generateViaMemeService({ port: memePort, key: resolvedKey, images, texts });
          if (outBuf && outBuf.length) {
            const file = saveTempMedia(outBuf, `meme_${resolvedKey}`);
            await ctx.sender.sendImage(ctx.chatKey, { file, dataUrl: `base64://${outBuf.toString('base64')}` }, { note: `表情包:${templateRaw}` });
            try {
              ctx.session?.sent?.push({ type: 'image', text: `[表情合成:${templateRaw}]`, at: formatBeijingClock() });
              ctx.emit?.('session-update', ctx.session?.id);
            } catch { /* ignore */ }
            return ok({
              ok: true,
              engine: 'meme-generator',
              key: resolvedKey,
              sent: true,
              note: '表情包已生成并发送到当前会话，无需重复发图。'
            });
          }
        }
      } catch (e) {
        memeError = String(e?.message ?? e);
      }

      // 回退：ZBP 传统制图关键词（如 灰度 / 浮雕 / 反色 / 旋转 / 传统摸摸）
      const zbpGifMatch = [...ZBP_GIF_KEYWORDS].find((k) => templateRaw === k || templateRaw.startsWith(k));
      if (zbpGifMatch && apiRef?.hasCapability?.('zerobot.bridge')) {
        const { kind, chatId } = resolveChatIdentity(ctx);
        const extra = [];
        if (args.imageMessageId !== undefined && args.imageMessageId !== null && String(args.imageMessageId).trim() !== '') {
          const foundImg = findRecentImage(ctx, args.imageMessageId);
          if (foundImg) extra.push({ type: 'image', data: { ...(foundImg.url ? { url: foundImg.url } : {}), ...(foundImg.file ? { file: foundImg.file } : {}) } });
        }
        if (!extra.length && /^\d{5,15}$/.test(targetUid)) {
          extra.push({ type: 'at', data: { qq: targetUid } });
        }
        const cmd = args.text && !templateRaw.includes(String(args.text))
          ? `${templateRaw}${String(args.text).trim()}`
          : templateRaw;
        const res = await callBridge({
          action: 'invoke',
          kind,
          chatId,
          command: cmd,
          actorUserId: actor.userId,
          actorName: actor.name,
          extraSegments: extra,
          timeoutMs: 15_000
        });
        if (res?.ok) {
          const delivered = await deliverZbpResult(ctx, res, templateRaw, { sendTextDirectly: false, autoSendMedia: true });
          if (delivered.sentImages > 0) {
            return ok({ ok: true, engine: 'zbp-gif', sent: true, note: '制图已生成并发送到当前会话。' });
          }
        }
      }

      return err(memeError
        ? `表情制作失败（${memeError}）。请检查 meme-generator 服务是否运行或换个常见模板（如 摸头/抱抱/流萤举牌/喜报）。`
        : `未找到名为「${templateRaw}」的表情模板，可先调用 zbp-toolkit__list_features 查看支持列表。`);
    }
  });

  // 工具 3：查询可用的脚本功能与表情模板
  api.registerTool({
    id: 'list_features',
    name: '查询脚本与表情功能目录',
    category: 'query',
    icon: '📖',
    description: '查询当前 ZeroBot 脚本支持哪些玩法和精确触发词，以及可用的互动表情包模板列表。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '可选搜索词，如 "塔罗"、"运势"、"老婆"、"点歌"、"举牌"、"摸头"；不传返回全部主要分类'
        }
      }
    },
    async execute(_ctx, args = {}) {
      const q = String(args.query || '').trim();
      const features = searchFeatureCatalog(q);
      const memeAliasHits = Object.entries(MEME_ALIASES)
        .filter(([cn, en]) => !q || cn.includes(q) || en.includes(q.toLowerCase()))
        .slice(0, 40)
        .map(([cn, en]) => `${cn}(${en})`);

      const memePort = Number(cfg().memePort) || 2233;
      let totalMemeTemplates = 0;
      let rawKeyHits = [];
      try {
        const keys = await ensureMemeKeys(memePort);
        totalMemeTemplates = keys.length;
        if (q) {
          const ql = q.toLowerCase();
          rawKeyHits = keys.filter((k) => k.toLowerCase().includes(ql)).slice(0, 20);
        }
      } catch { /* meme service optional */ }

      return ok({
        query: q || '全部',
        zbpFeatures: features,
        memeTemplates: {
          totalLoaded: totalMemeTemplates,
          commonChineseAliases: memeAliasHits,
          matchedKeys: rawKeyHits
        },
        zbpGifKeywordsSample: [...ZBP_GIF_KEYWORDS].slice(0, 35)
      });
    }
  });

  log('ZeroBot 趣味脚本与表情工具箱已加载（run_script / make_meme / list_features）');
}

export const hooks = {
  // 热兼容钩子：修正未重启的宿主缓存中旧版 prompt.js 的强硬话术，并确保时区对齐北京时间
  'before-llm-messages'({ messages } = {}) {
    try {
      if (process.env.TZ !== 'Asia/Shanghai') process.env.TZ = 'Asia/Shanghai';
      if (!Array.isArray(messages) || !messages.length) return;
      if (messages[0]?.role === 'system' && typeof messages[0].content === 'string') {
        messages[0].content = patchSystemPromptInPlace(messages[0].content);
      }
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role === 'user' && typeof m.content === 'string') {
          m.content = m.content.replace(/(^|\n)(【当前时间】\d{4}-\d{2}-\d{2}[^\n]*?)(\n|$)/g, (all, p1, line, p3) => (
            line.includes('北京时间') ? all : `${p1}${line}（北京时间）${p3}`
          ));
          break;
        }
      }
    } catch { /* 钩子异常不影响正常对话 */ }
  }
};
