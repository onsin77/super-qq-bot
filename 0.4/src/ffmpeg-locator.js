// FFmpeg / FFprobe 统一定位与媒体探测工具。
//
// 背景：Windows 桌面端用户常在 FormatFactory、oopz、独立解压包或自定义路径
// 安装了 ffmpeg.exe，但未写入系统 PATH，且常见精简发行版不包含 ffprobe.exe。
// 本模块集中完成二进制探测（支持自定义路径/环境变量/配置/常见目录）与媒体
// 元信息解析（优先 ffprobe JSON，无 ffprobe 时解析 ffmpeg -i 输出），供
// video-reader、image-compress、gif-to-video 与 video-frames 插件复用。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { getConfig } from './config.js';

const RETRY_MS = 60_000;
const probeCache = new Map(); // cacheKey -> { bin: string|null, at: number }

const WINDOWS_FFMPEG_CANDIDATES = [
  'D:\\applications\\FormatFactory\\ffmpeg.exe',
  'D:\\applications\\oopz\\ffmpeg.exe',
  'C:\\ffmpeg\\bin\\ffmpeg.exe',
  'D:\\ffmpeg\\bin\\ffmpeg.exe',
  'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
  'C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe'
];

const WINDOWS_FFPROBE_CANDIDATES = [
  'D:\\applications\\FormatFactory\\ffprobe.exe',
  'D:\\applications\\oopz\\ffprobe.exe',
  'C:\\ffmpeg\\bin\\ffprobe.exe',
  'D:\\ffmpeg\\bin\\ffprobe.exe',
  'C:\\Program Files\\ffmpeg\\bin\\ffprobe.exe',
  'C:\\Program Files (x86)\\ffmpeg\\bin\\ffprobe.exe'
];

function isPathLike(candidate) {
  return /[\\/]/.test(String(candidate || ''));
}

function testExecutable(bin) {
  const target = String(bin || '').trim();
  if (!target) return false;
  if (isPathLike(target) && !fs.existsSync(target)) return false;
  try {
    const r = spawnSync(target, ['-version'], {
      stdio: 'ignore',
      timeout: 4000,
      windowsHide: true
    });
    return r && !r.error && r.status === 0;
  } catch {
    return false;
  }
}

function buildCandidates(kind, customPath = '') {
  const list = [];
  const push = (v) => {
    const s = String(v || '').trim().replace(/^["']|["']$/g, '');
    if (s && !list.includes(s)) list.push(s);
  };

  if (customPath) {
    if (kind === 'ffprobe') {
      // 如果传入的是 ffmpeg 目录或路径，顺带探测同目录 ffprobe
      if (/ffmpeg(\.exe)?$/i.test(customPath)) {
        push(customPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'));
      } else {
        push(customPath);
      }
    } else {
      push(customPath);
    }
  }

  let cfgApi = {};
  try { cfgApi = getConfig()?.api || {}; } catch { /* ignore */ }

  if (kind === 'ffmpeg') {
    push(process.env.QQ_AGENT_FFMPEG);
    push(cfgApi.ffmpegPath);
    push('ffmpeg');
    push('ffmpeg.exe');
    for (const c of WINDOWS_FFMPEG_CANDIDATES) push(c);
  } else {
    push(process.env.QQ_AGENT_FFPROBE);
    push(cfgApi.ffprobePath);
    // 若配置了自定义 ffmpegPath，尝试其同级目录的 ffprobe
    const cfgFfmpeg = String(cfgApi.ffmpegPath || process.env.QQ_AGENT_FFMPEG || '').trim();
    if (cfgFfmpeg && /ffmpeg(\.exe)?$/i.test(cfgFfmpeg)) {
      push(cfgFfmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'));
    }
    push('ffprobe');
    push('ffprobe.exe');
    for (const c of WINDOWS_FFPROBE_CANDIDATES) push(c);
  }
  return list;
}

function locateBinary(kind, customPath = '') {
  const cfgPath = (() => {
    try { return String(getConfig()?.api?.ffmpegPath || ''); } catch { return ''; }
  })();
  const key = `${kind}|${String(customPath || '').trim()}|${cfgPath}`;
  const cached = probeCache.get(key);
  if (cached) {
    if (cached.bin) return cached.bin;
    if (Date.now() - cached.at < RETRY_MS) return null;
  }
  let found = null;
  for (const cand of buildCandidates(kind, customPath)) {
    if (testExecutable(cand)) {
      found = cand;
      break;
    }
  }
  probeCache.set(key, { bin: found, at: Date.now() });
  return found;
}

/** 同步探测可用 ffmpeg 路径；结果缓存（失败 60 秒后可重探）。 */
export function locateFfmpeg(customPath = '') {
  return locateBinary('ffmpeg', customPath);
}

/** 同步探测可用 ffprobe 路径；结果缓存（失败 60 秒后可重探）。 */
export function locateFfprobe(customPath = '') {
  return locateBinary('ffprobe', customPath);
}

/** 测试或设置变更后清理探测缓存。 */
export function __resetFfmpegLocatorCache() {
  probeCache.clear();
}

function runCollect(cmd, args, { timeoutMs = 15000, collectStdout = false, collectStderr = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (!done) {
        done = true;
        resolve(val);
      }
    };
    let child;
    try {
      child = spawn(cmd, args, {
        stdio: ['ignore', collectStdout ? 'pipe' : 'ignore', collectStderr ? 'pipe' : 'ignore'],
        windowsHide: true
      });
    } catch {
      return finish(null);
    }
    const outChunks = [];
    const errChunks = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(null);
    }, timeoutMs);
    if (collectStdout && child.stdout) child.stdout.on('data', (d) => outChunks.push(d));
    if (collectStderr && child.stderr) child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({
        code,
        stdout: collectStdout ? Buffer.concat(outChunks) : null,
        stderr: collectStderr ? Buffer.concat(errChunks).toString('utf8') : ''
      });
    });
  });
}

