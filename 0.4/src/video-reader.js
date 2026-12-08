// 视频读取：探测视频元信息（时长/分辨率/大小/格式），并按配置决定怎么让模型"看"到画面。
//
// ── 两条路线（互斥，由 config.api.videoMode 决定）──────────────────────
//   native 全模态模型直接读视频：把视频地址作为 video 部分发给模型。
//          由设置页的「视频输入专用模型」声明"我有这种模型"，核心不猜。
//   frames 抽帧：把视频变成若干张图片，任何视觉模型都能用。
//          实现放在 `skills/video-frames`（capability `video.frames`），
//          本模块通过能力名取用 —— 关掉 Skill 就自动退回"只给元信息"。
//
// 为什么不两条一起喂：同一段内容重复计费，而且视频部分和图片部分混在一起
// 多数网关会因格式冲突直接 400。二选一是刻意的设计，不是偷懒。
//
// 探测元信息本身是**尽力而为**的：NapCat/OneBot 的视频缓存不一定在，
// ffprobe/ffmpeg 也不一定装了。每一步失败都降级，绝不抛出让模型看到一串技术错误。
import { getConfig } from './config.js';
import { skillManager } from './skills/manager.js';
import {
  VIDEO_MODES,
  resolveVideoRoute,
  probeVideoWithReader
} from './media-resolver.js';

export { VIDEO_MODES, resolveVideoRoute };

export class VideoReader {
  constructor(onebot) {
    this.onebot = onebot;
  }

  /** 抽帧能力是否可用（Skill 生效 + ffmpeg 存在）。 */
  async framesAvailable() {
    const providers = skillManager.getCapabilityProviders('video.frames.available', {});
    if (!providers.length) return false;
    for (const p of providers) {
      try {
        const r = await p.fn({});
        if (r?.ok === false) return false;
        if (r?.ok === true) return true;
      } catch { /* 探测异常按不可用处理 */ }
    }
    return false;
  }

  /** 当前配置下这条视频会走哪条路（UI 展示 / 排障用）。 */
  async describeRoute(media = {}) {
    const cfg = getConfig();
    const framesOk = await this.framesAvailable();
    const hasUrl = /^https?:\/\//i.test(String(media?.url || ''));
    return resolveVideoRoute({
      mode: cfg.api?.videoMode,
      videoModel: cfg.api?.videoModel,
      framesOk,
      hasUrl
    });
  }

  /**
   * 探测一个视频媒体（{ file, url, path }）的元信息，并按配置取回画面。
   */
  async probe(media, { count = 0, chatKey = '', messageId = null } = {}) {
    return probeVideoWithReader(this, media, { count, chatKey, messageId });
  }
}
