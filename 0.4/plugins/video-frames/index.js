// video-frames —— 视频抽帧与媒体链路热增强（确定性型插件）
//
// 1. 为 VideoReader 提供 `video.frames.available` / `video.frames` 能力（支持自定义或自动发现的 ffmpeg.exe，无需 ffprobe.exe）；
// 2. 提供 `llm.retry-advisor`：当网关拒绝 video_url（400/415/422）时自动抽取关键帧转为 image_url 重试；
// 3. 对已在运行中的 QQ Agent 进程执行幂等原型热补丁：立即把旧缓存的 VideoReader.prototype.probe 与
//    get_message_images / get_sticker_image / read_video / send_sticker / send_image 切换到 media-resolver.js，
//    实现无需重启即可修复 Clash Fake-IP 误杀与 QQNT rkey 过期续期。
import { locateFfmpeg, extractVideoFrames, degradeVideoUrlParts } from '../../src/ffmpeg-locator.js';
import {
  probeVideoWithReader,
  executeGetStickerImage,
  executeGetMessageImages,
  executeReadVideo,
  executeSendSticker,
  executeSendImage
} from '../../src/media-resolver.js';
import { VideoReader } from '../../src/video-reader.js';
import { Orchestrator } from '../../src/orchestrator.js';
import { getTool, registerTool, listTools } from '../../src/tool-registry.js';

const DEFAULTS = {
  defaultFrames: 6,
  maxDim: 960,
  jpegQuality: 4,
  ffmpegPath: ''
};

const ORIG_PROBE_SYM = Symbol.for('qqagent.origVideoProbe');
const ORIG_REFRESH_SYM = Symbol.for('qqagent.origRefreshToolDefs');
const ORIG_TOOLS_SYM = Symbol.for('qqagent.origCoreToolExecutes');
const PATCH_ACTIVE_SYM = Symbol.for('qqagent.videoFramesPatchActive');

const CORE_TOOL_EXECUTORS = {
  get_sticker_image: executeGetStickerImage,
  get_message_images: executeGetMessageImages,
  read_video: executeReadVideo,
  send_sticker: executeSendSticker,
  send_image: executeSendImage
};

let readCfg = () => DEFAULTS;
let log = () => {};
let warn = () => {};

function settings() {
  const raw = (typeof readCfg === 'function' ? readCfg() : null) || {};
  return {
    defaultFrames: Math.max(1, Math.min(12, Math.floor(Number(raw.defaultFrames) || DEFAULTS.defaultFrames))),
    maxDim: Math.max(240, Math.min(2048, Math.floor(Number(raw.maxDim) || DEFAULTS.maxDim))),
    jpegQuality: Math.max(2, Math.min(31, Math.floor(Number(raw.jpegQuality) || DEFAULTS.jpegQuality))),
    ffmpegPath: String(raw.ffmpegPath ?? '').trim()
  };
}

function patchCoreMediaTools() {
  const g = globalThis;
  if (!(g[ORIG_TOOLS_SYM] instanceof Map)) {
    g[ORIG_TOOLS_SYM] = new Map();
  }
  const origMap = g[ORIG_TOOLS_SYM];

  for (const [id, nextExecute] of Object.entries(CORE_TOOL_EXECUTORS)) {
    const cur = getTool(id);
    if (!cur) continue;
    // 仅当当前 execute 不是已知热补丁函数时，记录为原始核心实现（支持被 refreshToolDefs 覆盖后重新采集）
    if (typeof cur.execute === 'function' && !cur.execute.__qqagentPatchedMediaTool) {
      origMap.set(id, cur.execute);
    }
    if (cur.execute !== nextExecute) {
      nextExecute.__qqagentPatchedMediaTool = true;
      registerTool({ ...cur, execute: nextExecute });
    }
  }
}

