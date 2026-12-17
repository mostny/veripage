/**
 * 通知身份核对：链接检测返回快照之后追加的一步（docs/innovation-blueprint.md）
 *
 * 位置与隔离：
 *   - 在 runScan（lib/agent/orchestrator.ts）返回之后执行，链接检测的代码与主分析提示词不参与这一步；
 *   - 页面事实只从快照里已有的证据条目读（表单、跳转、知识库），不依赖编排器内部状态；
 *   - 追加之后重新跑 validateSnapshot，不通过就撤回全部改动，只留一条「未完成」的覆盖记录——
 *     这一步永远不会把一份有效的报告弄坏。
 *
 * 分工：模型只读图（lib/prompts/notice.ts），是否一致由下面的规则判定。
 * 三条纪律：
 *   - 只会更保守，不会更宽松：「一致」「有依据」不降低风险等级；
 *   - 未收录不等于未授权：待核实的措辞沿用知识库现有纪律，不出现「未授权」「冒用」；
 *   - 通知的发出机构与落地域名的归属可以不同（学校通知学生去学信网查学籍），
 *     所以「落地域名登记在别的机构名下」只算待核实，不算不符。
 */
import { parse as parsePublicSuffix } from "psl";

import type { CaseSnapshot, EvidenceItem, Finding, RiskLevel, StepState } from "../evidence/types.ts";
import { validateSnapshot } from "../evidence/validate.ts";
import { visionChat, type ChatOptions, type ChatResult } from "../models.ts";
import {
  NOTICE_IMAGE_EVIDENCE_ID,
  NOTICE_IMAGE_SOURCE,
  NOTICE_QR_EVIDENCE_ID,
  NOTICE_STEP,
  type NoticeActionKind,
  type NoticeCheck,
  type NoticeComparison,
  type NoticeStatus,
} from "../notice/types.ts";

// 步骤 id 与「用户导入」标记定义在 lib/notice/types.ts（界面也用）；这里转出口，方便服务端调用方
export { NOTICE_IMAGE_SOURCE, NOTICE_STEP };
import {
  NOTICE_MAX_TOKENS,
  NOTICE_PROMPT_VERSION,
  NOTICE_RETRY_HINT,
  NOTICE_TRUNCATION_HINT,
  noticeReadingPrompt,
  parseNoticeReading,
  type NoticeReading,
} from "../prompts/notice.ts";
import { kbLookupDomain, type KbLookupResult } from "../tools/kb-lookup.ts";
import { minimizeUrlForDisplay } from "../tools/url-display.ts";
import { getRegistrableDomain } from "../tools/url-static.ts";

/** 读图调用的时限：与链接检测并行，通常在检测结束前就已返回 */
export const NOTICE_READING_TIMEOUT_MS = 60_000;
/** 输出解析不了时最多再要一次 */
const MAX_READING_ATTEMPTS = 2;
const EXCERPT_LIMIT = 1200;
const REASON_LIMIT = 160;
/** IPv4 点分写法的主机名：不是域名，不查公共后缀列表 */
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

const RISK_LABEL: Record<RiskLevel, string> = {
  high: "高风险",
  suspicious: "可疑",
  no_significant_risk: "暂未发现显著风险",
  unknown: "无法判断",
};

const ACTION_LABEL: Record<NoticeActionKind, string> = {
  login: "登录",
  register: "注册",
  pay: "付款",
  fill_form: "填写表单",
  download: "下载",
  view: "查看",
  join_group: "加群",
  other: "操作",
};

/** 会索要凭据的操作：通知提到它们时，页面出现密码框是相符的 */
const CREDENTIAL_ACTIONS = new Set<NoticeActionKind>(["login", "register", "pay"]);

/**
 * 催促、警告性措辞：只对模型给出的引文做字面核对——模型不能凭空造出这里没有的词。
 * 命中只作为一条观察事实呈现，本身不说明通知真假，也不改变结论。
 */
const PRESSURE_CUE =
  /逾期|过期|冻结|封禁|停用|注销|失效|立即|马上|尽快|限时|截止|紧急|不予|无法恢复|取消资格|影响毕业|影响学位|清退|扣留|遣返|涉案|限期/;

/** 常见短链接域名：正文印的网址与短链接对不上是正常现象，不据此判不符 */
const SHORT_LINK_HOSTS = new Set(["t.cn", "url.cn", "w.url.cn", "dwz.cn", "dwz.date", "sourl.cn", "b23.tv", "mr.baidu.com"]);

// 本步骤追加的证据 id
const EV_NOTICE_IMAGE = NOTICE_IMAGE_EVIDENCE_ID;
const EV_NOTICE_QR = NOTICE_QR_EVIDENCE_ID;
const EV_NOTICE_TEXT = "ev-notice-text";
const EV_NOTICE_KB = "ev-notice-kb";

// 主流程已有的证据 id（lib/agent/orchestrator.ts 的 buildEvidence 固定生成）。这里只读取，不改动。
const EV_URL = "ev-url";
const EV_REDIRECT = "ev-redirect";
const EV_TITLE = "ev-title";
const EV_TEXT = "ev-text";
const EV_DOCUMENT_GAP = "ev-document-gap";
const EV_KNOWLEDGE_BRAND = "ev-knowledge-brand";

