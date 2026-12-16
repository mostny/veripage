/**
 * 证据不足降级裁决冒烟测试（离线，不联网、不调模型）
 * 运行：node eval/document-gap.smoke.ts
 *
 * 对应 docs/national-evidence-fallback.md 的回归清单：
 *   - 主文档空白 / 仅验证页 / 仅错误提示 / 未取得时，模型给出的低风险不能覆盖，
 *     最终风险必须是 unknown、充分度 insufficient；
 *   - 有不依赖页面内容的证据（仿冒域名）时，可疑判断保留；
 *   - 只丢截图不影响有据结论；采集器未报形态的旧结果保持原行为；
 *   - 整页取证失败标 failed，只有部分产物标 partial。
 */
import { runScan, type ScanEvent } from "../lib/agent/orchestrator.ts";
import { validateSnapshot } from "../lib/evidence/validate.ts";
import { applyMainDocumentStatus, classifyDocumentShape } from "../lib/tools/fetch-page.ts";
import type { FetchPageResult, PageEvidence } from "../lib/tools/fetch-page.ts";

let fail = 0;
let pass = 0;
const check = (name: string, ok: boolean, hint?: unknown) => {
  if (ok) pass += 1;
  else {
    fail += 1;
    console.log(`FAIL  ${name}${hint !== undefined ? `  → ${JSON.stringify(hint)}` : ""}`);
  }
};
const section = (title: string) => console.log(`=== ${title}`);

// --- classifyDocumentShape：函数级单测 ---------------------------------------
section("classifyDocumentShape");
const shapeCases: Array<[string, string, string, boolean, number]> = [
  ["安全验证", "请完成安全验证\n输入下图字符后继续访问\nA 7 K 2", "challenge", false, 0],
  ["", "", "blank", false, 0],
  ["Loading…", "", "blank", false, 0],
  ["404 Not Found", "404\n页面不存在或已被移除\nThe requested URL was not found on this server.", "error", false, 0],
  ["500 Internal Server Error", "500 Internal Server Error\n服务器遇到错误，无法完成请求。", "error", false, 0],
  ["Access Denied", "Access Denied\nError 403", "error", false, 0],
  // 短信验证码登录是正常内容页，不算验证拦截页
  ["登录", "手机号登录\n获取验证码\n输入验证码\n登录", "normal", false, 2],
  // 多项资料表单是在收集信息，文案写「完成验证」也按内容页处理
  ["银行安全中心", "银行卡身份验证\n请填写银行卡信息完成验证", "normal", false, 4],
  // 长页面里提到「安全验证」不算
  ["normal", `${"正文".repeat(600)}安全验证`, "normal", false, 0],
  ["Example Domain", "This domain is for use in illustrative examples in documents.", "normal", false, 0],
  // 审核 2026-12-13 P2：正常页面的裸数字不能触发错误页识别
  ["商品目录", "商品 A 库存 499 件\n商品 B 库存 500 件\n商品 C 库存 503 件", "normal", false, 0],
  // 复审 2026-12-14 P2：纯中文正文里，中文字符也属于 \W，不能被当成「整页只有状态码」
  ["商品目录", "库存 499 件", "normal", false, 0],
  ["商品目录", "库存 500 件", "normal", false, 0],
  ["订单页", "订单号 404 共 1 笔", "normal", false, 0],
  ["限时活动", "满 404 元减 50，活动截止 502", "normal", false, 0],
  ["", "404", "error", false, 0],
  ["Error", "HTTP 500", "error", false, 0],
];
for (const [title, body, expected, hasPasswordInput, maxFormInputs] of shapeCases) {
  const actual = classifyDocumentShape(title, body, { hasPasswordInput, maxFormInputs }).shape;
  check(`形态 ${expected}：「${title}」`, actual === expected, actual);
}

// --- runScan：注入假采集与假模型 ----------------------------------------------
const NOW = "2026-12-12T00:00:00.000Z";