function installHotPatches() {
  const g = globalThis;
  g[PATCH_ACTIVE_SYM] = true;

  if (VideoReader?.prototype) {
    if (!VideoReader.prototype[ORIG_PROBE_SYM]) {
      VideoReader.prototype[ORIG_PROBE_SYM] = VideoReader.prototype.probe;
    }
    VideoReader.prototype.probe = function patchedVideoProbe(media, opts = {}) {
      return probeVideoWithReader(this, media, opts);
    };
  }

  if (Orchestrator?.prototype) {
    if (!Orchestrator.prototype[ORIG_REFRESH_SYM]) {
      Orchestrator.prototype[ORIG_REFRESH_SYM] = Orchestrator.prototype.refreshToolDefs;
    }
    const origRefresh = Orchestrator.prototype[ORIG_REFRESH_SYM];
    Orchestrator.prototype.refreshToolDefs = function patchedRefreshToolDefs(...args) {
      const len = origRefresh.apply(this, args);
      if (globalThis[PATCH_ACTIVE_SYM]) {
        patchCoreMediaTools();
        this.toolDefs = listTools();
        return this.toolDefs.length;
      }
      return len;
    };
  }

  patchCoreMediaTools();
}

function uninstallHotPatches({ restoreOriginals = true } = {}) {
  const g = globalThis;
  g[PATCH_ACTIVE_SYM] = false;
  if (!restoreOriginals) return;

  if (VideoReader?.prototype?.[ORIG_PROBE_SYM]) {
    VideoReader.prototype.probe = VideoReader.prototype[ORIG_PROBE_SYM];
  }
  if (Orchestrator?.prototype?.[ORIG_REFRESH_SYM]) {
    Orchestrator.prototype.refreshToolDefs = Orchestrator.prototype[ORIG_REFRESH_SYM];
  }
  const origMap = g[ORIG_TOOLS_SYM];
  if (origMap instanceof Map) {
    for (const [id, origExec] of origMap.entries()) {
      const cur = getTool(id);
      if (cur && typeof origExec === 'function') {
        try { registerTool({ ...cur, execute: origExec }); } catch { /* ignore */ }
      }
    }
  }
}

export function available() {
  const ffmpeg = locateFfmpeg(settings().ffmpegPath);
  if (!ffmpeg) {
    return { ok: false, reason: '未找到可用的 ffmpeg 可执行文件（可在插件设置填写 ffmpegPath）' };
  }
  return true;
}

export async function setup(api) {
  readCfg = typeof api?.config === 'function' ? api.config : (() => DEFAULTS);
  log = typeof api?.log === 'function' ? api.log : (() => {});
  warn = typeof api?.warn === 'function' ? api.warn : log;
  installHotPatches();
  const ff = locateFfmpeg(settings().ffmpegPath);
  if (ff) {
    log('视频抽帧与媒体增强已加载（ffmpeg=%s，默认 %s 帧）', ff, settings().defaultFrames);
  } else {
    warn('视频抽帧插件已加载，但暂未找到 ffmpeg；已注入 Fake-IP 与直链续期媒体热补丁');
  }
}

export function activate() {
  installHotPatches();
}

export function deactivate(ctx = {}) {
  const isReload = ctx?.reason === 'reload';
  uninstallHotPatches({ restoreOriginals: !isReload });
}

export function dispose() {
  uninstallHotPatches({ restoreOriginals: false });
}

export const providers = {
  'video.frames.available': () => {
    const ffmpeg = locateFfmpeg(settings().ffmpegPath);
    return {
      ok: Boolean(ffmpeg),
      ffmpeg: ffmpeg || null,
      reason: ffmpeg ? '' : '未找到可用的 ffmpeg 可执行文件'
    };
  },

  'video.frames': async ({ filePath, count, durationSec } = {}) => {
    const s = settings();
    return extractVideoFrames(filePath, {
      count: count || s.defaultFrames,
      durationSec: Number(durationSec) || 0,
      maxDim: s.maxDim,
      jpegQuality: s.jpegQuality,
      customFfmpeg: s.ffmpegPath
    });
  },

  'llm.retry-advisor': async ({ body, errorText, status } = {}) => {
    if (![400, 415, 422].includes(Number(status))) return null;
    if (!/video_url|unknown variant.*video/i.test(String(errorText || ''))) return null;
    return degradeVideoUrlParts(body, { customFfmpeg: settings().ffmpegPath });
  }
};
