// Gemini Chrome 生图桥接（QQ Agent 插件）v1.0.0
//
// 职责：
//   1. 随插件激活在 127.0.0.1:<bridgePort> 启动本地 WebSocket + HTTP 桥接服务；
//   2. 配套 Chrome MV3 扩展（chrome-extension/）长连本服务，直接复用你已登录的 Chrome 与 Gemini 页面；
//      若未连扩展且配置了 CDP 调试端口，自动回退 CDP 通道；
//   3. 向模型注入系统提示词与 `gemini-image-bridge__generate_image` / `bridge_status` 工具，
//      模型在对话中按需生成提示词并调用，等待出图后自动校验图片字节、落盘缓存并通过
//      ctx.sender.sendImage 由机器人 QQ 账号发送到当前会话；
//   4. 跨热重载保活：deactivate(reason='reload') 保留正在连接的 Chrome 扩展长连接。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../../src/logger.js';
import { skillManager } from '../../src/skills/manager.js';
import { formatClockTime } from '../../src/util.js';
import { resolveAndDownloadImage } from '../../src/media-resolver.js';

if (process.env.TZ !== 'Asia/Shanghai') process.env.TZ = 'Asia/Shanghai';

const { createGeminiBridge, BRIDGE_VERSION } = await import(`./lib/bridge-server.js?t=${Date.now()}`);

const PLUGIN_ID = 'gemini-image-bridge';
const LOG_TAG = 'gemini-image-bridge';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(PLUGIN_DIR, '..', '..');
const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(APP_ROOT, 'data');
const IMAGE_DIR = path.join(DATA_DIR, 'gemini-images');
const EXTENSION_DIR = path.join(PLUGIN_DIR, 'chrome-extension');

const DEFAULTS = {
  bridgePort: 3219,
  transportMode: 'auto',
  cdpUrl: 'http://127.0.0.1:9225',
  geminiUrl: 'https://gemini.google.com/app',
  tabStrategy: 'dedicated',
  newChatEachTime: true,
  promptPrefix: '请直接生成一张高质量图片（不要只回复文字描述）。画面内容：',
  tryClickCreateImageTool: true,
  timeoutSec: 120,
  maxPerRun: 2,
  cooldownSec: 6,
  keepSavedImages: 50
};

let cfgFn = () => ({});

const log = (...a) => {
  try { logger.info(LOG_TAG, a.map(String).join(' ')); }
  catch { console.log(`[${LOG_TAG}]`, ...a); }
};
const warn = (...a) => {
  try { logger.warn(LOG_TAG, a.map(String).join(' ')); }
  catch { console.warn(`[${LOG_TAG}]`, ...a); }
};

function settings() {
  let raw = {};
  try { raw = (typeof cfgFn === 'function' ? cfgFn() : cfgFn) || {}; } catch { raw = {}; }
  const num = (k, lo, hi) => {
    const n = Number(raw[k]);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : DEFAULTS[k];
  };
  const bool = (k) => (raw[k] === undefined || raw[k] === null ? DEFAULTS[k] : raw[k] !== false);
  const mode = String(raw.transportMode || DEFAULTS.transportMode).trim().toLowerCase();
  const tabStrategy = String(raw.tabStrategy || DEFAULTS.tabStrategy).trim().toLowerCase();
  return {
    bridgePort: num('bridgePort', 1024, 65535),
    transportMode: ['auto', 'extension', 'cdp'].includes(mode) ? mode : DEFAULTS.transportMode,
    cdpUrl: String(raw.cdpUrl ?? DEFAULTS.cdpUrl).trim(),
    geminiUrl: String(raw.geminiUrl || DEFAULTS.geminiUrl).trim() || DEFAULTS.geminiUrl,
    tabStrategy: ['dedicated', 'reuse_any'].includes(tabStrategy) ? tabStrategy : DEFAULTS.tabStrategy,
    newChatEachTime: bool('newChatEachTime'),
    promptPrefix: raw.promptPrefix === undefined ? DEFAULTS.promptPrefix : String(raw.promptPrefix),
    tryClickCreateImageTool: bool('tryClickCreateImageTool'),
    timeoutSec: num('timeoutSec', 20, 300),
    maxPerRun: num('maxPerRun', 1, 4),
    cooldownSec: num('cooldownSec', 0, 300),
    keepSavedImages: num('keepSavedImages', 10, 500)
  };
}

