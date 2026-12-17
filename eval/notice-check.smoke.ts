/**
 * 通知身份核对 · 规则层离线冒烟
 * 运行：node eval/notice-check.smoke.ts（零网络、不调用真实模型）
 *
 * 覆盖 lib/prompts/notice.ts 与 lib/agent/notice-check.ts：
 *   - 读图输出的解析与归一化（引文必须包含 name / url，kind 归一，条数上限）；
 *   - 读图任务的失败路径：输出解析不了重试一次、超时、取消、请求出错；
 *   - 六种状态的判定，以及它们对结论的影响（只会更保守）；
 *   - 措辞纪律：未收录不等于未授权，不出现「冒用」「无风险」这类判断；
 *   - 追加后快照仍然通过校验；不通过或出错时撤回全部改动，原报告不受影响；
 *   - 入参快照在成功路径上不被修改；
 *   - 审核 2026-12-16 复核：正文只印域名也能比对；截断的答复不凭缺失项判不符；页面没有打开时入口归属不等于落地一致。
 */
import { applyNoticeCheck, NOTICE_READING_TIMEOUT_MS, startNoticeReading, type NoticeReadingOutcome } from "../lib/agent/notice-check.ts";
import { PROMPT_VERSION } from "../lib/prompts/analyzer.ts";
import { NOTICE_PROMPT_VERSION, noticeReadingPrompt, NOTICE_RETRY_HINT, NOTICE_TRUNCATION_HINT, parseNoticeReading, type NoticeReading } from "../lib/prompts/notice.ts";
import type { CaseSnapshot, CoverageEntry, EvidenceItem, RiskLevel } from "../lib/evidence/types.ts";
import { validateSnapshot } from "../lib/evidence/validate.ts";
import type { KbLookupResult } from "../lib/tools/kb-lookup.ts";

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

const STAMP = "2026-12-15T00:00:00.000Z";
const IMAGE_ARTIFACT = "11111111-1111-4111-8111-111111111111";

/** 与编排器 buildEvidence 的证据格式一致的最小快照（只放规则层会读的条目） */
function baseSnapshot(options: {
  url: string;
  risk?: RiskLevel;
  sufficiency?: "sufficient" | "partial" | "insufficient";
  passwordForm?: boolean;
  finalUrl?: string;
  pageCaptured?: boolean;
  findings?: CaseSnapshot["originalAssessment"]["findings"];
  extraEvidence?: EvidenceItem[];
  extraCoverage?: CoverageEntry[];
}): CaseSnapshot {
  const host = new URL(options.url).hostname;
  const evidence: EvidenceItem[] = [
    { id: "ev-url", type: "url", capturedAt: STAMP, source: "user-input", locator: options.url, excerpt: options.url },
  ];
  const coverage: CoverageEntry[] = [
    { step: "s0-guard", state: "completed" },
    { step: "gate1-static", state: "completed" },
    { step: "gate2-fetch", state: "completed" },
    { step: "gate3-vision", state: "completed" },
    { step: "gate3-analyzer", state: "completed" },
    { step: "validate", state: "completed" },
  ];
  if (options.finalUrl) {
    evidence.push({ id: "ev-redirect", type: "redirect", capturedAt: STAMP, source: "playwright:redirectChain", locator: options.finalUrl, excerpt: `${options.url} → ${options.finalUrl}` });
  }
  if (options.pageCaptured !== false) {
    evidence.push({ id: "ev-title", type: "text", capturedAt: STAMP, source: "playwright:document.title", locator: "document.title", excerpt: "测试页面" });
    evidence.push({ id: "ev-text", type: "text", capturedAt: STAMP, source: "playwright:document.body.innerText", locator: "document.body", excerpt: "页面正文" });
  } else {
    coverage[2] = { step: "gate2-fetch", state: "partial", reason: "主文档为仅验证页" };
    evidence.push({ id: "ev-document-gap", type: "text", capturedAt: STAMP, source: "playwright:主文档形态判断", locator: "document.body", excerpt: "主文档为仅验证页" });
  }
  if (options.passwordForm !== undefined) {
    evidence.push({
      id: "ev-form-1", type: "form", capturedAt: STAMP, source: "playwright:document.forms", locator: "form[action=(当前页)]",
      excerpt: `action=(空，提交到当前页) method=post 密码框=${options.passwordForm ? "有" : "无"} 输入项=2`,
    });
  }
  evidence.push(...(options.extraEvidence ?? []));
  coverage.push(...(options.extraCoverage ?? []));
  return {
    id: "snapshot-base", createdAt: STAMP,
    inputSummary: { displayUrl: options.url, registrableDomain: host.split(".").slice(-2).join(".") },
    versions: { reportSchema: "1.0", model: "fixture", prompt: PROMPT_VERSION, policy: "1.0", knowledge: "fixture" },
    originalAssessment: {
      risk: options.risk ?? "no_significant_risk",
      evidenceSufficiency: options.sufficiency ?? "sufficient",
      gaps: options.sufficiency && options.sufficiency !== "sufficient" ? ["原有缺口"] : [],
      summary: "页面未发现明显仿冒特征。",
      findings: options.findings ?? (options.pageCaptured === false
        ? [{ id: "f-document-gap", statement: "主文档为仅验证页。", kind: "observed_fact", evidenceIds: ["ev-document-gap"], alternativeExplanations: [] }]
        : [{ id: "f1", statement: "页面标题为「测试页面」。", kind: "observed_fact", evidenceIds: ["ev-title"], alternativeExplanations: [] }]),
      unknowns: options.risk === "unknown" ? ["原有未知事项"] : [],
      recommendedAction: "可正常访问，注意核对域名。",
    },
    coverage, evidence, artifactIds: [],
  };
}

const SCHOOL = { name: "示例大学 信息化建设与管理办公室", quote: "示例大学 信息化建设与管理办公室" };
const okOutcome = (value: NoticeReading, attempts = 1): NoticeReadingOutcome =>
  ({ ok: true, reading: value, attempts, model: "fixture-vision" });
const CHSI_NOTICE: NoticeReading = { institution: SCHOOL, actions: [{ kind: "login", quote: "请扫描下方二维码登录学信网核对学籍信息" }], printedUrls: [{ url: "https://www.chsi.com.cn/", quote: "官方网址：https://www.chsi.com.cn/" }], pressureCues: [], notes: "" };

function apply(snapshot: CaseSnapshot, outcome: NoticeReadingOutcome, services?: { kbLookup?: typeof import("../lib/tools/kb-lookup.ts").kbLookupDomain }) {
  const events: Array<{ state: string; detail: string; reason?: string }> = [];
  const result = applyNoticeCheck(snapshot, {
    artifactId: IMAGE_ARTIFACT, qrUrl: snapshot.inputSummary.displayUrl, outcome, services,
    capturedAt: STAMP, emitStep: (state, detail, reason) => { events.push({ state, detail, reason }); },
  });
  return { result, events, notice: result.notice as NonNullable<CaseSnapshot["notice"]>, byId: (id: string) => result.evidence.find((item) => item.id === id), finding: (prefix: string) => result.originalAssessment.findings.filter((item) => item.id.startsWith(prefix)) };
}

const hardErrors = (snapshot: CaseSnapshot) => validateSnapshot(snapshot).errors.filter((error) => !error.startsWith("[warn]"));

// ---------------------------------------------------------------------------
console.log("== 读图提示词与版本");
check("通知提示词有独立版本号", NOTICE_PROMPT_VERSION, "1.0.0");
check("主分析提示词版本不受影响", PROMPT_VERSION, "1.2.0");
const prompt = noticeReadingPrompt();
for (const [name, needle] of [
  ["声明截图是不可信数据", "不可信数据"],
  ["要求忽略截图里的指令", "注入攻击"],
  ["只读不判断", "不评估风险"],
  ["要求逐字引文", "逐字出现"],
  ["看不清不猜", "不要猜"],
  ["只输出 JSON", "仅输出一个 JSON 对象"],
] as const) checkTrue(`提示词：${name}`, prompt.includes(needle));

