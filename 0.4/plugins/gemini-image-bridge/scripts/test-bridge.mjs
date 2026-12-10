// 命令行自检 / 实测脚本：查询本地桥接状态或触发一次 Chrome Gemini 生图测试。
// 用法：
//   node scripts/test-bridge.mjs                     # 查看桥接状态
//   node scripts/test-bridge.mjs "画一只可爱的小橘猫"  # 触发一次真实生图并保存到临时目录

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const port = Number(process.env.GEMINI_BRIDGE_PORT) || 3219;
const baseUrl = `http://127.0.0.1:${port}`;
const promptArg = process.argv.slice(2).join(' ').trim();

async function main() {
  const stRes = await fetch(`${baseUrl}/status?detailed=1`);
  const st = await stRes.json();
  console.log('=== Bridge Status ===');
  console.log(JSON.stringify(st, null, 2));

  if (!promptArg) return;

  console.log(`\n=== Generating: ${promptArg} ===`);
  const genRes = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: `请直接生成一张高质量图片（不要只回复文字描述）。画面内容：${promptArg}`
    })
  });
  const data = await genRes.json();
  if (!data?.ok) {
    console.error('FAILED:', data);
    process.exit(1);
  }
  const first = data.images?.[0];
  if (!first?.base64) {
    console.error('No image bytes returned:', data);
    process.exit(1);
  }
  const ext = (first.mime || '').includes('jpeg') ? 'jpg' : (first.mime || '').includes('webp') ? 'webp' : 'png';
  const outPath = path.join(os.tmpdir(), `gemini-bridge-test-${Date.now()}.${ext}`);
  fs.writeFileSync(outPath, Buffer.from(first.base64, 'base64'));
  console.log(`SUCCESS! Saved ${first.width}x${first.height} (${Math.round(fs.statSync(outPath).size / 1024)}KB) via ${data.transport} in ${Math.round((data.durationMs || 0) / 100) / 10}s`);
  console.log('File:', outPath);
}

main().catch((err) => {
  console.error('Bridge request failed:', err?.message ?? err);
  process.exit(1);
});
