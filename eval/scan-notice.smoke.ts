/**
 * 扫描接口接入通知截图 · 处理器离线冒烟
 * 运行：node eval/scan-notice.smoke.ts（零网络、不调用真实模型、不起浏览器）
 *
 * 直接调用 lib/scans/handler.ts 的 handleScanPost，不经过 HTTP：
 *   - 不带截图的请求行为不变（不多出步骤、不调用读图）；
 *   - 带截图：截图先入证据会话，读图与检测并行，报告里带通知核对结果；
 *   - 读图慢于检测：报告等读图；总时限的余量生效；
 *   - 读图失败、挂起、检测抛错：报告不受损或如实失败，读图请求不悬挂；
 *   - 请求体上限与截图格式校验。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { handleScanPost, MAX_NOTICE_IMAGE_BYTES, MAX_SCAN_BODY_BYTES, type ScanHandlerRunner } from "../lib/scans/handler.ts";
import { FileArtifactStore } from "../lib/artifacts/store.ts";
import type { CaseSnapshot, EvidenceItem } from "../lib/evidence/types.ts";
import { NOTICE_PROMPT_VERSION, type NoticeReading } from "../lib/prompts/notice.ts";
import type { NoticeServices } from "../lib/agent/notice-check.ts";

let fail = 0;
let pass = 0;
const same = (a: unknown, b: unknown): boolean =>
  typeof a === "object" || typeof b === "object" ? JSON.stringify(a) === JSON.stringify(b) : a === b;
const check = (name: string, got: unknown, expect: unknown) => {
  const ok = same(got, expect);
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}（期望 ${JSON.stringify(expect)}，实际 ${JSON.stringify(got)}）`);
};
const checkTrue = (name: string, condition: boolean, detail?: unknown) => {
  if (condition) pass += 1;
  else fail += 1;
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${condition || detail === undefined ? "" : `（实际 ${JSON.stringify(detail)}）`}`);
};

// --- 生成合法 PNG（纯色），不依赖外部图片 -------------------------------------------------
function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function makePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3, 240);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const STAMP = "2026-12-15T00:00:00.000Z";
const PNG = makePng(32, 24);
const PNG_BASE64 = PNG.toString("base64");
const CHSI_URL = "https://www.chsi.com.cn/";
const READING: NoticeReading = {
  institution: { name: "示例大学 信息化建设与管理办公室", quote: "示例大学 信息化建设与管理办公室" },
  actions: [{ kind: "login", quote: "请扫描下方二维码登录学信网核对学籍信息" }],
  printedUrls: [{ url: "https://www.chsi.com.cn/", quote: "官方网址：https://www.chsi.com.cn/" }],
  pressureCues: [],
  notes: "",
};
const answer = (reading: NoticeReading) => ({ content: JSON.stringify(reading), toolCalls: [], model: "fixture-vision" });

/** 链接检测的替身：返回一份最小但合法的快照（学信网首页，无表单） */
const linkScan: ScanHandlerRunner = async (url, onEvent) => {
  onEvent({ type: "step", step: "s0-guard", state: "completed" });
  const evidence: EvidenceItem[] = [
    { id: "ev-url", type: "url", capturedAt: STAMP, source: "user-input", locator: url, excerpt: url },
    { id: "ev-title", type: "text", capturedAt: STAMP, source: "playwright:document.title", locator: "document.title", excerpt: "学信网" },
    { id: "ev-knowledge-brand", type: "knowledge", capturedAt: STAMP, source: "knowledge:kb-lookup", locator: "chsi.com.cn", excerpt: "命中「学信网」官方域白名单（chsi.com.cn）" },
  ];
  const snapshot: CaseSnapshot = {
    id: "snapshot-link-only", createdAt: STAMP,
    inputSummary: { displayUrl: url, registrableDomain: "chsi.com.cn" },
    versions: { reportSchema: "1.0", model: "fixture", prompt: "1.2.0", policy: "1.0", knowledge: "fixture" },
    originalAssessment: {
      risk: "no_significant_risk", evidenceSufficiency: "sufficient", gaps: [], summary: "页面未发现明显仿冒特征。",
      findings: [{ id: "f1", statement: "页面标题为「学信网」。", kind: "observed_fact", evidenceIds: ["ev-title"], alternativeExplanations: [] }],
      unknowns: [], recommendedAction: "可正常访问。",
    },
    coverage: [{ step: "s0-guard", state: "completed" }, { step: "validate", state: "completed" }],
    evidence, artifactIds: [],
  };
  return snapshot;
};