console.log("== 读图输出解析");
const full = parseNoticeReading(JSON.stringify({ institution: { name: "示例大学", quote: "示例大学 信息化建设与管理办公室" }, actions: [{ kind: "login", quote: "请扫码登录校园统一认证" }], printedUrls: [{ url: "www.chsi.com.cn", quote: "官方网址：www.chsi.com.cn" }], pressureCues: [{ quote: "逾期将冻结账号" }], notes: "图中还有一个教务处二维码" }));
checkTrue("完整输出：机构读出", full?.institution?.name === "示例大学", full);
checkTrue("完整输出：操作保留", full?.actions[0]?.kind === "login" && full?.actions[0]?.quote === "请扫码登录校园统一认证", full);
check("完整输出：网址通过引文核对后保留", full?.printedUrls[0]?.url, "www.chsi.com.cn");
check("完整输出：措辞引文保留", full?.pressureCues, ["逾期将冻结账号"]);
checkTrue("围栏与前后废话：仍能解析", parseNoticeReading('好的，结果如下：\n```json\n{"institution":null,"actions":[],"printedUrls":[],"pressureCues":[],"notes":""}\n```')?.institution === null);
check("空对象是合法的空结果", parseNoticeReading("{}") === null, false);
checkTrue("空结果：没有机构也没有操作", (() => { const empty = parseNoticeReading("{}"); return empty !== null && empty.institution === null && empty.actions.length === 0; })());
check("不是 JSON：返回 null", parseNoticeReading("这张截图显示一个登录页面。"), null);
{
  // 输出被长度上限截断：保住读全的部分、丢掉被截断的那一项，并标记
  const cut = parseNoticeReading('{"institution":{"name":"示例大学 财务处","quote":"示例大学 财务处"},"actions":[{"kind":"pay","quote":"请扫码缴费"},{"kind":"view","quote":"缴费后可在财务处网');
  checkTrue("截断在引文中间：保住机构与读全的操作，被截断的那一项丢弃并标记", cut?.institution?.name === "示例大学财务处" && cut?.actions.length === 1 && cut?.actions[0]?.kind === "pay" && cut?.truncated === true, cut);
  const cutKey = parseNoticeReading('{"institution":{"name":"示例学校","quote":"示例学校 信息中心"},"actions":[],"printedUrls":[],"pressureCues":[],"notes');
  checkTrue("截断在键名上：悬空的键被去掉", cutKey?.institution?.name === "示例学校" && cutKey?.notes === "" && cutKey?.truncated === true, cutKey);
  const cutValue = parseNoticeReading('{"institution":null,"actions":[],"printedUrls":[],"pressureCues":[],"notes":');
  checkTrue("截断在冒号后：仍得到合法的空结果", cutKey !== null && cutValue?.institution === null && cutValue?.truncated === true, cutValue);
  const cutArray = parseNoticeReading('{"institution":null,"actions":[{"kind":"view","quote":"查看"},');
  checkTrue("截断在数组逗号后：数组正常闭合", cutArray?.actions.length === 1 && cutArray?.truncated === true, cutArray);
  const cutEsc = parseNoticeReading('{"institution":null,"actions":[],"printedUrls":[],"pressureCues":[],"notes":"图中写着 \\"请扫码');
  checkTrue("截断在转义引号上：不因落单反斜杠而失败，被截断的备注丢弃", cutEsc?.notes === "" && cutEsc?.truncated === true, cutEsc);
  check("已闭合但不是 JSON 的内容：不修复", parseNoticeReading('{"institution": xxx}'), null);
  // 复验 2026-12-17 P2：只读到一半的值不能当成读到了——补上引号会把半截网址变成另一个看起来完整的网址。
  // 引文写在网址前面时（模型不一定按提示词的键顺序输出），半截网址是原文的前缀，能通过引文核对
  const cutUrl = parseNoticeReading('{"institution":{"name":"示例大学 信息化建设与管理办公室","quote":"示例大学 信息化建设与管理办公室"},"actions":[],"printedUrls":[{"quote":"详见 https://jw.example.edu.cn/","url":"https://jw.example.edu');
  checkTrue("截断在网址中间（.edu.cn 只读到 .edu）：半截网址丢弃，不当成读到了", cutUrl?.printedUrls.length === 0 && cutUrl?.truncated === true && cutUrl?.institution?.name === "示例大学信息化建设与管理办公室", cutUrl);
  const cutQuote = parseNoticeReading('{"institution":null,"actions":[],"printedUrls":[{"url":"https://jw.example.edu.cn/","quote":"详见 https://jw.exa');
  checkTrue("网址读全、引文被截断：无法核实，整项丢弃", cutQuote?.printedUrls.length === 0 && cutQuote?.truncated === true, cutQuote);
  const cutName = parseNoticeReading('{"institution":{"name":"示例大学 信息化');
  checkTrue("机构名被截断：机构丢弃", cutName?.institution === null && cutName?.truncated === true, cutName);
  const cutInstitutionQuote = parseNoticeReading('{"institution":{"name":"示例大学","quote":"示例大学 教');
  checkTrue("机构名读全、引文被截断：机构丢弃", cutInstitutionQuote?.institution === null && cutInstitutionQuote?.truncated === true, cutInstitutionQuote);
  const cutStringItem = parseNoticeReading('{"institution":null,"actions":[],"printedUrls":[],"pressureCues":["请于 12 月 31 日前');
  checkTrue("数组里的字符串被截断：数组正常闭合", cutStringItem?.pressureCues.length === 0 && cutStringItem?.truncated === true, cutStringItem);
  const cutSecondElement = parseNoticeReading('{"institution":null,"actions":[{"kind":"view","quote":"查看"},{"kind":"log');
  checkTrue("数组里下一项刚开头就被截断：只留读全的那一项", cutSecondElement?.actions.length === 1 && cutSecondElement?.truncated === true, cutSecondElement);
}
check("是数组：返回 null", parseNoticeReading("[1,2]"), null);
checkTrue("name 不在自己的引文里：机构丢弃", parseNoticeReading(JSON.stringify({ institution: { name: "清华大学", quote: "示例大学教务处" } }))?.institution === null);
checkTrue("url 不在自己的引文里：网址丢弃", parseNoticeReading(JSON.stringify({ printedUrls: [{ url: "https://evil.example/", quote: "官方网址：www.chsi.com.cn" }] }))?.printedUrls.length === 0);
check("未知 kind 归为 other", parseNoticeReading(JSON.stringify({ actions: [{ kind: "scan", quote: "扫码" }] }))?.actions[0]?.kind, "other");
checkTrue("没有引文的操作丢弃", parseNoticeReading(JSON.stringify({ actions: [{ kind: "login", quote: "  " }] }))?.actions.length === 0);
check("操作条数上限 8", parseNoticeReading(JSON.stringify({ actions: Array.from({ length: 20 }, (_, index) => ({ kind: "view", quote: `第${index}项` })) }))?.actions.length, 8);
checkTrue("引文清理：外层引号去掉、内层「」降级", (() => { const parsed = parseNoticeReading(JSON.stringify({ actions: [{ kind: "view", quote: "“请查看「通知」全文”" }] })); return parsed?.actions[0]?.quote === "请查看『通知』全文"; })(), parseNoticeReading(JSON.stringify({ actions: [{ kind: "view", quote: "“请查看「通知」全文”" }] })));

console.log("== 读图任务：重试、超时、取消、请求出错");
{
  const answer = (content: string) => ({ content, toolCalls: [], model: "fixture-vision" });
  const valid = JSON.stringify(CHSI_NOTICE);
  const prompts: string[] = [];
  const retryTask = startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async (text) => { prompts.push(text); return answer(prompts.length === 1 ? "我看不太清" : valid); } } });
  const retried = await retryTask.result;
  checkTrue("首次输出解析不了：重试一次后成功", retried.ok && retried.attempts === 2 && retried.reading.institution?.name?.startsWith("示例大学") === true, retried);
  checkTrue("第二次的提示词带格式纠偏说明", prompts.length === 2 && !prompts[0].includes(NOTICE_RETRY_HINT) && prompts[1].includes(NOTICE_RETRY_HINT));
  const twiceBad = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => answer("不是 JSON") } }).result;
  checkTrue("两次都解析不了：未完成，只调用两次", !twiceBad.ok && twiceBad.attempts === 2 && twiceBad.reason.includes("两次都没有给出可解析"), twiceBad);
  checkTrue("记录上游返回的模型标识", twiceBad.model === "fixture-vision", twiceBad);
  const thrown = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => { throw new Error("HTTP 502\nBad Gateway"); } } }).result;
  check("请求出错：原因带错误信息（换行已压平）", thrown.ok ? "" : thrown.reason, "读图请求失败：HTTP 502 Bad Gateway");
  const timeout = await startNoticeReading({ pngBase64: "AAAA" }, { timeoutMs: 30, services: { readNotice: (_text, _png, opts) => new Promise((_resolve, reject) => { opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }); }) } }).result;
  checkTrue("超时：读图超时且只调用一次", !timeout.ok && timeout.reason === "读图超时（30 毫秒内未返回）" && timeout.attempts === 1, timeout);
  check("默认读图时限 60 秒", NOTICE_READING_TIMEOUT_MS, 60_000);
  const cancelled = startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: (_text, _png, opts) => new Promise((_resolve, reject) => { opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }); }) } });
  setTimeout(() => cancelled.cancel(), 5);
  const cancelledOut = await cancelled.result;
  check("检测没能产出报告时取消读图：原因写明", cancelledOut.ok ? "" : cancelledOut.reason, "检测已取消或结束，读图随之中止");
  const outer = new AbortController();
  const outerTask = startNoticeReading({ pngBase64: "AAAA" }, { signal: outer.signal, services: { readNotice: (_text, _png, opts) => new Promise((_resolve, reject) => { opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }); }) } });
  setTimeout(() => outer.abort(new DOMException("client disconnected", "AbortError")), 5);
  const outerOut = await outerTask.result;
  check("请求被取消：读图随之中止", outerOut.ok ? "" : outerOut.reason, "检测已取消或结束，读图随之中止");
}