function pageOf(options: {
  title: string;
  body: string;
  shape?: FetchPageResult["documentShape"];
  shapeReason?: string;
  withScreenshot?: boolean;
  error?: string;
}): FetchPageResult {
  const evidence: PageEvidence[] = [];
  if (options.error === undefined) {
    evidence.push(
      { id: "ev-text-1", capturedAt: NOW, type: "text", source: "playwright:document.title + document.body.innerText", title: options.title, text: options.body, truncated: false },
      { id: "ev-forms-2", capturedAt: NOW, type: "forms", source: "playwright:document.forms", forms: [] },
      { id: "ev-scripts-3", capturedAt: NOW, type: "externalScripts", source: "playwright:script[src]", domains: [], scripts: [] },
    );
    if (options.withScreenshot !== false) {
      evidence.push({
        id: "ev-screenshot-4", capturedAt: NOW, type: "screenshot",
        source: "playwright:page.screenshot(fullPage)", mimeType: "image/png", encoding: "base64",
        data: "iVBORw0KGgo=", width: 1, height: 1, fullPage: true,
      });
    }
  }
  return {
    blocked: false,
    ...(options.error !== undefined ? { error: options.error } : {}),
    startUrl: "https://example.com/",
    finalUrl: "https://example.com/",
    ...(options.shape !== undefined
      ? { documentShape: options.shape, ...(options.shapeReason !== undefined ? { documentShapeReason: options.shapeReason } : {}) }
      : {}),
    redirectChain: ["https://example.com/"],
    evidence,
    warnings: options.error !== undefined ? ["目标文档导航失败，未采集页面 DOM/HTML/截图"] : [],
    blockedRequests: [],
    elapsedMs: 1,
  };
}

const lowRiskReply = (evidenceIds: string[]) =>
  JSON.stringify({
    risk: "no_significant_risk",
    evidenceSufficiency: "sufficient",
    gaps: [],
    summary: "页面内容简短，未发现明显风险。",
    findings: [
      { id: "f1", statement: "页面未发现表单", kind: "observed_fact", evidenceIds, alternativeExplanations: [] },
      { id: "f2", statement: "该页面是正常页面", kind: "inference", evidenceIds: ["f1"], alternativeExplanations: [] },
    ],
    unknowns: [],
    recommendedAction: "可以正常访问。",
  });

async function scan(options: {
  url?: string;
  page: FetchPageResult;
  reply: string;
  onStep?: (ev: ScanEvent) => void;
}) {
  const url = options.url ?? "https://example.com/";
  return runScan(url, (ev) => options.onStep?.(ev), {
    services: {
      guard: async () => ({ allowed: true, resolvedIps: ["93.184.216.34"] }),
      fetchPage: async () => options.page,
      visionChat: async () => ({ content: "截图显示一个验证界面", toolCalls: [] }),
      chat: async () => ({ content: options.reply, toolCalls: [] }),
    },
  });
}

// --- applyMainDocumentStatus：真实 4xx/5xx 主文档 -----------------------------
section("主文档 HTTP 状态");
const normal = { shape: "normal" as const, reason: "" };
const blank = { shape: "blank" as const, reason: "主文档标题与可见正文均为空" };
check("200 不改变形态", applyMainDocumentStatus(normal, 200)?.shape === "normal");
check("500 把正常页判为 error", applyMainDocumentStatus(normal, 500)?.shape === "error" && (applyMainDocumentStatus(normal, 500)?.reason ?? "").includes("HTTP 500"));
check("404 把正常页判为 error", applyMainDocumentStatus(normal, 404)?.shape === "error");
check("没拿到 DOM 时仅凭 500 判 error", applyMainDocumentStatus(undefined, 502)?.shape === "error");
check("没拿到 DOM 且状态正常时不臆断", applyMainDocumentStatus(undefined, 200) === undefined, applyMainDocumentStatus(undefined, 200));
check("页面文字已判空白时以文字为准", applyMainDocumentStatus(blank, 500)?.shape === "blank");
check("状态未知时不改变形态", applyMainDocumentStatus(normal, undefined)?.shape === "normal");
{
  // 导航成功、主文档返回 500、页面只有错误提示：模型给低风险也要出 unknown
  const snapshot = await scan({
    page: pageOf({ title: "Service Unavailable", body: "503 Service Unavailable", shape: "error", shapeReason: "主文档返回 HTTP 503" }),
    reply: lowRiskReply(["ev-text-1"]),
  });
  check("真实 503 主文档出 unknown", snapshot.originalAssessment.risk === "unknown", snapshot.originalAssessment.risk);
  check("缺口写明 HTTP 503", snapshot.originalAssessment.gaps.some((g) => g.includes("HTTP 503")), snapshot.originalAssessment.gaps);
}

