// 自动化端到端测试：验证 gemini-image-bridge 插件清单、工具注册、系统提示词注入、
// WebSocket 桥接协议、串行队列、图片魔数校验、落盘保存与 QQ Agent 发送链路。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(TEST_DIR, '..');
const APP_ROOT = path.resolve(PLUGIN_DIR, '..', '..');

// 隔离测试数据目录，避免污染正式 data/
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-gemini-test-'));
process.env.QQ_AGENT_DATA_DIR = TMP_DATA;

// 构造合法的最小 2x2 PNG Buffer（带正确 CRC）
function makeTinyPng() {
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255]);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

try {
  // 1. 语法检查全部 JS 文件（含 Chrome 扩展脚本）
  await test('Syntax check all plugin & Chrome extension JS files', async () => {
    const jsFiles = [
      'index.js',
      'lib/bridge-server.js',
      'lib/cdp-client.js',
      'scripts/test-bridge.mjs',
      'chrome-extension/gemini-driver.js',
      'chrome-extension/content.js',
      'chrome-extension/background.js',
      'chrome-extension/popup.js'
    ];
    for (const rel of jsFiles) {
      const full = path.join(PLUGIN_DIR, rel);
      const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
      assert.equal(r.status, 0, `Syntax error in ${rel}: ${r.stderr}`);
    }
    // 校验 manifest JSON
    const pj = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
    assert.equal(pj.id, 'gemini-image-bridge');
    const em = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'chrome-extension', 'manifest.json'), 'utf8'));
    assert.equal(em.manifest_version, 3);
  });

  // 2. 通过 QQ Agent 真实 plugin-loader 加载并校验零警告、工具注册与系统提示词注入
  const { loadPlugins } = await import(`file:///${path.join(APP_ROOT, 'src/plugin-loader.js').replace(/\\/g, '/')}`);
  const { skillManager } = await import(`file:///${path.join(APP_ROOT, 'src/skills/manager.js').replace(/\\/g, '/')}`);
  const { getTool } = await import(`file:///${path.join(APP_ROOT, 'src/tool-registry.js').replace(/\\/g, '/')}`);
  const { buildSystemPrompt } = await import(`file:///${path.join(APP_ROOT, 'src/prompt.js').replace(/\\/g, '/')}`);

  const loaderLogs = [];

  await test('Load plugin via real plugin-loader with zero placement warnings', async () => {
    const res = await loadPlugins({
      roots: { plugins: path.join(APP_ROOT, 'plugins'), skills: path.join(TMP_DATA, 'empty-skills') },
      log: (msg) => loaderLogs.push(String(msg))
    });
    const gemFailed = res.failed.find((x) => x.id === 'gemini-image-bridge');
    assert.equal(gemFailed, undefined, `gemini-image-bridge failed: ${JSON.stringify(gemFailed)}`);
    assert.ok(res.loaded.some((x) => x.id === 'gemini-image-bridge'));
    const placementWarn = loaderLogs.find((l) => l.includes('gemini-image-bridge') && l.includes('⚠️'));
    assert.equal(placementWarn, undefined, `Unexpected warning: ${placementWarn}`);
    assert.ok(skillManager.hasCapability('gemini.image-bridge'));
    assert.ok(getTool('gemini-image-bridge__generate_image'));
    assert.ok(getTool('gemini-image-bridge__bridge_status'));
  });

  await test('System prompt informs bot about Gemini AI image generation', async () => {
    const sysPrompt = buildSystemPrompt({
      persona: { botName: '小鲸鱼', roleText: '可爱群友', participation: 50 },
      skillContext: {}
    });
    assert.ok(sysPrompt.includes('AI 生图能力（Chrome Gemini 桥接）'));
    assert.ok(sysPrompt.includes('gemini-image-bridge__generate_image'));
    assert.ok(sysPrompt.includes('`send_image`'));
  });

  if (skillManager.registry.get('reply-economy')) {
    await test('reply-economy preserves gemini-image-bridge tools even in economy turns', async () => {
    await skillManager.runHook('before-context', {
      sessionId: 'eco-test-1',
      proactive: false,
      triggerEntries: [{ text: '早安呀' }]
    });
    const transforms = skillManager.getRequestTransforms({});
    let body = {
      tools: [
        { type: 'function', function: { name: 'send_message' } },
        { type: 'function', function: { name: 'web_search' } },
        { type: 'function', function: { name: 'gemini-image-bridge__generate_image' } }
      ]
    };
    for (const fn of transforms) {
      const r = await fn({ body, api: {}, model: 'test', context: { sessionId: 'eco-test-1' } });
      if (r?.body) body = r.body;
    }
    const keptNames = body.tools.map((t) => t.function.name);
    assert.ok(keptNames.includes('gemini-image-bridge__generate_image'), `Expected gemini tool kept, got: ${keptNames}`);
    });
  }

  // 3. 端到端桥接服务 + 模拟 Chrome 扩展 + 工具执行 + 发送校验
  const { createGeminiBridge } = await import(`file:///${path.join(PLUGIN_DIR, 'lib/bridge-server.js').replace(/\\/g, '/')}`);
  const testPort = 13219;
  const bridge = createGeminiBridge({
    port: testPort,
    getSettings: () => ({ transportMode: 'extension', timeoutSec: 30, newChatEachTime: true })
  });
  await bridge.start(testPort);

  try {
    await test('HTTP /status reports running & disconnected initially', async () => {
      const r = await fetch(`http://127.0.0.1:${testPort}/status`);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.running, true);
      assert.equal(j.extensionConnected, false);
    });

    await test('Disconnected generate returns actionable setup error', async () => {
      const out = await bridge.generate({ prompt: '画一只猫' });
      assert.equal(out.ok, false);
      assert.equal(out.code, 'BRIDGE_NOT_CONNECTED');
      assert.ok(out.error.includes('chrome://extensions'));
    });

    // 连接模拟 Chrome 扩展（先挂 message 监听再等待 open，避免错过立即发来的 welcome）
    const pngBuf = makeTinyPng();
    const pngB64 = pngBuf.toString('base64');
    const receivedJobs = [];
    const extWs = new WebSocket(`ws://127.0.0.1:${testPort}/ws/extension`);
    let nextMode = 'ok';
    extWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'welcome') {
        extWs.send(JSON.stringify({
          type: 'hello',
          client: 'chrome-extension',
          version: '1.0.0',
          geminiTabs: [{ id: 7, url: 'https://gemini.google.com/app', title: 'Gemini' }]
        }));
      } else if (msg.type === 'generate') {
        receivedJobs.push(msg);
        extWs.send(JSON.stringify({ type: 'job_progress', jobId: msg.jobId, stage: 'waiting_image', detail: '绘图中' }));
        setTimeout(() => {
          if (nextMode === 'corrupt') {
            extWs.send(JSON.stringify({
              type: 'job_result',
              jobId: msg.jobId,
              ok: true,
              images: [{ mime: 'image/png', base64: Buffer.from('<html>not an image</html>').toString('base64'), width: 512, height: 512 }]
            }));
          } else if (nextMode === 'refusal') {
            extWs.send(JSON.stringify({
              type: 'job_result',
              jobId: msg.jobId,
              ok: false,
              code: 'TEXT_ONLY',
              error: 'Gemini 未生成图片，返回了文字回复：抱歉无法生成该内容'
            }));
          } else {
            extWs.send(JSON.stringify({
              type: 'job_result',
              jobId: msg.jobId,
              ok: true,
              images: [{ mime: 'image/png', base64: pngB64, width: 1024, height: 1024 }],
              text: '已为你画好啦'
            }));
          }
        }, 60);
      } else if (msg.type === 'check_tabs') {
        extWs.send(JSON.stringify({
          type: 'tabs_info',
          requestId: msg.requestId,
          geminiTabs: [{ id: 7, url: 'https://gemini.google.com/app', title: 'Gemini' }]
        }));
      }
    });
    await new Promise((resolve, reject) => {
      extWs.once('open', resolve);
      extWs.once('error', reject);
    });

    // 等待握手完成
    await new Promise((r) => setTimeout(r, 120));

    await test('Serial FIFO queue runs 2 concurrent jobs without overlap', async () => {
      nextMode = 'ok';
      const [r1, r2] = await Promise.all([
        bridge.generate({ prompt: '第一张：蓝天白云' }),
        bridge.generate({ prompt: '第二张：星空海洋' })
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(receivedJobs.length, 2);
      assert.equal(receivedJobs[0].prompt, '第一张：蓝天白云');
      assert.equal(receivedJobs[1].prompt, '第二张：星空海洋');
    });

    // 把插件全局单例指向测试桥接实例，测试真实工具 execute() 链路
    globalThis.__geminiImageBridge.bridge = bridge;
    globalThis.__geminiImageBridge.bridgeVersion = '1.0.0';
    globalThis.__geminiImageBridge.port = testPort;

    // 临时覆盖插件配置的端口以匹配 testPort
    const skillObj = skillManager.registry.get('gemini-image-bridge');
    const origConfigFn = skillObj.api.config;
    // 用 plugin setup 重新注入测试配置
    const mod = await import(`file:///${path.join(PLUGIN_DIR, 'index.js').replace(/\\/g, '/')}?test=1`);
    const registered = new Map();
    mod.setup({
      config: () => ({ bridgePort: testPort, transportMode: 'extension', cooldownSec: 0, maxPerRun: 2 }),
      registerTool: (def) => { registered.set(def.id, def); return def.id; }
    });
    const genTool = registered.get('generate_image');
    const statusTool = registered.get('bridge_status');

    await test('generate_image tool dispatches to extension, saves PNG, and sends via ctx.sender.sendImage', async () => {
      nextMode = 'ok';
      const sentImages = [];
      const mockCtx = {
        chatKey: 'group:123456',
        session: { id: 'sess-1', sent: [], activity: '' },
        emit: () => {},
        sender: {
          async sendImage(chatKey, img, options) {
            sentImages.push({ chatKey, img, options });
            return { message_id: 98765 };
          }
        }
      };

      const res = await genTool.execute(mockCtx, {
        prompt: '一只戴草帽的小橘猫在向日葵田里',
        style: '吉卜力水彩',
        aspectRatio: '16:9',
        note: '向日葵橘猫',
        replyToMessageId: 42
      });
      assert.ok(!res.isError, `Expected success, got: ${res.content}`);
      const payload = JSON.parse(res.content);
      assert.equal(payload.sent, true);
      assert.equal(payload.messageId, 98765);
      assert.equal(payload.mime, 'image/png');
      assert.equal(payload.width, 1024);

      assert.equal(sentImages.length, 1);
      assert.equal(sentImages[0].chatKey, 'group:123456');
      assert.ok(fs.existsSync(sentImages[0].img.file), 'Generated PNG should be persisted to disk');
      assert.ok(sentImages[0].img.dataUrl.startsWith('base64://'));
      assert.equal(sentImages[0].options.replyToMessageId, 42);
      assert.equal(mockCtx.session.sent.length, 1);

      const lastJob = receivedJobs[receivedJobs.length - 1];
      assert.ok(lastJob.prompt.includes('吉卜力水彩'));
      assert.ok(lastJob.prompt.includes('16:9'));
    });

    await test('generate_image rejects corrupted non-image bytes and does not send', async () => {
      nextMode = 'corrupt';
      let sendCalled = false;
      const mockCtx = {
        chatKey: 'group:123456',
        session: { id: 'sess-2', sent: [], activity: '' },
        emit: () => {},
        sender: { async sendImage() { sendCalled = true; return { message_id: 1 }; } }
      };
      const res = await genTool.execute(mockCtx, { prompt: '测试坏图' });
      assert.equal(res.isError, true);
      assert.equal(sendCalled, false);
    });

    await test('generate_image surfaces Gemini text-only refusal cleanly', async () => {
      nextMode = 'refusal';
      const mockCtx = {
        chatKey: 'group:123456',
        session: { id: 'sess-3', sent: [], activity: '' },
        emit: () => {},
        sender: { async sendImage() { return { message_id: 1 }; } }
      };
      const res = await genTool.execute(mockCtx, { prompt: '测试拒绝' });
      assert.equal(res.isError, true);
      assert.ok(res.content.includes('无法生成'));
    });

    await test('bridge_status reports connected Chrome extension and tab count', async () => {
      const res = await statusTool.execute({}, {});
      assert.ok(!res.isError);
      assert.ok(res.content.includes('Chrome 扩展：已连接'));
      assert.ok(res.content.includes('Gemini 标签页 1 个'));
    });

    // 恢复 origConfigFn 引用避免 lint 抱怨
    void origConfigFn;
    extWs.close();
  } finally {
    await bridge.stop();
  }

  console.log(`\nALL ${passed} TESTS PASSED!`);
} finally {
  fs.rmSync(TMP_DATA, { recursive: true, force: true });
}