console.log("== 一致 / 有依据");
{
  const base = baseSnapshot({ url: "https://www.chsi.com.cn/", extraEvidence: [{ id: "ev-knowledge-brand", type: "knowledge", capturedAt: STAMP, source: "knowledge:kb-lookup（版本 fixture）", locator: "chsi.com.cn", excerpt: "命中「学信网」官方域白名单（chsi.com.cn）" }] });
  const before = structuredClone(base);
  const { result, notice, events, byId, finding } = apply(base, okOutcome(CHSI_NOTICE));
  check("学信网官方域名：状态为一致", notice.status, "confirmed");
  check("一致：风险不变", result.originalAssessment.risk, "no_significant_risk");
  check("一致：没有新增缺口", result.originalAssessment.gaps, []);
  checkTrue("一致：引用主流程已有的知识证据，不重复追加", finding("f-notice-identity")[0]?.evidenceIds.includes("ev-knowledge-brand") && byId("ev-notice-kb") === undefined);
  checkTrue("一致：结论提到域名归属一致", finding("f-notice-identity")[0]?.statement.includes("登记归属一致"), finding("f-notice-identity")[0]?.statement);
  check("覆盖记录：完成", result.coverage.at(-1), { step: "notice-check", state: "completed", reason: "通知点名的机构与二维码落地域名的登记归属一致。" });
  checkTrue("发出一条完成事件", events.length === 1 && events[0].state === "completed", events);
  checkTrue("追加后的快照通过校验", hardErrors(result).length === 0, hardErrors(result));
  checkTrue("入参快照没有被修改", JSON.stringify(base) === JSON.stringify(before));
  checkTrue("返回的是副本", result !== base);
  const image = byId("ev-notice-image");
  checkTrue("通知截图作为截图类证据入池", image?.type === "screenshot" && image?.artifactId === IMAGE_ARTIFACT && image?.source === "user-upload", image);
  checkTrue("截图进入 artifactIds", result.artifactIds.includes(IMAGE_ARTIFACT), result.artifactIds);
  check("二维码证据记录送检链接", byId("ev-notice-qr")?.excerpt, "https://www.chsi.com.cn/");
  checkTrue("读到的文字成为文本证据", byId("ev-notice-text")?.excerpt?.includes("机构：示例大学 信息化建设与管理办公室") === true, byId("ev-notice-text")?.excerpt);
  checkTrue("读到内容的结论指向文字与原图", finding("f-notice-claims")[0]?.kind === "observed_fact" && finding("f-notice-claims")[0]?.evidenceIds.join() === "ev-notice-text,ev-notice-image", finding("f-notice-claims")[0]);
  checkTrue("结论带「模型识别」的保留说明", finding("f-notice-claims")[0]?.alternativeExplanations[0]?.includes("模型识别") === true && finding("f-notice-claims")[0]?.statement.startsWith("截图文字（模型识别）"), finding("f-notice-claims")[0]);

  const unknownBase = baseSnapshot({ url: "https://www.chsi.com.cn/", risk: "unknown", sufficiency: "insufficient" });
  const unknown = apply(unknownBase, okOutcome(CHSI_NOTICE));
  check("一致但链接检测无法判断：不自动放宽", unknown.result.originalAssessment.risk, "unknown");
  checkTrue("不自动放宽：充分度与缺口也不动", unknown.result.originalAssessment.evidenceSufficiency === "insufficient" && unknown.result.originalAssessment.gaps.join() === "原有缺口", unknown.result.originalAssessment);

  const suffixKb: KbLookupResult = { domain: "sso.example.edu.cn", knowledgeVersion: "fixture", brand: { hit: true, entry: { id: "brand-edu-cn", name: "教育机构（.edu.cn 后缀）", officialDomains: [], domainSuffixes: ["edu.cn"], category: "教育", source: "规则" }, matchedOn: "edu.cn", note: "命中「教育机构（.edu.cn 后缀）」后缀白名单（edu.cn）" }, thirdParty: { hit: false } };
  const suffix = apply(baseSnapshot({ url: "https://sso.example.edu.cn/login", passwordForm: true }), okOutcome({ institution: SCHOOL, actions: [{ kind: "login", quote: "请扫码登录校园统一认证" }], printedUrls: [], pressureCues: [], notes: "" }), { kbLookup: () => suffixKb });
  check("教育网后缀：有依据", suffix.notice.status, "supported");
  check("有依据：风险不变", suffix.result.originalAssessment.risk, "no_significant_risk");
  checkTrue("有依据：说明后缀只说明域名类别", suffix.finding("f-notice-identity")[0]?.statement.includes("后缀只说明域名类别"), suffix.finding("f-notice-identity")[0]?.statement);
  checkTrue("登录要求 + 页面有密码框：行为相符", suffix.notice.comparisons.some((item) => item.aspect === "action" && item.verdict === "consistent"), suffix.notice.comparisons);
  const ssoKb: KbLookupResult = { domain: "auth.devportal.example", knowledgeVersion: "fixture", brand: { hit: false, note: "未收录于官方域白名单" }, thirdParty: { hit: true, entry: { id: "sso-github", name: "GitHub OAuth", domains: ["github.com"], kind: "sso", source: "文档" }, matchedOn: "github.com" } };
  const thirdParty = apply(baseSnapshot({ url: "https://auth.devportal.example/login" }), okOutcome({ institution: SCHOOL, actions: [{ kind: "login", quote: "请扫码登录" }], printedUrls: [], pressureCues: [], notes: "" }), { kbLookup: () => ssoKb });
  check("已收录的第三方服务：有依据", thirdParty.notice.status, "supported");
  checkTrue("第三方服务：写明授权关系本库没有资料", thirdParty.notice.conclusion.includes("本库没有资料"), thirdParty.notice.conclusion);
  checkTrue("落地主域与主流程查过的不同：追加一条知识证据", thirdParty.byId("ev-notice-kb")?.type === "knowledge" && thirdParty.byId("ev-notice-kb")?.locator === "devportal.example", thirdParty.byId("ev-notice-kb"));
}