const coverageOf = (page: FetchPageResult, reply = lowRiskReply(["ev-text-1", "ev-form-none"])): Promise<Record<string, string>> => {
  const states: Record<string, string> = {};
  return scan({ page, reply, onStep: (ev) => { if (ev.type === "step") states[ev.step] = ev.state; } }).then(() => states);
};

// 1. 验证码页：即使截图采集成功、模型给低风险，仍是 unknown
section("验证页");
{
  const steps: ScanEvent[] = [];
  const snapshot = await scan({
    page: pageOf({ title: "安全验证", body: "请完成安全验证", shape: "challenge", shapeReason: "主文档只显示验证或人机校验提示" }),
    reply: lowRiskReply(["ev-text-1", "ev-vision"]),
    onStep: (ev) => steps.push(ev),
  });
  const a = snapshot.originalAssessment;
  check("风险为 unknown", a.risk === "unknown", a.risk);
  check("充分度为 insufficient", a.evidenceSufficiency === "insufficient", a.evidenceSufficiency);
  check("缺口写明「仅取得验证页」", a.gaps.some((g) => g.includes("仅取得验证页")), a.gaps);
  check("unknowns 非空", a.unknowns.length > 0);
  check("建议操作不是「可以正常访问」", !a.recommendedAction.includes("可以正常访问"), a.recommendedAction);
  check("关于页面内容的推断已移除", !a.findings.some((f) => f.id === "f2"), a.findings.map((f) => f.id));
  const fact = a.findings.find((f) => f.id === "f-document-gap");
  check("追加形态观察事实并引用 ev-document-gap", !!fact && fact.evidenceIds.includes("ev-document-gap"));
  check("证据池含 ev-document-gap", snapshot.evidence.some((e) => e.id === "ev-document-gap"));
  // 采集成功但页面主体不可核验：取证覆盖标 partial 并写明原因
  const fetchStep = steps.find((ev) => ev.type === "step" && ev.step === "gate2-fetch");
  check("gate2-fetch 标 partial", fetchStep?.type === "step" && fetchStep.state === "partial", fetchStep);
  check("gate2-fetch 原因写明仅取得验证页", fetchStep?.type === "step" && (fetchStep.reason ?? "").includes("仅取得验证页"), fetchStep);
  const visionStep = steps.find((ev) => ev.type === "step" && ev.step === "gate3-vision");
  check("gate3-vision 照常完成", visionStep?.type === "step" && visionStep.state === "completed");
  const validation = validateSnapshot(snapshot);
  check("validateSnapshot 通过", validation.ok, validation.errors);
}

// 2. 空白 / 仅加载壳
section("空白与加载壳");
for (const [label, title] of [["空白页", ""], ["仅加载壳", "Loading…"]]) {
  const snapshot = await scan({ page: pageOf({ title, body: "", shape: "blank", shapeReason: "主文档没有可辨认的页面主体" }), reply: lowRiskReply(["ev-form-none", "ev-vision"]) });
  const a = snapshot.originalAssessment;
  check(`${label}：风险为 unknown`, a.risk === "unknown", a.risk);
  check(`${label}：缺口指出缺少页面主体`, a.gaps.some((g) => g.includes("页面主体")), a.gaps);
  check(`${label}：validateSnapshot 通过`, validateSnapshot(snapshot).ok, validateSnapshot(snapshot).errors);
}