// ── 跨热重载存活的单例状态 ──────────────────────────────────────────────
const G = globalThis;
if (!G.__geminiImageBridge) {
  G.__geminiImageBridge = {
    bridge: null,
    bridgeVersion: '',
    port: 0,
    lastChatGenAt: new Map(), // chatKey -> timestamp
    exitHooked: false
  };
}
const S = G.__geminiImageBridge;

function ok(payload) {
  return { content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 1) };
}

function err(message) {
  return { content: `错误：${message}`, isError: true };
}

/** 校验真实图片魔数，防止 HTML 错误页或空数据被当图发送。 */
function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return { mime: 'image/gif', ext: 'gif' };
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function saveImageToDisk(buf, ext, keepMax = 50) {
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `gemini-${stamp}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  const fullPath = path.join(IMAGE_DIR, fileName);
  fs.writeFileSync(fullPath, buf);

  // 自动清理超出保留上限的旧图
  try {
    const files = fs.readdirSync(IMAGE_DIR)
      .filter((f) => f.startsWith('gemini-'))
      .map((f) => {
        const p = path.join(IMAGE_DIR, f);
        try { return { p, mtime: fs.statSync(p).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(Math.max(10, keepMax))) {
      try { fs.unlinkSync(stale.p); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  return fullPath;
}

function buildFinalPrompt(args, conf) {
  const rawPrompt = String(args?.prompt || '').trim();
  const extras = [];
  const style = String(args?.style || '').trim();
  const ratio = String(args?.aspectRatio || '').trim();
  if (style) extras.push(`画风：${style}`);
  if (ratio) extras.push(`画面比例：${ratio}`);

  let body = rawPrompt;
  if (extras.length) {
    body = `${body}\n（${extras.join('；')}）`;
  }

  const prefix = String(conf.promptPrefix || '').trim();
  if (!prefix) return body;
  // 若提示词已经自带相同前缀或明确“生成图片”起手，不重复拼接前缀
  if (body.startsWith(prefix)) return body;
  return `${prefix}${body}`;
}

async function resolveReferenceImage(ctx, referenceMessageId) {
  const refId = String(referenceMessageId ?? '').trim().replace(/^#/, '');
  if (!refId || !ctx?.store?.recent) return null;
  const recent = ctx.store.recent(ctx.chatKey, { limit: 80 }) || [];
  const entry = recent.find((m) => String(m?.mid ?? '') === refId);
  if (!entry) return { error: `未找到消息 #${refId}，请从最近聊天记录中确认正确的消息 #数字。` };
  const imgMedia = (entry.media || []).find((m) => m?.kind === 'image' && (m.url || m.file || m.path));
  if (!imgMedia) return { error: `消息 #${refId} 里没有可用的图片。` };
  try {
    const dl = await resolveAndDownloadImage(imgMedia, {
      onebot: ctx.onebot,
      chatKey: ctx.chatKey,
      messageId: entry.mid
    });
    if (!dl?.buffer || !dl.buffer.length) return { error: `未能读取参考图 #${refId} 的图片内容。` };
    const info = detectImageMime(dl.buffer);
    if (!info) return { error: `参考图 #${refId} 不是支持的图片格式（PNG/JPG/WebP/GIF）。` };
    return {
      mime: info.mime,
      filename: `ref-${refId}.${info.ext}`,
      base64: dl.buffer.toString('base64')
    };
  } catch (error) {
    return { error: `下载参考图 #${refId} 失败：${error?.message ?? error}` };
  }
}

function reportHealth(st) {
  try {
    const conf = settings();
    if (!st?.running) {
      skillManager.errors.set(PLUGIN_ID, `本地桥接服务未启动（端口 ${conf.bridgePort}）`);
      return;
    }
    if (st.extensionConnected) {
      skillManager.errors.delete(PLUGIN_ID);
      return;
    }
    if (conf.transportMode === 'cdp') {
      skillManager.errors.set(PLUGIN_ID, `CDP 模式待命中（${conf.cdpUrl}）；如需直连当前 Chrome，请改用 auto 模式并加载扩展：${EXTENSION_DIR}`);
      return;
    }
    skillManager.errors.set(
      PLUGIN_ID,
      `等待 Chrome 扩展连接（ws://127.0.0.1:${st.port}/ws/extension）——请在 Chrome 打开 chrome://extensions 加载目录：${EXTENSION_DIR}`
    );
  } catch { /* ignore */ }
}