console.log("== 待核实");
{
  const base = baseSnapshot({ url: "https://portal.school-demo.cn/login", passwordForm: true });
  const { result, notice, finding } = apply(base, okOutcome({ institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" }, actions: [{ kind: "login", quote: "请扫描下方二维码登录校园信息门户" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("学校门户域名未收录：待核实", notice.status, "unverified");
  check("待核实：暂未发现显著风险 → 无法判断", result.originalAssessment.risk, "unknown");
  check("待核实：充分度降为部分充分", result.originalAssessment.evidenceSufficiency, "partial");
  checkTrue("待核实：加一条待补项", result.originalAssessment.gaps.length === 1 && result.originalAssessment.gaps[0].includes("缺少落地域名（school-demo.cn）与通知所称机构「示例学校 信息中心」之间的授权依据"), result.originalAssessment.gaps);
  checkTrue("待核实：加一条未知事项", result.originalAssessment.unknowns.length === 1 && result.originalAssessment.unknowns[0].includes("未收录不等于未授权"), result.originalAssessment.unknowns);
  checkTrue("待核实：摘要写明待核实并保留原摘要", result.originalAssessment.summary.startsWith("通知身份待核实：") && result.originalAssessment.summary.endsWith("链接检测本身：页面未发现明显仿冒特征。"), result.originalAssessment.summary);
  checkTrue("待核实：建议追加官方渠道核实", result.originalAssessment.recommendedAction === "可正常访问，注意核对域名；通知来源请通过「示例学校 信息中心」的官方渠道核实后再操作。", result.originalAssessment.recommendedAction);
  checkTrue("待核实：风险变化已登记", notice.riskBefore === "no_significant_risk" && notice.riskChanged === true, notice);
  checkTrue("待核实：登录要求与密码框相符，仍记录为一致", notice.comparisons.some((item) => item.aspect === "action" && item.verdict === "consistent"), notice.comparisons);
  checkTrue("待核实：身份结论的替代解释写明可能只是未收录", finding("f-notice-identity")[0]?.alternativeExplanations[0]?.includes("只是本库没有收录") === true, finding("f-notice-identity")[0]);
  checkTrue("待核实的快照通过校验", hardErrors(result).length === 0, hardErrors(result));

  const alreadyUnknown = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login", risk: "unknown", sufficiency: "partial" }), okOutcome({ institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" }, actions: [], printedUrls: [], pressureCues: [], notes: "" }));
  check("链接检测已是无法判断：保持不变", alreadyUnknown.result.originalAssessment.risk, "unknown");
  checkTrue("仍是无法判断：原缺口保留并追加一条", alreadyUnknown.result.originalAssessment.gaps.length === 2 && alreadyUnknown.result.originalAssessment.gaps[0] === "原有缺口", alreadyUnknown.result.originalAssessment.gaps);
  const suspicious = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login", risk: "suspicious", sufficiency: "partial" }), okOutcome({ institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" }, actions: [], printedUrls: [], pressureCues: [], notes: "" }));
  check("链接检测已判可疑：保持可疑", suspicious.result.originalAssessment.risk, "suspicious");

  // 落地域名登记在另一个机构名下：只算待核实，不算不符
  const other = apply(baseSnapshot({ url: "https://www.icbc.com.cn/" }), okOutcome({ institution: { name: "示例大学 教务处", quote: "示例大学 教务处" }, actions: [{ kind: "login", quote: "请扫码登录校园统一认证" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("登记在别的机构名下：待核实而非不符", other.notice.status, "unverified");
  checkTrue("登记在别的机构名下：结论写明不构成不符", other.finding("f-notice-identity")[0]?.statement.includes("这不构成不符"), other.finding("f-notice-identity")[0]?.statement);

  // 简称对不上全称：落到待核实（保守方向），不会误判
  const alias = apply(baseSnapshot({ url: "https://www.icbc.com.cn/" }), okOutcome({ institution: { name: "示例大学 财务处", quote: "示例大学 财务处" }, actions: [{ kind: "pay", quote: "请扫码进入工行网银缴费" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("简称与知识库全称对不上：待核实", alias.notice.status, "unverified");
  const fullName = apply(baseSnapshot({ url: "https://www.icbc.com.cn/" }), okOutcome({ institution: { name: "示例大学 财务处", quote: "示例大学 财务处" }, actions: [{ kind: "pay", quote: "请扫码进入中国工商银行个人网上银行缴费" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("通知点名了全称：一致", fullName.notice.status, "confirmed");
  const moe = apply(baseSnapshot({ url: "https://www.moe.gov.cn/" }), okOutcome({ institution: { name: "教育部办公厅", quote: "教育部办公厅" }, actions: [{ kind: "view", quote: "请扫码访问教育部政府门户网站" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("行政后缀去掉后能对上（教育部办公厅）：一致", moe.notice.status, "confirmed");
}

console.log("== 与通知不符");
{
  const base = baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", passwordForm: true, risk: "suspicious", sufficiency: "partial" });
  const { result, notice, finding } = apply(base, okOutcome(CHSI_NOTICE));
  check("正文网址与二维码去向不符：状态为不符", notice.status, "mismatch");
  check("已判可疑：保持可疑", result.originalAssessment.risk, "suspicious");
  checkTrue("不符：网址比对记为不一致", notice.comparisons.some((item) => item.aspect === "printed_url" && item.verdict === "inconsistent" && item.statement.includes("二维码却指向 https://chsi.com.cn.verify-acc.cn/")), notice.comparisons);
  checkTrue("不符：行为相符仍然如实记录", notice.comparisons.some((item) => item.aspect === "action" && item.verdict === "consistent"), notice.comparisons);
  checkTrue("不符结论引用二维码证据", finding("f-notice-mismatch-1")[0]?.evidenceIds.includes("ev-notice-qr") && finding("f-notice-mismatch-1")[0]?.kind === "inference", finding("f-notice-mismatch-1")[0]);
  checkTrue("不符结论带读图保留说明", finding("f-notice-mismatch-1")[0]?.alternativeExplanations[0]?.includes("对照原图") === true, finding("f-notice-mismatch-1")[0]);

  const clean = apply(baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", passwordForm: true }), okOutcome(CHSI_NOTICE));
  check("原本暂未发现显著风险：升为可疑", clean.result.originalAssessment.risk, "suspicious");
  checkTrue("升为可疑：摘要以不符说明开头并保留原结论", clean.result.originalAssessment.summary.startsWith("通知核对发现二维码指向的页面与通知截图写的内容不一致：通知正文印的网址是 https://www.chsi.com.cn/，二维码却指向 https://chsi.com.cn.verify-acc.cn/。链接检测原结论为「暂未发现显著风险」：页面未发现明显仿冒特征。"), clean.result.originalAssessment.summary);
  check("升为可疑：处置建议改为暂不输入", clean.result.originalAssessment.recommendedAction, "暂不要在该页面输入账号、密码或付款；先通过通知发出机构的官方渠道核实。");
  checkTrue("升为可疑：快照通过校验", hardErrors(clean.result).length === 0, hardErrors(clean.result));
  const fromUnknown = apply(baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", risk: "unknown", sufficiency: "insufficient" }), okOutcome(CHSI_NOTICE));
  check("原本无法判断：升为可疑", fromUnknown.result.originalAssessment.risk, "suspicious");
  check("原本高风险：保持高风险", apply(baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", risk: "high" }), okOutcome(CHSI_NOTICE)).result.originalAssessment.risk, "high");

  // 通知说不用登录，页面却要密码
  const action = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login", passwordForm: true }), okOutcome({ institution: { name: "示例学校 教务处", quote: "示例学校 教务处" }, actions: [{ kind: "fill_form", quote: "请扫描下方二维码填写调查表（无需登录）" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("通知只要求填表而页面要密码：不符", action.notice.status, "mismatch");
  check("行为不符：升为可疑", action.result.originalAssessment.risk, "suspicious");
  check("行为不符的说明", action.notice.comparisons.find((item) => item.aspect === "action")?.statement, "通知只要求「请扫描下方二维码填写调查表（无需登录）」，落地页面却有密码输入框");
  check("行为不符的结论引用密码框所在的表单证据", action.finding("f-notice-mismatch-1")[0]?.evidenceIds.join(), "ev-notice-text,ev-notice-image,ev-form-1");
  const noPassword = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login", passwordForm: false }), okOutcome({ institution: { name: "示例学校 教务处", quote: "示例学校 教务处" }, actions: [{ kind: "fill_form", quote: "请扫描下方二维码填写调查表" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("页面没有密码框：不判不符", noPassword.notice.status, "unverified");
  check("页面没有密码框：不产生行为比对条目", noPassword.notice.comparisons.some((item) => item.aspect === "action"), false);
  const noForms = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login" }), okOutcome({ institution: SCHOOL, actions: [{ kind: "view", quote: "请扫码查看" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("表单没有采集到：无法对照", noForms.notice.comparisons.find((item) => item.aspect === "action")?.verdict, "not_comparable");
  const noActions = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login" }), okOutcome({ institution: SCHOOL, actions: [], printedUrls: [], pressureCues: [], notes: "" }));
  check("通知没有写操作要求：不产生行为比对条目", noActions.notice.comparisons.length, 0);

  // 短链接：正文网址与短链对不上是正常现象
  const short = apply(baseSnapshot({ url: "https://t.cn/abc123Xy", pageCaptured: false }), okOutcome({ institution: SCHOOL, actions: [], printedUrls: [{ url: "https://www.taobao.com/", quote: "详见 https://www.taobao.com/" }], pressureCues: [], notes: "" }));
  check("短链接且落地页没抓到：不判不符", short.notice.comparisons[0]?.verdict, "not_comparable");
  check("短链接情况下不升为可疑（域名未收录，落到无法判断）", short.result.originalAssessment.risk, "unknown");
  const shortLanding = apply(baseSnapshot({ url: "https://t.cn/abc123Xy", finalUrl: "https://www.taobao.com/" }), okOutcome({ institution: SCHOOL, actions: [], printedUrls: [{ url: "https://www.taobao.com/", quote: "详见 https://www.taobao.com/" }], pressureCues: [], notes: "" }));
  check("短链接展开后与正文网址一致：相符", shortLanding.notice.comparisons[0]?.verdict, "consistent");
  check("短链接展开后的落地域名与主流程查过的不同：追加知识证据", shortLanding.byId("ev-notice-kb")?.locator, "taobao.com");
  const redirected = apply(baseSnapshot({ url: "https://go.example/x", finalUrl: "https://www.chsi.com.cn/" }), okOutcome(CHSI_NOTICE));
  checkTrue("跳转后的落地域名与正文网址一致：相符", redirected.notice.comparisons[0]?.verdict === "consistent", redirected.notice.comparisons);
  check("跳转后的落地域名用于身份核对", redirected.notice.status, "confirmed");
}

console.log("== 未能读取 / 未完成 / 撤回");
{
  const unreadable = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login" }), okOutcome({ institution: null, actions: [{ kind: "view", quote: "请扫码查看通知全文" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("读不出机构：未能读取", unreadable.notice.status, "unreadable");
  check("未能读取：风险不变", unreadable.result.originalAssessment.risk, "no_significant_risk");
  check("未能读取：没有身份结论", unreadable.finding("f-notice-identity").length, 0);
  check("未能读取：覆盖记录为部分完成并写明原因", unreadable.result.coverage.at(-1)?.state === "partial" && unreadable.result.coverage.at(-1)?.reason?.includes("未读出通知的发出机构"), true);
  const empty = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login" }), okOutcome({ institution: null, actions: [], printedUrls: [], pressureCues: [], notes: "" }));
  check("模型答复为空：未能读取，不追加文字证据", empty.notice.status === "unreadable" && empty.byId("ev-notice-text") === undefined, true);

  const failedBase = baseSnapshot({ url: "https://portal.school-demo.cn/login" });
  const failedBefore = structuredClone(failedBase.originalAssessment);
  const failed = apply(failedBase, { ok: false, reason: "读图超时（45 秒内未返回）", attempts: 1 });
  check("读图超时：未完成", failed.notice.status, "failed");
  check("未完成：结论与评估完全不动", JSON.stringify(failed.result.originalAssessment), JSON.stringify(failedBefore));
  checkTrue("未完成：通知截图与二维码仍入证据池", Boolean(failed.byId("ev-notice-image")?.artifactId === IMAGE_ARTIFACT && failed.byId("ev-notice-qr")));
  check("未完成：覆盖记录为失败并写明原因", failed.result.coverage.at(-1), { step: "notice-check", state: "failed", reason: "通知身份核对未完成（读图超时（45 秒内未返回）），链接检测的结论不受影响。" });
  checkTrue("未完成：发出失败事件", failed.events[0]?.state === "failed", failed.events);
  checkTrue("未完成的快照通过校验", hardErrors(failed.result).length === 0, hardErrors(failed.result));

  const thrown = apply(baseSnapshot({ url: "https://portal.school-demo.cn/login" }), okOutcome(CHSI_NOTICE), { kbLookup: () => { throw new Error("knowledge directory missing"); } });
  check("规则执行出错：撤回为未完成", thrown.notice.status, "failed");
  checkTrue("规则执行出错：原因写明已撤回", thrown.result.coverage.at(-1)?.reason?.startsWith("通知核对未完成：knowledge directory missing") === true, thrown.result.coverage.at(-1));
  checkTrue("规则执行出错：证据池没有新增条目", !thrown.result.evidence.some((item) => item.id.startsWith("ev-notice")), thrown.result.evidence.map((item) => item.id));
  checkTrue("规则执行出错：评估与结论条目未变", thrown.result.originalAssessment.findings.length === 1 && thrown.result.originalAssessment.risk === "no_significant_risk", thrown.result.originalAssessment);

  // 入参快照本身已不合法（引用了不存在的证据）：追加后校验必然不过 → 全部撤回
  const invalid = baseSnapshot({ url: "https://portal.school-demo.cn/login", risk: "suspicious", findings: [{ id: "f-broken", statement: "引用了不存在的证据", kind: "observed_fact", evidenceIds: ["ev-missing"], alternativeExplanations: [] }] });
  const rolledBack = apply(invalid, okOutcome({ institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" }, actions: [], printedUrls: [], pressureCues: [], notes: "" }));
  check("追加后校验不过：撤回为未完成", rolledBack.notice.status, "failed");
  checkTrue("撤回：说明写明未通过校验并已撤回", rolledBack.result.coverage.at(-1)?.reason?.startsWith("通知核对结果未通过快照校验，已撤回对结论的修改") === true, rolledBack.result.coverage.at(-1));
  checkTrue("撤回：评估与原报告一致", rolledBack.result.originalAssessment.risk === "suspicious" && rolledBack.result.originalAssessment.findings.length === 1 && rolledBack.result.originalAssessment.gaps.length === 0, rolledBack.result.originalAssessment);
  checkTrue("撤回：证据池没有新增条目", !rolledBack.result.evidence.some((item) => item.id.startsWith("ev-notice")), rolledBack.result.evidence.map((item) => item.id));
}

console.log("== 落地页取证不足与措辞纪律");
{
  const gap = apply(baseSnapshot({ url: "https://verify.portal-demo.cn/check", risk: "unknown", sufficiency: "insufficient", pageCaptured: false }), okOutcome({ institution: { name: "示例大学 教务处", quote: "示例大学 教务处" }, actions: [{ kind: "view", quote: "请扫描下方二维码查询期末成绩" }], printedUrls: [], pressureCues: [], notes: "" }));
  check("取证不足：身份仍是待核实", gap.notice.status, "unverified");
  check("取证不足：风险保持无法判断", gap.result.originalAssessment.risk, "unknown");
  check("取证不足：页面行为无法对照", gap.notice.comparisons.find((item) => item.aspect === "action")?.verdict, "not_comparable");
  checkTrue("取证不足：覆盖记录为部分完成并写明", Boolean(gap.result.coverage.at(-1)?.state === "partial" && gap.result.coverage.at(-1)?.reason?.includes("落地页未完整采集，页面行为无法对照")), gap.result.coverage.at(-1));
  const pressure = apply(baseSnapshot({ url: "https://www.chsi.com.cn/" }), okOutcome({ ...CHSI_NOTICE, pressureCues: ["请于 12 月 31 日前完成，逾期将冻结账号", "各位同学"] }));
  check("催促性措辞：只保留字面命中的引文", pressure.notice.pressureCues, ["请于 12 月 31 日前完成，逾期将冻结账号"]);
  check("催促性措辞：不改变结论", pressure.result.originalAssessment.risk, "no_significant_risk");
  checkTrue("催促性措辞：结论写明本身不说明真假", pressure.finding("f-notice-pressure")[0]?.statement.endsWith("这类措辞本身不说明通知真假。"), pressure.finding("f-notice-pressure")[0]?.statement);

  // 措辞纪律：所有由本步骤生成的文字里，不出现把「未收录」写成判断的说法
  const forbidden = /冒用|无风险|是安全的|可以放心|属于未授权|系未授权|未经授权/;
  const scenarios = [
    apply(baseSnapshot({ url: "https://portal.school-demo.cn/login", passwordForm: true }), okOutcome({ institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" }, actions: [{ kind: "login", quote: "请扫码登录校园信息门户" }], printedUrls: [], pressureCues: [], notes: "" })),
    apply(baseSnapshot({ url: "https://www.icbc.com.cn/" }), okOutcome({ institution: { name: "示例大学 教务处", quote: "示例大学 教务处" }, actions: [{ kind: "login", quote: "请扫码登录校园统一认证" }], printedUrls: [], pressureCues: [], notes: "" })),
  ];
  const textsOf = (snapshot: CaseSnapshot) => [
    ...snapshot.evidence.map((item) => `${item.locator ?? ""} ${item.excerpt ?? ""}`),
    ...snapshot.originalAssessment.findings.map((item) => item.statement),
    snapshot.originalAssessment.summary, snapshot.originalAssessment.recommendedAction,
    ...snapshot.originalAssessment.gaps, ...snapshot.originalAssessment.unknowns,
    ...snapshot.coverage.map((item) => item.reason ?? ""),
    snapshot.notice?.conclusion ?? "",
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const offending = textsOf(scenario.result).filter((text) => forbidden.test(text));
    checkTrue(`措辞纪律 ${index + 1}：没有把未收录写成判断`, offending.length === 0, offending);
  }
  checkTrue("措辞纪律：待核实的说法是「未收录不等于未授权」", textsOf(scenarios[0].result).some((text) => text.includes("未收录不等于未授权")));
}

console.log("== 审核 2026-12-16 复核：正文只印域名、不带协议头");
{
  const bare: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "www.chsi.com.cn", quote: "官方网址：www.chsi.com.cn" }] };
  const withScheme: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "https://www.chsi.com.cn/", quote: "官方网址：https://www.chsi.com.cn/" }] };
  const lookalike = baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", passwordForm: true });
  const bareResult = apply(lookalike, okOutcome(bare));
  const schemeResult = apply(lookalike, okOutcome(withScheme));
  check("正文只印域名、二维码指向仿冒域名：判不符", bareResult.notice.status, "mismatch");
  check("有无协议头的比对结果相同", bareResult.notice.comparisons.map((item) => item.verdict), schemeResult.notice.comparisons.map((item) => item.verdict));
  check("正文只印域名：结论升为可疑", bareResult.result.originalAssessment.risk, "suspicious");
  checkTrue("比对说明里保留正文原文", bareResult.notice.comparisons[0]?.statement.includes("www.chsi.com.cn") === true, bareResult.notice.comparisons[0]?.statement);

  const official = baseSnapshot({ url: "https://www.chsi.com.cn/", passwordForm: true });
  check("正文只印域名、与二维码去向一致：判一致", apply(official, okOutcome(bare)).notice.comparisons.find((item) => item.aspect === "printed_url")?.verdict, "consistent");
  const withPath: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "chsi.com.cn/xuesi/", quote: "详见 chsi.com.cn/xuesi/" }] };
  check("正文网址带路径：按主域比对，判一致", apply(official, okOutcome(withPath)).notice.comparisons.find((item) => item.aspect === "printed_url")?.verdict, "consistent");
  const prose: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "见附件", quote: "详见附件" }] };
  check("无法解析的正文仍如实标为无法对照", apply(official, okOutcome(prose)).notice.comparisons.find((item) => item.aspect === "printed_url")?.verdict, "not_comparable");
}

console.log("== 审核 2026-12-16 复核：截断的读图答复");
{
  const official = baseSnapshot({ url: "https://www.chsi.com.cn/", passwordForm: true });
  // 第一项操作里就点名了学信网：截断后身份仍能确认，这样才能单独看「行为对照」这一条
  const reading: NoticeReading = { institution: SCHOOL, actions: [{ kind: "view", quote: "学信网已开放学籍查询" }, { kind: "login", quote: "请扫描下方二维码登录学信网" }], printedUrls: [], pressureCues: [], notes: "" };
  const whole = apply(official, okOutcome(reading));
  const cut = apply(official, okOutcome({ ...reading, actions: [reading.actions[0]], truncated: true }));
  check("完整答复：判一致", whole.notice.status, "confirmed");
  check("完整答复：通知要求登录、页面有密码框，行为相符", whole.notice.comparisons.map((item) => item.verdict), ["consistent"]);
  check("截断的答复（登录项没读到）：不判不符", cut.notice.status, "confirmed");
  check("截断的答复：行为对照标为无法对照", cut.notice.comparisons.map((item) => item.verdict), ["not_comparable"]);
  check("截断的答复：风险不变", cut.result.originalAssessment.risk, "no_significant_risk");
  check("截断的答复：核对步骤标为部分完成", cut.result.coverage.at(-1)?.state, "partial");
  checkTrue("截断的答复：步骤原因写明被截断", (cut.result.coverage.at(-1)?.reason ?? "").includes("读图答复被截断"), cut.result.coverage.at(-1)?.reason);
  checkTrue("截断的答复：记录里带说明", cut.notice.reading.note?.includes("截断") === true, cut.notice.reading);
  check("截断但已读到登录项：行为相符仍成立", apply(official, okOutcome({ ...reading, actions: [reading.actions[1]], truncated: true })).notice.comparisons.map((item) => item.verdict), ["consistent"]);
  check("截断且没读到任何操作、页面有密码框：无法对照", apply(official, okOutcome({ ...reading, actions: [], truncated: true })).notice.comparisons.map((item) => item.verdict), ["not_comparable"]);
  check("完整答复里没有操作要求：不做行为对照", apply(official, okOutcome({ ...reading, actions: [] })).notice.comparisons.length, 0);
  // 读到的内容照常比对：截断答复里读到了正文印的网址，仍能判不符
  const cutPrinted = apply(baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", passwordForm: true }), okOutcome({ ...CHSI_NOTICE, actions: [], truncated: true }));
  check("截断的答复里读到的正文网址照常比对", cutPrinted.notice.status, "mismatch");
  checkTrue("截断的答复：追加后的快照通过校验", hardErrors(cut.result).length === 0, hardErrors(cut.result));

  // 读图任务：第一次被截断就再要一次完整的
  const answer = (content: string) => ({ content, toolCalls: [], model: "fixture-vision" });
  const full = JSON.stringify(reading);
  // 在第二项（登录）之前截断：只读到第一项
  const cutJson = full.slice(0, full.indexOf(',{"kind":"login"'));
  checkTrue("夹具自检：截断的答复只读到第一项并带截断标记", parseNoticeReading(cutJson)?.truncated === true && parseNoticeReading(cutJson)?.actions.length === 1, parseNoticeReading(cutJson));
  const prompts: string[] = [];
  const retry = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async (text) => { prompts.push(text); return answer(prompts.length === 1 ? cutJson : full); } } }).result;
  check("第一次被截断：再要一次", prompts.length, 2);
  checkTrue("重试拿到完整答复：不再标记截断，登录项读到了", retry.ok && retry.reading.truncated !== true && retry.reading.actions.length === 2, retry);
  checkTrue("重试提示说的是「被截断」，不是「不是 JSON」", prompts[1]?.includes(NOTICE_TRUNCATION_HINT) === true && !prompts[1]?.includes(NOTICE_RETRY_HINT), prompts[1]?.slice(-160));
  const bothCut = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => answer(cutJson) } }).result;
  checkTrue("两次都被截断：保留截断标记，交给规则层按「不完整」处理", bothCut.ok && bothCut.reading.truncated === true && bothCut.reading.actions.length === 1 && bothCut.attempts === 2, bothCut);
  let step = 0;
  const cutThenGarbage = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => answer(step++ === 0 ? cutJson : "看不清") } }).result;
  checkTrue("第一次被截断、重试无法解析：退回截断的结果，不判失败；调用次数照实记两次", cutThenGarbage.ok && cutThenGarbage.reading.truncated === true && cutThenGarbage.attempts === 2, cutThenGarbage);

  // 复验 2026-12-17 P2：半截的网址不能当成读到了；重试出错也不丢掉已读到的部分
  // 正文印的官方网址是 https://www.chsi.com.cn/，引文写在前面、网址写在后面；网址在 .com 之后、.cn 之前被截断
  const printedFirst = JSON.stringify({ ...CHSI_NOTICE, printedUrls: [{ quote: CHSI_NOTICE.printedUrls[0].quote, url: CHSI_NOTICE.printedUrls[0].url }] });
  const cutPrintedJson = printedFirst.slice(0, printedFirst.lastIndexOf("https://www.chsi.com.cn/") + "https://www.chsi.com".length);
  checkTrue("夹具自检：截断处后面本来还有 .cn/", cutPrintedJson.endsWith("https://www.chsi.com") && !cutPrintedJson.endsWith(".cn"), cutPrintedJson.slice(-60));
  const plain = baseSnapshot({ url: "https://www.chsi.com.cn/" });
  const uncutNotice = apply(plain, okOutcome(CHSI_NOTICE));
  const kept = apply(plain, okOutcome(parseNoticeReading(cutPrintedJson) as NoticeReading));
  const printedVerdict = (result: ReturnType<typeof apply>) => result.notice.comparisons.find((item) => item.aspect === "printed_url")?.verdict ?? "(没有网址比对)";
  checkTrue("完整答复：网址一致、身份一致", uncutNotice.notice.status === "confirmed" && printedVerdict(uncutNotice) === "consistent", `${uncutNotice.notice.status} / ${printedVerdict(uncutNotice)}`);
  checkTrue("半截的网址已丢弃：不做网址比对，身份照常核对为一致，不升为可疑", kept.notice.status === "confirmed" && printedVerdict(kept) === "(没有网址比对)" && kept.result.originalAssessment.risk === "no_significant_risk", `${kept.notice.status} / ${printedVerdict(kept)} / ${kept.result.originalAssessment.risk}`);
  let attempt = 0;
  const cutThenError = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => { attempt += 1; if (attempt === 1) return answer(cutPrintedJson); throw new Error("HTTP 502"); } } }).result;
  checkTrue("第一次被截断、重试请求出错：保留已读到的部分，不判失败", cutThenError.ok && cutThenError.reading.truncated === true && cutThenError.reading.institution?.name?.startsWith("示例大学") === true && cutThenError.reading.printedUrls.length === 0 && cutThenError.attempts === 2, cutThenError);
  const applied = apply(plain, cutThenError);
  checkTrue("重试出错后保留的部分照常核对：身份一致、没有不符、核对步骤部分完成", applied.notice.status === "confirmed" && applied.result.originalAssessment.risk === "no_significant_risk" && applied.result.coverage.at(-1)?.state === "partial", applied.result.coverage.at(-1));
  let hanging = 0;
  const cutThenTimeout = await startNoticeReading({ pngBase64: "AAAA" }, { timeoutMs: 60, services: { readNotice: (_text, _png, opts) => { hanging += 1; if (hanging === 1) return Promise.resolve(answer(cutPrintedJson)); return new Promise((_resolve, reject) => { opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }); }); } } }).result;
  checkTrue("第一次被截断、重试超时：同样保留已读到的部分", cutThenTimeout.ok && cutThenTimeout.reading.truncated === true && cutThenTimeout.attempts === 2, cutThenTimeout);
  const cutFirstThenCancel = startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: (_text, _png, opts) => { hanging += 1; if (hanging % 2 === 1) return Promise.resolve(answer(cutJson)); return new Promise((_resolve, reject) => { opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }); }); } } });
  setTimeout(() => cutFirstThenCancel.cancel(), 5);
  const cancelledAfterCut = await cutFirstThenCancel.result;
  checkTrue("检测被取消：即使读过截断的答复也算中止", !cancelledAfterCut.ok && cancelledAfterCut.reason === "检测已取消或结束，读图随之中止", cancelledAfterCut);
}

