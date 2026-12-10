'use strict';

const statusPill = document.getElementById('statusPill');
const statusText = document.getElementById('statusText');
const portInput = document.getElementById('portInput');
const reconnectBtn = document.getElementById('reconnectBtn');
const tabInfo = document.getElementById('tabInfo');
const openGeminiBtn = document.getElementById('openGeminiBtn');
const testPrompt = document.getElementById('testPrompt');
const testBtn = document.getElementById('testBtn');
const testLog = document.getElementById('testLog');
const previewImg = document.getElementById('previewImg');

async function refreshStatus() {
  try {
    const st = await chrome.runtime.sendMessage({ type: 'popup_status' });
    if (!st) return;
    portInput.value = String(st.port || 3219);
    statusPill.className = 'pill ' + (st.busy ? 'busy' : (st.connected ? 'online' : 'offline'));
    statusText.textContent = st.busy ? '正在生图…' : (st.connected ? '已连 QQ Agent' : '未连接');
    const count = Array.isArray(st.geminiTabs) ? st.geminiTabs.length : 0;
    tabInfo.textContent = `当前 Gemini 标签页：${count} 个`;
  } catch (err) {
    statusPill.className = 'pill offline';
    statusText.textContent = '状态异常';
    tabInfo.textContent = String(err?.message ?? err);
  }
}

reconnectBtn.addEventListener('click', async () => {
  const port = Number(portInput.value) || 3219;
  reconnectBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'popup_reconnect', port });
    setTimeout(refreshStatus, 600);
  } finally {
    reconnectBtn.disabled = false;
  }
});

openGeminiBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup_open_gemini' });
  setTimeout(refreshStatus, 800);
});

testBtn.addEventListener('click', async () => {
  const prompt = String(testPrompt.value || '').trim();
  const port = Number(portInput.value) || 3219;
  if (!prompt) return;

  testBtn.disabled = true;
  previewImg.style.display = 'none';
  testLog.textContent = '正在向 QQ Agent 桥接提交生图任务（约 10~40 秒）…';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: `请直接生成一张高质量图片（不要只回复文字描述）。画面内容：${prompt}`
      })
    });
    const data = await res.json();
    if (!data?.ok) {
      testLog.textContent = `生图失败：${data?.error || '未知错误'}`;
      return;
    }
    const first = Array.isArray(data.images) ? data.images[0] : null;
    if (first?.base64) {
      const mime = first.mime || 'image/png';
      previewImg.src = `data:${mime};base64,${first.base64}`;
      previewImg.style.display = 'block';
      testLog.textContent = `生图成功（${first.width || '?'}x${first.height || '?'}，耗时 ${Math.round((data.durationMs || 0) / 100) / 10}s，通道：${data.transport || 'extension'}）`;
    } else {
      testLog.textContent = '收到成功响应但未包含图片数据';
    }
  } catch (err) {
    testLog.textContent = `无法连接 QQ Agent 本地端口 ${port}：${err?.message ?? err}`;
  } finally {
    testBtn.disabled = false;
    refreshStatus();
  }
});

refreshStatus();
setInterval(refreshStatus, 2500);
