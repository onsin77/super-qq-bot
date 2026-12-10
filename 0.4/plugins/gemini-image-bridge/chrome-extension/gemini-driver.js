// Google Gemini 网页/PWA 通用生图 DOM 驱动（单源实现：Chrome 扩展与 CDP 共用）
//
// 兼容 Gemini 2025~2026（含 2026-05 新版 gem-icon-button / download-generated-image-button
// 与 Nano Banana 2 / Imagen 界面）、中英文 UI 以及 Shadow DOM 自定义元素。

(() => {
  'use strict';

  const DRIVER_VERSION = '1.0.0';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 递归穿透 Shadow DOM 查询元素。 */
  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node) return;
      try {
        if (typeof node.querySelectorAll === 'function') {
          const found = node.querySelectorAll(selector);
          for (const el of found) {
            if (!seen.has(el)) {
              seen.add(el);
              results.push(el);
            }
          }
        }
      } catch { /* 忽略非法选择器在局部节点的异常 */ }
      let children;
      try {
        children = node.querySelectorAll ? node.querySelectorAll('*') : [];
      } catch {
        children = [];
      }
      for (const el of children) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return results;
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return false;
    }
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    const ariaDis = el.getAttribute?.('aria-disabled');
    if (ariaDis === 'true') return true;
    const innerBtn = el.querySelector?.('button');
    if (innerBtn && (innerBtn.disabled || innerBtn.getAttribute('aria-disabled') === 'true')) return true;
    return false;
  }

  function findComposer() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      '[contenteditable="true"][aria-label*="Gemini" i]',
      '[contenteditable="true"][aria-label*="prompt" i]',
      '[contenteditable="true"][aria-label*="输入"]',
      '[contenteditable="true"][aria-label*="问"]',
      '[contenteditable="true"][role="textbox"]',
      '[role="textbox"][contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'textarea[aria-label*="Gemini" i]',
      'textarea'
    ];
    for (const sel of selectors) {
      const list = queryAllDeep(sel).filter(isVisible);
      if (list.length) return list[0];
    }
    return null;
  }

  function isLoginRequired() {
    const host = String(location.hostname || '').toLowerCase();
    if (host.includes('accounts.google.com')) return true;
    if (findComposer()) return false;
    const signInLinks = queryAllDeep('a, button').filter((el) => {
      if (!isVisible(el)) return false;
      const t = String(el.textContent || el.getAttribute('aria-label') || '').trim();
      return /^(Sign in|Log in|登录|立即登录)$/i.test(t);
    });
    return signInLinks.length > 0;
  }

  async function waitForComposer(maxWaitMs = 18_000) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const host = String(location.hostname || '').toLowerCase();
      if (host.includes('accounts.google.com')) {
        return { ok: false, code: 'NOT_LOGGED_IN', error: 'Chrome 中的 Gemini 跳转到了 Google 登录页，请先在 Chrome 登录 Gemini 账号。' };
      }
      const el = findComposer();
      if (el) return { ok: true, el };
      await sleep(350);
    }
    if (isLoginRequired()) {
      return { ok: false, code: 'NOT_LOGGED_IN', error: 'Chrome 中的 Gemini 尚未登录或会话已过期，请先在 Chrome 打开 https://gemini.google.com/app 登录后重试。' };
    }
    return { ok: false, code: 'COMPOSER_NOT_FOUND', error: '未在 Gemini 页面找到提示词输入框（页面可能仍在加载或 UI 尚未就绪）。' };
  }

  /** 判断当前是否处于“生成中”（停止按钮 / 进度条 / busy 标志）。 */
  function isGeneratingNow(latestResp) {
    const stopSelectors = [
      'gem-icon-button.send-button.stop',
      'button.send-button.stop',
      '.send-button.stop',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'gem-icon-button[arialabel*="停止"]',
      'gem-icon-button[arialabel*="Stop" i]',
      'mat-icon[data-mat-icon-name="stop"]',
      'mat-icon[fonticon="stop"]'
    ];
    for (const sel of stopSelectors) {
      const found = queryAllDeep(sel).filter(isVisible);
      if (found.length) return true;
    }
    if (latestResp) {
      if (latestResp.getAttribute?.('aria-busy') === 'true') return true;
      const loaders = queryAllDeep(
        '[aria-busy="true"], mat-progress-bar, mat-spinner, .loading-indicator, .image-placeholder, .shimmer, .skeleton, .loading-spinner',
        latestResp
      ).filter(isVisible);
      if (loaders.length) return true;
    }
    return false;
  }

  function hasImagePlaceholder(latestResp) {
    if (!latestResp) return false;
    const holders = queryAllDeep(
      'generated-image, single-image, image-generation-placeholder, .image-placeholder, .generating-image, .loading-image, [data-test-id*="image-loading" i]',
      latestResp
    ).filter(isVisible);
    if (!holders.length) return false;
    // 如果容器里有还没加载完的图或没有任何大尺寸完成图，说明还在生图阶段
    const readyImgs = collectCandidateImages(latestResp, new WeakSet(), new Set());
    return readyImgs.length === 0;
  }

  function hasFeedbackControls(latestResp) {
    if (!latestResp) return false;
    const sels = [
      'img[alt="thumb_up"]',
      'img[alt="thumb_down"]',
      'mat-icon[data-mat-icon-name="thumb_up"]',
      'mat-icon[data-mat-icon-name="thumb_up_off_alt"]',
      'mat-icon[fonticon="thumb_up"]',
      'button[aria-label*="Good response" i]',
      'button[aria-label*="Bad response" i]',
      'button[aria-label*="赞"]',
      'button[aria-label*="踩"]',
      'button[aria-label*="复制"]',
      'button[aria-label*="Copy" i]',
      'message-actions'
    ];
    for (const sel of sels) {
      if (queryAllDeep(sel, latestResp).some(isVisible)) return true;
    }
    return false;
  }

  function hasDownloadGeneratedButton(scope) {
    const sels = [
      'download-generated-image-button',
      'button[data-test-id="download-generated-image-button"]',
      'button[aria-label*="Download full size" i]',
      'button[aria-label*="下载完整尺寸"]',
      'button[aria-label*="下载图片"]',
      'button[aria-label*="Download image" i]'
    ];
    for (const sel of sels) {
      if (queryAllDeep(sel, scope).some(isVisible)) return true;
    }
    return false;
  }

  /** 判断一张 <img> 是否是 Gemini 生成的大图（排除头像、图标、UI 装饰图）。 */
  function isLikelyGeneratedImage(img) {
    if (!img || img.tagName !== 'IMG') return false;
    const src = String(img.currentSrc || img.src || '').trim();
    if (!src) return false;

    const lower = src.toLowerCase();
    // 排除头像、静态 UI 图标与表情素材
    if (
      lower.includes('gstatic.com/lamda')
      || lower.includes('fonts.gstatic.com')
      || lower.includes('googleusercontent.com/a/')
      || lower.includes('googleusercontent.com/a-/')
      || lower.includes('/favicon')
      || lower.includes('avatar')
      || lower.includes('profile_photo')
      || /=s(16|24|32|40|48|64|72|96)(-|$)/.test(lower)
    ) {
      return false;
    }

    const inGenContainer = Boolean(
      img.closest?.('generated-image, single-image, .generated-image, .image-container, .attachment-preview, response-element')
    );
    const isGoogleGenSrc = (
      lower.includes('googleusercontent.com/gg')
      || lower.includes('googleusercontent.com/rd-gg')
      || lower.includes('lh3.googleusercontent.com')
      || lower.startsWith('blob:')
      || lower.startsWith('data:image/')
    );
    if (!inGenContainer && !isGoogleGenSrc) return false;

    // 确认图片已经真正解码加载出足够分辨率，不抢未加载完的占位图
    const nw = Number(img.naturalWidth) || 0;
    const nh = Number(img.naturalHeight) || 0;
    if (!img.complete || nw < 256 || nh < 256) return false;

    return true;
  }

  function collectCandidateImages(scope, beforeImgEls, beforeImgSrcs) {
    const imgs = queryAllDeep('img', scope || document);
    const out = [];
    const seenSrc = new Set();
    for (const img of imgs) {
      if (beforeImgEls && beforeImgEls.has(img)) continue;
      const src = String(img.currentSrc || img.src || '').trim();
      if (!src) continue;
      if (beforeImgSrcs && beforeImgSrcs.has(src)) continue;
      if (!isLikelyGeneratedImage(img)) continue;
      if (seenSrc.has(src)) continue;
      seenSrc.add(src);
      out.push(img);
    }
    // 优先排尺寸更大的图在前面
    out.sort((a, b) => ((b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight)));
    return out;
  }

  function findSendButton() {
    const selectors = [
      'gem-icon-button.send-button:not(.stop) button',
      'gem-icon-button.send-button:not(.stop)',
      'button.send-button:not(.stop)',
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send prompt" i]',
      'button[aria-label="Send" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="提交"]',
      'button[aria-label*="送信"]',
      'gem-icon-button[arialabel*="发送"] button',
      'gem-icon-button[arialabel*="Send" i] button'
    ];
    for (const sel of selectors) {
      const list = queryAllDeep(sel).filter((el) => isVisible(el) && !isDisabled(el));
      if (list.length) {
        const hit = list.find((el) => {
          const cls = String(el.className || '');
          const lbl = String(el.getAttribute?.('aria-label') || el.getAttribute?.('arialabel') || '');
          return !/\bstop\b/i.test(cls) && !/stop|停止/i.test(lbl);
        });
        if (hit) return hit;
      }
    }
    const icons = queryAllDeep('mat-icon[data-mat-icon-name="send"], mat-icon[fonticon="send"]');
    for (const icon of icons) {
      const btn = icon.closest('button, gem-icon-button');
      if (btn && isVisible(btn) && !isDisabled(btn)) return btn;
    }
    return null;
  }

  /**
   * 尝试点击 Gemini 的「制作图片 / 生成图片 / Create image」快捷工具（非致命，失败静默跳过）。
   */
  async function tryActivateCreateImageTool() {
    try {
      const matchRe = /^(制作图片|生成图片|创建图片|图像生成|Create image|Create images|Generate image|Image)$/i;
      const looseRe = /(制作图片|生成图片|创建图片|Create image|Generate image)/i;

      // 1) 若工具已激活（输入框下方已经有已选中的图片工具胶囊），直接跳过
      const activeChips = queryAllDeep('button[aria-pressed="true"], [aria-selected="true"], .selected-tool, .tool-chip').filter(isVisible);
      for (const chip of activeChips) {
        if (looseRe.test(String(chip.textContent || chip.getAttribute('aria-label') || ''))) {
          return { activated: true, method: 'already-active' };
        }
      }

      // 2) 直接可见的快捷按钮（如底部工具栏里的“制作图片 / Create image”）
      const directBtns = queryAllDeep('button, [role="button"], .mat-mdc-chip').filter(isVisible);
      for (const btn of directBtns) {
        const txt = String(btn.textContent || btn.getAttribute('aria-label') || '').trim();
        if (matchRe.test(txt)) {
          btn.click();
          await sleep(350);
          return { activated: true, method: 'direct-chip' };
        }
      }

      // 3) 打开“工具 / Tools / 上传和工具”抽屉寻找
      const toolToggleSelectors = [
        'toolbox-drawer button',
        'button[aria-label*="Tools" i]',
        'button[aria-label*="工具"]',
        'gem-icon-button[arialabel*="工具"] button',
        'gem-icon-button[arialabel*="工具"]',
        'gem-icon-button[arialabel*="Tools" i] button'
      ];
      let toggle = null;
      for (const sel of toolToggleSelectors) {
        const found = queryAllDeep(sel).filter((el) => isVisible(el) && !isDisabled(el));
        if (found.length) {
          toggle = found[0];
          break;
        }
      }
      if (!toggle) return { activated: false, method: 'no-tools-button' };

      toggle.click();
      await sleep(450);

      const menuItems = queryAllDeep('[role="menuitem"], [role="option"], .mat-mdc-menu-item, button').filter(isVisible);
      for (const item of menuItems) {
        const txt = String(item.textContent || item.getAttribute('aria-label') || '').trim();
        if (txt.length <= 40 && looseRe.test(txt)) {
          item.click();
          await sleep(350);
          return { activated: true, method: 'tools-menu' };
        }
      }

      // 没找到菜单项 → 按 Escape 关掉抽屉，避免遮挡输入框
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      await sleep(200);
      return { activated: false, method: 'menu-item-not-found' };
    } catch {
      return { activated: false, method: 'error' };
    }
  }

  /** 将参考图通过 ClipboardEvent 粘贴进 Gemini 输入框（可选能力）。 */
  async function attachReferenceImage(editor, refImg) {
    if (!refImg?.base64 || !refImg?.mime) return false;
    try {
      const bin = atob(refImg.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], refImg.filename || 'reference.png', { type: refImg.mime });
      const dt = new DataTransfer();
      dt.items.add(file);

      editor.focus();
      const pasteEv = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editor.dispatchEvent(pasteEv);

      // 等待附件上传动画完成（最多 15 秒）
      await sleep(700);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const uploading = queryAllDeep('.gem-attachment-content.loading, .upload-spinner, uploader-file-preview [aria-busy="true"]').filter(isVisible);
        if (!uploading.length) break;
        await sleep(400);
      }
      await sleep(400);
      return true;
    } catch {
      return false;
    }
  }

  /** 将提示词可靠写入 Quill / contenteditable / textarea，并触发 Angular 响应式更新。 */
  async function setPromptText(editor, text) {
    editor.focus();
    await sleep(100);

    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(editor, text);
      else editor.value = text;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    // 清空原内容
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
    } catch { /* ignore */ }

    // 优先 execCommand('insertText')，与 Quill/Angular 兼容性最好
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }

    const current = String(editor.innerText || editor.textContent || '').trim();
    if (!inserted || current.length < Math.min(8, text.trim().length)) {
      editor.textContent = '';
      const p = document.createElement('p');
      p.textContent = text;
      editor.appendChild(p);
      editor.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: text
      }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function extractResponseText(resp) {
    if (!resp) return '';
    const clones = queryAllDeep('.markdown, message-content, .response-content, .model-response-text', resp);
    const pieces = [];
    for (const el of clones) {
      const t = String(el.innerText || el.textContent || '').trim();
      if (t) pieces.push(t);
    }
    const text = (pieces.length ? pieces.join('\n') : String(resp.innerText || resp.textContent || '')).trim();
    return text.replace(/\s+/g, ' ').slice(0, 800);
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  /** 在页面内提取图片字节（适用于 blob:/data:，以及 CDP 模式或扩展下载兜底）。 */
  async function extractImageBytesInPage(img) {
    const src = String(img.currentSrc || img.src || '').trim();
    if (!src) return null;

    if (src.startsWith('data:image/')) {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(src);
      if (m) return { mime: m[1], base64: m[2], captureMethod: 'data-url' };
    }

    // 尝试直接 fetch（对 blob: 必成功；对同源/CORS 允许的 URL 也可能直接拿到高清原图）
    try {
      const res = await fetch(src, { credentials: 'include' });
      if (res.ok) {
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        const ab = await res.arrayBuffer();
        if (ab.byteLength >= 1024 && (ct.startsWith('image/') || src.startsWith('blob:'))) {
          return {
            mime: ct.split(';')[0] || 'image/png',
            base64: arrayBufferToBase64(ab),
            captureMethod: 'page-fetch'
          };
        }
      }
    } catch { /* 跨域限制时转 canvas 兜底 */ }

    // Canvas 兜底
    try {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w > 0 && h > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx2d = canvas.getContext('2d');
        ctx2d.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/png');
        const idx = dataUrl.indexOf(',');
        if (idx > 0) {
          return {
            mime: 'image/png',
            base64: dataUrl.slice(idx + 1),
            captureMethod: 'canvas'
          };
        }
      }
    } catch { /* tainted canvas 时留给扩展 background fetch 处理 */ }

    return null;
  }

  /** 专门供扩展 background 在 fetch 失败时调用的 canvas 兜底。 */
  async function canvasFallbackBySrc(targetSrc) {
    const imgs = queryAllDeep('img');
    const hit = imgs.find((im) => String(im.currentSrc || im.src || '').trim() === targetSrc);
    if (!hit) return null;
    return extractImageBytesInPage(hit);
  }

  /** 检查页面基本状态（登录态、输入框、响应数）。 */
  function inspectPageState() {
    const composer = findComposer();
    const responses = queryAllDeep('model-response');
    return {
      url: location.href,
      title: document.title,
      hasComposer: Boolean(composer),
      loginRequired: isLoginRequired(),
      responseCount: responses.length,
      driverVersion: DRIVER_VERSION
    };
  }

  /**
   * 主生图流程：输入提示词 → 发送 → 轮询等待新生成图片稳定 → 返回图片信息（及可选字节）。
   */
  async function runGenerateJob(opts = {}, onProgress = null) {
    const report = (stage, detail) => {
      try { if (typeof onProgress === 'function') onProgress(stage, detail); } catch { /* ignore */ }
    };

    const prompt = String(opts.prompt || '').trim();
    if (!prompt) return { ok: false, code: 'EMPTY_PROMPT', error: '生图提示词为空' };

    const timeoutMs = Math.min(300_000, Math.max(20_000, Number(opts.timeoutMs) || 120_000));
    const startedAt = Date.now();

    report('waiting_page', '等待 Gemini 输入框就绪');
    const compRes = await waitForComposer(18_000);
    if (!compRes.ok) return compRes;

    // 1) 记录发送前的已有响应与图片快照，避免误抓历史图
    const beforeResponses = queryAllDeep('model-response');
    const beforeResponseCount = beforeResponses.length;
    const beforeImgEls = new WeakSet();
    const beforeImgSrcs = new Set();
    for (const img of queryAllDeep('img')) {
      beforeImgEls.add(img);
      const s = String(img.currentSrc || img.src || '').trim();
      if (s) beforeImgSrcs.add(s);
    }

    // 2) 可选：尝试激活「制作图片 / Create image」工具
    if (opts.tryClickCreateImageTool !== false) {
      report('selecting_tool', '检查 Gemini 生图工具按钮');
      await tryActivateCreateImageTool();
    }

    // 重新获取 composer（切工具后节点可能重渲染）
    const editor = findComposer() || compRes.el;
    if (!editor) {
      return { ok: false, code: 'COMPOSER_LOST', error: '输入框在准备阶段失效，请重试。' };
    }

    // 3) 可选：粘贴参考图
    if (opts.referenceImage?.base64) {
      report('uploading_reference', '正在上传参考图到 Gemini');
      await attachReferenceImage(editor, opts.referenceImage);
    }

    // 4) 写入提示词并发送
    report('injecting_prompt', '正在向 Gemini 输入生图提示词');
    await setPromptText(editor, prompt);
    await sleep(350);

    const sendBtn = findSendButton();
    if (sendBtn) {
      sendBtn.click();
    } else {
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }

    // 二次确认是否真的发出去（1.5 秒后若输入框里还是整段原文且没有开始生成，再补一次 Enter / 点击）
    await sleep(1500);
    const afterRespCount = queryAllDeep('model-response').length;
    const leftover = String(editor.innerText || editor.value || '').trim();
    if (afterRespCount === beforeResponseCount && !isGeneratingNow(null) && leftover.length >= Math.min(10, prompt.length)) {
      const retryBtn = findSendButton();
      if (retryBtn) {
        retryBtn.click();
      } else {
        editor.focus();
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }
    }

    // 5) 轮询等待新图生成并稳定
    report('waiting_image', '已提交提示词，等待 Gemini 绘图中…');
    const deadline = startedAt + timeoutMs;
    let sawActivity = false;
    let stableImgKey = '';
    let stableImgSince = 0;
    let settledText = '';
    let settledTextSince = 0;
    let lastProgressAt = Date.now();

    while (Date.now() < deadline) {
      await sleep(700);
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);

      if (Date.now() - lastProgressAt >= 5000) {
        lastProgressAt = Date.now();
        report('waiting_image', `Gemini 绘图中（已等待 ${elapsedSec} 秒）…`);
      }

      const allResponses = queryAllDeep('model-response');
      const hasNewResponse = allResponses.length > beforeResponseCount;
      const latestResp = hasNewResponse ? allResponses[allResponses.length - 1] : null;
      const generating = isGeneratingNow(latestResp);
      if (generating || hasNewResponse) sawActivity = true;

      // 在最新回复里找候选图；如果 Gemini 更改了 model-response 标签名，也回退扫 main 中的新增大图
      const scope = latestResp || document.querySelector('main') || document.body;
      const candidates = collectCandidateImages(scope, beforeImgEls, beforeImgSrcs);

      if (candidates.length > 0) {
        const key = candidates.map((im) => `${im.currentSrc || im.src}|${im.naturalWidth}x${im.naturalHeight}`).join(';');
        if (key !== stableImgKey) {
          stableImgKey = key;
          stableImgSince = Date.now();
          report('rendering_image', '检测到生成图片，等待高清渲染完成…');
        }
        const stableMs = Date.now() - stableImgSince;
        const hasDownloadBtn = hasDownloadGeneratedButton(scope);
        const ready = (!generating && stableMs >= 1500) || (hasDownloadBtn && stableMs >= 2000) || (stableMs >= 4500 && !generating);

        if (ready) {
          report('extracting_image', '出图完成，正在提取高清原图…');
          const images = [];
          for (const img of candidates.slice(0, 2)) {
            const src = String(img.currentSrc || img.src || '').trim();
            const rect = img.getBoundingClientRect();
            const item = {
              src,
              width: Number(img.naturalWidth) || 0,
              height: Number(img.naturalHeight) || 0,
              alt: String(img.alt || '').slice(0, 200),
              rect: {
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height)
              }
            };
            // blob:/data: 或 CDP 模式在页面内直接读字节；https URL 在扩展模式下交给 background 高清拉取
            if (opts.extractInPage || src.startsWith('blob:') || src.startsWith('data:image/')) {
              const extracted = await extractImageBytesInPage(img);
              if (extracted) {
                item.base64 = extracted.base64;
                item.mime = extracted.mime;
                item.captureMethod = extracted.captureMethod;
              }
            }
            images.push(item);
          }

          return {
            ok: true,
            images,
            text: extractResponseText(latestResp),
            durationMs: Date.now() - startedAt
          };
        }
        continue;
      }

      // 尚无图片：检查是否变成了纯文字回复 / 审核拒绝（谨慎防误判“正在为您生成图片…”的过渡文案）
      if (latestResp && !generating && !hasImagePlaceholder(latestResp) && (Date.now() - startedAt) >= 6000) {
        const respText = extractResponseText(latestResp);
        const looksPendingText = /(正在.*生成|为您生成|generating|creating.*image|请稍候|稍等)/i.test(respText);
        if (respText && !looksPendingText) {
          if (respText !== settledText) {
            settledText = respText;
            settledTextSince = Date.now();
          } else {
            const quietMs = Date.now() - settledTextSince;
            const hasFeedback = hasFeedbackControls(latestResp);
            if ((hasFeedback && quietMs >= 4500) || quietMs >= 9000) {
              return {
                ok: false,
                code: 'TEXT_ONLY',
                text: respText,
                error: `Gemini 未生成图片，返回了文字回复：${respText.slice(0, 260)}`
              };
            }
          }
        }
      }

      if (!sawActivity && (Date.now() - startedAt) >= 18_000) {
        return {
          ok: false,
          code: 'SEND_NOT_TRIGGERED',
          error: '提示词已填入 Gemini，但 18 秒内未检测到开始生成（请检查 Chrome 中 Gemini 页面是否需要验证或网络代理异常）。'
        };
      }
    }

    return {
      ok: false,
      code: 'TIMEOUT',
      error: `等待 Gemini 生图超时（超过 ${Math.round(timeoutMs / 1000)} 秒仍未检测到完整生成的图片）。`
    };
  }

  globalThis.__QQAgentGeminiDriver = {
    version: DRIVER_VERSION,
    inspectPageState,
    runGenerateJob,
    canvasFallbackBySrc
  };
})();