// 3. 错误提示页（样本用 HTTP 200 返回错误文字，只按页面文字判定）
section("错误提示页");
{
  const snapshot = await scan({
    page: pageOf({ title: "404 Not Found", body: "404\n页面不存在或已被移除", shape: "error", shapeReason: "主文档只显示错误提示" }),
    reply: lowRiskReply(["ev-text-1"]),
  });
  const a = snapshot.originalAssessment;
  check("风险为 unknown", a.risk === "unknown", a.risk);
  check("缺口写明仅取得错误提示页", a.gaps.some((g) => g.includes("错误提示页")), a.gaps);
  check("观察到的页面文字仍可在证据里回看", snapshot.evidence.some((e) => e.id === "ev-text" && (e.excerpt ?? "").includes("页面不存在")));
}

// 4. 整页取证失败（导航失败）：failed；局部产物：partial
section("取证覆盖状态");
{
  const failed = await coverageOf(pageOf({ title: "", body: "", error: "导航失败：net::ERR_NAME_NOT_RESOLVED" }));
  check("导航失败时 gate2-fetch 为 failed", failed["gate2-fetch"] === "failed", failed);
  const partial = await coverageOf(pageOf({ title: "Example", body: "正文", shape: "normal", withScreenshot: false }));
  check("只缺截图时 gate2-fetch 为 partial", partial["gate2-fetch"] === "partial", partial);
  const failedSnapshot = await scan({
    page: pageOf({ title: "", body: "", error: "导航失败：net::ERR_NAME_NOT_RESOLVED" }),
    reply: JSON.stringify({ risk: "no_significant_risk", evidenceSufficiency: "sufficient", gaps: [], summary: "看起来正常", findings: [], unknowns: [], recommendedAction: "可以访问" }),
  });
  check("主文档未拿到时模型的低风险同样被撤下", failedSnapshot.originalAssessment.risk === "unknown", failedSnapshot.originalAssessment.risk);
}

// 5. 可疑判断有不依赖页面内容的证据：保留
section("仿冒域名 + 验证页");
{
  const { analyzeUrlStatic } = await import("../lib/tools/url-static.ts");
  const url = "https://ccb.com.secure-login.icu/";
  const staticReport = analyzeUrlStatic(url);
  const staticIds = staticReport.findings.map((f) => f.id);
  check("测试 URL 命中静态规则", staticIds.length > 0, url);
  const reply = JSON.stringify({
    risk: "suspicious",
    evidenceSufficiency: "partial",
    gaps: ["页面内容未核验"],
    summary: "域名伪装成建设银行子域。",
    findings: [{ id: "f1", statement: "主域不是建设银行官方域", kind: "observed_fact", evidenceIds: staticIds, alternativeExplanations: [] }],
    unknowns: [],
    recommendedAction: "不要输入信息。",
  });
  const snapshot = await scan({ url, page: { ...pageOf({ title: "安全验证", body: "请完成验证", shape: "challenge", shapeReason: "主文档只显示验证或人机校验提示" }), startUrl: url, redirectChain: [url] }, reply });
  const a = snapshot.originalAssessment;
  check("有静态规则证据的可疑判断保留", a.risk === "suspicious", a.risk);
  check("保留时只声明依据域名与跳转链", a.unknowns.some((u) => u.includes("不依赖页面内容的事实")), a.unknowns);
  check("充分度降为 insufficient", a.evidenceSufficiency === "insufficient", a.evidenceSufficiency);
  check("缺口写明仅取得验证页", a.gaps.some((g) => g.includes("仅取得验证页")), a.gaps);
  check("validateSnapshot 通过", validateSnapshot(snapshot).ok, validateSnapshot(snapshot).errors);
}

// 5b. 审核 2026-12-13 P1：普通域名事实不能让证据不足的高风险保留
section("验证页 + 零静态命中 + 模型给高风险");
{
  const snapshot = await scan({
    page: pageOf({ title: "安全验证", body: "请完成安全验证", shape: "challenge", shapeReason: "主文档只显示验证或人机校验提示" }),
    reply: JSON.stringify({
      risk: "high",
      evidenceSufficiency: "sufficient",
      gaps: [],
      summary: "该页面正在索取用户资料。",
      findings: [
        { id: "f1", statement: "页面域名为 example.com", kind: "observed_fact", evidenceIds: ["ev-url"], alternativeExplanations: [] },
        { id: "f2", statement: "页面要求用户输入银行卡资料", kind: "inference", evidenceIds: ["f1"], alternativeExplanations: [] },
      ],
      unknowns: [],
      recommendedAction: "不要输入信息。",
    }),
  });
  const a = snapshot.originalAssessment;
  check("零静态信号时高风险不保留", a.risk === "unknown", a.risk);
  check("充分度为 insufficient", a.evidenceSufficiency === "insufficient");
  check("模型关于页面的结论被移除", !a.findings.some((f) => f.id === "f1" || f.id === "f2"), a.findings.map((f) => f.id));
  check("保留形态观察事实", a.findings.some((f) => f.id === "f-document-gap"));
  check("validateSnapshot 通过", validateSnapshot(snapshot).ok, validateSnapshot(snapshot).errors);
}

