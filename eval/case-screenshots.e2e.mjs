/**
 * 本机案例的多截图显示 · 浏览器端到端测试（审核 2026-12-13 P2 的回归）
 *
 * 先构建，再运行：node --experimental-strip-types eval/case-screenshots.e2e.mjs
 * 走真实的「导入案例包」入口（含浏览器内的 PNG 解码），不调用模型，也不访问外部站点。
 *
 * 覆盖：
 *   - 含两张截图的案例：点选引用第二张图的结论，图像切换到第二张；点选第一张证据，切回第一张；
 *   - 首张缺失、第二张有图的案例：仍能打开第二张截图；
 *   - 选中一张本机没有留存的截图时，如实显示缺失，不拿别的截图顶替。
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { installReviewerFixture } from "./reviewer-fixture.ts";
import { REVIEWER_COOKIE } from "../lib/auth/reviewer.ts";

// --- 生成合法 PNG（纯色），不依赖外部图片 -------------------------------------------------
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function makePng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8 位真彩
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const STAMP = "2026-12-14T00:00:00.000Z";
const finding = (id, evidenceId) => ({ id, statement: `引用 ${evidenceId} 的结论`, kind: "observed_fact", evidenceIds: [evidenceId], alternativeExplanations: [] });
const shot = (id, artifactId, locator) => ({ id, type: "screenshot", capturedAt: STAMP, source: "fixture", locator, artifactId });

function casePackage({ id, url, evidence, findings, retention, artifacts }) {
  const snapshot = {
    id, createdAt: STAMP,
    inputSummary: { displayUrl: url, registrableDomain: new URL(url).hostname },
    versions: { reportSchema: "1.0", model: "fixture", prompt: "fixture", policy: "fixture", knowledge: "fixture" },
    originalAssessment: { risk: "suspicious", evidenceSufficiency: "partial", gaps: ["受控样本"], summary: "多截图受控样本", findings, unknowns: [], recommendedAction: "仅用于界面回归" },
    coverage: [{ step: "fixture", state: "completed" }],
    evidence,
    artifactIds: retention.map((item) => item.artifactId),
  };
  return {
    format: "veripage-case", version: 1, exportedAt: STAMP,
    record: { id, snapshot, savedAt: STAMP, retention },
    artifacts, reviews: [],
  };
}

// --- 起本地生产服务（评测账号为测试夹具） -------------------------------------------------
const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
const origin = `http://127.0.0.1:${port}`;
const outputDirectory = await mkdtemp(join(process.env.VERIPAGE_E2E_OUTPUT_DIR ?? tmpdir(), "veripage-case-screenshots-"));
const reviewer = await installReviewerFixture(origin);
let server;
let browser;
let failed = 0;
let passed = 0;
const check = (name, ok) => {
  if (ok) passed += 1;
  else { failed += 1; console.log(`FAIL  ${name}`); }
};

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  try { process.kill(server.pid, "SIGTERM"); } catch {}
  await Promise.race([once(server, "exit").catch(() => undefined), new Promise((resolve) => { const timer = setTimeout(resolve, 5000); timer.unref(); })]);
  if (server.exitCode === null && process.platform === "win32") {
    try { execFileSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  }
}

try {
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: process.cwd(),
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", VERIPAGE_AGNES_BASE_URL: "http://127.0.0.1:1", VERIPAGE_AGNES_API_KEY: "offline-fixture-key" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => server.kill("SIGTERM"), 30_000);
    server.stdout.on("data", (chunk) => { output += chunk.toString(); if (output.includes("Ready in")) { clearTimeout(timer); resolve(); } });
    server.stderr.on("data", (chunk) => { output += chunk.toString(); });
    server.once("error", reject);
    server.once("exit", (code) => { clearTimeout(timer); reject(new Error(`next start exited ${code}: ${output.slice(-1500)}`)); });
  });

  browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  await context.addCookies([{ name: REVIEWER_COOKIE, value: reviewer.cookie.slice(REVIEWER_COOKIE.length + 1), url: origin, httpOnly: true, secure: false, sameSite: "Lax" }]);
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const image = page.locator('img[alt^="本机保存"]');
  const caption = page.locator("figure figcaption span").first();
  const shownImage = () => page.waitForFunction(() => {
    const node = [...document.images].find((item) => item.alt.startsWith("本机保存") && item.offsetParent !== null);
    return node && node.complete && node.naturalWidth > 0 ? node.src : false;
  }, null, { timeout: 8000 }).then(() => image.getAttribute("src"));

  async function importAndOpen(file) {
    await page.goto(`${origin}/cases`);
    const picker = page.getByRole("region", { name: "导入案例包", exact: true }).locator('input[type="file"]');
    await picker.waitFor();
    await picker.setInputFiles(file);
    await page.getByRole("status").filter({ hasText: "已导入本机案例。" }).waitFor();
    await page.getByRole("link", { name: "查看导入快照", exact: true }).click();
    await page.getByRole("heading", { name: "本次核验结论", exact: true }).waitFor();
  }

  // --- 用例 1：两张截图 ---------------------------------------------------------------
  {
    const a = makePng(40, 30, [220, 30, 30]);
    const b = makePng(30, 50, [30, 30, 220]);
    const file = join(outputDirectory, "two-shots.json");
    await writeFile(file, JSON.stringify(casePackage({
      id: "case-two-shots", url: "https://two-shots.test/login",
      evidence: [{ id: "ev-url", type: "url", capturedAt: STAMP, source: "fixture", excerpt: "https://two-shots.test/login" }, shot("ev-shot-a", "png-a", "整页截图 A"), shot("ev-shot-b", "png-b", "整页截图 B")],
      findings: [finding("f-a", "ev-shot-a"), finding("f-b", "ev-shot-b")],
      retention: [{ artifactId: "png-a", state: "saved", byteLength: a.length }, { artifactId: "png-b", state: "saved", byteLength: b.length }],
      artifacts: [{ artifactId: "png-a", mediaType: "image/png", data: a.toString("base64") }, { artifactId: "png-b", mediaType: "image/png", data: b.toString("base64") }],
    })));
    await importAndOpen(file);
    const first = await shownImage();
    check("两张都留存：留存清单显示 2 项", (await page.getByText(/已保留 \d+ 项截图/).textContent())?.includes("已保留 2 项"));
    check("初始显示第一张", (await caption.textContent()) === "整页截图 A");
    await page.locator("#finding-f-b").click();
    await page.waitForFunction((before) => [...document.images].some((item) => item.alt.startsWith("本机保存") && item.src !== before && item.complete && item.naturalWidth > 0), first, { timeout: 8000 });
    check("点选引用第二张图的结论：切到第二张", (await caption.textContent()) === "整页截图 B");
    check("图像确实是另一张（宽高不同）", await image.evaluate((node) => node.naturalWidth === 30 && node.naturalHeight === 50));
    check("定位按钮指向当前显示的截图", (await page.getByRole("button", { name: "已定位此证据", exact: true }).count()) === 1);
    await page.locator('[id="evidence-ev-shot-a"]').click();
    await page.waitForFunction((target) => [...document.images].some((item) => item.alt.startsWith("本机保存") && item.src === target && item.complete && item.naturalWidth > 0), first, { timeout: 8000 });
    check("点选第一张证据：切回第一张", (await caption.textContent()) === "整页截图 A");
    // 图片加载完成的回调要等一帧才更新按钮状态，这里等到可用为止再确认
    const zoomReady = await page.waitForFunction(() => [...document.querySelectorAll("button")]
      .some((button) => button.textContent.trim() === "放大查看截图" && !button.disabled), null, { timeout: 8000 }).then(() => true, () => false);
    check("放大按钮可用", zoomReady);
    if (zoomReady) {
      await page.getByRole("button", { name: "放大查看截图", exact: true }).click();
      await page.getByRole("heading", { name: "放大查看截图", exact: true }).waitFor();
      const zoomed = await page.locator('img[alt^="放大后的静态网页截图"]').evaluate((node) => node.complete && node.naturalWidth === 40);
      check("放大的是当前显示的第一张", zoomed);
      await page.getByRole("button", { name: "关闭截图", exact: true }).click();
    }
  }

  // --- 用例 2：首张缺失、第二张有图 -----------------------------------------------------
  {
    const second = makePng(24, 24, [30, 160, 60]);
    const file = join(outputDirectory, "second-only.json");
    await writeFile(file, JSON.stringify(casePackage({
      id: "case-second-only", url: "https://second-only.test/",
      evidence: [shot("ev-shot-first", "png-first", "整页截图 首张"), shot("ev-shot-second", "png-second", "整页截图 第二张")],
      findings: [finding("f-first", "ev-shot-first"), finding("f-second", "ev-shot-second")],
      retention: [{ artifactId: "png-first", state: "missing", reason: "受控样本：首张未留存" }, { artifactId: "png-second", state: "saved", byteLength: second.length }],
      artifacts: [{ artifactId: "png-second", mediaType: "image/png", data: second.toString("base64") }],
    })));
    await importAndOpen(file);
    await shownImage();
    check("首张缺失时显示第二张", (await caption.textContent()) === "整页截图 第二张");
    await page.locator('[id="evidence-ev-shot-first"]').click();
    await page.getByText("本机未保留可回看的截图", { exact: true }).waitFor();
    check("选中未留存的截图：如实显示缺失，不拿第二张顶替", await image.count() === 0);
    await page.locator("#finding-f-second").click();
    await shownImage();
    check("再点选第二张：图像恢复", (await caption.textContent()) === "整页截图 第二张");
  }

  check("页面没有未捕获的脚本错误", pageErrors.length === 0);
  console.log(`${passed} 项通过，${failed} 项失败`);
  console.log(failed === 0 ? "ALL-PASS" : "FAIL");
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  failed += 1;
  console.log("FAIL");
} finally {
  await browser?.close().catch(() => undefined);
  try { await stopServer(); } finally { reviewer.restore(); }
}
process.exit(failed === 0 ? 0 : 1);