console.log("== 审核 2026-12-16 复核：页面没有打开时，入口归属不等于落地一致");
{
  // 官方入口导航超时：没有跳转记录，也没有采集到主文档，链接检测给「无法判断」
  const notOpened = baseSnapshot({ url: "https://www.chsi.com.cn/", risk: "unknown", sufficiency: "partial", pageCaptured: false });
  const { notice, result, finding } = apply(notOpened, okOutcome(CHSI_NOTICE));
  check("没观测到落地地址：身份保留为待核实", notice.status, "unverified");
  checkTrue("结论句写明页面没有打开", notice.conclusion.includes("通知身份待核实") && notice.conclusion.includes("页面没有打开"), notice.conclusion);
  checkTrue("身份结论说的是入口域名的归属，并说明落地未能核对", finding("f-notice-identity")[0]?.statement.startsWith("二维码入口域名 chsi.com.cn 是通知点名的") === true && finding("f-notice-identity")[0]?.statement.includes("落地身份未能核对"), finding("f-notice-identity")[0]?.statement);
  check("结论不变", result.originalAssessment.risk, "unknown");
  checkTrue("待补项如实说没有观测到落地地址", result.originalAssessment.gaps.some((gap) => gap.includes("没有观测到二维码的落地地址")), result.originalAssessment.gaps);
  check("核对步骤部分完成", result.coverage.at(-1)?.state, "partial");
  checkTrue("追加后的快照通过校验", hardErrors(result).length === 0, hardErrors(result));

  const opened = baseSnapshot({ url: "https://www.chsi.com.cn/", finalUrl: "https://www.chsi.com.cn/" });
  check("观测到落地地址且是官方域名：判一致", apply(opened, okOutcome(CHSI_NOTICE)).notice.status, "confirmed");
  const away = apply(baseSnapshot({ url: "https://www.chsi.com.cn/", finalUrl: "https://portal.school-demo.cn/login" }), okOutcome(CHSI_NOTICE));
  check("入口是官方域名、落地是别的域名：按落地域名判为待核实", away.notice.status, "unverified");
  checkTrue("身份结论说的是落地域名", away.finding("f-notice-identity")[0]?.statement.includes("落地域名 school-demo.cn"), away.finding("f-notice-identity")[0]?.statement);
}