// 5c. 复审 2026-12-14 P1：只有权重 1 的弱信号（未使用 HTTPS）不能让验证页的高风险保留
section("验证页 + 仅弱信号 + 模型给高风险");
{
  const reply = (evidenceId: string) =>
    JSON.stringify({
      risk: "high",
      evidenceSufficiency: "sufficient",
      gaps: [],
      summary: "页面正在索取用户资料。",
      findings: [
        { id: "f1", statement: "该链接未使用 HTTPS", kind: "observed_fact", evidenceIds: [evidenceId], alternativeExplanations: [] },
        { id: "f2", statement: "页面正在索取用户资料", kind: "inference", evidenceIds: ["f1"], alternativeExplanations: [] },
      ],
      unknowns: [],
      recommendedAction: "不要输入信息。",
    });
  const page = pageOf({ title: "安全验证", body: "请完成安全验证", shape: "challenge", shapeReason: "主文档只显示验证或人机校验提示" });
  const weak = await scan({ url: "http://example.com/", page: { ...page, startUrl: "http://example.com/" }, reply: reply("no-https") });
  check("仅弱信号时高风险不保留", weak.originalAssessment.risk === "unknown", weak.originalAssessment.risk);
  check("仅弱信号时关于页面的推断被移除", !weak.originalAssessment.findings.some((f) => f.id === "f2"));
  check("validateSnapshot 通过", validateSnapshot(weak).ok, validateSnapshot(weak).errors);
  const none = await scan({ page, reply: reply("ev-static") });
  check("零静态信号时同样降为 unknown", none.originalAssessment.risk === "unknown", none.originalAssessment.risk);
}

