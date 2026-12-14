/**
 * 闸门②：沙箱代访（Playwright 无头浏览器，机器替人「点」）
 *
 * 职责：在 S0 访问边界（lib/guard/access.ts）之内，用一次性无头浏览器打开目标页，
 * 采集「技术事实」级证据（观察事实，不带模型判断）供闸门③ AI 取证与汇总层引用：
 *   - 完整跳转链（反代钓鱼 / 恶意跳转的核心指纹）
 *   - 整页截图（视觉模型输入）
 *   - 标题 + 可见正文（语义模型输入）
 *   - 表单 action / method / 是否含密码框（凭据索取行为）
 *   - 第三方域脚本清单（反代钓鱼指纹）
 *
 * 安全纪律：
 *   - 导航前先过 S0，被拒则直接返回 blocked，不启动浏览器
 *   - 浏览器内所有子资源同样过 S0（route 拦截 + DNS 重绑定缓解，解析结果缓存 60s）
 *   - 默认保留 Chromium OS 级沙箱（审计 F03）；仅 VERIPAGE_BROWSER_NO_SANDBOX=1
 *     显式逃生阀可关，风险边界见 buildChromiumLaunchPlan
 *   - 每次调用独立 browser context，无 cookie / 存储残留，用完即关
 *   - 失败只降级不抛异常：返回 { blocked: false, error, partialEvidence }
 */

import { chromium } from "playwright";
import type { BrowserContext, Page, Request, Response, Route } from "playwright";
import { MAX_SCREENSHOT_PIXELS } from "../artifacts/constants.ts";
import { assertPublicHttpUrl, assertPublicHost } from "../guard/access.ts";
import { getRegistrableDomain } from "./url-static.ts";

// ---------------------------------------------------------------------------
// 类型定义（证据结构，全部为「观察事实」级）
// ---------------------------------------------------------------------------

export type PageEvidenceType = "screenshot" | "text" | "forms" | "externalScripts";

interface EvidenceBase {
  /** 证据唯一 id，结论层通过它引用 */
  id: string;
  /** 采集时间（ISO 8601） */
  capturedAt: string;
  type: PageEvidenceType;
  /** 证据来源（采集方式），供回放与审计 */
  source: string;
}

export interface ScreenshotEvidence extends EvidenceBase {
  type: "screenshot";
  mimeType: "image/png";
  encoding: "base64";
  /** 整页截图 base64 字符串 */
  data: string;
  width: number;
  height: number;
  fullPage: true;
}

export interface TextEvidence extends EvidenceBase {
  type: "text";
  title: string;
  /** 可见正文（innerText，已截断） */
  text: string;
  truncated: boolean;
}

/** 单个表单的硬事实：提交到哪、用什么方法、是否索要密码 */
export interface FormFacts {
  action: string;
  method: string;
  hasPasswordInput: boolean;
  inputCount: number;
}

export interface FormsEvidence extends EvidenceBase {
  type: "forms";
  forms: FormFacts[];
}

export interface ExternalScriptFacts {
  src: string;
  domain: string;
}

export interface ExternalScriptsEvidence extends EvidenceBase {
  type: "externalScripts";
  /** 第三方域脚本域名（去重） */
  domains: string[];
  scripts: ExternalScriptFacts[];
}

export type PageEvidence =
  | ScreenshotEvidence
  | TextEvidence
  | FormsEvidence
  | ExternalScriptsEvidence;

/** 被 S0 拦截的子资源事实（证明边界确实在工作） */
export interface BlockedRequestFact {
  url: string;
  host: string;
  reason: string;
}

/**
 * 主文档形态：只描述「拿到了什么样的页面」，不带风险判断。
 * blank / challenge / error 表示主文档没有可用于核验身份的内容。
 */
export type DocumentShape = "normal" | "blank" | "challenge" | "error";