async function ensureBridge() {
  const conf = settings();
  const needRecreate = !S.bridge || S.bridgeVersion !== BRIDGE_VERSION || S.port !== conf.bridgePort;
  if (needRecreate) {
    if (S.bridge) {
      try { await S.bridge.stop(); } catch { /* ignore */ }
    }
    S.bridge = createGeminiBridge({
      port: conf.bridgePort,
      getSettings: settings,
      log,
      warn,
      onStateChange: (st) => reportHealth(st)
    });
    S.bridgeVersion = BRIDGE_VERSION;
    S.port = conf.bridgePort;
  }
  const st = await S.bridge.start(conf.bridgePort);
  reportHealth(st);
  if (!S.exitHooked) {
    S.exitHooked = true;
    process.once('exit', () => {
      try { S.bridge?.stop?.(); } catch { /* ignore */ }
    });
  }
  return S.bridge;
}

function updateActivity(ctx, text) {
  try {
    if (ctx?.session) {
      ctx.session.activity = String(text || '');
      ctx.emit?.('session-update', ctx.session.id);
    }
  } catch { /* ignore */ }
}

function formatStatusText(st) {
  const lines = [];
  lines.push(`Gemini Chrome 生图桥接 v${st.version}（模式：${st.transportMode || 'auto'}）`);
  lines.push(`本地桥接服务：${st.running ? `监听中（127.0.0.1:${st.port}）` : '未启动'}`);
  if (st.extensionConnected) {
    const tabs = st.extensionMeta?.geminiTabs || [];
    lines.push(`Chrome 扩展：已连接（v${st.extensionMeta?.version || '?'}，当前 Gemini 标签页 ${tabs.length} 个）`);
  } else {
    lines.push(`Chrome 扩展：未连接（请在 Chrome 打开 chrome://extensions 加载 ${EXTENSION_DIR}）`);
  }
  if (st.cdp?.reachable) {
    lines.push(`CDP 调试回退（${st.cdpUrl}）：可用（${st.cdp.browser || 'Chrome'}，Gemini 标签页 ${st.cdp.geminiTabCount} 个）`);
  } else {
    lines.push(`CDP 调试回退（${st.cdpUrl}）：未连接（${st.cdp?.reason || '未启用'}）`);
  }
  if (st.activeJob) {
    lines.push(`当前正在执行：${st.activeJob.stage || '生图中'}（${st.activeJob.detail || st.activeJob.promptPreview}）`);
  }
  if (st.queueLength > 0) {
    lines.push(`排队任务数：${st.queueLength}`);
  }
  lines.push(`累计生图：共 ${st.stats?.totalJobs || 0} 次（成功 ${st.stats?.succeeded || 0} / 失败 ${st.stats?.failed || 0}）`);
  if (st.stats?.lastError) {
    lines.push(`最近错误：${st.stats.lastError}`);
  }
  return lines.join('\n');
}

// ── 工具执行：生图并发给 QQ ──────────────────────────────────────────────