const MODEL_READING_SOURCE = "vision:模型读取通知截图（可能读错，请对照原图）";
const READ_CAVEAT = "通知文字由模型识别，可能与原图有出入，请对照原图核对";

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

function quoteList(quotes: string[]): string {
  return quotes.map((quote) => `「${quote}」`).join("");
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 通知正文印的网址 → 主机名。正文常只印域名而不带协议头（「www.chsi.com.cn」），
 * 直接解析会失败而被当成「无法对照」，本该判不符的就漏掉了：这里补上协议头再解析。
 * 直接解析只认非空主机名：「portal.school-b.edu.cn:8443/notice」不带协议头时，冒号前面会被当成协议，
 * 解析不报错但主机名是空串——空串同样要走补协议头那一步（复审 2026-12-17 P2）。
 * 主机名里可以有非 ASCII 字符（国际化域名，「学信网.中国」），有无协议头的判定必须一致。
 * 只认后缀在公共后缀列表里的域名（com、cn、中国……）：一句话里的「教务处.通知」不会被当成域名。
 * 只用于比对，展示和引文仍用模型读出的原文。
 */
function printedHostOf(value: string): string | null {
  const bare = value.trim().replace(/^\/+/, "").replace(/[。，；、）」』】\s]+$/, "");
  const parsed = hostOf(value);
  const host = parsed || (/^[^\s/:?#@]+(\.[^\s/:?#@]+)+(:\d+)?([/?#].*)?$/.test(bare) ? hostOf(`https://${bare}`) : null);
  return host && (IPV4_LITERAL.test(host) || parsePublicSuffix(host)?.listed === true) ? host : null;
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  let sequence = 2;
  while (taken.has(id)) id = `${base}-${sequence++}`;
  taken.add(id);
  return id;
}

// ---------------------------------------------------------------------------
// 读图（与链接检测并行发起）
// ---------------------------------------------------------------------------

export interface NoticeServices {
  /** 读图：提示词 + PNG base64 → 模型答复（默认 visionChat，走视觉模型） */
  readNotice: (prompt: string, pngBase64: string, opts: ChatOptions) => Promise<ChatResult>;
  /** 知识库结构化查询缝（默认 lib/tools/kb-lookup.ts 真函数）：离线冒烟注入桩 */
  kbLookup: typeof kbLookupDomain;
}

const defaultNoticeServices: NoticeServices = {
  readNotice: (prompt, pngBase64, opts) => visionChat(prompt, pngBase64, opts),
  kbLookup: kbLookupDomain,
};

export type NoticeReadingOutcome =
  | { ok: true; reading: NoticeReading; attempts: number; model?: string }
  | { ok: false; reason: string; attempts: number; model?: string };

export interface NoticeReadingTask {
  /** 永不 reject：失败以 ok:false 的结果返回 */
  result: Promise<NoticeReadingOutcome>;
  /** 链接检测没能产出报告时调用：中止读图，不让模型请求悬着 */
  cancel(reason?: string): void;
}

function timeoutLabel(timeoutMs: number): string {
  return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} 秒` : `${timeoutMs} 毫秒`;
}

/**
 * 发起读图并立即返回。调用方在 runScan 结束后 await result，
 * 读图与链接检测因此是并行的：检测结束时结果通常已经就绪。
 *
 * 时限用普通计时器而不是 AbortSignal.timeout：后者的计时器不会让进程保持存活，
 * 在没有其它句柄的脚本里（评测运行器、冒烟测试）进程会直接退出。计时器在结果落定后清掉。
 */
export function startNoticeReading(
  input: { pngBase64: string },
  options: { signal?: AbortSignal; timeoutMs?: number; services?: Partial<NoticeServices> } = {},
): NoticeReadingTask {
  const services: NoticeServices = { ...defaultNoticeServices, ...options.services };
  const timeoutMs = options.timeoutMs ?? NOTICE_READING_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const cancel = (): void => {
    if (!controller.signal.aborted) controller.abort(new DOMException("通知核对已中止", "AbortError"));
  };
  const onOuterAbort = (): void => cancel();
  options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (options.signal?.aborted) onOuterAbort();
  const timer = setTimeout(() => {
    timedOut = true;
    cancel();
  }, timeoutMs);

  const result = (async (): Promise<NoticeReadingOutcome> => {
    let attempts = 0;
    let model: string | undefined;
    // 被截断的答复先留着：重试拿到完整的就用完整的；重试没拿到，它也好过什么都没有
    let truncatedReading: NoticeReading | null = null;
    let retryHint: string | undefined;
    try {
      for (let attempt = 1; attempt <= MAX_READING_ATTEMPTS; attempt += 1) {
        attempts = attempt;
        const prompt = attempt === 1 ? noticeReadingPrompt() : `${noticeReadingPrompt()}\n${retryHint ?? NOTICE_RETRY_HINT}`;
        let answer: ChatResult;
        try {
          answer = await services.readNotice(prompt, input.pngBase64, {
            temperature: 0,
            maxTokens: NOTICE_MAX_TOKENS,
            signal: controller.signal,
          });
        } catch (error) {
          const reason = timedOut
            ? `读图超时（${timeoutLabel(timeoutMs)}内未返回）`
            : controller.signal.aborted
              ? "检测已取消或结束，读图随之中止"
              : `读图请求失败：${clip(errMsg(error).replace(/[\r\n\t]+/g, " "), REASON_LIMIT)}`;
          // 上一次读到过被截断的答复，这次重试出错或超时：保留已经读到的部分（带截断标记，规则层只按读全的字段裁决），
          // 不因为重试失败就把读到的内容整个丢掉。检测本身被取消时不必，这一步的结果不会再被使用
          if (truncatedReading && !(controller.signal.aborted && !timedOut)) return { ok: true, reading: truncatedReading, attempts, model };
          return { ok: false, reason, attempts, model };
        }
        model = answer.model ?? model;
        const reading = parseNoticeReading(answer.content);
        if (reading && !reading.truncated) return { ok: true, reading, attempts, model };
        if (reading) {
          truncatedReading = reading;
          retryHint = NOTICE_TRUNCATION_HINT;
        } else retryHint = NOTICE_RETRY_HINT;
      }
      // 两次都没拿到完整的答复：有过被截断的就退回它（带截断标记），否则算失败。attempts 是实际发出的调用数
      if (truncatedReading) return { ok: true, reading: truncatedReading, attempts, model };
      return { ok: false, reason: "模型两次都没有给出可解析的读取结果", attempts, model };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onOuterAbort);
    }
  })();
  // 调用方可能在链接检测失败后不再 await；先挂一个空处理器，避免未处理的拒绝
  result.catch(() => undefined);
  return { result, cancel };
}

// ---------------------------------------------------------------------------
// 从快照读页面事实
// ---------------------------------------------------------------------------

interface PageFacts {
  /** 用户送检的链接（二维码解码所得；展示形态已最小化） */
  inputUrl: string | null;
  /** 跳转链终点的链接；没有跳转记录时为 null */
  finalUrl: string | null;
  redirectEvidenceId: string | null;
  /** 入口：二维码指向的链接所在的主机与可注册主域，总是已知 */
  entryHost: string;
  entryRegistrableDomain: string;
  /**
   * 落地：实际到达的地址。有跳转记录时取终点；没有跳转但主文档采集成功时就是入口本身。
   * 页面没有打开（导航超时、失败）时为 null——那时只知道入口，不能当作观测到了落地
   */
  landingHost: string | null;
  landingRegistrableDomain: string | null;
  landingObserved: boolean;
  /** 表单列表是否采集到（「页面未发现表单」也算采集到） */
  formsCaptured: boolean;
  /** 含密码输入框的表单证据 id */
  passwordFormIds: string[];
  /** 页面主体是否采集到：有标题或正文，且没有被判为主文档缺失 */
  pageCaptured: boolean;
}

function readPageFacts(snapshot: CaseSnapshot): PageFacts {
  const byId = (id: string) => snapshot.evidence.find((item) => item.id === id);
  const inputUrl = byId(EV_URL)?.locator ?? byId(EV_URL)?.excerpt ?? null;
  const redirect = byId(EV_REDIRECT);
  const finalUrl = redirect?.locator ?? null;
  const entryHost = hostOf(inputUrl) ?? snapshot.inputSummary.registrableDomain.toLowerCase();
  const pageCaptured = Boolean(byId(EV_TITLE) ?? byId(EV_TEXT)) && !byId(EV_DOCUMENT_GAP);
  // 落地地址：有跳转记录取终点；没有跳转记录但主文档采集到了，到达的就是入口本身。
  // 两者都没有（导航超时、失败）时为 null——那时只知道入口，不能拿入口冒充观测到的落地地址
  const landingHost = hostOf(finalUrl) ?? (pageCaptured ? entryHost : null);
  const formItems = snapshot.evidence.filter((item) => item.type === "form");
  return {
    inputUrl,
    finalUrl,
    redirectEvidenceId: redirect?.id ?? null,
    entryHost,
    entryRegistrableDomain: getRegistrableDomain(entryHost),
    landingHost,
    landingRegistrableDomain: landingHost ? getRegistrableDomain(landingHost) : null,
    landingObserved: landingHost !== null,
    formsCaptured: formItems.length > 0,
    passwordFormIds: formItems.filter((item) => item.excerpt?.includes("密码框=有")).map((item) => item.id),
    pageCaptured,
  };
}

// ---------------------------------------------------------------------------
// 规则对照
// ---------------------------------------------------------------------------

interface IdentityDecision {
  status: "confirmed" | "supported" | "unverified" | "unreadable";
  /** 待核实或有依据时的具体原因（进结论句与待补项） */
  reason: string;
  /** 进报告的身份结论；unreadable 时为空 */
  statement: string;
  alternatives: string[];
}

/** 机构名归一：去掉空白与常见分隔符 */
function normaliseName(value: string): string {
  return value.replace(/[\s（）()·•.。，、,]/g, "");
}

/**
 * 入口域名的归属说明：只在没有观测到落地地址时使用，说的是「二维码从哪里进去」，不是「落在了谁那里」
 */
function entryAttribution(name: string, noticeText: string, facts: PageFacts, kb: KbLookupResult | null): string {
  const entryDomain = facts.entryRegistrableDomain;
  if (!kb) return `二维码入口域名 ${entryDomain} 的归属没有查到；`;
  if (kb.brand.hit && kb.brand.entry) {
    if ((kb.brand.entry.domainSuffixes ?? []).includes(kb.brand.matchedOn ?? "")) {
      return `二维码入口域名 ${entryDomain} ${kb.brand.note}，后缀只说明域名类别；`;
    }
    if (noticeNamesEntry(kb.brand.entry.name, name, noticeText)) {
      return `二维码入口域名 ${entryDomain} 是通知点名的「${kb.brand.entry.name}」的官方域名；`;
    }
    return `二维码入口域名 ${entryDomain} 登记在「${kb.brand.entry.name}」名下；`;
  }
  if (kb.thirdParty.hit && kb.thirdParty.entry) {
    return `二维码入口域名 ${entryDomain} 是本库已收录的第三方服务「${kb.thirdParty.entry.name}」；`;
  }
  return `二维码入口域名 ${entryDomain} 未收录于官方域白名单（未收录不等于未授权）；`;
}

/**
 * 通知里是否点名了知识库条目对应的机构。
 * 口径保守：条目全称出现在通知文字里，或通知的发出机构去掉「办公厅／中心／处」这类
 * 行政后缀后是条目全称的一部分（「教育部办公厅」对「中华人民共和国教育部」）。
 * 简称与全称对不上时判不成一致——只会落到待核实，不会误报为不符。
 */
function noticeNamesEntry(entryName: string, institutionName: string, noticeText: string): boolean {
  const entry = normaliseName(entryName);
  if (entry.length < 2) return false;
  if (normaliseName(noticeText).includes(entry)) return true;
  const core = normaliseName(institutionName)
    .replace(/(?:办公厅|办公室|信息中心|网络中心|中心|财务处|教务处|学生处|研究生院|招生办公室|后勤处|保卫处|团委|委员会|管理局|办公室)$/, "")
    .replace(/(?:办公厅|办公室|中心|处|院|局|司|委员会)$/, "");
  return core.length >= 3 && entry.includes(core);
}

function decideIdentity(
  institution: NoticeReading["institution"],
  noticeText: string,
  kb: KbLookupResult | null,
  facts: PageFacts,
): IdentityDecision {
  if (!institution) {
    return { status: "unreadable", reason: "未能从截图中读出通知的发出机构", statement: "", alternatives: [] };
  }
  const name = institution.name;
  if (facts.landingObserved && (!facts.landingRegistrableDomain || !kb)) {
    return {
      status: "unverified",
      reason: "二维码的落地域名归属没有查到，无法核对它是否属于该机构",
      statement: `二维码的落地域名 ${facts.landingHost ?? facts.entryHost} 的归属没有查到，无法核对它与通知所称机构「${name}」的关系。`,
      alternatives: [],
    };
  }
  if (!facts.landingObserved || !facts.landingRegistrableDomain || !kb) {
    // 没有观测到落地地址：只能说明入口域名的归属，落地身份保留为待核实
    const entry = entryAttribution(name, noticeText, facts, kb);
    return {
      status: "unverified",
      reason: "页面没有打开，没有观测到二维码的落地地址，无法核对它是否属于该机构",
      statement: `${entry}页面没有打开，没有观测到落地地址，落地身份未能核对。`,
      alternatives: [],
    };
  }
  const domain = facts.landingRegistrableDomain;
  if (kb.brand.hit && kb.brand.entry) {
    const entry = kb.brand.entry;
    const bySuffix = (entry.domainSuffixes ?? []).includes(kb.brand.matchedOn ?? "");
    if (bySuffix) {
      return {
        status: "supported",
        reason: `落地域名 ${domain} ${kb.brand.note}；后缀只说明域名类别，本库没有它与「${name}」对应关系的资料`,
        statement: `落地域名 ${domain} ${kb.brand.note}。后缀只说明域名类别，本库没有它与通知所称机构「${name}」对应关系的资料。`,
        alternatives: [],
      };
    }
    if (noticeNamesEntry(entry.name, name, noticeText)) {
      return {
        status: "confirmed",
        reason: `通知点名的「${entry.name}」与落地域名 ${domain} 的登记归属一致`,
        statement: `通知点名的「${entry.name}」与落地域名 ${domain} 的登记归属一致（${kb.brand.note}）。收录只证明域名归属，不证明页面内容可信。`,
        alternatives: [],
      };
    }
    return {
      status: "unverified",
      reason: `落地域名 ${domain} 登记在「${entry.name}」名下，而通知自称来自「${name}」，两者是什么关系本库没有资料`,
      statement: `落地域名 ${domain} 登记在「${entry.name}」名下（${kb.brand.note}），而通知自称来自「${name}」；两者是什么关系，本库没有资料。这不构成不符，只说明身份未能确认。`,
      alternatives: ["学校等单位通知读者去另一个机构的官方网站办事是常见情况，例如通知学生去学信网查询"],
    };
  }
  if (kb.thirdParty.hit && kb.thirdParty.entry) {
    const service = kb.thirdParty.entry;
    return {
      status: "supported",
      reason: `落地域名 ${domain} 是本库已收录的第三方服务「${service.name}」；它与「${name}」之间的授权关系，本库没有资料`,
      statement: `落地域名 ${domain} 是本库已收录的第三方服务「${service.name}」（${service.kind}）。它与通知所称机构「${name}」之间的授权关系，本库没有资料。`,
      alternatives: [],
    };
  }
  return {
    status: "unverified",
    reason: `落地域名 ${domain} 在本库没有与「${name}」对应的官方域名记录`,
    statement: `落地域名 ${domain} 在本库没有与「${name}」对应的官方域名记录，通知来源无法确认。未收录不等于未授权。`,
    alternatives: ["该域名可能是通知所称机构认可的地址，只是本库没有收录"],
  };
}

interface ComparisonContext {
  qrUrl: string;
  displayQr: string;
  facts: PageFacts;
}

/** 通知正文印的网址与二维码去向：可注册主域相同（与二维码起点或最终落地任一相同）即为一致 */
function comparePrintedUrl(printed: NoticeReading["printedUrls"][number], context: ComparisonContext): NoticeComparison {
  const printedHost = printedHostOf(printed.url);
  const qrHost = hostOf(context.qrUrl);
  const qrDomain = qrHost ? getRegistrableDomain(qrHost) : null;
  if (!printedHost || !qrDomain) {
    return { aspect: "printed_url", verdict: "not_comparable", statement: "通知正文印的网址无法解析，没有做比对" };
  }
  const printedDomain = getRegistrableDomain(printedHost);
  const landingDomain = context.facts.landingRegistrableDomain;
  if (printedDomain === qrDomain || (landingDomain !== null && printedDomain === landingDomain)) {
    return {
      aspect: "printed_url",
      verdict: "consistent",
      statement: `通知正文印的网址（${printedDomain}）与二维码去向一致`,
    };
  }
  // 页面没有打开：没有观测到落地地址。正文网址与二维码入口不同，可能正是跳转之后才到的地址——
  // 这里缺的是证据，不是不符的证据。能展开的跳转落地在正文网址上时按一致；这里只说明无法对照
  // （复验 2026-12-17 P2：原来只对已知短链这样处理，其余入口在导航超时时被从「无法判断」升为「可疑」）
  if (!context.facts.landingObserved) {
    return {
      aspect: "printed_url",
      verdict: "not_comparable",
      statement: SHORT_LINK_HOSTS.has(qrDomain)
        ? "二维码是短链接，落地页没有采集成功，无法对照通知正文印的网址"
        : `页面没有打开，没有观测到二维码的落地地址；通知正文印的网址（${printedDomain}）与二维码入口不同，可能跳转之后才到那里，无法对照`,
    };
  }
  if (SHORT_LINK_HOSTS.has(printedDomain)) {
    return { aspect: "printed_url", verdict: "not_comparable", statement: "通知正文印的网址本身是短链接，没有做比对" };
  }
  const landing = landingDomain && landingDomain !== qrDomain ? `，最终落在 ${landingDomain}` : "";
  return {
    aspect: "printed_url",
    verdict: "inconsistent",
    statement: `通知正文印的网址是 ${printed.url}，二维码却指向 ${context.displayQr}${landing}`,
  };
}

/**
 * 通知要求的操作与页面行为：只有「通知不涉及登录却出现密码框」才算不符。
 * truncated：模型答复被截断，通知要求的操作可能没有读全。这时「没读到登录」不等于「通知不要求登录」，
 * 不能据此判不符，标为无法对照。
 */
function compareActions(actions: NoticeReading["actions"], facts: PageFacts, truncated = false): NoticeComparison | null {
  if (actions.length === 0) {
    return truncated && facts.passwordFormIds.length > 0
      ? { aspect: "action", verdict: "not_comparable", statement: "读图答复被截断，通知要求的操作可能没有读全，无法对照页面行为" }
      : null;
  }
  if (!facts.formsCaptured) {
    return { aspect: "action", verdict: "not_comparable", statement: "落地页的表单没有采集到，无法对照通知要求的操作" };
  }
  const credentials = actions.filter((action) => CREDENTIAL_ACTIONS.has(action.kind));
  const others = actions.filter((action) => !CREDENTIAL_ACTIONS.has(action.kind));
  if (facts.passwordFormIds.length === 0) return null; // 页面没有密码框：既不说明一致，也不说明不符
  if (credentials.length === 0) {
    if (truncated) {
      return { aspect: "action", verdict: "not_comparable", statement: "读图答复被截断，通知要求的操作可能没有读全；页面有密码输入框，但无法确认通知是否要求登录" };
    }
    return {
      aspect: "action",
      verdict: "inconsistent",
      statement: `通知只要求${quoteList(others.map((action) => action.quote))}，落地页面却有密码输入框`,
    };
  }
  return {
    aspect: "action",
    verdict: "consistent",
    statement: `通知要求${ACTION_LABEL[credentials[0].kind]}，页面确有密码输入框，与通知相符`,
  };
}

function conclusionFor(status: NoticeStatus, identity: IdentityDecision, failureNote?: string): string {
  switch (status) {
    case "confirmed":
      return "通知点名的机构与二维码落地域名的登记归属一致。";
    case "supported":
      return "二维码落地的域名有可查的依据；它与通知所称机构的具体关系，本库没有资料。";
    case "unverified":
      return `通知身份待核实：${identity.reason}。`;
    case "mismatch":
      return "二维码指向的页面与通知截图写的内容不一致。";
    case "unreadable":
      return "未能从截图中读出通知的发出机构，无法核对身份。";
    case "failed":
      return `通知身份核对未完成（${failureNote ?? "原因未知"}），链接检测的结论不受影响。`;
  }
}

function noticeTextExcerpt(reading: NoticeReading): string {
  const lines: string[] = [];
  if (reading.institution) lines.push(`机构：${reading.institution.name}（「${reading.institution.quote}」）`);
  for (const action of reading.actions) lines.push(`要求：${ACTION_LABEL[action.kind]}「${action.quote}」`);
  for (const printed of reading.printedUrls) lines.push(`正文网址：${printed.url}（「${printed.quote}」）`);
  for (const cue of reading.pressureCues) lines.push(`措辞：「${cue}」`);
  if (reading.notes) lines.push(`备注：${reading.notes}`);
  return clip(lines.join("\n"), EXCERPT_LIMIT);
}

/** 通知里出现的全部文字（用于判断通知是否点名了某个机构） */
function noticeText(reading: NoticeReading): string {
  return [
    reading.institution?.name ?? "",
    reading.institution?.quote ?? "",
    ...reading.actions.map((action) => action.quote),
    ...reading.printedUrls.map((printed) => printed.quote),
    reading.notes,
  ].join("\n");
}

function knowledgeExcerpt(scopeLabel: string, domain: string, kb: KbLookupResult): string {
  const version = `知识库版本 ${kb.knowledgeVersion}`;
  if (kb.brand.hit) {
    return `${scopeLabel} ${domain}：${kb.brand.note}（${version}）。收录只证明域名归属，不证明页面可信。`;
  }
  return `${scopeLabel} ${domain}：未收录于官方域白名单——这只说明本库资料未覆盖该域，不构成任何风险或安全判断；未收录不等于未授权（${version}）。`;
}

function failedRecord(snapshot: CaseSnapshot, outcome: NoticeReadingOutcome, note: string): NoticeCheck {
  return {
    schema: 1,
    status: "failed",
    institution: null,
    actions: [],
    printedUrls: [],
    pressureCues: [],
    comparisons: [],
    conclusion: `通知身份核对未完成（${note}），链接检测的结论不受影响。`,
    riskBefore: snapshot.originalAssessment.risk,
    riskChanged: false,
    reading: {
      promptVersion: NOTICE_PROMPT_VERSION,
      attempts: outcome.attempts,
      ...(outcome.model ? { model: outcome.model } : {}),
      note,
    },
  };
}

/** 在快照副本上追加证据、结论与 notice 记录；任何异常由调用方 applyNoticeCheck 兜住 */
function appendNotice(snapshot: CaseSnapshot, options: ApplyNoticeOptions): void {
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  const assessment = snapshot.originalAssessment;
  const riskBefore = assessment.risk;
  const outcome = options.outcome;
  const kbLookup = options.services?.kbLookup ?? defaultNoticeServices.kbLookup;

  const displayQr = minimizeUrlForDisplay(options.qrUrl);
  const takenEvidence = new Set(snapshot.evidence.map((item) => item.id));
  const takenFindings = new Set(assessment.findings.map((finding) => finding.id));
  const added: EvidenceItem[] = [
    {
      id: uniqueId(EV_NOTICE_IMAGE, takenEvidence),
      type: "screenshot",
      capturedAt,
      source: NOTICE_IMAGE_SOURCE,
      locator: "通知截图（用户导入，二维码已在本机解码）",
      excerpt: "[用户导入的通知截图已保存为短期证据产物]",
      artifactId: options.artifactId,
    },
    {
      id: uniqueId(EV_NOTICE_QR, takenEvidence),
      type: "url",
      capturedAt,
      source: "client:二维码本机解码（用户确认后送检）",
      locator: displayQr,
      excerpt: displayQr,
    },
  ];
  const imageId = added[0].id;
  const qrEvidenceId = added[1].id;
  const facts = readPageFacts(snapshot);

  let notice: NoticeCheck;
  const findings: Finding[] = [];
  let state: StepState;
  let reason: string;

  if (!outcome.ok) {
    notice = failedRecord(snapshot, outcome, outcome.reason);
    state = "failed";
    reason = notice.conclusion;
  } else {
    const reading = outcome.reading;
    const hasContent = Boolean(
      reading.institution || reading.actions.length > 0 || reading.printedUrls.length > 0 || reading.pressureCues.length > 0,
    );
    let textEvidenceId: string | null = null;
    if (hasContent) {
      textEvidenceId = uniqueId(EV_NOTICE_TEXT, takenEvidence);
      added.push({
        id: textEvidenceId,
        type: "text",
        capturedAt,
        source: MODEL_READING_SOURCE,
        locator: "通知截图中的文字",
        excerpt: noticeTextExcerpt(reading),
      });
    }

    // 知识库：先查落地域名，没有观测到落地地址时查入口域名。主流程已对送检链接的主域查过一次；
    // 查的是同一个主域时直接引用那条证据
    const lookupHost = facts.landingHost ?? facts.entryHost;
    const lookupDomain = facts.landingRegistrableDomain ?? facts.entryRegistrableDomain;
    const scopeLabel = facts.landingObserved ? "落地域名" : "入口域名";
    const kb = lookupHost ? kbLookup(lookupHost) : null;
    let knowledgeEvidenceId: string | null = null;
    if (kb && lookupDomain) {
      const existing = snapshot.evidence.find((item) => item.id === EV_KNOWLEDGE_BRAND);
      if (existing && existing.locator === lookupDomain) knowledgeEvidenceId = existing.id;
      else {
        knowledgeEvidenceId = uniqueId(EV_NOTICE_KB, takenEvidence);
        added.push({
          id: knowledgeEvidenceId,
          type: "knowledge",
          capturedAt,
          source: `knowledge:kb-lookup（版本 ${kb.knowledgeVersion}）`,
          locator: lookupDomain,
          excerpt: knowledgeExcerpt(scopeLabel, lookupDomain, kb),
        });
      }
    }

    // 模型答复被截断时只读到了通知的一部分：缺失的项目不能当作「通知没有要求」
    const truncated = reading.truncated === true;
    const identity = decideIdentity(reading.institution, noticeText(reading), kb, facts);
    const context: ComparisonContext = { qrUrl: options.qrUrl, displayQr, facts };
    const comparisons: NoticeComparison[] = reading.printedUrls.map((printed) => comparePrintedUrl(printed, context));
    const actionComparison = compareActions(reading.actions, facts, truncated);
    if (actionComparison) comparisons.push(actionComparison);
    const inconsistent = comparisons.filter((item) => item.verdict === "inconsistent");
    const status: NoticeStatus = inconsistent.length > 0 ? "mismatch" : identity.status;
    const cues = reading.pressureCues.filter((quote) => PRESSURE_CUE.test(quote));
    const domain = facts.landingRegistrableDomain ?? facts.entryRegistrableDomain;

    // --- 结论（只在两个方向上更保守：不符升为可疑；待核实不保留「暂未发现显著风险」） ---
    if (status === "mismatch" && (riskBefore === "no_significant_risk" || riskBefore === "unknown")) {
      assessment.risk = "suspicious";
      assessment.summary = `通知核对发现二维码指向的页面与通知截图写的内容不一致：${inconsistent.map((item) => item.statement).join("。")}。链接检测原结论为「${RISK_LABEL[riskBefore]}」：${assessment.summary}`;
      assessment.recommendedAction = "暂不要在该页面输入账号、密码或付款；先通过通知发出机构的官方渠道核实。";
    } else if (identity.status === "unverified" && reading.institution) {
      const name = reading.institution.name;
      if (riskBefore === "no_significant_risk") {
        assessment.risk = "unknown";
        if (assessment.evidenceSufficiency === "sufficient") assessment.evidenceSufficiency = "partial";
        assessment.summary = `通知身份待核实：${identity.reason}。链接检测本身：${assessment.summary}`;
        assessment.recommendedAction = `${assessment.recommendedAction.replace(/[。；;]\s*$/, "")}；通知来源请通过「${name}」的官方渠道核实后再操作。`;
      }
      // 待补项与未知事项：观测到落地地址时说的是落地域名；页面没有打开时如实说没有观测到落地
      const gap = facts.landingObserved
        ? `缺少落地域名（${domain}）与通知所称机构「${name}」之间的授权依据：本库没有对应的官方域名记录`
        : `页面没有打开，没有观测到二维码的落地地址；入口域名（${domain}）与通知所称机构「${name}」的关系未能核对`;
      const unknown = facts.landingObserved
        ? `「${domain}」是否为「${name}」认可的服务地址，本库没有资料（未收录不等于未授权）`
        : "二维码的落地地址没有观测到：页面没有打开，无法确认它最终落在哪里";
      assessment.gaps = [...new Set([...assessment.gaps, gap])];
      assessment.unknowns = [...new Set([...assessment.unknowns, unknown])];
    }

    // --- 结论条目：每条都指向可定位的证据 ---
    const claimEvidence = textEvidenceId ? [textEvidenceId, imageId] : [imageId];
    if (reading.institution || reading.actions.length > 0) {
      const who = reading.institution ? `通知自称来自「${reading.institution.name}」` : "";
      const what = reading.actions.length > 0 ? `要求${quoteList(reading.actions.map((action) => action.quote))}` : "";
      findings.push({
        id: uniqueId("f-notice-claims", takenFindings),
        statement: `截图文字（模型识别）：${[who, what].filter(Boolean).join("，")}。`,
        kind: "observed_fact",
        evidenceIds: claimEvidence,
        alternativeExplanations: [READ_CAVEAT],
      });
    }
    if (identity.statement) {
      findings.push({
        id: uniqueId("f-notice-identity", takenFindings),
        statement: identity.statement,
        kind: "inference",
        evidenceIds: [qrEvidenceId, ...claimEvidence, ...(knowledgeEvidenceId ? [knowledgeEvidenceId] : []), ...(facts.redirectEvidenceId ? [facts.redirectEvidenceId] : [])],
        alternativeExplanations: identity.alternatives,
      });
    }
    for (const [index, item] of inconsistent.entries()) {
      findings.push({
        id: uniqueId(`f-notice-mismatch-${index + 1}`, takenFindings),
        statement: item.statement,
        kind: "inference",
        evidenceIds:
          item.aspect === "printed_url"
            ? [qrEvidenceId, ...claimEvidence, ...(facts.redirectEvidenceId ? [facts.redirectEvidenceId] : [])]
            : [...claimEvidence, ...facts.passwordFormIds],
        alternativeExplanations: [READ_CAVEAT],
      });
    }
    if (cues.length > 0) {
      findings.push({
        id: uniqueId("f-notice-pressure", takenFindings),
        statement: `通知含催促或警告性措辞：${quoteList(cues)}。这类措辞本身不说明通知真假。`,
        kind: "observed_fact",
        evidenceIds: claimEvidence,
        alternativeExplanations: [],
      });
    }

    const conclusion = conclusionFor(status, identity);
    const limits: string[] = [];
    if (!facts.pageCaptured) limits.push("落地页未完整采集，页面行为无法对照");
    if (truncated) limits.push("读图答复被截断，只读到通知的一部分，没有读到的要求不当作不存在");
    if (!facts.landingObserved) limits.push("页面没有打开，落地身份未能核对");
    if (status === "unreadable") limits.push("未读出通知的发出机构");
    state = limits.length > 0 ? "partial" : "completed";
    reason = [conclusion, ...limits].join("；");
    notice = {
      schema: 1,
      status,
      institution: reading.institution,
      actions: reading.actions,
      printedUrls: reading.printedUrls.map((printed) => printed.url),
      pressureCues: cues,
      comparisons,
      conclusion,
      riskBefore,
      riskChanged: assessment.risk !== riskBefore,
      reading: {
        promptVersion: NOTICE_PROMPT_VERSION,
        attempts: outcome.attempts,
        ...(outcome.model ? { model: outcome.model } : {}),
        ...(reading.truncated ? { note: "模型输出被长度上限截断，已丢弃不完整的尾部内容" } : {}),
      },
    };
  }

  snapshot.evidence.push(...added);
  if (!snapshot.artifactIds.includes(options.artifactId)) snapshot.artifactIds.push(options.artifactId);
  assessment.findings.push(...findings);
  snapshot.coverage.push({ step: NOTICE_STEP, state, reason });
  snapshot.notice = notice;
  options.emitStep?.(state, notice.conclusion, reason);
}

export interface ApplyNoticeOptions {
  /** 截图已存入本次检测的临时证据会话 */
  artifactId: string;
  /** 用户确认送检的链接（二维码在本机解码所得） */
  qrUrl: string;
  outcome: NoticeReadingOutcome;
  capturedAt?: string;
  services?: Partial<Pick<NoticeServices, "kbLookup">>;
  /** 过程事件：只发最终状态（读图与链接检测并行，进行中没有可发的阶段结果） */
  emitStep?: (state: StepState, detail: string, reason?: string) => void;
}

/**
 * 把通知核对结果追加到链接检测的快照上，返回同一份快照对象。
 * 追加后重新校验：不通过或中途出错时撤回全部改动，报告与链接检测的输出完全一致，
 * 只多一条「未完成」的覆盖记录和一段 notice 记录。
 */
export function applyNoticeCheck(snapshot: CaseSnapshot, options: ApplyNoticeOptions): CaseSnapshot {
  const next = structuredClone(snapshot);
  let failure: string | null = null;
  try {
    appendNotice(next, options);
    const hardErrors = validateSnapshot(next).errors.filter((error) => !error.startsWith("[warn]"));
    if (hardErrors.length > 0) failure = `通知核对结果未通过快照校验，已撤回对结论的修改：${hardErrors.slice(0, 2).join("；")}`;
  } catch (error) {
    failure = `通知核对未完成：${clip(errMsg(error).replace(/[\r\n\t]+/g, " "), REASON_LIMIT)}`;
  }
  if (failure !== null) {
    snapshot.notice = failedRecord(snapshot, options.outcome, failure);
    snapshot.coverage.push({ step: NOTICE_STEP, state: "failed", reason: failure });
    options.emitStep?.("failed", "通知身份核对未完成", failure);
    return snapshot;
  }
  return next;
}