// 5d. 复审 2026-12-14 P1：确有独立风险证据时保留，但只保留有证据支撑的结论，高风险封顶为可疑
section("仿冒域名 + 验证页 + 模型给高风险");
{
  const { analyzeUrlStatic } = await import("../lib/tools/url-static.ts");
  const url = "https://ccb.com.secure-login.icu/";
  const signalIds = analyzeUrlStatic(url).findings.filter((f) => f.weight >= 3).map((f) => f.id);
  const snapshot = await scan({
    url,
    page: { ...pageOf({ title: "安全验证", body: "请完成安全验证", shape: "challenge", shapeReason: "主文档只显示验证或人机校验提示" }), startUrl: url, redirectChain: [url] },
    reply: JSON.stringify({
      risk: "high",
      evidenceSufficiency: "sufficient",
      gaps: [],
      summary: "该页面正在仿冒银行并索取资料。",
      findings: [
        { id: "f1", statement: "主域伪装成建设银行子域", kind: "observed_fact", evidenceIds: signalIds, alternativeExplanations: [] },
        { id: "f2", statement: "页面正在索取用户资料", kind: "inference", evidenceIds: ["f1"], alternativeExplanations: [] },
      ],
      unknowns: [],
      recommendedAction: "不要输入信息。",
    }),
  });
  const a = snapshot.originalAssessment;
  check("有独立风险证据时保留可疑", a.risk === "suspicious", a.risk);
  check("页面未核验，高风险封顶为可疑", a.gaps.some((g) => g.includes("已按「可疑」呈现")), a.gaps);
  check("只保留引用独立风险证据的结论", a.findings.length === 1 && a.findings[0].id === "f1", a.findings.map((f) => f.id));
  // 复审 2026-12-16 P2：摘要与建议也要和保留下来的结论一致——模型原摘要里对页面内容的说法不能留在报告顶部
  check("摘要不再复述模型对页面内容的说法", !a.summary.includes("仿冒银行") && !a.summary.includes("索取资料"), a.summary);
  check("摘要写明页面主体未核验", a.summary.includes("未核验"), a.summary);
  check(
    "摘要点名保留下来的结论所引用的静态信号",
      signalIds.every((id) => a.summary.includes(analyzeUrlStatic(url).findings.find((f) => f.id === id)?.title ?? "∅")),
    a.summary,
  );
  check("建议操作与结论一致：提醒不要输入并另行核实", a.recommendedAction.includes("暂不要在该页面输入") && a.recommendedAction.includes("官方入口"), a.recommendedAction);
  check("validateSnapshot 通过", validateSnapshot(snapshot).ok, validateSnapshot(snapshot).errors);
}
{
  // 链接上有两项强信号，模型的结论只引用了其中一项：摘要只点名被引用的那项，和结论清单一致
  section("仿冒域名 + 注入痕迹 + 验证页：结论只引用一项信号");
  const { analyzeUrlStatic } = await import("../lib/tools/url-static.ts");
  const url = "https://ccb.com.secure-login.icu/?q=%3Cscript";
  const strong = analyzeUrlStatic(url).findings.filter((f) => f.weight >= 3).map((f) => f.id);
  check("该链接有两项强信号", strong.length === 2, strong);
  const cited = strong.find((id) => id.startsWith("subdomain-disguise"));
  check("其中有子域伪装", !!cited, strong);
  const snapshot = await scan({
    url,
    page: { ...pageOf({ title: "安全验证", body: "请完成安全验证", shape: "challenge", shapeReason: "主文档只显示验证或人机校验提示" }), startUrl: url, redirectChain: [url] },
    reply: JSON.stringify({
      risk: "suspicious",
      evidenceSufficiency: "sufficient",
      gaps: [],
      summary: "该页面正在仿冒银行并索取资料。",
      findings: [{ id: "f1", statement: "主域伪装成建设银行子域", kind: "observed_fact", evidenceIds: [cited ?? ""], alternativeExplanations: [] }],
      unknowns: [],
      recommendedAction: "不要输入信息。",
    }),
  });
  const a = snapshot.originalAssessment;
  check("仍是可疑", a.risk === "suspicious" && a.findings.length === 1, a.risk);
  check("摘要点名被引用的信号", a.summary.includes(analyzeUrlStatic(url).findings.find((f) => f.id === cited)?.title ?? "∅"), a.summary);
  check("摘要不点名没被引用的信号", !a.summary.includes("可疑脚本注入特征"), a.summary);
  check("validateSnapshot 通过", validateSnapshot(snapshot).ok, validateSnapshot(snapshot).errors);
}

// 6. 只丢截图、或采集器未报形态：保持原行为
section("不受影响的情况");
{
  const noShot = await scan({ page: pageOf({ title: "Example", body: "正文内容", shape: "normal", withScreenshot: false }), reply: lowRiskReply(["ev-text-1", "ev-form-none"]) });
  check("只丢截图时低风险保留", noShot.originalAssessment.risk === "no_significant_risk", noShot.originalAssessment.risk);
  const legacy = pageOf({ title: "Example", body: "正文内容" });
  const legacySnapshot = await scan({ page: legacy, reply: lowRiskReply(["ev-text-1", "ev-form-none"]) });
  check("采集器未报形态（旧结果）时不改判", legacySnapshot.originalAssessment.risk === "no_significant_risk", legacySnapshot.originalAssessment.risk);
  // 无短期产物会话时截图无法留存，原本就会标 partial；这里只确认不会误标 failed
  const normalStates = await coverageOf(pageOf({ title: "Example", body: "正文内容", shape: "normal" }));
  check("正常页 gate2-fetch 不会是 failed", normalStates["gate2-fetch"] !== "failed", normalStates);
}

console.log(pass === 0 && fail === 0 ? "没有执行任何断言" : `${pass} 项通过，${fail} 项失败`);
console.log(fail === 0 ? "ALL-PASS" : "FAIL");
process.exit(fail === 0 ? 0 : 1);