export interface FetchPageResult {
  /** true = 被 S0 访问边界拒绝，未启动浏览器 */
  blocked: boolean;
  /** blocked 时的拒绝原因 */
  reason?: string;
  /** 非 blocked 的失败原因（超时 / 导航失败 / 超出预算） */
  error?: string;
  startUrl: string;
  finalUrl?: string;
  /** 完整跳转链：起始 URL → … → 最终 URL */
  redirectChain: string[];
  /** 最终 HTML（截断到 MAX_HTML_CHARS） */
  html?: string;
  htmlTruncated?: boolean;
  /** 最终主文档的 HTTP 状态码；导航失败或未取得响应时缺省 */
  mainDocumentStatus?: number;
  /** 主文档形态（仅 DOM 采集成功时有值） */
  documentShape?: DocumentShape;
  /** 形态判断命中的依据 */
  documentShapeReason?: string;
  /** 成功时返回全部证据 */
  evidence: PageEvidence[];
  /** 失败时返回已采集到的部分证据 */
  partialEvidence?: PageEvidence[];
  /** 采集过程中被跳过的步骤及原因（取证不完整要诚实可见） */
  warnings: string[];
  blockedRequests: BlockedRequestFact[];
  elapsedMs: number;
}

export interface FetchPageOptions {
  /** Cancels navigation and closes the isolated browser context. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// 预算常量
// ---------------------------------------------------------------------------

const VIEWPORT = { width: 1280, height: 800 } as const;
const MAX_REDIRECTS = 10;
const TOTAL_TIMEOUT_MS = 20_000;
const MAX_HTML_CHARS = 50_000;
const MAX_TEXT_CHARS = 3_000;

// ---------------------------------------------------------------------------
// Chromium 启动参数（审计 F03：默认保留浏览器沙箱）
// ---------------------------------------------------------------------------

/** 取证浏览器沙箱逃生阀的环境变量名（默认不设＝保留沙箱） */
export const BROWSER_NO_SANDBOX_ENV = "VERIPAGE_BROWSER_NO_SANDBOX";

/** chromium.launch 参数（抽成纯数据，便于不起真浏览器的函数级单测） */
export interface ChromiumLaunchPlan {
  headless: true;
  /**
   * Playwright 的 chromiumSandbox 默认是 false——即使我们不传 --no-sandbox，
   * 不显式置 true 时 Playwright 仍会替我们把沙箱关掉。这里必须显式声明。
   */
  chromiumSandbox: boolean;
  args: string[];
  /** The browser does not receive application/model/session credentials from its parent. */
  env: Record<string, string>;
}

/**
 * 构造取证浏览器的 launch 参数（审计 F03）。
 *
 * 默认（未设 VERIPAGE_BROWSER_NO_SANDBOX 或值不是严格的 "1"）：
 * chromiumSandbox=true 且 args 不含 --no-sandbox——Chromium 以 OS 级沙箱
 * 运行，目标页的渲染进程与宿主进程之间保持内核隔离。
 *
 * 逃生阀（VERIPAGE_BROWSER_NO_SANDBOX=1）：仅限个别内核未开 unprivileged
 * user namespace（或等效机制）、Chromium 沙箱确实无法初始化的环境（例如
 * 部分加固内核容器或管理员 Windows 会话）。风险边界：开启后目标页一旦
 * 利用浏览器/内核漏洞即可越出渲染进程，取证浏览器将只靠「独立 context +
 * S0 子资源拦截」这类应用层边界兜底——设置它之前必须确认运行环境已有
 * 虚拟机/独立容器等更强的外层隔离，且永远不该为了「跑得起来」默认开启。
 * Docker 镜像以非 root 用户运行，user namespace 沙箱可用，不需要也不应
 * 设置该变量。
 */
export function buildChromiumLaunchPlan(
  noSandboxEnv: string | undefined,
  parentEnv: Readonly<Record<string, string | undefined>> = process.env,
): ChromiumLaunchPlan {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parentEnv)) {
    if (value !== undefined && !name.startsWith("VERIPAGE_") && name !== "BWS_ACCESS_TOKEN") env[name] = value;
  }
  const plan: Pick<ChromiumLaunchPlan, "headless" | "chromiumSandbox" | "args"> = noSandboxEnv === "1"
    ? { headless: true, chromiumSandbox: false, args: ["--no-sandbox"] }
    : { headless: true, chromiumSandbox: true, args: [] };
  return { ...plan, env };
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safeUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

function readPngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.byteLength < 24 || bytes.toString("ascii", 12, 16) !== "IHDR") return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((value, index) => bytes[index] === value)) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** 忽略末尾斜杠后比较，避免 "https://x.com" 与 "https://x.com/" 被判为两次跳转 */
function sameUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** 形态关键词只在短页面内生效，长页面即使提到「验证」也按 normal 处理 */
const SHAPE_SHORT_CHARS = 800;