async function runGenerateTool(ctx, args = {}) {
  const rawPrompt = String(args?.prompt || '').trim();
  if (!rawPrompt) return err('prompt 不能为空，请提供具体画面描述。');
  if (!ctx?.chatKey || typeof ctx?.sender?.sendImage !== 'function') {
    return err('当前运行上下文缺少 chatKey 或 sender.sendImage，无法发送图片。');
  }

  const conf = settings();

  // 1) 单轮次数与会话冷却防刷屏
  ctx.__geminiGenCount = Number(ctx.__geminiGenCount) || 0;
  if (ctx.__geminiGenCount >= conf.maxPerRun) {
    return err(`本轮对话已生成 ${ctx.__geminiGenCount} 张图片（上限 ${conf.maxPerRun} 张），先发给群友看看吧。`);
  }
  const now = Date.now();
  const lastAt = Number(S.lastChatGenAt.get(ctx.chatKey) || 0);
  if (conf.cooldownSec > 0 && lastAt && (now - lastAt) < conf.cooldownSec * 1000) {
    const waitSec = Math.ceil((conf.cooldownSec * 1000 - (now - lastAt)) / 1000);
    return err(`刚刚才画完一张，请稍等 ${waitSec} 秒后再继续画哦~`);
  }

  // 2) 若指定了参考图消息，先读取原图供 Gemini 参考重绘
  let referenceImage = null;
  if (args.referenceMessageId !== undefined && args.referenceMessageId !== null && String(args.referenceMessageId).trim() !== '') {
    updateActivity(ctx, '正在读取参考图片…');
    const ref = await resolveReferenceImage(ctx, args.referenceMessageId);
    if (ref?.error) return err(ref.error);
    referenceImage = ref;
  }

  // 3) 启动/获取桥接并派发生图任务到 Chrome Gemini
  let bridge;
  try {
    bridge = await ensureBridge();
  } catch (error) {
    return err(`本地桥接服务启动失败：${error?.message ?? error}`);
  }

  const finalPrompt = buildFinalPrompt(args, conf);
  log(`[${ctx.chatKey}] 开始请求 Chrome Gemini 生图：${rawPrompt.slice(0, 80)}`);
  updateActivity(ctx, '正在调用 Chrome Gemini 生图…');

  const res = await bridge.generate({
    prompt: finalPrompt,
    newChat: args.newChat !== undefined ? Boolean(args.newChat) : conf.newChatEachTime,
    timeoutMs: conf.timeoutSec * 1000,
    referenceImage
  }, {
    onProgress: (stage, detail) => {
      const label = detail || stage || '正在绘图中';
      updateActivity(ctx, `Gemini 生图：${label}`);
    }
  });

  if (!res?.ok) {
    warn(`[${ctx.chatKey}] Chrome Gemini 生图失败 [${res?.code || 'ERR'}]：${res?.error || '未知错误'}`);
    return err(res?.error || 'Gemini 未返回生成的图片。');
  }

  const rawImages = Array.isArray(res.images) ? res.images : [];
  const firstImg = rawImages.find((im) => im && typeof im.base64 === 'string' && im.base64.length > 64);
  if (!firstImg) {
    return err('Gemini 显示出图完成，但未能提取到有效图片字节（可能是页面受限或图片尚未加载完）。');
  }

  const cleanB64 = firstImg.base64.replace(/^data:[^;]+;base64,/, '').trim();
  const buf = Buffer.from(cleanB64, 'base64');
  const imgInfo = detectImageMime(buf);
  if (!imgInfo) {
    return err('从 Chrome 提取到的数据不是有效的 PNG/JPG/WebP/GIF 图片，已中止发送。');
  }

  // 4) 落盘保存并通过 QQ Agent 标准发送管道发图（限频 → 去重 → 留档）
  const savedPath = saveImageToDisk(buf, imgInfo.ext, conf.keepSavedImages);
  const note = String(args.note || rawPrompt).replace(/\s+/g, ' ').trim().slice(0, 40) || 'Gemini生图';
  updateActivity(ctx, '画好啦，正在发送到 QQ…');

  let sendRes;
  try {
    sendRes = await ctx.sender.sendImage(ctx.chatKey, {
      file: savedPath,
      dataUrl: `base64://${cleanB64}`
    }, {
      note: `Gemini:${note}`,
      replyToMessageId: args.replyToMessageId ?? null,
      atUserId: args.atUserId ?? null
    });
  } catch (error) {
    return err(`图片已在 Chrome Gemini 生成成功（${Math.round(buf.length / 1024)}KB），但发送到 QQ 失败：${error?.message ?? error}`);
  }

  ctx.__geminiGenCount += 1;
  S.lastChatGenAt.set(ctx.chatKey, Date.now());
  try {
    ctx.session?.sent?.push({
      type: 'image',
      text: `[图片:Gemini:${note}]`,
      at: formatClockTime()
    });
    ctx.emit?.('session-update', ctx.session?.id);
  } catch { /* ignore */ }

  const durationSec = Math.round((Number(res.durationMs) || 0) / 100) / 10;
  log(`[${ctx.chatKey}] 生图并发送成功（${imgInfo.mime}, ${Math.round(buf.length / 1024)}KB, ${durationSec}s, via ${res.transport || 'extension'}）`);

  return ok({
    sent: true,
    messageId: sendRes?.message_id ?? null,
    mime: imgInfo.mime,
    sizeKB: Math.round(buf.length / 1024),
    width: Number(firstImg.width) || 0,
    height: Number(firstImg.height) || 0,
    transport: res.transport || 'extension',
    durationSec,
    geminiText: res.text ? String(res.text).slice(0, 200) : '',
    message: '图片已由机器人账号直接发送到当前会话！现在可以直接用自然口吻简短回应一句，不要再调用 send_image 重复发图。'
  });
}

// ── 插件导出：setup / providers / hooks / lifecycle ──────────────────────