interface Frame {
  type: string;
  step?: string;
  state?: string;
  reason?: string;
  taskId?: string;
  snapshot?: CaseSnapshot;
}

async function run(options: {
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  runScan?: ScanHandlerRunner;
  readNotice?: NoticeServices["readNotice"];
  timeoutMs?: number;
  noticeGraceMs?: number;
}) {
  const root = await mkdtemp(join(tmpdir(), "veripage-scan-notice-"));
  const store = new FileArtifactStore({ rootDirectory: root, cleanupIntervalMs: 0 });
  const cleanup = async (): Promise<void> => {
    await store.cleanup().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  };
  try {
    const request = new Request("http://veripage.local/api/scan", {
      method: "POST",
      headers: { "content-type": "application/json", ...(options.headers ?? {}) },
      body: options.rawBody ?? JSON.stringify(options.body ?? { url: CHSI_URL }),
    });
    const started = Date.now();
    const response = await handleScanPost(request, {
      runScan: options.runScan ?? linkScan,
      artifactStore: store,
      noticeServices: options.readNotice ? { readNotice: options.readNotice } : undefined,
      timeoutMs: options.timeoutMs,
      noticeGraceMs: options.noticeGraceMs,
    });
    const setCookie = response.headers.get("set-cookie") ?? "";
    if (response.status !== 200) {
      const json = await response.json();
      await cleanup();
      return { status: response.status, json, frames: [] as Frame[], report: undefined, elapsed: Date.now() - started, setCookie, store, root, cleanup: async () => undefined };
    }
    const text = await response.text();
    const frames: Frame[] = text.split("\n\n").filter(Boolean).map((block) =>
      JSON.parse(block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n")) as Frame);
    const report = frames.find((frame) => frame.type === "report")?.snapshot;
    return { status: response.status, frames, report, elapsed: Date.now() - started, setCookie, store, root, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const noticeSteps = (frames: Frame[]) => frames.filter((frame) => frame.step === "notice-check");

console.log("== 不带截图：行为不变");
{
  let readCalls = 0;
  const result = await run({ readNotice: async () => { readCalls += 1; return answer(READING); } });
  check("状态码", result.status, 200);
  checkTrue("不调用读图", readCalls === 0, readCalls);
  checkTrue("没有通知核对步骤", noticeSteps(result.frames).length === 0, result.frames.map((frame) => frame.step));
  checkTrue("报告里没有 notice 字段", result.report?.notice === undefined);
  checkTrue("证据池没有通知类条目", !result.report?.evidence.some((item) => item.id.startsWith("ev-notice")));
  checkTrue("Set-Cookie 仍按任务路径限定", /Path=\/api\/scans\/[0-9a-f-]+\/artifacts; HttpOnly; SameSite=Strict/.test(result.setCookie), result.setCookie);
  checkTrue("帧序列：started → 步骤 → report", result.frames[0]?.type === "started" && result.frames.at(-1)?.type === "report", result.frames.map((frame) => frame.type));
  const bad = await run({ rawBody: "{not json" });
  check("非法 JSON：400 与原有文案", bad.status === 400 ? bad.json.error : bad.status, "请求体不是合法 JSON");
  const missing = await run({ body: {} });
  check("缺少 url：400 与原有文案", missing.status === 400 ? missing.json.error : missing.status, "缺少 url 参数（应为非空字符串）");
}

console.log("== 带截图：读图与检测并行");
{
  const order: string[] = [];
  const result = await run({
    body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64, width: 32, height: 24 } },
    runScan: async (url, onEvent, context) => { order.push("scan-start"); await new Promise((resolve) => setTimeout(resolve, 20)); return linkScan(url, onEvent, context); },
    readNotice: async () => { order.push("read-start"); await new Promise((resolve) => setTimeout(resolve, 30)); return answer(READING); },
  });
  checkTrue("读图在检测开始时已经发起（并行）", order.join(",") === "scan-start,read-start" || order.join(",") === "read-start,scan-start", order);
  check("通知核对步骤：完成", noticeSteps(result.frames).map((frame) => frame.state), ["completed"]);
  checkTrue("通知核对步骤在报告之前发出", result.frames.findIndex((frame) => frame.step === "notice-check") < result.frames.length - 1, result.frames.map((frame) => frame.step ?? frame.type));
  check("报告里的通知状态：一致", result.report?.notice?.status, "confirmed");
  check("结论不变", result.report?.originalAssessment.risk, "no_significant_risk");
  check("记录读图提示词版本", result.report?.notice?.reading.promptVersion, NOTICE_PROMPT_VERSION);
  check("记录上游模型标识", result.report?.notice?.reading.model, "fixture-vision");
  const image = result.report?.evidence.find((item) => item.id === "ev-notice-image");
  checkTrue("通知截图证据指向已保存的产物", Boolean(image?.type === "screenshot" && image?.artifactId && result.report?.artifactIds.includes(image.artifactId)), image);
  const token = /vp_scan_[0-9a-f]+?=([^;]+)/.exec(result.setCookie)?.[1] ?? "";
  const stored = image?.artifactId ? await result.store.get(result.frames[0]?.taskId ?? "", token, image.artifactId) : null;
  checkTrue("报告发出后截图仍可取回（字节一致）", stored?.bytes.equals(PNG) === true, stored?.byteLength);
  await result.cleanup();
  checkTrue("结论里有一条身份结论引用二维码证据", result.report?.originalAssessment.findings.some((finding) => finding.id === "f-notice-identity" && finding.evidenceIds.includes("ev-notice-qr")) === true, result.report?.originalAssessment.findings.map((finding) => finding.id));
  check("带 data: 前缀的 base64 也能接受", (await run({ body: { url: CHSI_URL, noticeImage: { data: `data:image/png;base64,${PNG_BASE64}` } }, readNotice: async () => answer(READING) })).report?.notice?.status, "confirmed");
}

console.log("== 读图慢于检测");
{
  const slow = await run({
    body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64 } },
    timeoutMs: 5000,
    readNotice: async () => { await new Promise((resolve) => setTimeout(resolve, 160)); return answer(READING); },
  });
  checkTrue("报告等读图落定后才发出", slow.elapsed >= 150 && slow.report?.notice?.status === "confirmed", slow.elapsed);
  const grace = await run({
    body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64 } },
    timeoutMs: 100,
    noticeGraceMs: 600,
    readNotice: async () => { await new Promise((resolve) => setTimeout(resolve, 220)); return answer(READING); },
  });
  checkTrue("总时限的余量生效：读图 220 毫秒，不会在 100 毫秒处被判超时", grace.report?.notice?.status === "confirmed", grace.frames.at(-1)?.type);
  checkTrue("余量用尽仍等不到读图时如实失败（读图 300 毫秒，余量 150 毫秒）", (await run({
    body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64 } },
    timeoutMs: 100,
    noticeGraceMs: 150,
    readNotice: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return answer(READING); },
  })).report === undefined);
}