const CHALLENGE_PATTERN =
  /验证码|安全验证|人机验证|行为验证|滑动验证|完成[^。\n]{0,8}验证|拖动[^。\n]{0,10}(滑|拼图)|captcha|are you (a )?(human|robot)|verify (that )?you are|human verification|security check|bot detection/i;

/** 错误提示页的文字特征（不含裸状态码） */
const ERROR_WORDS =
  /not found|页面(不存在|未找到|已被移除)|找不到(该|此)?(页|网页|页面)|internal server error|服务器(遇到|内部)错误|服务(暂|器)不可用|service unavailable|bad gateway|gateway timeout|forbidden|access denied|http ERROR/i;
/** 裸状态码：必须同时出现错误语境，或整页只有这个数字。「库存 500 件」不算错误页 */
const ERROR_STATUS = /\b(403|404|410|500|502|503|504)\b/;
const ERROR_CONTEXT = /error|not found|错误|异常|失败|超时|unavailable|forbidden|denied|timeout|exception|无法访问|无法完成请求/i;
/**
 * 整页只有一个状态码：除状态码外不能有任何文字或数字（只允许空白与标点）。
 * 不能用 \W 判断——中文字符也属于 \W，「库存 500 件」会被当成整页只有 500。
 */
function isOnlyStatus(text: string): boolean {
  return ERROR_STATUS.test(text) && !/[\p{L}\p{N}]/u.test(text.replace(/\d+/g, ""));
}

const LOADING_PATTERN = /loading|加载中|正在加载|请稍候/i;

/** 正常登录页常见的验证码用法（短信/邮件验证码登录），出现时不算验证拦截页 */
const CHALLENGE_EXCEPTION = /获取验证码|发送验证码|收不到验证码|短信验证码|邮箱验证码|验证码登录|免费获取/;

const visibleLength = (text: string): number => text.replace(/\s+/g, "").length;

/**
 * 主文档形态判断（纯函数，便于不起浏览器的函数级单测）。
 * 判定顺序：空白/加载壳 → 验证页 → 错误提示页 → 正常。
 * 只依据标题、可见正文与表单事实，不依据模型输出。
 * 验证拦截页通常没有或只有一个输入框；带密码框或多项资料表单的页面是在收集信息，
 * 即使文案写着「完成验证」也按实际内容页处理。
 */
export function classifyDocumentShape(
  title: string,
  bodyText: string,
  facts: { hasPasswordInput: boolean; maxFormInputs: number } = { hasPasswordInput: false, maxFormInputs: 0 },
): { shape: DocumentShape; reason: string } {
  const body = visibleLength(bodyText);
  const head = visibleLength(title);
  if (body === 0 && head === 0) {
    return { shape: "blank", reason: "主文档标题与可见正文均为空" };
  }
  if (body === 0 || (body < 10 && LOADING_PATTERN.test(title))) {
    return { shape: "blank", reason: `主文档没有可辨认的页面主体（可见正文 ${body} 字，标题「${title.trim()}」）` };
  }
  const sample = `${title}\n${bodyText}`;
  const short = sample.length <= SHAPE_SHORT_CHARS;
  if (
    short &&
    CHALLENGE_PATTERN.test(sample) &&
    !facts.hasPasswordInput &&
    facts.maxFormInputs < 2 &&
    !CHALLENGE_EXCEPTION.test(sample)
  ) {
    return { shape: "challenge", reason: "主文档只显示验证或人机校验提示" };
  }
  const errorPage =
    ERROR_WORDS.test(sample) ||
    (ERROR_STATUS.test(sample) && (ERROR_CONTEXT.test(sample) || isOnlyStatus(sample)));
  if (short && errorPage) {
    return { shape: "error", reason: "主文档只显示错误提示" };
  }
  return { shape: "normal", reason: "" };
}

/**
 * 把主文档 HTTP 状态并入形态判断（纯函数，便于不起浏览器的函数级单测）。
 * 页面文字已经判定为空白或验证页时以文字为准；正常页或没拿到 DOM 时，4xx/5xx 按 error 处理。
 */