export function setup(api) {
  cfgFn = api.config;

  api.registerTool({
    id: 'generate_image',
    name: 'Gemini AI 生图',
    category: 'media',
    icon: '🎨',
    description: '调用主人本机 Chrome 浏览器里的 Google Gemini 生成原创图片（或基于参考图重绘），并将生成的高清图片直接由机器人 QQ 账号发送到当前聊天。群友让你画画、生图、做壁纸、画头像或按图改风格时调用本工具。成功后图片已自动发出，无需再调 send_image。',
    parameters: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          description: '详细、具体的画面描述提示词（包含主体、动作/表情、背景环境、画风、光线氛围、色彩细节；中英文均可）。不要只写两三个字。'
        },
        style: {
          type: 'string',
          description: '可选：画风补充，例如“二次元日系插画”“吉卜力水彩”“电影写实摄影”“可爱Q版头像”“赛博朋克”。'
        },
        aspectRatio: {
          type: 'string',
          description: '可选：画面比例，例如“1:1”“16:9”“9:16”“4:3”“3:4”。'
        },
        note: {
          type: 'string',
          description: '可选：简短中文备注（用于会话留档，例如“樱花下的橘猫”）。'
        },
        referenceMessageId: {
          type: ['integer', 'string'],
          description: '可选：如果群友发了图片要求按原图改画风/修图/重绘，传那条图片消息前的 #数字 id。'
        },
        newChat: {
          type: 'boolean',
          description: '可选：是否新建 Gemini 对话再画（默认按插件设置开启新对话；仅当群友明确要求修改刚刚画出的那张图时传 false）。'
        },
        replyToMessageId: {
          type: ['integer', 'string'],
          description: '可选：发图时引用的消息 #数字 id。'
        },
        atUserId: {
          type: ['integer', 'string'],
          description: '可选：发图时要 @ 的群友 QQ 号。'
        }
      }
    },
    async execute(ctx, args = {}) {
      return runGenerateTool(ctx, args);
    }
  });

  api.registerTool({
    id: 'bridge_status',
    name: '查询 Gemini 生图桥接状态',
    category: 'query',
    icon: '🔌',
    description: '查询本机 Chrome Gemini 生图桥接是否在线（本地端口监听状态、Chrome 扩展是否已连接、Gemini 标签页数、CDP 回退状态、排队情况与最近错误）。用户问“现在能画画吗/生图连上了吗”或生图报错时可调用。',
    parameters: {
      type: 'object',
      properties: {}
    },
    async execute() {
      try {
        const bridge = await ensureBridge();
        const st = await bridge.getDetailedStatus();
        return ok(formatStatusText(st));
      } catch (error) {
        return err(`查询桥接状态失败：${error?.message ?? error}`);
      }
    }
  });

  log(`Gemini Chrome 生图桥接插件已加载 v${BRIDGE_VERSION}`);
}

export const providers = {
  /** 供核心、其它插件或自测脚本查询/调用 Gemini 生图桥接。 */
  'gemini.image-bridge': async (req = {}) => {
    const action = String(req?.action || 'status');
    const bridge = await ensureBridge();
    if (action === 'status') {
      return await bridge.getDetailedStatus();
    }
    if (action === 'generate') {
      return await bridge.generate(req);
    }
    return { ok: false, error: `未知 action：${action}` };
  }
};

export const hooks = {
  /** 会话前轻量确保本地桥接已就绪（非阻塞）。 */
  'before-context'() {
    if (!S.bridge || !S.bridge.getStatus?.().running) {
      ensureBridge().catch((e) => warn(`自动拉起桥接失败：${e?.message ?? e}`));
    }
  }
};

/** 始终返回 true，让工具和状态查询保持可见；连接状态通过插件页徽章和 bridge_status 汇报。 */
export function available() {
  return true;
}

export function activate() {
  ensureBridge().catch((e) => {
    warn(`激活时启动本地桥接失败：${e?.message ?? e}`);
    try { skillManager.errors.set(PLUGIN_ID, `本地桥接启动失败：${e?.message ?? e}`); } catch { /* ignore */ }
  });
}

export function deactivate({ reason } = {}) {
  // 热重载时保留已连接的 Chrome 扩展长连接，避免编辑其它插件时瞬断
  if (reason === 'reload') {
    log('热重载切换中，保留 Chrome 扩展桥接长连接');
    return;
  }
  if (S.bridge) {
    S.bridge.stop().catch((e) => warn(`关闭桥接服务失败：${e?.message ?? e}`));
  }
  try { skillManager.errors.delete(PLUGIN_ID); } catch { /* ignore */ }
}

export function dispose() {
  // 热重载前由 plugin-loader 清理旧实例时会走 deactivate(reload)，仅在真正卸载时停服务
}