/**
 * 解析 `ffmpeg -hide_banner -i <file>` 输出的 stderr 元信息。
 * 兼容没有 ffprobe.exe 的 Windows 环境。
 */
export function parseFfmpegProbeText(stderr = '') {
  const out = {};
  const text = String(stderr || '');
  if (!text) return out;

  const inputMatch = /Input\s+#\d+,\s*([^,\r\n]+)(?:,\s*from\s+)/i.exec(text);
  if (inputMatch) out.format = String(inputMatch[1]).trim();

  const durMatch = /Duration:\s*(\d{1,3}):(\d{2}):(\d{2}(?:\.\d+)?)/i.exec(text);
  if (durMatch) {
    const secs = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
    if (Number.isFinite(secs) && secs > 0) out.durationSec = secs;
  }

  for (const line of text.split(/\r?\n/)) {
    if (!/Stream\s+#/i.test(line) || !/:\s*Video:/i.test(line)) continue;
    const dimMatch = /(?:,\s*|\s)(\d{2,5})x(\d{2,5})(?:[\s,\[\\]|$)/.exec(line);
    if (dimMatch) {
      const w = Number(dimMatch[1]);
      const h = Number(dimMatch[2]);
      if (w > 0 && h > 0) {
        out.width = w;
        out.height = h;
      }
    }
    if (!out.format) {
      const codecMatch = /:\s*Video:\s*([a-z0-9_-]+)/i.exec(line);
      if (codecMatch) out.format = String(codecMatch[1]).trim();
    }
    if (out.width && out.height) break;
  }
  return out;
}

/**
 * 读取视频或图片的元信息（sizeBytes / durationSec / width / height / format）。
 * 优先走 ffprobe JSON；无 ffprobe 时自动回退 ffmpeg stderr 解析。
 */
export async function probeMediaInfo(filePath, { customFfmpeg = '' } = {}) {
  const out = {};
  const target = String(filePath || '').trim();
  if (!target || !fs.existsSync(target)) return out;
  try {
    out.sizeBytes = fs.statSync(target).size;
  } catch { /* ignore */ }

  const ffprobe = locateFfprobe(customFfmpeg);
  if (ffprobe) {
    const r = await runCollect(ffprobe, [
      '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', target
    ], { timeoutMs: 12000, collectStdout: true });
    const txt = r?.stdout ? r.stdout.toString('utf8') : '';
    if (txt) {
      try {
        const j = JSON.parse(txt);
        const vstream = (j.streams || []).find((s) => s.codec_type === 'video' || s.width);
        if (vstream) {
          if (vstream.width) out.width = Number(vstream.width);
          if (vstream.height) out.height = Number(vstream.height);
        }
        if (j.format) {
          const d = Number(j.format.duration);
          if (Number.isFinite(d) && d > 0) out.durationSec = d;
          if (j.format.format_name) out.format = String(j.format.format_name);
          const sz = Number(j.format.size);
          if (Number.isFinite(sz) && sz > 0) out.sizeBytes = sz;
        }
        if (out.width && out.height) return out;
      } catch { /* 回退到 ffmpeg */ }
    }
  }

  const ffmpeg = locateFfmpeg(customFfmpeg);
  if (ffmpeg) {
    const r = await runCollect(ffmpeg, ['-hide_banner', '-i', target], {
      timeoutMs: 12000,
      collectStderr: true
    });
    if (r?.stderr) {
      const parsed = parseFfmpegProbeText(r.stderr);
      if (parsed.durationSec && !out.durationSec) out.durationSec = parsed.durationSec;
      if (parsed.width && !out.width) out.width = parsed.width;
      if (parsed.height && !out.height) out.height = parsed.height;
      if (parsed.format && !out.format) out.format = parsed.format;
    }
  }
  return out;
}

/**
 * 均匀抽取视频帧为 JPEG Data URL（最多 12 帧，每帧 ≤maxDim）。
 * @returns {Promise<{frames: string[], times: number[], durationSec?: number, error?: string}>}
 */
export async function extractVideoFrames(filePath, {
  count = 6,
  durationSec = 0,
  maxDim = 960,
  jpegQuality = 4,
  customFfmpeg = ''
} = {}) {
  const ffmpeg = locateFfmpeg(customFfmpeg);
  if (!ffmpeg) return { frames: [], times: [], error: '未找到可用的 ffmpeg 可执行文件' };
  if (!filePath || !fs.existsSync(filePath)) return { frames: [], times: [], error: '视频文件不存在' };

  let dur = Number(durationSec) || 0;
  if (!(dur > 0)) {
    const meta = await probeMediaInfo(filePath, { customFfmpeg });
    dur = Number(meta.durationSec) || 0;
  }

  const want = Math.max(1, Math.min(12, Math.floor(Number(count) || 6)));
  const dim = Math.max(240, Math.min(2048, Math.floor(Number(maxDim) || 960)));
  const q = Math.max(2, Math.min(31, Math.floor(Number(jpegQuality) || 4)));

  const timestamps = [];
  if (!(dur > 0.2)) {
    timestamps.push(0);
  } else if (want === 1) {
    timestamps.push(Number((dur * 0.25).toFixed(2)));
  } else {
    const maxT = Math.max(0, dur - 0.15);
    let prev = -1;
    for (let i = 0; i < want; i++) {
      const frac = 0.05 + (0.90 * i) / (want - 1);
      const t = Number(Math.max(0, Math.min(maxT, dur * frac)).toFixed(2));
      if (t !== prev) {
        timestamps.push(t);
        prev = t;
      }
    }
  }

  const vf = `scale='min(${dim},iw)':'min(${dim},ih)':force_original_aspect_ratio=decrease`;
  const captureAt = async (t) => {
    const r = await runCollect(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(t),
      '-i', filePath,
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', String(q),
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1'
    ], { timeoutMs: 25000, collectStdout: true });
    const buf = r?.stdout;
    if (!buf || buf.length < 32 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  };

  const frames = [];
  const times = [];
  for (const t of timestamps) {
    let dataUrl = await captureAt(t);
    if (!dataUrl && t > 0 && frames.length === 0) {
      dataUrl = await captureAt(0);
      if (dataUrl) {
        frames.push(dataUrl);
        times.push(0);
        continue;
      }
    }
    if (dataUrl) {
      frames.push(dataUrl);
      times.push(t);
    }
  }

  if (!frames.length) return { frames: [], times: [], durationSec: dur || undefined, error: 'ffmpeg 未能解码出视频帧' };
  return { frames, times, durationSec: dur || undefined };
}

/**
 * 把请求体中被网关拒绝的 video_url 部件降级为最多 4 张抽帧 image_url（无法抽帧则改为文本说明）。
 * 返回 { body, reason }；请求体未含 video_url 时返回 null。
 */
export async function degradeVideoUrlParts(body, { customFfmpeg = '' } = {}) {
  const msgs = body?.messages;
  if (!Array.isArray(msgs)) return null;
  let changed = false;
  let convertedFrames = 0;

  const nextMessages = [];
  for (const m of msgs) {
    if (!m || !Array.isArray(m.content) || !m.content.some((p) => p?.type === 'video_url')) {
      nextMessages.push(m);
      continue;
    }
    const nextParts = [];
    for (const part of m.content) {
      if (part?.type !== 'video_url') {
        nextParts.push(part);
        continue;
      }
      changed = true;
      const rawUrl = String(part?.video_url?.url || '').trim();
      const b64Match = /^data:video\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawUrl);
      if (b64Match) {
        const ext = b64Match[1].toLowerCase().includes('webm') ? '.webm' : '.mp4';
        const stamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const tmpFile = path.join(os.tmpdir(), `qqa_vfall_${stamp}${ext}`);
        try {
          fs.writeFileSync(tmpFile, Buffer.from(b64Match[2].replace(/\s+/g, ''), 'base64'));
          const extRes = await extractVideoFrames(tmpFile, { count: 4, maxDim: 768, customFfmpeg });
          if (extRes.frames.length) {
            convertedFrames += extRes.frames.length;
            nextParts.push({ type: 'text', text: `[系统降级：当前模型不支持原生 video_url，已抽取 ${extRes.frames.length} 张视频关键帧]` });
            for (const f of extRes.frames) {
              nextParts.push({ type: 'image_url', image_url: { url: f } });
            }
            continue;
          }
        } catch { /* fall through to text note */ }
        finally {
          try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* ignore */ }
        }
      }
      nextParts.push({
        type: 'text',
        text: rawUrl && !rawUrl.startsWith('data:')
          ? `[当前模型不支持原生 video_url（${rawUrl.slice(0, 120)}），仅可读文本说明]`
          : '[当前模型不支持原生 video_url，暂无法查看视频内容]'
      });
    }
    nextMessages.push({ ...m, content: nextParts });
  }

  if (!changed) return null;
  return {
    body: { ...body, messages: nextMessages },
    reason: convertedFrames > 0
      ? `当前模型不支持 video_url，已自动转为 ${convertedFrames} 张视频抽帧图片重试`
      : '当前模型不支持 video_url，已去除视频部件并改用文本说明重试'
  };
}