console.log("== 读图失败、挂起、检测抛错");
{
  const broken = await run({ body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64 } }, readNotice: async () => { throw new Error("upstream 502"); } });
  checkTrue("读图出错：报告照常发出", broken.report !== undefined, broken.frames.at(-1));
  check("读图出错：通知状态为未完成", broken.report?.notice?.status, "failed");
  checkTrue("读图出错：原因写明", broken.report?.notice?.reading.note === "读图请求失败：upstream 502", broken.report?.notice?.reading);
  checkTrue("读图出错：评估与链接检测的输出一致", broken.report?.originalAssessment.risk === "no_significant_risk" && broken.report?.originalAssessment.findings.length === 1, broken.report?.originalAssessment);
  check("读图出错：通知核对步骤为失败", noticeSteps(broken.frames).map((frame) => frame.state), ["failed"]);
  checkTrue("读图出错：截图仍作为证据入池", broken.report?.evidence.some((item) => item.id === "ev-notice-image") === true);

  const hanging = await run({
    body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64 } },
    timeoutMs: 100,
    noticeGraceMs: 120,
    readNotice: () => new Promise(() => undefined), // 永不落定，也不理会中止信号
  });
  checkTrue("读图挂起：按总时限如实失败，不伪造报告", hanging.report === undefined && hanging.frames.at(-1)?.step === "validate" && hanging.frames.at(-1)?.state === "failed", hanging.frames.at(-1));
  checkTrue("读图挂起：在时限附近结束，不被读图拖住", hanging.elapsed < 2000, hanging.elapsed);

  let readAborted = false;
  const scanError = await run({
    body: { url: CHSI_URL, noticeImage: { data: PNG_BASE64 } },
    readNotice: (_prompt, _png, opts) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener("abort", () => { readAborted = true; reject(new DOMException("aborted", "AbortError")); }, { once: true });
    }),
    runScan: async () => { throw new Error("playwright crashed"); },
  });
  checkTrue("检测抛错：读图请求被中止", readAborted, readAborted);
  checkTrue("检测抛错：如实失败，不伪造报告", scanError.report === undefined && scanError.frames.at(-1)?.reason === "检测未能完成：playwright crashed", scanError.frames.at(-1));
  const gone = await scanError.store.get(scanError.frames[0]?.taskId ?? "", "any", "any");
  check("检测抛错：证据会话被清理", gone, null);
}