export function applyMainDocumentStatus(
  shape: { shape: DocumentShape; reason: string } | undefined,
  status: number | undefined,
): { shape: DocumentShape; reason: string } | undefined {
  const isErrorStatus = typeof status === "number" && status >= 400;
  if (!isErrorStatus || (shape && shape.shape !== "normal")) return shape;
  return { shape: "error", reason: `主文档返回 HTTP ${status}` };
}

/** 给 Promise 加剩余预算超时；超时视为该步失败，由上层降级处理 */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return Promise.reject(new Error("已超出总超时预算"));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`操作超过剩余预算 ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 顺着 redirectedFrom 反推完整 HTTP 跳转链（服务端 30x） */
function requestChain(req: Request): string[] {
  const urls: string[] = [];
  let cur: Request | null = req;
  while (cur) {
    urls.unshift(cur.url());
    cur = cur.redirectedFrom();
  }
  return urls;
}

function dedupeAdjacent(urls: string[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    if (out.length === 0 || !sameUrl(out[out.length - 1], u)) out.push(u);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 沙箱代访单个 URL。
 * 任何失败都以结构化结果返回，不向调用方抛异常。
 */
export async function fetchPage(rawUrl: string, options: FetchPageOptions = {}): Promise<FetchPageResult> {
  options.signal?.throwIfAborted();
  const startedAt = Date.now();
  const elapsed = (): number => Date.now() - startedAt;

  const start = safeUrl(rawUrl.trim());
  if (!start) {
    return {
      blocked: false,
      error: `URL 无法解析：${rawUrl}`,
      startUrl: rawUrl,
      redirectChain: [],
      evidence: [],
      warnings: ["url-parse-failed"],
      blockedRequests: [],
      elapsedMs: elapsed(),
    };
  }
  const startUrl = start.toString();

  // ---- S0 访问边界：拒绝则不启动浏览器 -----------------------------------
  const guard = await assertPublicHttpUrl(startUrl);
  options.signal?.throwIfAborted();
  if (!guard.allowed) {
    return {
      blocked: true,
      reason: guard.reason ?? "S0 访问边界拒绝",
      startUrl,
      redirectChain: [],
      evidence: [],
      warnings: [],
      blockedRequests: [],
      elapsedMs: elapsed(),
    };
  }

  // ---- 预算：总超时 20s，最多 10 次跳转 ----------------------------------
  const deadline = startedAt + TOTAL_TIMEOUT_MS;
  const remaining = (): number => deadline - Date.now();

  const evidence: PageEvidence[] = [];
  const warnings: string[] = [];
  const blockedRequests: BlockedRequestFact[] = [];
  let docHops = 0; // 主文档跳转计数（含首次导航）
  let budgetExceeded = false;
  let seq = 0;
  let html: string | undefined;
  let htmlTruncated: boolean | undefined;
  let shape: { shape: DocumentShape; reason: string } | undefined;
  const mainDocumentStatus = (): number | undefined => {
    const status = response?.status();
    return typeof status === "number" && status > 0 ? status : undefined;
  };
  const nextId = (type: PageEvidenceType): string => `ev-${type}-${++seq}`;

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let response: Response | null = null;
  const closeOnAbort = () => {
    void context?.close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", closeOnAbort, { once: true });

  try {
    // 审计 F03：默认保留 Chromium OS 级沙箱（本地开发 / 容器 / 非 root 均适用）；
    // 仅 VERIPAGE_BROWSER_NO_SANDBOX=1 显式逃生阀可关（风险边界见函数注释）
    browser = await chromium.launch(buildChromiumLaunchPlan(process.env[BROWSER_NO_SANDBOX_ENV]));
    options.signal?.throwIfAborted();
    // 每次调用独立 context：无 cookie / 存储 / 缓存残留，探测之间互不影响
    context = await browser.newContext({
      viewport: VIEWPORT,
      // 证书异常不作为硬失败：否则自签 / 过期站点直接拿不到任何证据，
      // 证书状态属于「技术事实」，由上层规则层判定，本层只负责把页面取回来
      ignoreHTTPSErrors: true,
    });
    if (options.signal?.aborted) {
      await context.close().catch(() => undefined);
      options.signal.throwIfAborted();
    }

    // ---- DNS 重绑定缓解：所有请求（含主文档与子资源）都过 S0 ---------------
    await context.route("**/*", async (route: Route) => {
      if (options.signal?.aborted) {
        await route.abort().catch(() => undefined);
        return;
      }
      const req = route.request();
      const target = safeUrl(req.url());
      if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) {
        blockedRequests.push({
          url: req.url(),
          host: target?.hostname ?? "",
          reason: "非 http/https 子资源，直接拦截",
        });
        await route.abort();
        return;
      }

      // 主文档跳转预算：超过 MAX_REDIRECTS 立即中断，防跳转炸弹拖垮流水线
      if (req.resourceType() === "document" && req.isNavigationRequest() && req.frame() === page?.mainFrame()) {
        docHops += 1;
        if (docHops > MAX_REDIRECTS + 1) {
          budgetExceeded = true;
          await route.abort();
          return;
        }
      }

      const hostCheck = await assertPublicHost(target.hostname);
      if (!hostCheck.ok) {
        blockedRequests.push({
          url: req.url(),
          host: target.hostname,
          reason: hostCheck.reason ?? "S0 访问边界拒绝",
        });
        await route.abort();
        return;
      }
      await route.continue();
    });

    page = await context.newPage();

    // 客户端跳转（meta refresh / JS location）也记入跳转链
    const navigatedUrls: string[] = [];
    page.on("framenavigated", (frame) => {
      if (frame === page?.mainFrame()) navigatedUrls.push(frame.url());
    });

    // ---- 导航 -------------------------------------------------------------
    let navError: string | null = null;
    try {
      response = await page.goto(startUrl, {
        waitUntil: "domcontentloaded",
        timeout: Math.max(1000, remaining()),
      });
    } catch (err) {
      options.signal?.throwIfAborted();
      navError = budgetExceeded
        ? `跳转次数超过预算（最多 ${MAX_REDIRECTS} 次）`
        : `导航失败：${errMsg(err)}`;
    }

    // ---- 采集证据：DOM 类先行，截图最后 ------------------------------------
    // 顺序即优先级——一旦超时，已拿到的廉价证据仍可作为 partialEvidence 返回
    const finalUrl = page.url();

    if (navError) {
      // A blank/chrome-error document after a failed navigation is not the target
      // page. In particular, its empty DOM must never become an "no forms" fact.
      warnings.push(`目标文档导航失败，未采集页面 DOM/HTML/截图：${navError}`);
    } else if (remaining() <= 0) {
      warnings.push(`总超时 ${TOTAL_TIMEOUT_MS}ms 已用尽，跳过剩余采集步骤`);
    } else {
      // 1) 标题 + 可见正文
      try {
        const dom = await withDeadline(
          page.evaluate(() => {
            const forms = Array.from(document.forms).map((f) => ({
              action: f.action || "",
              method: (f.method || "get").toLowerCase(),
              hasPasswordInput: f.querySelector('input[type="password"]') !== null,
              inputCount: f.querySelectorAll("input, textarea, select").length,
            }));
            const scripts = Array.from(document.querySelectorAll("script[src]"))
              .map((s) => (s as HTMLScriptElement).src)
              .filter((src) => src.length > 0);
            return {
              title: document.title ?? "",
              bodyText: (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n"),
              forms,
              scripts,
            };
          }),
          remaining(),
        );
        const capturedAt = new Date().toISOString();
        const t = truncate(dom.bodyText, MAX_TEXT_CHARS);
        evidence.push({
          id: nextId("text"),
          capturedAt,
          type: "text",
          source: "playwright:document.title + document.body.innerText",
          title: dom.title,
          text: t.text,
          truncated: t.truncated,
        });
        evidence.push({
          id: nextId("forms"),
          capturedAt,
          type: "forms",
          source: "playwright:document.forms",
          forms: dom.forms,
        });

        // 第三方域脚本：与最终页面可注册主域不同的脚本域名（去重）
        const pageDomain = (() => {
          const u = safeUrl(finalUrl);
          return u ? getRegistrableDomain(u.hostname) : "";
        })();
        const seen = new Set<string>();
        const thirdParty: ExternalScriptFacts[] = [];
        for (const src of dom.scripts) {
          const u = safeUrl(src);
          if (!u) continue;
          const domain = getRegistrableDomain(u.hostname);
          if (domain === pageDomain) continue;
          if (seen.has(domain)) continue;
          seen.add(domain);
          thirdParty.push({ src, domain });
        }
        evidence.push({
          id: nextId("externalScripts"),
          capturedAt,
          type: "externalScripts",
          source: "playwright:script[src] 与最终页主域比对",
          domains: thirdParty.map((s) => s.domain),
          scripts: thirdParty,
        });
        shape = classifyDocumentShape(dom.title, dom.bodyText, {
          hasPasswordInput: dom.forms.some((f) => f.hasPasswordInput),
          maxFormInputs: Math.max(0, ...dom.forms.map((f) => f.inputCount)),
        });
      } catch (err) {
        options.signal?.throwIfAborted();
        warnings.push(`DOM 证据采集失败：${errMsg(err)}`);
      }

      // 2) HTML（截断 50000 字符）
      try {
        const raw = await withDeadline(page.content(), remaining());
        const t = truncate(raw, MAX_HTML_CHARS);
        html = t.text;
        htmlTruncated = t.truncated;
      } catch (err) {
        options.signal?.throwIfAborted();
        warnings.push(`HTML 采集失败：${errMsg(err)}`);
      }

      // 3) 整页截图
      try {
        const pageSize = await withDeadline(
          page.evaluate(() => ({
            width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
            height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
          })),
          remaining(),
        );
        if (pageSize.width * pageSize.height > MAX_SCREENSHOT_PIXELS) {
          warnings.push(`整页截图超过像素预算（${pageSize.width}×${pageSize.height}），为控制产物大小已跳过`);
        } else {
          const shot = await withDeadline(
            page.screenshot({ fullPage: true, type: "png" }),
            remaining(),
          );
          const dimensions = readPngDimensions(shot);
          if (!dimensions || dimensions.width * dimensions.height > MAX_SCREENSHOT_PIXELS) {
            warnings.push("整页截图尺寸无效或超过像素预算，已跳过保存");
          } else {
            evidence.push({
              id: nextId("screenshot"),
              capturedAt: new Date().toISOString(),
              type: "screenshot",
              source: "playwright:page.screenshot(fullPage)",
              mimeType: "image/png",
              encoding: "base64",
              data: shot.toString("base64"),
              width: dimensions.width,
              height: dimensions.height,
              fullPage: true,
            });
          }
        }
      } catch (err) {
        options.signal?.throwIfAborted();
        warnings.push(`截图采集失败：${errMsg(err)}`);
      }
    }

    // ---- 跳转链：服务端 30x（redirectedFrom 反推）+ 客户端跳转 -------------
  // 非 2xx 主文档同属错误提示页；未取得 DOM 形态时只能依据状态码
  shape = applyMainDocumentStatus(shape, mainDocumentStatus()) ?? undefined;
    let chain: string[] = response ? requestChain(response.request()) : [];
    for (const u of navigatedUrls) {
      if (chain.length === 0 || !sameUrl(chain[chain.length - 1], u)) chain.push(u);
    }
    chain = dedupeAdjacent(chain);
    if (chain.length === 0) chain = [startUrl];
    else if (!sameUrl(chain[0], startUrl)) chain.unshift(startUrl);

    // ---- 汇总 -------------------------------------------------------------
    if (navError) {
      return {
        blocked: false,
        error: navError,
        startUrl,
        finalUrl,
        redirectChain: chain,
        evidence: [],
        partialEvidence: evidence,
        warnings,
        blockedRequests,
        elapsedMs: elapsed(),
      };
    }

    return {
      blocked: false,
      startUrl,
      finalUrl,
      mainDocumentStatus: mainDocumentStatus(),
      documentShape: shape?.shape,
      documentShapeReason: shape?.shape && shape.shape !== "normal" ? shape.reason : undefined,
      redirectChain: chain,
      html,
      htmlTruncated,
      evidence,
      warnings,
      blockedRequests,
      elapsedMs: elapsed(),
    };
  } catch (err) {
    options.signal?.throwIfAborted();
    // 浏览器启动 / context 创建等阶段的意外失败：同样降级为结构化结果
    return {
      blocked: false,
      error: `沙箱代访失败：${errMsg(err)}`,
      startUrl,
      redirectChain: [startUrl],
      evidence: [],
      partialEvidence: evidence,
      warnings,
      blockedRequests,
      elapsedMs: elapsed(),
    };
  } finally {
    options.signal?.removeEventListener("abort", closeOnAbort);
    // 隔离性保证：无论成败都关掉本次 context 与浏览器
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}