console.log("== 复验 2026-12-17 P2：页面没有打开时，正文网址与入口不同不算不符");
{
  // 入口是学校统一认证的域名，通知正文印的是教务系统的域名：跳转之后才到正文印的地址
  const reading: NoticeReading = { institution: SCHOOL, actions: [], printedUrls: [{ url: "https://jw.example.edu.cn/", quote: "详见 https://jw.example.edu.cn/" }], pressureCues: [], notes: "" };
  const unfolded = apply(baseSnapshot({ url: "https://sso.school-demo.cn/", finalUrl: "https://jw.example.edu.cn/" }), okOutcome(reading));
  check("能展开的跳转：落地就是正文印的网址，相符", unfolded.notice.comparisons.map((item) => item.verdict), ["consistent"]);
  // 导航超时：没有跳转记录，也没采集到主文档，链接检测给「无法判断」
  const timedOut = apply(baseSnapshot({ url: "https://sso.school-demo.cn/", risk: "unknown", sufficiency: "partial", pageCaptured: false }), okOutcome(reading));
  check("导航超时：正文网址与入口不同，记为无法对照", timedOut.notice.comparisons.map((item) => item.verdict), ["not_comparable"]);
  checkTrue("导航超时：说明写明没有观测到落地地址", timedOut.notice.comparisons[0]?.statement.includes("没有观测到二维码的落地地址") === true, timedOut.notice.comparisons[0]?.statement);
  check("导航超时：状态是待核实，不是不符", timedOut.notice.status, "unverified");
  check("导航超时：结论仍是无法判断，不升为可疑", timedOut.result.originalAssessment.risk, "unknown");
  // 页面打开了、落地也观测到了，确实不是正文印的网址：这才是确证的不符
  const confirmed = apply(baseSnapshot({ url: "https://sso.school-demo.cn/", finalUrl: "https://sso.school-demo.cn/" }), okOutcome(reading));
  check("落地已观测且与正文网址不同：确证不符", confirmed.notice.comparisons.map((item) => item.verdict), ["inconsistent"]);
  check("确证不符：升为可疑", confirmed.result.originalAssessment.risk, "suspicious");
}

