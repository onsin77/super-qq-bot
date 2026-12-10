// Chrome 扩展内容脚本：挂在 https://gemini.google.com/* 页面中，
// 负责承接 background.js 下发的生图任务并调用 gemini-driver.js，按 jobId 异步回传进度与结果。

(() => {
  'use strict';

  if (globalThis.__QQAgentGeminiContentLoaded) return;
  globalThis.__QQAgentGeminiContentLoaded = true;

  const runningJobs = new Set();

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'ping') {
      const driver = globalThis.__QQAgentGeminiDriver;
      sendResponse({
        ok: true,
        url: location.href,
        state: driver ? driver.inspectPageState() : null
      });
      return false;
    }

    if (msg.type === 'canvas_fallback') {
      const driver = globalThis.__QQAgentGeminiDriver;
      if (!driver || typeof driver.canvasFallbackBySrc !== 'function') {
        sendResponse({ ok: false, error: '驱动未加载' });
        return false;
      }
      driver.canvasFallbackBySrc(msg.src)
        .then((res) => sendResponse(res ? { ok: true, ...res } : { ok: false, error: '页面未找到该图片或跨域受限' }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
      return true;
    }

    if (msg.type === 'start_job') {
      const jobId = String(msg.jobId || '');
      const driver = globalThis.__QQAgentGeminiDriver;
      if (!driver || typeof driver.runGenerateJob !== 'function') {
        sendResponse({ accepted: false, error: 'Gemini DOM 驱动尚未加载' });
        return false;
      }
      if (!jobId || runningJobs.has(jobId)) {
        sendResponse({ accepted: false, error: '任务 ID 无效或已在运行' });
        return false;
      }

      runningJobs.add(jobId);
      // 立即应答 accepted，避免长耗时生图触发 MV3 sendResponse 通道超时
      sendResponse({ accepted: true });

      const onProgress = (stage, detail) => {
        try {
          chrome.runtime.sendMessage({
            type: 'content_job_progress',
            jobId,
            stage: String(stage || ''),
            detail: String(detail || '')
          });
        } catch { /* ignore */ }
      };

      driver.runGenerateJob(msg.options || {}, onProgress)
        .then((result) => {
          chrome.runtime.sendMessage({
            type: 'content_job_done',
            jobId,
            result: result || { ok: false, code: 'DOM_ERROR', error: '未收到页面返回结果' }
          });
        })
        .catch((err) => {
          chrome.runtime.sendMessage({
            type: 'content_job_done',
            jobId,
            result: { ok: false, code: 'DOM_ERROR', error: String(err?.message ?? err) }
          });
        })
        .finally(() => {
          runningJobs.delete(jobId);
        });

      return false;
    }

    return false;
  });
})();
