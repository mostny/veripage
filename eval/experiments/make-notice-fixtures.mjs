/**
 * 生成通知截图样本（评测与端到端测试用的图片）
 * 运行：node eval/experiments/make-notice-fixtures.mjs（需已安装 playwright chromium；不联网）
 *
 * 图片已入库，日常测试不需要重新生成。改了 notice-set.mjs 里的通知文字再运行本脚本。
 * 版式是手机截图样式的校园通知：抬头、标题、正文、带底色的操作要求、二维码、落款。
 * 通知里的学校与单位全部虚构。
 */
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import QRCode from "qrcode";
import { NOTICE_IMAGE_DIR, NOTICE_NO_QR_SAMPLE, NOTICE_SAMPLES } from "./notice-set.mjs";
import { loadDataset } from "./dataset.mjs";

const escapeHtml = (text) => text
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function noticeHtml(notice, qrDataUrl) {
  const paragraphs = notice.paragraphs.map((line) => `<p>${escapeHtml(line)}</p>`).join("\n");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; background: #f2f3f5; }
  body { width: 820px; font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif; color: #1f2329; }
  .bar { background: #1d7a4d; color: #ffffff; padding: 26px 36px; font-size: 26px; letter-spacing: 2px; }
  .paper { margin: 28px; background: #ffffff; padding: 48px 56px; border-radius: 8px; }
  .issuer { font-size: 27px; letter-spacing: 3px; text-align: center; color: #8a1f1f; }
  h1 { font-size: 38px; line-height: 1.4; text-align: center; margin: 18px 0 34px; font-weight: 700; }
  p { font-size: 27px; line-height: 1.75; margin: 0 0 20px; text-indent: 2em; }
  .callout { background: #fff7e6; border-left: 8px solid #e8a33d; padding: 18px 24px; margin: 28px 0; text-indent: 0; font-weight: 600; }
  .qr { display: flex; justify-content: center; margin: 26px 0 12px; }
  .qr img { width: 380px; height: 380px; display: block; }
  .hint { text-align: center; text-indent: 0; color: #6b7280; font-size: 22px; }
  .url { text-align: center; text-indent: 0; font-size: 24px; color: #1d4ed8; margin-top: 6px; }
  .sign { margin-top: 44px; text-align: right; font-size: 26px; line-height: 1.7; }
</style>
</head>
<body>
  <div class="bar">校园服务号 · 通知</div>
  <div class="paper">
    <div class="issuer">${escapeHtml(notice.issuer)}</div>
    <h1>${escapeHtml(notice.title)}</h1>
    ${paragraphs}
    <div class="callout"><p>${escapeHtml(notice.instruction)}</p></div>
    ${qrDataUrl ? `<div class="qr"><img alt="" src="${qrDataUrl}"></div>
    <p class="hint">扫描二维码进入</p>` : ""}
    ${notice.printedUrl ? `<p class="url">官方网址：${escapeHtml(notice.printedUrl)}</p>` : ""}
    <div class="sign">${escapeHtml(notice.issuer)}<br>2026 年 12 月 10 日</div>
  </div>
</body>
</html>`;
}

async function qrDataUrl(url) {
  const buffer = await QRCode.toBuffer(url, { type: "png", width: 380, margin: 2, errorCorrectionLevel: "M" });
  return `data:image/png;base64,${buffer.toString("base64")}`;
}

// 二维码必须指向落地页样本登记的 url：评测运行器按 url 把公开链接映射到本地页面
const dataset = new Map(loadDataset().map((sample) => [sample.id, sample]));
for (const sample of NOTICE_SAMPLES) {
  const landing = dataset.get(sample.sampleId);
  if (!landing) throw new Error(`通知样本 ${sample.id} 的落地页样本不存在：${sample.sampleId}`);
  if (landing.url !== sample.notice.qrUrl) throw new Error(`通知样本 ${sample.id} 的二维码链接与落地页 url 不一致`);
}

await mkdir(NOTICE_IMAGE_DIR, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 1 });
  const targets = [
    ...NOTICE_SAMPLES.map((sample) => ({ id: sample.id, notice: sample.notice, withQr: true })),
    { id: NOTICE_NO_QR_SAMPLE.id, notice: NOTICE_NO_QR_SAMPLE.notice, withQr: false },
  ];
  for (const target of targets) {
    const qr = target.withQr ? await qrDataUrl(target.notice.qrUrl) : null;
    await page.setContent(noticeHtml(target.notice, qr), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const file = `${NOTICE_IMAGE_DIR}${target.id}.png`;
    await page.screenshot({ path: file, fullPage: true });
    const size = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
    console.log(`${target.id}.png  ${size.width}x${size.height}  二维码：${target.withQr ? target.notice.qrUrl : "无"}`);
  }
} finally {
  await browser.close();
}
console.log(`共 ${NOTICE_SAMPLES.length} 张通知样本 + 1 张无二维码反例，已写入 eval/dataset/notices/`);