console.log("== 复验 2026-12-17 P3：裸的中文域名也能比对");
{
  const lookalike = baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", passwordForm: true });
  // 只看网址这一项：夹具带密码框、通知要求登录，另有一条「行为相符」
  const verdicts = (reading: NoticeReading) => apply(lookalike, okOutcome(reading)).notice.comparisons.filter((item) => item.aspect === "printed_url").map((item) => item.verdict);
  const idn = verdicts({ ...CHSI_NOTICE, printedUrls: [{ url: "示例大学.中国", quote: "官方网址：示例大学.中国" }] });
  check("裸的中文域名：能解析并比对", idn, ["inconsistent"]);
  check("中文域名有无协议头的判定相同", idn, verdicts({ ...CHSI_NOTICE, printedUrls: [{ url: "https://示例大学.中国/", quote: "官方网址：https://示例大学.中国/" }] }));
  check("中文标签配 ASCII 后缀：同样能比对", verdicts({ ...CHSI_NOTICE, printedUrls: [{ url: "学信网.com", quote: "官方网址：学信网.com" }] }), ["inconsistent"]);
  checkTrue("比对说明里保留正文原文", apply(lookalike, okOutcome({ ...CHSI_NOTICE, printedUrls: [{ url: "示例大学.中国", quote: "官方网址：示例大学.中国" }] })).notice.comparisons[0]?.statement.includes("示例大学.中国") === true);
  // 不像域名的不当成域名：后缀不在公共后缀列表里、只有一个标签
  check("后缀不在公共后缀列表里：无法对照", verdicts({ ...CHSI_NOTICE, printedUrls: [{ url: "教务处.通知", quote: "详见 教务处.通知" }] }), ["not_comparable"]);
  check("只有一个标签的主机名（带协议头）：无法对照", verdicts({ ...CHSI_NOTICE, printedUrls: [{ url: "https://校内通知", quote: "详见 https://校内通知" }] }), ["not_comparable"]);
  check("IP 地址的网址仍能比对", verdicts({ ...CHSI_NOTICE, printedUrls: [{ url: "https://1.2.3.4/", quote: "详见 https://1.2.3.4/" }] }), ["inconsistent"]);
}

