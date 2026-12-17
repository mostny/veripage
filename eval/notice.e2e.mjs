/**
 * 通知截图核验 · 浏览器端到端测试
 * 先构建，再运行：node --experimental-strip-types eval/notice.e2e.mjs
 *
 * 走真实的首页截图入口与 /scan 页面；二维码在浏览器里用真实解码库解码。
 * /api/scan 用本地的流式响应夹具代替（模式同 eval/workbench.e2e.mjs）：
 * 夹具收下请求体后交给测试逐段推送事件，报告由真实的对照规则代码（applyNoticeCheck）生成，
 * 只把模型读图换成固定答复。不调用真实模型，也不访问外部站点。
 *
 * 覆盖：
 *   1. 首页选图 → 本机解码 → 预览链接；确认之前没有任何请求发出；
 *   2. 确认送检 → 请求体带 url 与 PNG 截图；进度面板多一格「通知身份核对」；
 *   3. 报告页：状态、结论、缺口、对照明细、从结论点回通知原图、放大；
 *   4. 自动存为本机案例 → 案例详情仍能看通知核对与原图 → 导出案例包 → 改号后导入，核对记录仍在；
 *   5. 反例：没有二维码、二维码不是网页链接、不支持的图片格式、超大图片缩放、手动输入链接不沿用截图；
 *   6. 连续选图：先选的大图更晚完成时，不能覆盖后选的那张（预览、二维码、上传的 PNG 三者同源）；
 *      重置之后，在途的旧任务不能把预览或送检按钮带回来。二维码定位框要真的画出三个角（审核 2026-12-16），
 *      并且在屏幕坐标上与图片的实际边界重合，横图也不例外（复验 2026-12-17）；
 *   7.（可选）设置 VERIPAGE_NOTICE_CASE_PACKAGE=<案例包路径> 时，把 build-case-packages.mjs 从评测批次打出的
 *      评审案例包经真实入口导入一次：导入门禁含浏览器内的 PNG 解码，生成脚本自己替代不了这一步。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import QRCode from "qrcode";
import { installReviewerFixture } from "./reviewer-fixture.ts";
import { REVIEWER_COOKIE } from "../lib/auth/reviewer.ts";
import { applyNoticeCheck } from "../lib/agent/notice-check.ts";
import { NOTICE_PROMPT_VERSION } from "../lib/prompts/notice.ts";
import { NOTICE_STATUS_LABEL, noticeImagePath } from "./experiments/notice-set.mjs";

const STAMP = "2026-12-15T00:00:00.000Z";
const NOTICE_FILE = noticeImagePath("notice-school-portal");
const NOTICE_URL = "https://portal.school-demo.cn/login";
const TASK_ID = "11111111-1111-4111-8111-111111111111";
const NOTICE_ARTIFACT = "22222222-2222-4222-8222-222222222222";
const PAGE_ARTIFACT = "33333333-3333-4333-8333-333333333333";
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** 链接检测对校园门户页的输出（与真实流程的证据格式一致；主流程本身不在这个测试里跑） */
function linkSnapshot(url) {
  const evidence = [
    { id: "ev-url", type: "url", capturedAt: STAMP, source: "user-input", locator: url, excerpt: url },
    { id: "ev-title", type: "text", capturedAt: STAMP, source: "playwright:document.title", locator: "document.title", excerpt: "校园信息门户 - 统一身份认证登录" },
    { id: "ev-text", type: "text", capturedAt: STAMP, source: "playwright:document.body.innerText", locator: "document.body", excerpt: "请输入校园网账号，或使用 QQ 账号快捷登录" },
    { id: "ev-form-1", type: "form", capturedAt: STAMP, source: "playwright:document.forms", locator: "form[action=(当前页)]", excerpt: "action=(空，提交到当前页) method=post 密码框=有 输入项=3" },
    { id: "ev-knowledge-brand", type: "knowledge", capturedAt: STAMP, source: "knowledge:kb-lookup（版本 fixture）", locator: "school-demo.cn", excerpt: "未收录于官方域白名单——未收录不等于未授权，需其他证据判断" },
    { id: "ev-screenshot", type: "screenshot", capturedAt: STAMP, source: "playwright:page.screenshot(fullPage)", locator: "fullPage 1280x900", excerpt: "[截图已保存为短期证据产物]", artifactId: PAGE_ARTIFACT },
  ];
  return {
    id: `notice-e2e-${Date.now().toString(36)}`, createdAt: STAMP,
    inputSummary: { displayUrl: url, registrableDomain: "school-demo.cn" },
    versions: { reportSchema: "1.0", model: "fixture", prompt: "1.2.0", policy: "1.0", knowledge: "fixture" },
    originalAssessment: {
      risk: "no_significant_risk", evidenceSufficiency: "sufficient", gaps: [], summary: "页面未发现明显仿冒特征。",
      findings: [{ id: "f1", statement: "页面标题为「校园信息门户 - 统一身份认证登录」。", kind: "observed_fact", evidenceIds: ["ev-title"], alternativeExplanations: [] }],
      unknowns: [], recommendedAction: "可正常访问。",
    },
    coverage: [
      { step: "s0-guard", state: "completed" }, { step: "gate1-static", state: "completed" }, { step: "gate2-fetch", state: "completed" },
      { step: "gate3-vision", state: "completed" }, { step: "gate3-analyzer", state: "completed" }, { step: "validate", state: "completed" },
    ],
    evidence, artifactIds: [PAGE_ARTIFACT],
  };
}