console.log("== 请求体上限与截图校验");
{
  const notBase64 = await run({ body: { url: CHSI_URL, noticeImage: { data: "***" } } });
  check("不是 base64：400", notBase64.status === 400 ? notBase64.json.error : notBase64.status, "noticeImage.data 不是合法的 base64");
  const notPng = await run({ body: { url: CHSI_URL, noticeImage: { data: Buffer.from("hello world, not a png").toString("base64") } } });
  check("不是 PNG：400", notPng.status === 400 ? notPng.json.error : notPng.status, "通知截图必须是 PNG 图片");
  const empty = await run({ body: { url: CHSI_URL, noticeImage: {} } });
  check("缺少图片数据：400", empty.status === 400 ? empty.json.error : empty.status, "noticeImage 缺少图片数据");
  const wrongShape = await run({ body: { url: CHSI_URL, noticeImage: "PNG_BASE64" } });
  check("字段类型不对：400", wrongShape.status === 400 ? wrongShape.json.error : wrongShape.status, "noticeImage 格式不正确");
  const oversizeImage = await run({ body: { url: CHSI_URL, noticeImage: { data: "A".repeat(Math.ceil(MAX_NOTICE_IMAGE_BYTES / 3) * 4 + 4) } } });
  check("截图超过 4 MiB：400 并提示裁剪", oversizeImage.status === 400 ? oversizeImage.json.error : oversizeImage.status, "通知截图超过 4 MiB 上限，请裁剪后重试");
  const declared = await run({ body: { url: CHSI_URL }, headers: { "content-length": String(MAX_SCAN_BODY_BYTES + 1) } });
  check("声明长度超限：413", declared.status, 413);
  const actual = await run({ rawBody: JSON.stringify({ url: CHSI_URL, padding: "x".repeat(MAX_SCAN_BODY_BYTES + 64) }) });
  check("实际体积超限：413", actual.status, 413);
  const createFailed = await handleScanPost(new Request("http://veripage.local/api/scan", { method: "POST", body: JSON.stringify({ url: CHSI_URL, noticeImage: { data: PNG_BASE64 } }) }), {
    runScan: linkScan,
    artifactStore: {
      createSession: async () => ({ taskId: "t", token: "tok", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      save: async () => { throw new Error("Artifact store capacity is exhausted"); },
      get: async () => null, releaseSessionIfEmpty: async () => {}, removeTask: async () => {}, cleanup: async () => 0,
    },
    noticeServices: { readNotice: async () => answer(READING) },
  });
  check("证据存储已满：503 并写明", createFailed.status === 503 ? (await createFailed.json()).error : createFailed.status, "临时证据存储已满，请稍后重试");
}

console.log(`${pass} 项通过，${fail} 项失败`);
console.log(fail === 0 ? "ALL-PASS" : "FAIL");
process.exit(fail === 0 ? 0 : 1);