console.log("== 复审 2026-12-17 P2：带端口的裸域名也能比对");
{
  // 只看网址这一项：夹具带密码框、通知要求登录，另有一条「行为相符」
  const lookalikeOf = () => baseSnapshot({ url: "https://chsi.com.cn.verify-acc.cn/", passwordForm: true });
  const portalOf = () => baseSnapshot({ url: "https://portal.school-b.edu.cn:8443/notice", passwordForm: true });
  const printed = (reading: NoticeReading) => apply(lookalikeOf(), okOutcome(reading)).notice.comparisons.filter((item) => item.aspect === "printed_url").map((item) => item.verdict);
  const portalPrinted = (reading: NoticeReading) => apply(portalOf(), okOutcome(reading)).notice.comparisons.filter((item) => item.aspect === "printed_url").map((item) => item.verdict);
  // 正文印的是学校门户的域名加端口，二维码却指向仿冒域名：应当判不符。
  // 不带协议头时，「portal.school-b.edu.cn:」会被标准解析器当成协议，直接解析得到的主机名是空串
  const withPort: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "portal.school-b.edu.cn:8443/notice", quote: "详见 portal.school-b.edu.cn:8443/notice" }] };
  const withScheme: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "https://portal.school-b.edu.cn:8443/notice", quote: "详见 https://portal.school-b.edu.cn:8443/notice" }] };
  check("带端口的裸域名：能比对，判不符", printed(withPort), ["inconsistent"]);
  check("带端口时有无协议头的判定相同", printed(withPort), printed(withScheme));
  check("带端口、不带路径：同样能比对", printed({ ...CHSI_NOTICE, printedUrls: [{ url: "portal.school-b.edu.cn:8443", quote: "详见 portal.school-b.edu.cn:8443" }] }), ["inconsistent"]);
  check("入口就是正文印的地址：带端口的裸域名判一致", portalPrinted(withPort), ["consistent"]);
  check("一致时有无协议头的判定相同", portalPrinted(withPort), portalPrinted(withScheme));
  // 二维码入口在默认端口上：比对按可注册主域，端口不参与
  check("端口不同不构成不符", apply(baseSnapshot({ url: "https://portal.school-b.edu.cn/notice", passwordForm: true }), okOutcome(withPort)).notice.comparisons.filter((item) => item.aspect === "printed_url").map((item) => item.verdict), ["consistent"]);
  const idnPort: NoticeReading = { ...CHSI_NOTICE, printedUrls: [{ url: "示例大学.中国:8443/", quote: "详见 示例大学.中国:8443/" }] };
  check("中文域名带端口：能比对", printed(idnPort), ["inconsistent"]);
  check("中文域名带端口时有无协议头的判定相同", printed(idnPort), printed({ ...CHSI_NOTICE, printedUrls: [{ url: "https://示例大学.中国:8443/", quote: "详见 https://示例大学.中国:8443/" }] }));
  // 协议头位置上放的不是网页协议：补协议头也不会把它变成可对照的网址
  check("不是网址的写法仍无法对照", printed({ ...CHSI_NOTICE, printedUrls: [{ url: "javascript:alert(1)", quote: "详见 javascript:alert(1)" }] }), ["not_comparable"]);
  check("端口不是数字：有无协议头都无法对照", printed({ ...CHSI_NOTICE, printedUrls: [{ url: "portal.school-b.edu.cn:abc/", quote: "详见 portal.school-b.edu.cn:abc/" }] }), printed({ ...CHSI_NOTICE, printedUrls: [{ url: "https://portal.school-b.edu.cn:abc/", quote: "详见 https://portal.school-b.edu.cn:abc/" }] }));
}

console.log("== 复审 2026-12-17 P3：截断恢复遇到冒号前的空白");
{
  const answer = (content: string) => ({ content, toolCalls: [], model: "fixture-vision" });
  const head = (notesSep: string) => `{"institution":{"name":"示例大学","quote":"示例大学 信息化建设与管理办公室"},"actions":[{"kind":"login","quote":"请扫码登录校园统一认证"}],${notesSep}`;
  // 备注写了一半被截断；键与冒号之间、冒号之后夹着 JSON 允许的空白。各种写法的结果必须相同
  for (const [label, sep] of [
    ["没有空白", '"notes": "'],
    ["冒号前有空格", '"notes" : "'],
    ["冒号前换行", '"notes"\n: "'],
    ["冒号后换行", '"notes" :\n"'],
    ["冒号两侧是制表符", '"notes"\t:\t"'],
    ["冒号前两个空格、后两个空格", '"notes"  :  "'],
  ] as const) {
    const reading = parseNoticeReading(`${head(sep)}图中还有一`);
    checkTrue(`备注截断（${label}）：机构与操作保留、备注丢弃、标记截断`, reading?.institution?.name === "示例大学" && reading.actions.length === 1 && reading.notes === "" && reading.truncated === true, reading);
  }
  // 半截的网址同样丢弃，不能当成读到了
  const urlCut = parseNoticeReading('{"institution":{"name":"示例大学","quote":"示例大学"},"printedUrls":[{"quote":"官方网址：https://www.chsi.com.cn/","url" : "https://www.chsi.com');
  checkTrue("网址截断（冒号前有空格）：半截网址丢弃", urlCut?.printedUrls.length === 0 && urlCut.truncated === true && urlCut.institution?.name === "示例大学", urlCut);
  // 值还没开始写就被截断（冒号之后只有空白）
  const valueNotStarted = parseNoticeReading('{"institution":{"name":"示例大学","quote":"示例大学"},"actions":[], "notes" : ');
  checkTrue("备注还没开始写就截断：前面读到的保留，不标记截断以外的内容", valueNotStarted?.institution?.name === "示例大学" && valueNotStarted.actions.length === 0, valueNotStarted);

  // 读图任务：第一次这样被截断、重试请求出错 → 保留已经读到的部分
  const cutNotes = `${JSON.stringify({ ...CHSI_NOTICE, notes: undefined }).slice(0, -1)},"notes" : "图中还有一个教务处二维码`;
  checkTrue("夹具自检：答复在备注半截处断开", cutNotes.endsWith('二维码') && !cutNotes.endsWith('"'), cutNotes.slice(-40));
  let attempt = 0;
  const outcome = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => { attempt += 1; if (attempt === 1) return answer(cutNotes); throw new Error("HTTP 502"); } } }).result;
  checkTrue("第一次被截断（冒号前有空格）、重试请求出错：保留已读到的部分，不判失败", outcome.ok && outcome.reading.truncated === true && outcome.reading.institution?.name?.startsWith("示例大学") === true && outcome.reading.actions.length === 1 && outcome.reading.notes === "" && outcome.attempts === 2, outcome);
  const applied = apply(baseSnapshot({ url: "https://www.chsi.com.cn/", passwordForm: true }), outcome);
  checkTrue("保留下来的部分照常核对：身份一致、行为相符、风险不变", applied.notice.status === "confirmed" && applied.result.originalAssessment.risk === "no_significant_risk", `${applied.notice.status} / ${applied.result.originalAssessment.risk}`);
  check("核对步骤只标为部分完成", applied.result.coverage.at(-1)?.state, "partial");
  checkTrue("追加后的快照通过校验", hardErrors(applied.result).length === 0, hardErrors(applied.result));
  // 重试拿到完整答复：用完整的
  const complete = JSON.stringify({ ...CHSI_NOTICE, notes: "图中还有一个教务处二维码" });
  let turn = 0;
  const retried = await startNoticeReading({ pngBase64: "AAAA" }, { services: { readNotice: async () => answer(turn++ === 0 ? cutNotes : complete) } }).result;
  checkTrue("重试拿到完整答复：用完整的，不再标记截断", retried.ok && retried.reading.truncated !== true && retried.reading.notes === "图中还有一个教务处二维码" && retried.attempts === 2, retried);
}

console.log(`${pass} 项通过，${fail} 项失败`);
console.log(fail === 0 ? "ALL-PASS" : "FAIL");
process.exit(fail === 0 ? 0 : 1);
