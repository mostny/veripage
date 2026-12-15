/**
 * 通知截图二维码解码 · 冒烟测试
 * 运行：node eval/notice-qr.smoke.mjs（需已安装 playwright chromium；不联网、不构建）
 *
 * 用无头浏览器把入库的通知截图转成像素，交给与页面相同的解码代码（lib/notice/decode.ts）：
 *   - 全部通知样本都能解出清单里登记的链接；
 *   - 缩小、放大后的截图仍然可解（截图里的二维码有大有小）；
 *   - 没有二维码的图片返回 null，不抛异常；
 *   - 二维码内容能否送检的判定（网页链接 / 其它协议 / 纯文字）。
 */
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { decodeQrRaster, downscaleRaster, qrContentToUrl, toOriginalPoint } from "../lib/notice/decode.ts";
import { NOTICE_NO_QR_SAMPLE, NOTICE_SAMPLES, noticeImagePath } from "./experiments/notice-set.mjs";

let failed = 0;
let passed = 0;
const check = (name, got, expect) => {
  const ok = typeof expect === "function" ? expect(got) : got === expect;
  if (ok) passed += 1;
  else { failed += 1; console.log(`FAIL  ${name}（期望 ${String(expect)}，实际 ${String(got)}）`); }
};

// --- 纯函数直测（不依赖浏览器） ---------------------------------------------------------
{
  const raster = { data: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), width: 2, height: 2 };
  const small = downscaleRaster(raster, 2);
  check("降采样：尺寸减半", `${small.width}x${small.height}`, "1x1");
  check("降采样：四邻取平均（含透明像素）", Array.from(small.data).join(","), "64,0,0,64");
  check("过小的位图不解码", decodeQrRaster({ data: new Uint8ClampedArray(4), width: 1, height: 1 }), null);
  check("坐标换算：原始比例不变", JSON.stringify(toOriginalPoint({ x: 3, y: 5 }, 1)), JSON.stringify({ x: 3, y: 5 }));
  check("坐标换算：半比例还原", JSON.stringify(toOriginalPoint({ x: 3, y: 5 }, 0.5)), JSON.stringify({ x: 6, y: 10 }));

  const link = qrContentToUrl(" https://www.chsi.com.cn/ \n");
  check("网页链接：原样可送检", link.ok && link.url, "https://www.chsi.com.cn/");
  const bare = qrContentToUrl("www.example.edu.cn/notice?id=1");
  check("无协议头的域名：补 https", bare.ok && bare.url, "https://www.example.edu.cn/notice?id=1");
  check("空内容：不能送检", qrContentToUrl("   ").reason, "empty");
  check("微信协议：不能送检", qrContentToUrl("weixin://wxpay/bizpayurl?pr=abc").reason, "not-web-link");
  check("Wi-Fi 配置：不能送检", qrContentToUrl("WIFI:T:WPA;S:campus;P:secret;;").ok, false);
  check("纯文字：不能送检", qrContentToUrl("请于周一到教务处领取").ok, false);
  check("带账号密码的链接：不能送检", qrContentToUrl("https://user:pass@example.com/").reason, "not-web-link");
  check("单标签主机：不能送检", qrContentToUrl("http://localhost:3000/").reason, "not-web-link");
}

// --- 在浏览器里把 PNG 转成像素 -----------------------------------------------------------
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  await page.setContent("<!doctype html><title>rasterize</title>");

  /** 按 targetWidth 缩放绘制后取出 RGBA（base64 回传，避免逐字节序列化） */
  async function rasterize(file, targetWidth) {
    const dataUrl = `data:image/png;base64,${(await readFile(file)).toString("base64")}`;
    const encoded = await page.evaluate(async ({ dataUrl, targetWidth }) => {
      const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const scale = targetWidth / bitmap.width;
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let binary = "";
      for (let index = 0; index < data.length; index += 32768) binary += String.fromCharCode(...data.subarray(index, index + 32768));
      return { width: canvas.width, height: canvas.height, base64: btoa(binary) };
    }, { dataUrl, targetWidth });
    const bytes = Uint8Array.from(Buffer.from(encoded.base64, "base64"));
    return { data: new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), width: encoded.width, height: encoded.height };
  }

  for (const sample of NOTICE_SAMPLES) {
    const file = noticeImagePath(sample.id);
    const started = Date.now();
    const result = decodeQrRaster(await rasterize(file, 820));
    const elapsed = Date.now() - started;
    check(`${sample.id}：解出清单登记的链接`, result?.data ?? null, sample.notice.qrUrl);
    check(`${sample.id}：三个定位角都在图内`, Boolean(result && result.corners.every((point) => point.x >= 0 && point.y >= 0 && point.x <= 820 && point.y <= 1500)), true);
    check(`${sample.id}：解码耗时在 2 秒内（实际 ${elapsed} ms）`, elapsed < 2000, true);
    // 截图缩小一半（二维码约 190 px）：仍然可解
    const small = decodeQrRaster(await rasterize(file, 410));
    check(`${sample.id}：缩小到一半仍可解`, small?.data ?? null, sample.notice.qrUrl);
  }

  // 放大一倍（模拟高分辨率手机截图）：命中缩放或原始比例都能解出同一内容
  {
    const file = noticeImagePath("notice-school-portal");
    const large = await rasterize(file, 1640);
    const result = decodeQrRaster(large);
    check("放大一倍的高分辨率截图仍可解", result?.data ?? null, "https://portal.school-demo.cn/login");
    check("命中缩放记录为 1 或 0.5", result?.scale ?? 0, (scale) => scale === 1 || scale === 0.5);
    const corners = result.corners.map((point) => toOriginalPoint(point, result.scale));
    const inside = corners.every((point) => point.x >= 0 && point.y >= 0 && point.x <= large.width && point.y <= large.height);
    check("换算回原始像素后定位角仍在图内", inside, true);
  }

  const none = decodeQrRaster(await rasterize(noticeImagePath(NOTICE_NO_QR_SAMPLE.id), 820));
  check("没有二维码的通知截图：返回 null", none, null);
} finally {
  await browser.close();
}

console.log(`${passed} 项通过，${failed} 项失败`);
console.log(failed === 0 ? "ALL-PASS" : "FAIL");
process.exit(failed === 0 ? 0 : 1);