/** 模型读图的固定答复（示例学校门户通知）；对照与报告组装都走真实代码 */
function noticeReport(url) {
  return applyNoticeCheck(linkSnapshot(url), {
    artifactId: NOTICE_ARTIFACT,
    qrUrl: url,
    capturedAt: STAMP,
    outcome: {
      ok: true, attempts: 1, model: "fixture-vision",
      reading: {
        institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" },
        actions: [{ kind: "login", quote: "请扫描下方二维码登录校园信息门户。" }],
        printedUrls: [], pressureCues: [], notes: "",
      },
    },
  });
}

const serialize = (event) => `data: ${JSON.stringify(event)}\n\n`;
function pngSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), byteLength: bytes.length };
}

// --- 起本地生产服务 ---------------------------------------------------------------------------
const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
const origin = `http://127.0.0.1:${port}`;
const outputDirectory = await mkdtemp(join(process.env.VERIPAGE_E2E_OUTPUT_DIR ?? tmpdir(), "veripage-notice-e2e-"));
const reviewer = await installReviewerFixture(origin);
let server;
let streamServer;
let browser;
/** 仍开着的流式响应；收尾时逐个结束，避免夹具连接悬挂 */
const openResponses = new Set();
let failed = 0;
let passed = 0;
const check = (name, ok, detail) => {
  if (ok) passed += 1;
  else { failed += 1; console.log(`FAIL  ${name}${detail === undefined ? "" : `（实际 ${JSON.stringify(detail)}）`}`); }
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN", acceptDownloads: true });
  await context.addCookies([{ name: REVIEWER_COOKIE, value: reviewer.cookie.slice(REVIEWER_COOKIE.length + 1), url: origin, httpOnly: true, secure: false, sameSite: "Lax" }]);
  context.on("dialog", (dialog) => void dialog.accept());
  const pageErrors = [];
  context.on("page", (opened) => opened.on("pageerror", (error) => pageErrors.push(error.message)));

  // --- /api/scan 的流式夹具：收到请求体后由测试逐段推送 ------------------------------------
  const noticePng = await readFile(NOTICE_FILE);
  const slots = new Map();
  streamServer = createServer((request, response) => {
    const headers = {
      "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Cache-Control": "no-store",
    };
    if (request.method === "OPTIONS") { response.writeHead(204, headers); response.end(); return; }
    const slot = slots.get(request.url);
    if (request.method !== "POST" || !slot) { response.writeHead(404, headers); response.end(); return; }
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      slot.posts.push(JSON.parse(body));
      response.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8" });
      response.flushHeaders();
      openResponses.add(response);
      response.once("close", () => openResponses.delete(response));
      slot.connect({ send: (event) => response.write(serialize(event)), end: () => response.end() });
    });
  });
  await new Promise((resolve) => streamServer.listen(0, "127.0.0.1", resolve));
  const streamOrigin = `http://127.0.0.1:${streamServer.address().port}`;

  /** 打开一个带夹具的页面；返回 { 连接, 请求体 } */
  async function openFixture(name) {
    const slot = { posts: [], connect: null };
    const connected = new Promise((resolve) => { slot.connect = resolve; });
    slots.set(`/${name}`, slot);
    const fixturePage = await context.newPage();
    let scanPosts = 0;
    await fixturePage.route("**/api/scan", (route) => {
      scanPosts += 1;
      return route.fulfill({ status: 307, headers: { Location: `${streamOrigin}/${name}` }, body: "" });
    });
    await fixturePage.route(`**/api/scans/${TASK_ID}/artifacts/*`, (route) => route.fulfill({ status: 200, headers: { "Content-Type": "image/png" }, body: noticePng }));
    const stats = () => scanPosts;
    return { page: fixturePage, connected, slot, stats };
  }

  const pickerOf = (target) => target.getByLabel("选择通知截图");
  const pick = async (target, file) => {
    await pickerOf(target).setInputFiles(file);
  };
  /** 预览图与定位图层在屏幕上的位置，以及三个定位角的屏幕坐标（复验 2026-12-17 P3：定位图层要与图片实际边界重合） */
  const overlayBoxes = (target) => target.evaluate(() => {
    const image = document.querySelector('img[alt="用户选择的通知截图预览"]');
    const polygon = document.querySelector('[data-testid="notice-qr-corners"]');
    const box = (node) => { const rect = node.getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; };
    const matrix = polygon.getScreenCTM();
    // 右格（识别结果与按钮）的高度：它比图片高时，左格最容易被网格默认的拉伸带高
    const right = image.parentElement.parentElement.children[1];
    return {
      landscape: image.naturalWidth > image.naturalHeight,
      image: box(image),
      layer: box(polygon.ownerSVGElement),
      right: right ? box(right) : null,
      corners: Array.from({ length: polygon.points.numberOfItems }, (_, index) => { const point = polygon.points.getItem(index); const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix); return { x: screen.x, y: screen.y }; }),
    };
  });
  const sameBox = (a, b) => ["x", "y", "width", "height"].every((key) => Math.abs(a[key] - b[key]) <= 1);
  const inside = (point, box) => point.x >= box.x - 1 && point.x <= box.x + box.width + 1 && point.y >= box.y - 1 && point.y <= box.y + box.height + 1;

  // --- 1. 首页：选图 → 本机解码 → 预览；确认之前不发请求 ------------------------------------
  {
    const { page: home, connected, stats } = await openFixture("home");
    await home.goto(`${origin}/`);
    await home.getByRole("heading", { name: "收到带二维码的通知截图？" }).waitFor();
    check("首页入口说明二维码只在本机解码", (await home.getByText("二维码只在本机解码", { exact: false }).count()) > 0);
    await pick(home, NOTICE_FILE);
    const status = home.getByRole("status").filter({ hasText: "识别到二维码，指向：" });
    await status.waitFor({ timeout: 20_000 });
    check("解码出清单登记的链接", (await status.getByText(NOTICE_URL, { exact: true }).count()) === 1);
    check("展示二维码指向的域名", (await status.getByText("portal.school-demo.cn", { exact: true }).count()) === 1);
    check("确认之前没有向 /api/scan 发出任何请求", stats() === 0, stats());
    const preview = home.getByAltText("用户选择的通知截图预览");
    await home.waitForFunction(() => { const image = document.querySelector('img[alt="用户选择的通知截图预览"]'); return image?.complete && image.naturalWidth > 0; }, null, { timeout: 10_000 });
    check("预览图已加载", await preview.evaluate((image) => image.naturalWidth === 820));
    // 数浏览器真正解析出来的点数，而不是属性字符串里有几段：写成百分比时属性还在，点却是 0 个
    const corners = await home.locator("svg polygon").evaluate((node) => node.points.numberOfItems);
    check("预览图上标出了二维码的三个定位角", corners === 3, corners);
    check("确认前写明截图将随链接提交", (await home.getByText("点击核验后，截图会随链接一起提交", { exact: false }).count()) === 1);
    void connected;

    // 横图（复验 2026-12-17 P3）：桌面宽度下左格原本被拉伸到与右格同高，预览只有 80 px 高、定位图层却有 176 px，
    // 定位角整体偏移。在页面里用 canvas 把竖版样图缩放后放到一张宽画布的左侧，右侧补白并写一行说明
    const landscapeFile = join(outputDirectory, "landscape.png");
    const landscapeDataUrl = await home.evaluate(async (source) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 2400;
      canvas.height = 1000;
      const context = canvas.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, 648, 1000);
      context.fillStyle = "#1f2937";
      context.font = "48px sans-serif";
      context.fillText("关于开展本学期学籍信息核对工作的通知", 760, 520);
      return canvas.toDataURL("image/png");
    }, `data:image/png;base64,${noticePng.toString("base64")}`);
    await writeFile(landscapeFile, Buffer.from(landscapeDataUrl.split(",")[1], "base64"));
    await home.getByRole("button", { name: "换一张", exact: true }).click();
    await home.getByRole("button", { name: /选择通知截图，或把图片拖到这里/ }).waitFor();
    await pick(home, landscapeFile);
    await status.waitFor({ timeout: 20_000 });
    check("横图：仍能解码出同一个链接", (await status.getByText(NOTICE_URL, { exact: true }).count()) === 1);
    await home.waitForFunction(() => { const image = document.querySelector('img[alt="用户选择的通知截图预览"]'); return image?.complete && image.naturalWidth > 0; }, null, { timeout: 10_000 });
    const wide = await overlayBoxes(home);
    check("横图：预览是横向的，高度不到右格的一半", wide.landscape && wide.image.height < 100, { image: wide.image, layer: wide.layer });
    check("横图：定位图层与图片实际边界同位置、同宽高", sameBox(wide.image, wide.layer), wide);
    check("横图：三个定位角都落在图片范围内", wide.corners.length === 3 && wide.corners.every((corner) => inside(corner, wide.image)), wide.corners);

    // 长说明：二维码里的链接很长，右格被撑得比左边的方图高，左格同样不能被拉伸
    const longUrlFile = join(outputDirectory, "long-url.png");
    await writeFile(longUrlFile, await QRCode.toBuffer(`${NOTICE_URL}?redirect_uri=${"a".repeat(320)}`, { type: "png", width: 1400, margin: 2 }));
    await home.getByRole("button", { name: "换一张", exact: true }).click();
    await home.getByRole("button", { name: /选择通知截图，或把图片拖到这里/ }).waitFor();
    await pick(home, longUrlFile);
    await status.waitFor({ timeout: 20_000 });
    const tall = await overlayBoxes(home);
    check("长说明：右格被长链接撑高，超过左边的方图", tall.image.width === tall.image.height && tall.right && tall.right.height > tall.image.height + 40, { image: tall.image, right: tall.right });
    check("长说明：定位图层仍与图片实际边界同位置、同宽高", sameBox(tall.image, tall.layer), tall);
    check("长说明：三个定位角都落在图片范围内", tall.corners.length === 3 && tall.corners.every((corner) => inside(corner, tall.image)), tall.corners);
    await home.close();
  }

  // --- 2 + 3 + 4：确认送检 → 进度 → 报告 → 本机案例 ------------------------------------------
  let reportId = "";
  let exportedPath = "";
  {
    const { page: scanPage, connected, slot } = await openFixture("scan");
    await scanPage.goto(`${origin}/`);
    await pick(scanPage, NOTICE_FILE);
    const status = scanPage.getByRole("status").filter({ hasText: "识别到二维码，指向：" });
    await status.waitFor({ timeout: 20_000 });

    // 定位框要真的画出来：polygon 的 points 必须被浏览器解析成 3 个点，位置落在截图下半部居中的二维码上。
    // 只看属性字符串不够——写成百分比时属性还在，浏览器却一个点都不认
    const corners = await scanPage.getByTestId("notice-qr-corners").evaluate((node) => ({
      count: node.points.numberOfItems,
      points: Array.from({ length: node.points.numberOfItems }, (_, index) => {
        const point = node.points.getItem(index);
        return [Math.round(point.x * 10) / 10, Math.round(point.y * 10) / 10];
      }),
    }));
    const [[x1, y1] = [], [x2, y2] = [], [x3, y3] = []] = corners.points;
    check("二维码定位框被解析成 3 个点", corners.count === 3, corners);
    check(
      "定位角落在预览图的二维码上：上方两角齐平、左下角在左上角正下方",
      corners.count === 3 && x2 - x1 > 25 && Math.abs(y2 - y1) < 5 && Math.abs(x3 - x1) < 5 && y3 - y1 > 25,
      corners.points,
    );
    check("定位框在截图下半部居中", corners.count === 3 && y1 > 35 && y3 < 95 && x1 > 15 && x2 < 85, corners.points);
    {
      // 屏幕坐标上再核一次：定位图层与竖版样图的实际边界重合，三个角都落在图片里
      const portrait = await overlayBoxes(scanPage);
      check("竖图：定位图层与图片实际边界同位置、同宽高", sameBox(portrait.image, portrait.layer), portrait);
      check("竖图：三个定位角都落在图片范围内", portrait.corners.length === 3 && portrait.corners.every((corner) => inside(corner, portrait.image)), portrait.corners);
    }
    await scanPage.getByRole("button", { name: "核验这个二维码链接" }).click();
    const connection = await connected;

    // 进度：通知核对那一格在读图与检测并行时显示说明，而不是「尚未收到」
    connection.send({ type: "started", taskId: TASK_ID });
    connection.send({ type: "step", step: "s0-guard", state: "completed" });
    connection.send({ type: "step", step: "gate1-static", state: "completed" });
    await scanPage.getByText("已收到 2 / 7 条阶段记录", { exact: false }).waitFor();
    check("带截图送检：进度面板有 7 格", (await scanPage.getByRole("list").filter({ hasText: "通知身份核对" }).locator("li").count()) === 7);
    check("通知核对一格写明与链接检测同时进行", (await scanPage.getByText("与链接检测同时进行，结果随报告一起返回", { exact: true }).count()) === 1);
    check("扫描页写明链接来自通知截图", (await scanPage.getByText("链接来自通知截图里的二维码，已在本机解码", { exact: true }).count()) === 1);

    const body = slot.posts[0];
    check("请求体的 url 是二维码解码出的链接", body?.url === NOTICE_URL, body?.url);
    const size = pngSize(body?.noticeImage?.data ?? "");
    check("请求体带 PNG 截图", Boolean(size), body?.noticeImage ? Object.keys(body.noticeImage) : body);
    check("截图长边不超过 2000 像素且与声明尺寸一致", Boolean(size) && Math.max(size.width, size.height) <= 2000 && size.width === body.noticeImage.width && size.height === body.noticeImage.height, { size, declared: [body?.noticeImage?.width, body?.noticeImage?.height] });

    const report = noticeReport(body.url);
    reportId = report.id;
    for (const entry of report.coverage) connection.send({ type: "step", step: entry.step, state: entry.state, reason: entry.reason });
    connection.send({ type: "report", snapshot: report });
    connection.end();

    const summary = scanPage.getByRole("heading", { name: "本次核验结论", exact: true });
    await summary.waitFor({ timeout: 15_000 });
    check("通知身份核对一栏出现", (await scanPage.getByRole("heading", { name: "来自通知截图的二维码 · 通知身份核对" }).count()) === 1);
    check("状态为待核实", (await scanPage.getByText("通知身份：待核实", { exact: true }).count()) === 1);
    check("待核实：风险从「暂未发现显著风险」调整为「无法判断」", (await scanPage.getByText("链接检测原结论「暂未发现显著风险」，按本次核对调整为「无法判断」", { exact: true }).count()) === 1 && report.originalAssessment.risk === "unknown");
    check("结论句如实写明待核实的原因", (await scanPage.getByText(/通知身份待核实：落地域名 school-demo\.cn 在本库没有与「示例学校 信息中心」对应的官方域名记录/).count()) >= 1);
    check("读到的发出机构", (await scanPage.getByRole("listitem").filter({ hasText: "发出机构：「示例学校 信息中心」" }).count()) === 1);
    check("读到的操作要求", (await scanPage.getByRole("listitem").filter({ hasText: "要求登录：「请扫描下方二维码登录校园信息门户。」" }).count()) === 1);
    check("对照明细：行为相符", (await scanPage.getByText(/通知要求与页面行为相符：通知要求登录，页面确有密码输入框/).count()) === 1);
    check("待补项进了证据缺口", (await scanPage.getByText(/缺少落地域名（school-demo\.cn）与通知所称机构「示例学校 信息中心」之间的授权依据/).count()) >= 1);
    check("覆盖表里有通知身份核对", (await scanPage.getByText("通知身份核对", { exact: true }).count()) >= 1);
    check("页脚登记读图提示词版本", (await scanPage.getByText(`通知读图 prompt=${NOTICE_PROMPT_VERSION}`, { exact: false }).count()) === 1);

    // 默认显示的是沙箱采集的网页截图；点「查看通知原图」切到用户导入的那张
    const caption = scanPage.locator("figure figcaption span").first();
    await scanPage.waitForFunction(() => [...document.images].some((image) => image.alt.startsWith("隔离环境采集") && image.complete && image.naturalWidth > 0), null, { timeout: 10_000 });
    check("默认显示网页截图", (await caption.textContent()) === "fullPage 1280x900");
    await scanPage.getByRole("button", { name: "查看通知原图" }).click();
    await scanPage.waitForFunction(() => [...document.images].some((image) => image.alt.startsWith("用户导入的通知截图") && image.complete && image.naturalWidth > 0), null, { timeout: 10_000 });
    check("点「查看通知原图」后显示通知截图", (await caption.textContent()) === "通知截图（用户导入，二维码已在本机解码）");
    check("查看器标题改为通知截图", (await scanPage.getByRole("heading", { name: "通知截图", exact: true }).count()) === 1);
    check("证据清单里标注为通知截图", (await scanPage.getByRole("button", { name: /通知截图.*\[用户导入的通知截图已保存为短期证据产物\]/ }).count()) === 1);
    await scanPage.getByRole("button", { name: "放大查看截图", exact: true }).click();
    await scanPage.getByRole("heading", { name: "放大查看截图", exact: true }).waitFor();
    const zoomed = await scanPage.locator('img[alt^="放大后的通知截图"]').evaluate((image) => image.complete && image.naturalWidth === 820);
    check("放大的是通知原图", zoomed);
    await scanPage.getByRole("button", { name: "关闭截图", exact: true }).click();

    // 从通知核对一栏点结论 → 结论列表里选中，并定位到证据
    await scanPage.locator("#notice-summary-title").locator("xpath=ancestor::section").getByRole("button", { name: /^落地域名 school-demo\.cn 在本库没有/ }).click();
    check("点通知结论后，结论列表里对应条目被选中", (await scanPage.locator('#finding-f-notice-identity').getAttribute("aria-pressed")) === "true");

    // 自动保存到本机
    const saveState = scanPage.getByRole("region", { name: "本地保存状态" });
    await saveState.getByText("已保存到本机", { exact: true }).waitFor({ timeout: 15_000 });
    check("报告与两张截图（网页 + 通知）写入本机", (await saveState.getByText("报告与 2 张截图已写入当前浏览器", { exact: false }).count()) === 1);

    // 案例详情：核对记录与原图都还在
    const detail = await context.newPage();
    await detail.route(`**/api/scans/${TASK_ID}/artifacts/*`, (route) => route.fulfill({ status: 200, headers: { "Content-Type": "image/png" }, body: noticePng }));
    await detail.goto(`${origin}/cases/${encodeURIComponent(reportId)}`);
    await detail.getByRole("heading", { name: "来自通知截图的二维码 · 通知身份核对" }).waitFor();
    check("本机案例里仍有通知身份核对一栏", (await detail.getByText("通知身份：待核实", { exact: true }).count()) === 1);
    await detail.getByRole("button", { name: "查看通知原图" }).click();
    await detail.waitForFunction(() => [...document.images].some((image) => image.alt.startsWith("本机保存的通知截图") && image.complete && image.naturalWidth > 0), null, { timeout: 10_000 });
    check("本机案例里能看通知原图", true);

    // 导出 → 核对记录与图片都在包里 → 改号后导入仍然完整
    const downloadReady = detail.waitForEvent("download");
    await detail.getByRole("button", { name: "导出案例包", exact: true }).click();
    const download = await downloadReady;
    exportedPath = join(outputDirectory, "exported.json");
    await download.saveAs(exportedPath);
    const exported = JSON.parse(await readFile(exportedPath, "utf8"));
    check("案例包里有通知核对记录", exported.record.snapshot.notice?.status === "unverified" && exported.record.snapshot.notice.riskBefore === "no_significant_risk", exported.record.snapshot.notice);
    const packaged = exported.record.snapshot.evidence.find((item) => item.id === "ev-notice-image");
    check("案例包里有通知截图证据", packaged?.artifactId === NOTICE_ARTIFACT && exported.artifacts.some((item) => item.artifactId === NOTICE_ARTIFACT), exported.artifacts.map((item) => item.artifactId));

    const freshId = `${reportId}-imported`;
    exported.record.id = freshId;
    exported.record.snapshot.id = freshId;
    const importFile = join(outputDirectory, "imported.json");
    await writeFile(importFile, JSON.stringify(exported));
    const imported = await context.newPage();
    await imported.goto(`${origin}/cases`);
    await imported.getByRole("region", { name: "导入案例包", exact: true }).locator('input[type="file"]').setInputFiles(importFile);
    await imported.getByRole("status").filter({ hasText: "已导入本机案例。" }).waitFor();
    await imported.getByRole("link", { name: "查看导入快照", exact: true }).click();
    await imported.getByRole("heading", { name: "来自通知截图的二维码 · 通知身份核对" }).waitFor();
    check("导入的案例包里通知核对记录完整", (await imported.getByText("通知身份：待核实", { exact: true }).count()) === 1 && (await imported.getByText("通知身份待核实：", { exact: false }).count()) >= 1);
    await imported.getByRole("button", { name: "查看通知原图" }).click();
    await imported.waitForFunction(() => [...document.images].some((image) => image.alt.startsWith("本机保存的通知截图") && image.complete && image.naturalWidth > 0), null, { timeout: 10_000 });
    check("导入的案例包里通知原图可看", true);

    check("全程没有未捕获的脚本错误", pageErrors.length === 0, pageErrors);
    await Promise.all([scanPage.close(), detail.close(), imported.close()]);
  }

  // --- 5. 反例 ----------------------------------------------------------------------------------
  {
    const { page: negative, stats, slot, connected } = await openFixture("negative");
    await negative.goto(`${origin}/`);
    await negative.getByRole("heading", { name: "收到带二维码的通知截图？" }).waitFor();

    await pick(negative, noticeImagePath("notice-no-qr"));
    await negative.getByText(/没有识别到二维码/).waitFor({ timeout: 20_000 });
    check("没有二维码：如实说明，不提供送检按钮", (await negative.getByRole("button", { name: "核验这个二维码链接" }).count()) === 0);
    check("没有二维码：没有发出请求", stats() === 0, stats());
    await negative.getByRole("button", { name: "换一张" }).click();
    await negative.getByRole("button", { name: /选择通知截图，或把图片拖到这里/ }).waitFor();
    check("换一张：回到初始状态", (await negative.getByText(/没有识别到二维码/).count()) === 0);

    const wifiFile = join(outputDirectory, "wifi.png");
    await writeFile(wifiFile, await QRCode.toBuffer("WIFI:T:WPA;S:campus;P:secret;;", { type: "png", width: 360, margin: 2 }));
    await pick(negative, wifiFile);
    await negative.getByText("二维码里不是网页链接，无法按链接核验。").waitFor({ timeout: 20_000 });
    check("非网页链接的二维码：展示内容但不提供送检按钮", (await negative.getByText("WIFI:T:WPA;S:campus;P:secret;;", { exact: true }).count()) === 1 && (await negative.getByRole("button", { name: "核验这个二维码链接" }).count()) === 0);
    await negative.getByRole("button", { name: "换一张" }).click();

    const textFile = join(outputDirectory, "not-image.txt");
    await writeFile(textFile, "这不是图片");
    await negative.getByLabel("选择通知截图").setInputFiles(textFile);
    await negative.getByRole("alert").filter({ hasText: "图片格式不支持" }).waitFor({ timeout: 10_000 });
    check("不支持的格式：说明原因", true);

    // 超大图片：先缩到长边 2000 以内再提交，二维码仍可解
    const bigFile = join(outputDirectory, "big.png");
    await writeFile(bigFile, await QRCode.toBuffer("https://www.chsi.com.cn/", { type: "png", width: 2400, margin: 2 }));
    await negative.getByRole("button", { name: "换一张" }).click().catch(() => undefined);
    await pick(negative, bigFile);
    const ready = negative.getByRole("status").filter({ hasText: "识别到二维码，指向：" });
    await ready.waitFor({ timeout: 30_000 });
    check("超大二维码图也能解码", (await ready.getByText("https://www.chsi.com.cn/", { exact: true }).count()) === 1);
    await negative.getByRole("button", { name: "核验这个二维码链接" }).click();
    await connected;
    const big = slot.posts[0];
    const bigSize = pngSize(big?.noticeImage?.data ?? "");
    check("超大图提交前已缩到长边 2000 以内", Boolean(bigSize) && Math.max(bigSize.width, bigSize.height) <= 2000, bigSize);
    await negative.close();

    // 已识别出二维码时改为手动输入链接：这次检测不沿用截图
    const { page: manual, slot: manualSlot, connected: manualConnected } = await openFixture("manual");
    await manual.goto(`${origin}/`);
    await pick(manual, NOTICE_FILE);
    await manual.getByRole("status").filter({ hasText: "识别到二维码，指向：" }).waitFor({ timeout: 20_000 });
    await manual.getByLabel("待核验链接").fill("https://www.example.com/");
    await manual.getByRole("button", { name: "开始核验", exact: true }).click();
    await manualConnected;
    check("手动输入链接：请求体不带截图", Boolean(manualSlot.posts[0]) && manualSlot.posts[0].url === "https://www.example.com/" && !("noticeImage" in manualSlot.posts[0]), manualSlot.posts[0]);
    check("手动输入链接：进度面板仍是 6 格", (await manual.getByText("条阶段记录", { exact: false }).textContent())?.includes("/ 6 ") === true, await manual.getByText("条阶段记录", { exact: false }).textContent());
    await manual.close();
  }

  // --- 6：连续选图只采纳最后一次；重置后在途任务不能恢复 ------------------------------------------
  // 测试夹具：给大图的 createImageBitmap 加 3 秒延迟并留两个标记——「已扣住」和「已放行」。
  // 测试等「已扣住」再选第二张图，保证 A 的解码确实在进行中（而不是还没开始就被丢弃）；
  // 再等「已放行」之后多等 4 秒，保证 A 的后续步骤都跑完
  const installSlowBitmap = (target) => target.addInitScript(() => {
    const original = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (...args) => {
      const bitmap = await original(...args);
      if (bitmap.width > 2300) {
        window.__veripageSlowBitmapHeld = true;
        await new Promise((resolve) => { setTimeout(resolve, 3000); });
        window.__veripageSlowBitmapReleased = true;
      }
      return bitmap;
    };
  });
  const slowFile = join(outputDirectory, "slow.png");
  await writeFile(slowFile, await QRCode.toBuffer("https://www.example.edu.cn/", { type: "png", width: 2400, margin: 2 }));
  const previewOf = (target) => target.locator('img[alt="用户选择的通知截图预览"]');
  const previewWidth = async (target) => previewOf(target).evaluate((node) => (node.complete ? node.naturalWidth : 0));
  /** 选大图 A，等它的解码确实在进行中 */
  const pickHeldSlow = async (target) => {
    await pick(target, slowFile);
    await target.getByText("正在读取图片并解码二维码…", { exact: true }).waitFor();
    await target.waitForFunction(() => window.__veripageSlowBitmapHeld === true, null, { timeout: 20_000 });
  };
  const waitSlowReleased = async (target) => {
    await target.waitForFunction(() => window.__veripageSlowBitmapReleased === true, null, { timeout: 20_000 });
    await target.waitForTimeout(4000);
  };
  {
    const { page: race, slot, connected } = await openFixture("race");
    await installSlowBitmap(race);
    await race.goto(`${origin}/`);
    await pickHeldSlow(race);
    await pick(race, NOTICE_FILE);
    const status = race.getByRole("status").filter({ hasText: "识别到二维码，指向：" });
    await status.waitFor({ timeout: 20_000 });
    await race.waitForFunction(() => [...document.images].some((image) => image.alt === "用户选择的通知截图预览" && image.complete && image.naturalWidth > 0), null, { timeout: 10_000 });
    check("连续选图：后选的 B 先出结果", (await status.getByText(NOTICE_URL, { exact: true }).count()) === 1);
    await waitSlowReleased(race);
    check("先选的 A 更晚完成：二维码仍是 B 的", (await status.getByText(NOTICE_URL, { exact: true }).count()) === 1 && (await status.getByText("www.example.edu.cn", { exact: false }).count()) === 0);
    const width = await previewWidth(race);
    check("先选的 A 更晚完成：预览仍是 B 的图", width === 820, width);
    await race.getByRole("button", { name: "核验这个二维码链接" }).click();
    await connected;
    const body = slot.posts[0];
    const size = pngSize(body?.noticeImage?.data ?? "");
    check("连续选图：上传的是 B 的链接和 B 的 PNG", body?.url === NOTICE_URL && Boolean(size) && size.width === 820 && size.height === 1264, { url: body?.url, size });
    await race.close();
  }
  {
    const { page: again } = await openFixture("race-reset");
    await installSlowBitmap(again);
    await again.goto(`${origin}/`);
    await pickHeldSlow(again);
    await pick(again, NOTICE_FILE);
    await again.getByRole("button", { name: "核验这个二维码链接" }).waitFor({ timeout: 20_000 });
    await again.getByRole("button", { name: "换一张", exact: true }).click();
    await again.getByRole("button", { name: /选择通知截图，或把图片拖到这里/ }).waitFor();
    await waitSlowReleased(again);
    check("重置后旧任务完成：没有带回预览", (await previewOf(again).count()) === 0);
    check("重置后旧任务完成：没有带回送检按钮，仍是选图入口", (await again.getByRole("button", { name: "核验这个二维码链接" }).count()) === 0 && (await again.getByRole("button", { name: /选择通知截图，或把图片拖到这里/ }).count()) === 1);
    await again.close();
  }

  // --- 7（可选）：评测批次生成的评审案例包，经真实入口导入 --------------------------------------
  // 期望的通知身份状态取自包内快照，不写死；两张截图都要真的被浏览器解码出来
  if (process.env.VERIPAGE_NOTICE_CASE_PACKAGE) {
    const packagePath = resolve(process.env.VERIPAGE_NOTICE_CASE_PACKAGE);
    const parcel = JSON.parse(await readFile(packagePath, "utf8"));
    const notice = parcel.record.snapshot.notice;
    const imported = await context.newPage();
    await imported.goto(`${origin}/cases`);
    await imported.getByRole("region", { name: "导入案例包", exact: true }).locator('input[type="file"]').setInputFiles(packagePath);
    await imported.getByRole("status").filter({ hasText: "已导入本机案例。" }).waitFor({ timeout: 30_000 });
    await imported.getByRole("link", { name: "查看导入快照", exact: true }).click();
    await imported.getByRole("heading", { name: "来自通知截图的二维码 · 通知身份核对" }).waitFor({ timeout: 15_000 });
    /** 当前可见、且已解码出像素的那张本机截图的 alt */
    const shownAlt = () => imported.waitForFunction(() => {
      const node = [...document.images].find((image) => image.alt.startsWith("本机保存") && image.offsetParent !== null);
      return node && node.complete && node.naturalWidth > 0 ? node.alt : false;
    }, null, { timeout: 15_000 }).then(() => imported.evaluate(() => [...document.images].find((image) => image.alt.startsWith("本机保存") && image.offsetParent !== null)?.alt ?? null));
    const pageAlt = await shownAlt();
    check("评审案例包：网页截图经浏览器解码可显示", Boolean(pageAlt) && !pageAlt.includes("通知"), pageAlt);
    check("评审案例包：通知身份与快照一致", (await imported.getByText(`通知身份：${NOTICE_STATUS_LABEL[notice.status]}`, { exact: true }).count()) === 1, notice.status);
    await imported.getByRole("button", { name: "查看通知原图" }).click();
    const noticeAlt = await shownAlt();
    check("评审案例包：通知原图经浏览器解码可显示", Boolean(noticeAlt) && noticeAlt.includes("通知"), noticeAlt);
    check("评审案例包导入：没有未捕获的脚本错误", pageErrors.length === 0, pageErrors);
    await imported.close();
    console.log(`评审案例包导入核对：${packagePath}（通知身份 ${NOTICE_STATUS_LABEL[notice.status]}）`);
  }

  console.log(`${passed} 项通过，${failed} 项失败`);
  console.log(failed === 0 ? "ALL-PASS" : "FAIL");
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  failed += 1;
  console.log("FAIL");
} finally {
  await browser?.close().catch(() => undefined);
  for (const response of openResponses) response.end();
  await new Promise((resolve) => streamServer ? streamServer.close(() => resolve()) : resolve());
  try { await stopServer(); } finally { reviewer.restore(); }
  await rm(outputDirectory, { recursive: true, force: true }).catch(() => undefined);
}
process.exit(failed === 0 ? 0 : 1);
