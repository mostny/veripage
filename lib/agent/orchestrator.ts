/**
 * 检测编排器：把 S0 访问边界 + 三道闸门 + 快照校验串成一次完整检测
 *
 * 定位（对应 docs/framework.md 的流水线图）：
 *   S0 访问边界（lib/guard/access.ts）
 *     → 闸门① URL 静态分析（lib/tools/url-static.ts，纯规则不联网）
 *     → 闸门② 沙箱代访（lib/tools/fetch-page.ts，Playwright）
 *     → 闸门③ AI 取证（视觉 visionChat + 主分析 chat，提示词见 lib/prompts/analyzer.ts）
 *     → validate（lib/evidence/validate.ts，结论-证据绑定校验）
 *
 * 设计纪律：
 * - 每个阶段都向 onEvent 发一个 step 事件，事件名固定为
 *   s0-guard / gate1-static / gate2-fetch / gate3-vision / gate3-analyzer / validate；
 *   这些事件同时聚合进快照的 coverage（第三维：检测覆盖），失败/跳过必须带 reason。
 * - 「先建 evidence 数组，再用同一份数据生成分析器 user 消息」：analyzer 消息里列出的
 *   证据 id 与最终快照 evidence[].id 必须一一对应，否则 validateSnapshot 必然报
 *   「引用了不存在的证据」——这是本文件最容易踩的坑。
 * - 截图 base64 只在内存里流向视觉模型，绝不写进快照：快照只留 artifactIds。
 * - 任何一步失败都降级不抛异常：模型两次输出不可解析 → risk="unknown" 的兜底报告。
 */

import { randomUUID } from "node:crypto";
import { artifactStore, MAX_ARTIFACT_BYTES, type ArtifactMetadata, type StoredArtifact } from "../artifacts/store.ts";

import { assertPublicHttpUrl } from "../guard/access.ts";
import { analyzeUrlStatic, getRegistrableDomain, type StaticFinding, type UrlStaticReport } from "../tools/url-static.ts";
import { fetchPage, type FetchPageResult, type PageEvidence } from "../tools/fetch-page.ts";
import { minimizeUrlForDisplay } from "../tools/url-display.ts";
import { chat, visionChat, type ChatMessage } from "../models.ts";
import {
  PROMPT_VERSION,
  analyzerSystemPrompt,
  buildAnalyzerUserMessage,
  visionAnalysisPrompt,
  type AnalyzerEvidenceInput,
  type KnowledgeEvidenceLine,
} from "../prompts/analyzer.ts";
import { crossCheckVision } from "./vision-crosscheck.ts";
import { kbLookupDomain, type KbLookupResult } from "../tools/kb-lookup.ts";
import { searchRelatedCases, type RagSearchResult } from "../tools/rag-search.ts";
import { KNOWLEDGE_VERSION, type BrandLookup, type ThirdPartyLookup } from "../knowledge/index.ts";
import { validateSnapshot } from "../evidence/validate.ts";
import {
  EVIDENCE_SUFFICIENCIES,
  FINDING_KINDS,
  RISK_LEVELS,
  type Assessment,
  type CaseSnapshot,
  type CoverageEntry,
  type EvidenceItem,
  type Finding,
  type FindingKind,
  type RiskLevel,
  type StepState,
} from "../evidence/types.ts";

// ---------------------------------------------------------------------------
// 常量与对外类型
// ---------------------------------------------------------------------------

/** 编排器对外事件：过程事件（step，前端进度条）+ 结果事件（report，由路由层发送） */
export type ScanEvent =
  | { type: "step"; step: string; state: StepState; detail?: string; reason?: string }
  | { type: "report"; snapshot: CaseSnapshot };

/** 六个阶段的事件名（前端与 coverage 都按这几个名字对齐） */
const STEP_S0 = "s0-guard";
const STEP_STATIC = "gate1-static";
const STEP_FETCH = "gate2-fetch";
const STEP_VISION = "gate3-vision";
const STEP_ANALYZER = "gate3-analyzer";
const STEP_VALIDATE = "validate";

/** 阻断路径下各采集步骤统一的跳过原因 */
const BLOCKED_REASON = "访问边界拒绝";

/** 截图字节只存短期产物；快照保留可读取的 artifact 引用。 */
const SCREENSHOT_EXCERPT = "[截图已保存为短期证据产物]";

/** 证据 excerpt 的统一截断长度（快照要能进 IndexedDB，不能把整页正文塞进去） */
const EXCERPT_LIMIT = 1200;

/** 主分析器第一次输出不可解析时的纠偏提示（追加在 messages 末尾的 user 消息） */
const RETRY_HINT = "上一次输出无法解析为合法 JSON，请严格只输出 JSON 对象";

/**
 * 主分析器输出预算（max_tokens）。step-5-preview 这类推理模型先产出
 * reasoning 再产出 content，2000 预算会被 reasoning 吃光导致 JSON 截断
 * （W3 实验 6 样本试跑实测 4/6 finish=length，见 eval/experiments 报告 0.5 节）。
 * 默认 6000（实验全量验证可用），可用 VERIPAGE_ANALYZER_MAX_TOKENS 覆盖；
 * 只接受有限正整数，非法值回落默认并打明确警告（审计 F16），不因配置
 * 错误让判定悄悄截断（旧实现的「正数检查 + 取整」会让 0.5 变成 0 传模型）。
 */
const DEFAULT_ANALYZER_MAX_TOKENS = 6000;

/**
 * 解析 VERIPAGE_ANALYZER_MAX_TOKENS（审计 F16）。
 * 只接受有限正整数（字符串或数字）；0.5 / abc / -1 / 0 等非法值一律回落
 * 默认 6000，并通过 warn 回调打一条明确警告，绝不静默。
 * 导出供 eval/deploy-config.smoke.ts 做函数级单测。
 */
export function parseAnalyzerMaxTokens(
  raw: string | number | undefined,
  warn: (message: string) => void = (message) => console.warn(`[veripage] ${message}`),
): number {
  if (raw === undefined || raw === "") return DEFAULT_ANALYZER_MAX_TOKENS;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  warn(
    `配置警告：VERIPAGE_ANALYZER_MAX_TOKENS=${JSON.stringify(String(raw))} 不是有限正整数，` +
      `已回落默认 ${DEFAULT_ANALYZER_MAX_TOKENS}（正确示例：VERIPAGE_ANALYZER_MAX_TOKENS=6000）`,
  );
  return DEFAULT_ANALYZER_MAX_TOKENS;
}

function analyzerMaxTokens(): number {
  return parseAnalyzerMaxTokens(process.env.VERIPAGE_ANALYZER_MAX_TOKENS);
}

/** 不包含模型先前的自由文本；提示只要求重新核对可信证据清单并删除无依据结论。 */
const FINDING_REPAIR_HINT =
  "上一次输出中有观察事实、外部引用或推断无法绑定到证据清单里的真实证据。请只依据原证据清单重写 JSON：观察事实/引用必须直接引用有效证据 ID；推断必须直接或通过有依据的 finding 引用有效证据；无法支持的结论请删除，并把缺口写入 gaps/unknowns。不得新增事实或证据 ID。";

/** 过程事件回调：同时负责把事件聚合进 coverage */
type EmitStep = (step: string, state: StepState, detail?: string, reason?: string) => void;

/** Internal seams keep failure and evidence-boundary tests deterministic and offline. */
export interface ScanServices {
  guard: typeof assertPublicHttpUrl;
  analyzeUrl: typeof analyzeUrlStatic;
  fetchPage: (url: string, options?: { signal?: AbortSignal }) => Promise<FetchPageResult>;
  visionChat: typeof visionChat;
  chat: typeof chat;
  saveArtifact: (
    taskId: string,
    token: string,
    bytes: Uint8Array,
    metadata: ArtifactMetadata,
    signal?: AbortSignal,
  ) => Promise<StoredArtifact>;
  /** 知识库结构化查询缝（默认 lib/tools/kb-lookup.ts 真函数）：离线冒烟与消融实验注入桩 */
  kbLookup: typeof kbLookupDomain;
  /** 案例检索缝（默认 lib/tools/rag-search.ts 真函数）：空库/桩注入用 */
  ragSearch: typeof searchRelatedCases;
}

export interface RunScanOptions {
  signal?: AbortSignal;
  artifactSession?: { taskId: string; token: string };
  services?: Partial<ScanServices>;
  /**
   * 主分析最多调用几轮（默认 2）。线上检测与完整工作流用 2：
   * 首次分析后按需进行一次补证或引用纠偏。设为 1 时只调用首次分析，
   * 输出不可解析或结论无依据就直接降级——用于对照实验里「同一工作流、关闭第二轮」的组别。
   */
  analyzerTurns?: 1 | 2;
  /**
   * 是否启用第二轮的知识补证（默认启用）。设为 false 时格式纠偏与无依据结论的修复轮仍然保留，
   * 只是不再去知识库补证——用于对照实验里单独衡量补证这一步的贡献。
   */
  supplementEnabled?: boolean;
}

const defaultScanServices: ScanServices = {
  guard: assertPublicHttpUrl,
  analyzeUrl: analyzeUrlStatic,
  fetchPage,
  visionChat,
  chat,
  saveArtifact: (taskId, token, bytes, metadata, signal) =>
    artifactStore.save(taskId, token, bytes, metadata, signal),
  kbLookup: kbLookupDomain,
  ragSearch: searchRelatedCases,
};

// ---------------------------------------------------------------------------
// 知识库核验状态（M4：身份关系与合法解释，只读调用 lib/knowledge）
// ---------------------------------------------------------------------------

/** 一次第三方目标域核验记录 */
interface ThirdPartyCheck {
  domain: string;
  result: ThirdPartyLookup;
}

/** 一次扫描的知识库核验状态：初始核验在 buildEvidence 前完成，补证轮可增补 */
interface KnowledgeState {
  /** 知识库版本（进 versions.knowledge，注入桩时随桩报告） */
  knowledgeVersion: string;
  /** 主域品牌白名单核验（总是执行：已收录/未收录都是事实证据） */
  brand: BrandLookup;
  /** 已核验的第三方目标域（初始=表单提交目标+第三方脚本域；补证轮增补跳转链新域） */
  thirdPartyChecks: ThirdPartyCheck[];
  /** 相似案例检索结果；无页面文本可用时为 undefined（检索未做过） */
  caseSearch?: RagSearchResult;
}

/**
 * 知识证据草稿：id/摘要在证据池与 analyzer user 消息间共用一份措辞，
 * 保证「证据清单列出的 id」与「快照 evidence[].id」一一对应。
 */
interface KnowledgeEvidenceDraft extends KnowledgeEvidenceLine {
  source: string;
  locator: string;
}

// ---------------------------------------------------------------------------
// 证据上下文：evidence 数组与 analyzer 消息的唯一事实来源
// ---------------------------------------------------------------------------

/** 主文档没有可核验内容的事实（来自闸门②的形态判断，不带风险判断） */
interface DocumentGap {
  shape: "missing" | "blank" | "challenge" | "error";
  reason: string;
}

interface ScanContext {
  /**
   * 展示用 URL（归一化 + 凭据样参数已最小化，审计 F01）。
   * 传模文本与快照/报告均使用该展示形态；原始完整 URL 在最小化发生时
   * 另存为短期证据产物（ev-url.artifactId），取证可回查。
   */
  displayUrl: string;
  registrableDomain: string;
  /** 闸门①静态规则命中 */
  staticFindings: StaticFinding[];
  staticScore: number;
  /** 闸门②跳转链（起点 → 终点，原始 URL；展示出口统一最小化） */
  redirectChain: string[];
  redirectChainCaptured: boolean;
  pageTitle?: string;
  pageText?: string;
  /** 表单硬事实，id 由编排器生成（ev-form-N），与证据 id 同源（action 为原始值） */
  forms: Array<{ id: string; action: string; method: string; hasPasswordInput: boolean; inputCount: number }>;
  formsCaptured: boolean;
  /** 第三方脚本的可注册域（展示与「是否第三方」关系判断用，审计 F08） */
  externalScriptDomains: string[];
  /** 第三方脚本 src 的完整 hostname（知识库核验用：库按精确 hostname 收录，审计 F08） */
  externalScriptSrcHosts: string[];
  externalScriptsCaptured: boolean;
  /** 闸门③视觉模型答复（作为 ev-vision 证据） */
  visionAnswer?: string;
  /** 取证告警（超时 / 部分失败），并入 gaps */
  warnings: string[];
  /** DOM 类证据的实际采集时间（title/text/forms/scripts 同一次 evaluate） */
  domCapturedAt?: string;
  /** 主文档空白 / 仅验证页 / 仅错误提示：没有可用于核验页面身份与行为的内容 */
  documentGap?: DocumentGap;
  /** 截图证据（base64 只在这里存活，不进快照） */
  screenshot?: { capturedAt: string; width: number; height: number; artifactId: string };
  /**
   * 原始完整 URL 的短期证据产物引用（审计 F01）：displayUrl 发生最小化且
   * 成功保存原始 URL 产物时填写，取证可通过 ev-url.artifactId 回查。
   */
  rawUrlArtifactId?: string;
  /** 知识库核验状态（初始核验 + 可选补证），由 runScan 填充 */
  knowledge?: KnowledgeState;
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 摘录截断：超长加省略标记，保证快照体积可控 */
function clip(text: string, max = EXCERPT_LIMIT): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…（已截断）` : trimmed;
}

/**
 * URL 展示最小化发生时，把原始完整 URL 存为短期文本证据产物（审计 F01）：
 * 报告/传模只出现最小化形态，取证需要时凭产物引用回查原始值。
 * 无产物会话或保存失败时不阻断扫描，只在告警里如实记录。
 */
async function preserveRawUrlArtifact(
  rawUrl: string,
  options: RunScanOptions,
  services: ScanServices,
  warnings: string[],
): Promise<string | undefined> {
  if (!options.artifactSession) return undefined;
  try {
    const stored = await services.saveArtifact(
      options.artifactSession.taskId,
      options.artifactSession.token,
      Buffer.from(rawUrl, "utf8"),
      { mediaType: "text/plain" },
      options.signal,
    );
    return stored.id;
  } catch (err) {
    options.signal?.throwIfAborted();
    warnings.push(`URL 含凭据样参数，但原始 URL 取证副本未能保存：${errMsg(err)}`);
    return undefined;
  }
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
}

/** 从任意输入里安全取出可注册主域（S0 拒绝路径也要能给 inputSummary 填值） */
function safeRegistrableDomain(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return getRegistrableDomain(url.hostname.toLowerCase()) || url.hostname;
  } catch {
    return "(无法解析)";
  }
}

// ---------------------------------------------------------------------------
// 知识库核验（离线只读：kb-lookup / rag-search，措辞遵守「未收录≠未授权」纪律）
// ---------------------------------------------------------------------------

/** 补证触发的知识核验类关键词（gaps/unknowns 中出现才考虑补证） */
const KB_GAP_KEYWORDS = /品牌|授权|白名单|收录|知识库/;
const CASE_GAP_KEYWORDS = /案例|手法|相似|知识库/;

/** 域名是否不属于当前页面的可注册主域（表单提交目标/脚本域的「第三方」判定） */
function isThirdPartyHost(host: string, registrableDomain: string): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  return h !== registrableDomain && getRegistrableDomain(h) !== registrableDomain;
}

/**
 * 从表单提交目标与第三方脚本域收集初始需核验的第三方域（去重、稳定顺序）。
 * 知识库（kb-lookup）按精确 hostname 收录（如 cdn.jsdelivr.net），表单目标
 * 本就取完整 hostname；脚本侧必须用 src 的完整 hostname 查询——若拿采集器
 * 折叠出的可注册域（jsdelivr.net）去查，会得出「未在本库收录」的假阴性（审计 F08）。
 */
function collectExternalTargetDomains(ctx: ScanContext): string[] {
  const domains = new Set<string>();
  for (const form of ctx.forms) {
    if (!form.action) continue;
    try {
      const host = new URL(form.action, ctx.displayUrl).hostname.toLowerCase();
      if (isThirdPartyHost(host, ctx.registrableDomain)) domains.add(host);
    } catch {
      // 相对路径/非法 action 提交到当前页，不作第三方域处理
    }
  }
  for (const host of ctx.externalScriptSrcHosts) {
    if (isThirdPartyHost(host, ctx.registrableDomain)) domains.add(host.trim().toLowerCase());
  }
  return [...domains];
}

/** 跳转链上的主机名（补证轮的「新域」候选；初始核验不覆盖它们） */
function collectRedirectHosts(ctx: ScanContext): string[] {
  if (!ctx.redirectChainCaptured) return [];
  const hosts = new Set<string>();
  for (const url of ctx.redirectChain) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (isThirdPartyHost(host, ctx.registrableDomain)) hosts.add(host);
    } catch {
      // 不可解析的跳转项忽略
    }
  }
  return [...hosts];
}

/** 知识库版本来源：真实库用 KNOWLEDGE_VERSION，注入桩时随桩结果报告 */
function knowledgeVersionOf(kb: KnowledgeState): string {
  return kb.knowledgeVersion || KNOWLEDGE_VERSION;
}

/** 初始知识核验：主域品牌归属（总是）+ 第三方目标域收录（有目标域才查）+ 相似案例（有文本才查） */
function buildInitialKnowledgeState(ctx: ScanContext, services: ScanServices): KnowledgeState {
  const mainLookup = services.kbLookup(ctx.registrableDomain);
  const thirdPartyChecks: ThirdPartyCheck[] = collectExternalTargetDomains(ctx).map((domain) => ({
    domain,
    result: services.kbLookup(domain).thirdParty,
  }));
  const searchText = [ctx.pageTitle, ctx.pageText, ctx.registrableDomain]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join("\n");
  const caseSearch = searchText.length > 0 ? services.ragSearch(searchText) : undefined;
  return {
    knowledgeVersion: mainLookup.knowledgeVersion || KNOWLEDGE_VERSION,
    brand: mainLookup.brand,
    thirdPartyChecks,
    caseSearch,
  };
}

/**
 * 知识证据措辞（单一来源）：证据池 excerpt 与 analyzer 消息共用同一字符串。
 * 纪律：只陈述收录/检索事实——「未收录」措辞绝不出现「未授权/冒用/无风险」，
 * 知识库未命中不产生任何「无风险」证据。
 */
function brandEvidenceSummary(domain: string, brand: BrandLookup, version: string): string {
  if (brand.hit) {
    return `主域归属核验：域名 ${domain} ${brand.note}（知识库版本 ${version}）。域名归属已核验，可支持页面身份声明的核验。`;
  }
  return `主域归属核验：域名 ${domain} 未收录于官方域白名单（知识库版本 ${version}）。这只说明本库资料未覆盖该域，不构成任何风险或安全判断；域名归属需结合页面证据进一步核验。`;
}

function thirdPartyEvidenceSummary(checks: ThirdPartyCheck[], version: string): string {
  const lines = checks.map(({ domain, result }) =>
    result.hit && result.entry
      ? `${domain}：已收录授权登录/公共服务「${result.entry.name}」（${result.entry.kind}，匹配 ${result.matchedOn}）——指向该域的表单提交/脚本可能属正常技术现象`
      : `${domain}：未在本库收录——收录状态不代表该域可信与否，需结合页面行为与其他证据判断`,
  );
  return `第三方目标域收录核验（知识库版本 ${version}）：\n${lines.join("\n")}`;
}

function caseEvidenceSummary(result: RagSearchResult, version: string): string {
  const lines = result.matches.map(
    (m) =>
      `[${m.case.id}] ${m.case.title}｜相似度 ${(m.score * 100).toFixed(0)}%｜命中特征：${m.matchedIndicators.join("、")}｜手法：${m.case.pattern}`,
  );
  return `相似历史钓鱼案例检索（知识库版本 ${version}，基于页面标题/正文/主域）：\n${lines.join("\n")}\n相似案例仅说明手法常见，不证明当前页面恶意。`;
}

/** 单个域的知识库状态描述（补证轮用）：品牌归属 + 第三方收录两条事实 */
function describeDomainKbStatus(domain: string, result: KbLookupResult): string[] {
  return [
    result.brand.hit && result.brand.entry
      ? `域名 ${domain} 命中品牌官方域白名单（${result.brand.note}）——归属已核验`
      : `域名 ${domain} 未收录于官方域白名单——归属未知，需结合页面证据判断`,
    result.thirdParty.hit && result.thirdParty.entry
      ? `第三方服务：已收录授权登录/公共服务「${result.thirdParty.entry.name}」（${result.thirdParty.entry.kind}）——指向该域可能属正常技术现象`
      : `第三方服务：未在本库收录——收录状态不代表该域可信与否，需结合页面行为与其他证据判断`,
  ];
}

/**
 * 有界补证：按首次分析输出的 gaps/unknowns 选择 kb-lookup / rag-search 补充证据。
 * 触发条件（缺一不可）：
 *   1) gaps/unknowns 出现 品牌/授权/白名单/收录/案例/手法/相似/知识库 类字样；
 *   2) 确实有新域可查（跳转链/表单/脚本里尚未核验的域）或案例检索尚未做过。
 * 没有可补的新证据时返回空数组，不为此消耗第二次主分析调用。
 */
function buildKnowledgeSupplement(
  ctx: ScanContext,
  kb: KnowledgeState,
  services: ScanServices,
  assessment: Assessment,
): KnowledgeEvidenceDraft[] {
  const gapText = [...assessment.gaps, ...assessment.unknowns].join("；");
  const wantKb = KB_GAP_KEYWORDS.test(gapText);
  const wantCases = CASE_GAP_KEYWORDS.test(gapText);
  if (!wantKb && !wantCases) return [];

  const drafts: KnowledgeEvidenceDraft[] = [];
  const version = knowledgeVersionOf(kb);
  let supSeq = 0;

  if (wantKb) {
    const checked = new Set<string>([ctx.registrableDomain, ...kb.thirdPartyChecks.map((c) => c.domain)]);
    const newDomains = [...new Set([...collectRedirectHosts(ctx), ...collectExternalTargetDomains(ctx)])].filter(
      (d) => !checked.has(d),
    );
    if (newDomains.length > 0) {
      supSeq += 1;
      const lines: string[] = [`补证轮·域名归属与收录核验（知识库版本 ${version}）：`];
      for (const domain of newDomains) {
        const result = services.kbLookup(domain);
        kb.thirdPartyChecks.push({ domain, result: result.thirdParty });
        lines.push(...describeDomainKbStatus(domain, result));
      }
      drafts.push({
        id: `ev-knowledge-sup-${supSeq}`,
        source: `knowledge:kb-lookup 补证（版本 ${version}）`,
        locator: newDomains.join(", "),
        summary: lines.join("\n"),
      });
    }
  }

  if (wantCases && !kb.caseSearch) {
    const searchText = [ctx.pageTitle, ctx.pageText, ctx.registrableDomain]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join("\n");
    if (searchText.length > 0) {
      const result = services.ragSearch(searchText);
      kb.caseSearch = result;
      if (result.matches.length > 0) {
        supSeq += 1;
        drafts.push({
          id: `ev-knowledge-sup-${supSeq}`,
          source: `knowledge:rag-search 补证（版本 ${version}）`,
          locator: "pageTitle+document.body+registrableDomain",
          summary: caseEvidenceSummary(result, version),
        });
      }
    }
  }

  return drafts;
}

// ---------------------------------------------------------------------------
// evidence 数组构建（与 analyzer user 消息同源，id 必须一致）
// ---------------------------------------------------------------------------

/**
 * 由同一份 ScanContext 产出两样东西：
 *   1. evidence —— 最终快照的证据池
 *   2. analyzerInput —— 喂给 buildAnalyzerUserMessage 的同一份数据
 * 两边 id 完全一致，模型引用的每个 id 都能在证据池里找到。
 */
function buildEvidence(ctx: ScanContext): {
  evidence: EvidenceItem[];
  analyzerInput: AnalyzerEvidenceInput;
} {
  const now = new Date().toISOString();
  const domAt = ctx.domCapturedAt ?? now;
  const evidence: EvidenceItem[] = [];

  /**
   * 同一份规范化摘录（审计 F09）：正文/标题/视觉答复的摘录用同一裁剪函数、
   * 同一长度上限产出，既进 analyzer user 消息，也进快照 excerpt——
   * 模型据以作答的内容与留存可回看的内容逐字符一致，尾部事实可从留存复现。
   */
  const pageTitleExcerpt = ctx.pageTitle !== undefined ? clip(ctx.pageTitle) : undefined;
  const pageTextExcerpt =
    ctx.pageText !== undefined && ctx.pageText.length > 0 ? clip(ctx.pageText) : undefined;
  const visionAnswerExcerpt = ctx.visionAnswer !== undefined ? clip(ctx.visionAnswer) : undefined;

  // 用户提交的 URL：一切结论的锚点。展示形态已最小化（审计 F01）；
  // 最小化发生时原始 URL 另存为短期证据产物，ev-url.artifactId 可回查。
  evidence.push({
    id: "ev-url",
    type: "url",
    capturedAt: now,
    source: "user-input",
    locator: ctx.displayUrl,
    excerpt: ctx.displayUrl,
    ...(ctx.rawUrlArtifactId ? { artifactId: ctx.rawUrlArtifactId } : {}),
  });

  // 闸门①：命中项逐条成为证据；无命中也要留一条「未命中」的事实
  if (ctx.staticFindings.length === 0) {
    evidence.push({
      id: "ev-static",
      type: "url",
      capturedAt: now,
      source: "url-static:rules",
      locator: ctx.registrableDomain,
      excerpt: "静态规则未命中任何项（静态分 0）",
    });
  } else {
    for (const f of ctx.staticFindings) {
      evidence.push({
        id: f.id,
        type: "url",
        capturedAt: now,
        source: "url-static:rules",
        locator: ctx.registrableDomain,
        excerpt: `${f.title}｜${f.detail}（权重 ${f.weight}）`,
      });
    }
    evidence.push({
      id: "ev-static-score",
      type: "url",
      capturedAt: now,
      source: "url-static:score",
      locator: ctx.registrableDomain,
      excerpt: `静态规则加权分：${ctx.staticScore}/100（参考信号，不是结论）`,
    });
  }

  // 闸门②：只有导航观察完成，跳转链才可作为证据。展示出口统一最小化（审计 F01）。
  const displayRedirectChain = ctx.redirectChain.map(minimizeUrlForDisplay);
  const finalUrl = displayRedirectChain[displayRedirectChain.length - 1] ?? ctx.displayUrl;
  if (ctx.redirectChainCaptured) {
    evidence.push({
      id: "ev-redirect",
      type: "redirect",
      capturedAt: now,
      source: "playwright:redirectChain",
      locator: finalUrl,
      excerpt: displayRedirectChain.join(" → "),
    });
  }

  if (pageTitleExcerpt !== undefined) {
    evidence.push({
      id: "ev-title",
      type: "text",
      capturedAt: domAt,
      source: "playwright:document.title",
      locator: "document.title",
      excerpt: pageTitleExcerpt,
    });
  }
  if (pageTextExcerpt !== undefined) {
    evidence.push({
      id: "ev-text",
      type: "text",
      capturedAt: domAt,
      source: "playwright:document.body.innerText",
      locator: "document.body",
      excerpt: pageTextExcerpt,
    });
  }

  if (ctx.forms.length > 0) {
    for (const f of ctx.forms) {
      // action 展示形态最小化（审计 F01）；原始 action 仅供关系判断，不进两个出口
      const displayAction = f.action ? minimizeUrlForDisplay(f.action) : "";
      evidence.push({
        id: f.id,
        type: "form",
        capturedAt: domAt,
        source: "playwright:document.forms",
        locator: `form[action=${displayAction || "(当前页)"}]`,
        excerpt:
          `action=${displayAction || "(空，提交到当前页)"} method=${f.method} ` +
          `密码框=${f.hasPasswordInput ? "有" : "无"} 输入项=${f.inputCount}`,
      });
    }
  } else if (ctx.formsCaptured) {
    evidence.push({
      id: "ev-form-none",
      type: "form",
      capturedAt: domAt,
      source: "playwright:document.forms",
      locator: "document.forms",
      excerpt: "页面未发现表单",
    });
  }

  if (ctx.externalScriptsCaptured) {
    evidence.push({
      id: "ev-scripts",
      type: "request",
      capturedAt: domAt,
      source: "playwright:script[src] 与最终页主域比对",
      locator: ctx.registrableDomain,
      excerpt:
        ctx.externalScriptDomains.length > 0
          ? `第三方域脚本：${ctx.externalScriptDomains.join(", ")}`
          : "DOM 脚本列表已采集，未发现第三方域脚本",
    });
  }

  // 闸门③视觉：答复作为文本证据（规范化摘录，传模与留存同一份，审计 F09）；
  // 截图本体只留占位与 artifactId
  if (visionAnswerExcerpt !== undefined) {
    evidence.push({
      id: "ev-vision",
      type: "text",
      capturedAt: now,
      source: "vision:视觉核验模型对截图的答复",
      locator: "整页截图",
      excerpt: visionAnswerExcerpt,
    });
  }
  if (ctx.screenshot) {
    evidence.push({
      id: "ev-screenshot",
      type: "screenshot",
      capturedAt: ctx.screenshot.capturedAt,
      source: "playwright:page.screenshot(fullPage)",
      locator: `fullPage ${ctx.screenshot.width}x${ctx.screenshot.height}`,
      excerpt: SCREENSHOT_EXCERPT,
      artifactId: ctx.screenshot.artifactId,
    });
  }

  if (ctx.warnings.length > 0) {
    evidence.push({
      id: "ev-warnings",
      type: "text",
      capturedAt: now,
      source: "orchestrator:warnings",
      locator: "coverage",
      excerpt: `取证告警：${clip(ctx.warnings.join("; "))}`,
    });
  }

  // 知识证据（外部引用级）：主域品牌归属总是记录；第三方目标域/相似案例有对象才记录。
  // 未收录/无命中时绝不写「无风险」类证据——未收录是未知，不是安全。
  const knowledgeDrafts: KnowledgeEvidenceDraft[] = [];
  if (ctx.knowledge) {
    const kb = ctx.knowledge;
    const version = knowledgeVersionOf(kb);
    knowledgeDrafts.push({
      id: "ev-knowledge-brand",
      source: `knowledge:kb-lookup（版本 ${version}）`,
      locator: ctx.registrableDomain,
      summary: brandEvidenceSummary(ctx.registrableDomain, kb.brand, version),
    });
    if (kb.thirdPartyChecks.length > 0) {
      knowledgeDrafts.push({
        id: "ev-knowledge-sso",
        source: `knowledge:kb-lookup（版本 ${version}）`,
        locator: kb.thirdPartyChecks.map((c) => c.domain).join(", "),
        summary: thirdPartyEvidenceSummary(kb.thirdPartyChecks, version),
      });
    }
    if (kb.caseSearch && kb.caseSearch.matches.length > 0) {
      knowledgeDrafts.push({
        id: "ev-knowledge-cases",
        source: `knowledge:rag-search（版本 ${kb.caseSearch.knowledgeVersion || version}）`,
        locator: "pageTitle+document.body+registrableDomain",
        summary: caseEvidenceSummary(kb.caseSearch, kb.caseSearch.knowledgeVersion || version),
      });
    }
    for (const draft of knowledgeDrafts) {
      evidence.push({
        id: draft.id,
        type: "knowledge",
        capturedAt: now,
        source: draft.source,
        locator: draft.locator,
        excerpt: draft.summary,
      });
    }
  }

  const analyzerInput: AnalyzerEvidenceInput = {
    url: ctx.displayUrl,
    registrableDomain: ctx.registrableDomain,
    staticFindings: ctx.staticFindings,
    staticScore: ctx.staticScore,
    // 展示出口统一最小化（审计 F01）；正文/标题/视觉答复传模与留存同一份规范化摘录（审计 F09）
    redirectChain: ctx.redirectChain.map(minimizeUrlForDisplay),
    redirectChainCaptured: ctx.redirectChainCaptured,
    pageTitle: pageTitleExcerpt,
    pageText: pageTextExcerpt,
    forms: ctx.forms.map((f) => ({ ...f, action: f.action ? minimizeUrlForDisplay(f.action) : f.action })),
    formsCaptured: ctx.formsCaptured,
    externalScriptDomains: ctx.externalScriptDomains,
    externalScriptsCaptured: ctx.externalScriptsCaptured,
    visionAnswer: visionAnswerExcerpt,
    warnings: ctx.warnings,
    knowledge: knowledgeDrafts.map(({ id, summary }) => ({ id, summary })),
  };
  return { evidence, analyzerInput };
}

// ---------------------------------------------------------------------------
// 证据池同 ID 防撞兜底（审计 F11）
// ---------------------------------------------------------------------------

/** 两条证据是否为同一内容（同一事实）：type/来源/定位器/摘录/产物引用全一致 */
function sameEvidenceContent(a: EvidenceItem, b: EvidenceItem): boolean {
  return (
    a.type === b.type &&
    a.source === b.source &&
    (a.locator ?? "") === (b.locator ?? "") &&
    (a.excerpt ?? "") === (b.excerpt ?? "") &&
    (a.artifactId ?? "") === (b.artifactId ?? "")
  );
}

/**
 * 证据池入池兜底（审计 F11）：上游生成侧（url-static 等）已按「同 id 只保留一条」
 * 去重，这里是编排器侧防线——
 *   - 同 ID 且同内容 → 视为同一事实，合并保留首条；
 *   - 同 ID 但内容不同 → 绝不静默覆盖：改名保留两条并在返回值中报警
 *     （调用方把报警写进可见证据，validate 的唯一性校验保持通过）。
 */
function mergeEvidenceIdCollisions(evidence: EvidenceItem[]): {
  evidence: EvidenceItem[];
  conflicts: string[];
} {
  const out: EvidenceItem[] = [];
  const seen = new Map<string, EvidenceItem>();
  const conflicts: string[] = [];
  let seq = 0;
  for (const item of evidence) {
    const existing = seen.get(item.id);
    if (!existing) {
      seen.set(item.id, item);
      out.push(item);
      continue;
    }
    if (sameEvidenceContent(existing, item)) continue; // 同一事实：合并
    seq += 1;
    const renamedId = `${item.id}#conflict-${seq}`;
    conflicts.push(`${item.id} → ${renamedId}`);
    const clone = { ...item, id: renamedId };
    seen.set(renamedId, clone);
    out.push(clone);
  }
  return { evidence: out, conflicts };
}

// ---------------------------------------------------------------------------
// 模型输出解析与归一化（抗围栏 / 抗废话 / 抗幻觉证据 id）
// ---------------------------------------------------------------------------

/** 剥掉模型可能输出的 ```json 围栏 */
function stripJsonFences(raw: string): string {
  const text = raw.trim();
  const fence = /^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/.exec(text);
  return fence ? fence[1].trim() : text;
}

interface AssessmentParseResult {
  assessment: Assessment;
  unsupportedFindingCount: number;
  unsupportedRisk: boolean;
}

interface NormalizedFindings {
  findings: Finding[];
  unsupportedIds: string[];
}

/** 模型输出 → Assessment；结构损坏或 risk 枚举非法时返回 null（调用方负责有限重试） */
function parseAssessment(
  raw: string,
  evidenceIds: Set<string>,
  knowledgeIds: Set<string>,
): AssessmentParseResult | null {
  const text = stripJsonFences(raw);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // 兜底：模型在 JSON 前后带了说明文字时，截取首尾花括号之间的内容再试一次
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      json = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return normalizeAssessment(json, evidenceIds, knowledgeIds);
}

function normalizeAssessment(
  raw: unknown,
  evidenceIds: Set<string>,
  knowledgeIds: Set<string>,
): AssessmentParseResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const risk = obj.risk;
  if (typeof risk !== "string" || !RISK_LEVELS.includes(risk as RiskLevel)) return null;

  const sufficiency =
    typeof obj.evidenceSufficiency === "string" &&
    (EVIDENCE_SUFFICIENCIES as readonly string[]).includes(obj.evidenceSufficiency)
      ? (obj.evidenceSufficiency as Assessment["evidenceSufficiency"])
      : "partial";

  if (!Array.isArray(obj.findings)) return null;
  const normalizedFindings = normalizeFindings(obj.findings, evidenceIds, knowledgeIds);
  const unsupportedRisk = risk !== "unknown" && normalizedFindings.findings.length === 0;
  return {
    unsupportedFindingCount: normalizedFindings.unsupportedIds.length,
    unsupportedRisk,
    assessment: {
    risk: risk as RiskLevel,
    evidenceSufficiency: sufficiency,
    gaps: toStringArray(obj.gaps),
    summary:
      typeof obj.summary === "string" && obj.summary.trim().length > 0
        ? obj.summary.trim()
        : "（模型未给出摘要）",
    findings: normalizedFindings.findings,
    unknowns: toStringArray(obj.unknowns),
    recommendedAction:
      typeof obj.recommendedAction === "string" && obj.recommendedAction.trim().length > 0
        ? obj.recommendedAction.trim()
        : "证据不足，建议人工复核。",
    },
  };
}

/**
 * findings 归一化。模型偶尔会产出重复 id、空 statement、或不存在的 evidenceId，
 * 这里做防御性清洗，保证快照内部自洽（validateSnapshot 可通过）：
 * - 空 statement 的 finding 直接丢弃；
 * - id 缺失/重复时重新编号；
 * - observed_fact / reference 必须直接引用真实证据，否则剔除；不得改标为 inference；
 * - 来源等级纪律（审计 F10）：知识库证据是外部引用级，observed_fact 若只引用
 *   knowledge 证据则降级为 reference（陈述仍受证据支持，只是等级归位）；
 * - inference 必须直接或经有依据的 finding 推理链到达真实证据；
 * - 无效 finding 的数量交给调用方触发一次有界修复；仍无效则丢弃并降级报告语气。
 */
function normalizeFindings(
  raw: unknown,
  evidenceIds: Set<string>,
  knowledgeIds: Set<string>,
): NormalizedFindings {
  const list = Array.isArray(raw) ? raw : [];
  const draft: Finding[] = [];
  const usedIds = new Set<string>();

  list.forEach((item, i) => {
    if (!item || typeof item !== "object") return;
    const f = item as Record<string, unknown>;
    const statement = typeof f.statement === "string" ? f.statement.trim() : "";
    if (!statement) return;
    let id = typeof f.id === "string" && f.id.trim().length > 0 ? f.id.trim() : `f${i + 1}`;
    if (usedIds.has(id)) id = `${id}-${i + 1}`;
    usedIds.add(id);
    const kind: FindingKind =
      typeof f.kind === "string" && (FINDING_KINDS as readonly string[]).includes(f.kind)
        ? (f.kind as FindingKind)
        : "inference";
    draft.push({
      id,
      statement,
      kind,
      evidenceIds: toStringArray(f.evidenceIds),
      alternativeExplanations: toStringArray(f.alternativeExplanations),
    });
  });

  const evidenceBacked = new Set<string>();
  const normalized = new Map<string, Finding>();
  const unsupportedIds: string[] = [];

  for (const finding of draft) {
    if (finding.kind === "inference") continue;
    const refs = finding.evidenceIds.filter((ref) => evidenceIds.has(ref));
    if (refs.length === 0) {
      unsupportedIds.push(finding.id);
      continue;
    }
    // 来源等级纪律（审计 F10）：observed_fact 只引用 knowledge 证据 → 降级为外部引用级
    const kind: FindingKind =
      finding.kind === "observed_fact" && refs.every((ref) => knowledgeIds.has(ref))
        ? "reference"
        : finding.kind;
    evidenceBacked.add(finding.id);
    normalized.set(finding.id, { ...finding, kind, evidenceIds: refs });
  }

  // Resolve inference chains to a fixed point. Cycles with no evidence root never become supported.
  const inferenceCandidates = draft.filter((finding) => finding.kind === "inference");
  let changed = true;
  while (changed) {
    changed = false;
    for (const finding of inferenceCandidates) {
      if (evidenceBacked.has(finding.id)) continue;
      const refs = finding.evidenceIds.filter(
        (ref) => evidenceIds.has(ref) || evidenceBacked.has(ref),
      );
      if (refs.length === 0) continue;
      evidenceBacked.add(finding.id);
      normalized.set(finding.id, { ...finding, evidenceIds: refs });
      changed = true;
    }
  }

  for (const finding of inferenceCandidates) {
    if (!evidenceBacked.has(finding.id)) unsupportedIds.push(finding.id);
  }

  return {
    findings: draft
      .map((finding) => normalized.get(finding.id))
      .filter((finding): finding is Finding => finding !== undefined),
    unsupportedIds,
  };
}

/** 一个预算内的修复轮后仍有无依据 finding 时，移除并收紧风险措辞。 */
function finalizeUnsupportedFindings(
  assessment: Assessment,
  unsupportedFindingCount: number,
  unsupportedRisk: boolean,
): Assessment {
  if (unsupportedFindingCount === 0 && !unsupportedRisk) return assessment;
  const gap = unsupportedFindingCount > 0
    ? `${unsupportedFindingCount} 条结论未能绑定可验证证据，已移除；当前风险判断不再可靠。`
    : "模型给出了风险等级，但没有提供任何可验证结论，无法支持该风险判断。";
  return {
    ...assessment,
    risk: "unknown",
    evidenceSufficiency: "insufficient",
    gaps: [...new Set([...assessment.gaps, gap])],
    summary: unsupportedFindingCount > 0
      ? `因 ${unsupportedFindingCount} 条结论缺少有效依据已将其移除，风险暂无法判断。`
      : "没有可验证的分析结论支持风险定级，当前风险暂无法判断。",
    unknowns: [...new Set([...assessment.unknowns, "模型提出的部分结论未获证据支持，已移除；页面风险需依据保留证据重新核验。"])],
    recommendedAction: "证据不足，建议人工复核或稍后重试；不要仅凭已移除的无依据结论采取行动。",
  };
}

// ---------------------------------------------------------------------------
// 兜底报告（模型不可用 / 输出不可解析）
// ---------------------------------------------------------------------------

/** 闸门③主分析失败时的纯规则兜底：risk="unknown"，缺口如实写明 */
function fallbackAssessment(ctx: ScanContext, reason: string): Assessment {
  const findings: Finding[] = ctx.staticFindings.map((f, i) => ({
    id: `f-static-${i + 1}`,
    statement: `${f.title}：${f.detail}`,
    kind: "observed_fact" as const,
    evidenceIds: [f.id],
    alternativeExplanations: [],
  }));
  if (findings.length === 0) {
    findings.push({
      id: "f-static-none",
      statement: "闸门①静态规则未命中任何项",
      kind: "observed_fact",
      evidenceIds: ["ev-static"],
      alternativeExplanations: [],
    });
  }
  return {
    risk: "unknown",
    evidenceSufficiency: "insufficient",
    gaps: [...ctx.warnings, reason],
    summary: `AI 主分析未产出可用结论（${reason}），以下仅为闸门①静态规则观察结果，未做风险定级。`,
    findings,
    unknowns: ["页面的真实身份与行为未经 AI 取证核验，无法判断"],
    recommendedAction: "证据不足，建议人工复核或稍后重试；切勿仅凭静态规则结果下结论。",
  };
}

// ---------------------------------------------------------------------------
// 发送前的服务端裁决（docs/national-evidence-fallback.md 判定表）
// ---------------------------------------------------------------------------

/**
 * 静态命中要成为「独立风险证据」的最低权重。与实验里 A 组判可疑的阈值一致
 * （eval/experiments/config.mjs 的 GROUP_A_RULE.suspiciousMinWeight）。
 */
const INDEPENDENT_SIGNAL_MIN_WEIGHT = 3;

const DOCUMENT_GAP_LABEL: Record<DocumentGap["shape"], string> = {
  missing: "未取得主文档，目标页面内容未核验",
  blank: "页面空白或仍在加载，未发现可辨认的页面主体",
  challenge: "仅取得验证页，目标页面内容未核验",
  error: "仅取得错误提示页，目标页面内容未核验",
};

/**
 * 主文档空白 / 仅验证页 / 仅错误提示时的最终裁决：
 *   - 模型给出的低风险不能覆盖这项结果，风险一律收到 unknown、充分度 insufficient；
 *   - 唯一例外：可疑/高风险有独立于页面内容的证据支撑（仿冒域名、异常跳转链），
 *     这类判断没有把未见到的页面当作依据，予以保留；
 *   - 降级时移除关于页面内容的推断，保留观察事实，并追加一条形态事实作为可定位证据。
 * 调用方负责把返回的 extraEvidence 并入证据池（在 finalizeSnapshot 之前）。
 * 这条例外是判定表之外加的，范围只到「静态规则命中」；普通域名记录不在此列（审核 2026-12-13 P1）。
 */
function adjudicateDocumentGap(
  assessment: Assessment,
  ctx: ScanContext,
): { assessment: Assessment; extraEvidence: EvidenceItem[]; overridden: boolean } {
  const gap = ctx.documentGap;
  if (!gap) return { assessment, extraEvidence: [], overridden: false };
  if (assessment.risk === "unknown") {
    return {
      assessment: {
        ...assessment,
        evidenceSufficiency: "insufficient",
        gaps: [...new Set([...assessment.gaps, `${DOCUMENT_GAP_LABEL[gap.shape]}（${gap.reason}）`])],
      },
      extraEvidence: [],
      overridden: false,
    };
  }

  // 「独立证据」只认闸门①里权重不低于 INDEPENDENT_SIGNAL_MIN_WEIGHT 的静态命中项。
  // 「未使用 HTTPS」「低成本 TLD」这类权重 1 的弱信号不足以支撑保留一个高风险结论
  // （审核 2026-12-13 P1、2026-12-14 P1）；普通域名记录、「静态规则未命中」、跳转链同样不算。
  const signalIds = new Set(
    ctx.staticFindings.filter((f) => f.weight >= INDEPENDENT_SIGNAL_MIN_WEIGHT).map((f) => f.id),
  );
  const supported = assessment.findings.filter(
    (f) =>
      (f.kind === "observed_fact" || f.kind === "reference") &&
      f.evidenceIds.some((id) => signalIds.has(id)),
  );
  if ((assessment.risk === "high" || assessment.risk === "suspicious") && supported.length > 0) {
    // 页面主体没有核验，只凭域名类证据最多支撑「可疑」；关于页面内容的推断全部不保留
    const capped = assessment.risk === "high";
    // 摘要与建议也按保留下来的证据重写：模型原摘要讲的是它对页面内容的判断，
    // 那些结论已经撤下，不能再留在报告顶部（复审 2026-12-16 P2）。
    // 摘要点名的是保留下来的结论实际引用的那几项静态信号，和结论清单一一对应
    const retainedIds = new Set(supported.flatMap((f) => f.evidenceIds));
    const signalTitles = [
      ...new Set(
        ctx.staticFindings
          .filter((f) => f.weight >= INDEPENDENT_SIGNAL_MIN_WEIGHT && retainedIds.has(f.id))
          .map((f) => f.title),
      ),
    ];
    return {
      assessment: {
        ...assessment,
        risk: "suspicious",
        findings: supported,
        evidenceSufficiency: "insufficient",
        gaps: [
          ...new Set([
            ...assessment.gaps,
            DOCUMENT_GAP_LABEL[gap.shape],
            ...(capped ? ["页面主体未核验，仅凭域名等独立证据不足以定为高风险，已按「可疑」呈现"] : []),
          ]),
        ],
        unknowns: [
          ...new Set([...assessment.unknowns, "页面主体未能核验，该判断只依据域名与跳转链等不依赖页面内容的事实"]),
        ],
        summary: `${DOCUMENT_GAP_LABEL[gap.shape]}。链接本身存在不依赖页面内容的风险信号：${signalTitles.join("、")}。据此按「可疑」呈现${capped ? "（页面主体未核验，不足以定为高风险）" : ""}；模型对未见到的页面内容的描述不作为依据。`,
        recommendedAction:
          "暂不要在该页面输入账号、密码或付款；页面主体未能核验，建议改从官方入口核实链接来源，或稍后重试。",
      },
      extraEvidence: [],
      overridden: false,
    };
  }

  const gapEvidenceId = "ev-document-gap";
  const capturedAt = ctx.domCapturedAt ?? new Date().toISOString();
  const statement = `${DOCUMENT_GAP_LABEL[gap.shape]}：${gap.reason}`;
  // 降级时移除全部模型结论：推断与观察事实都以未见到的页面为依据，只保留追加的形态事实
  return {
    assessment: {
      risk: "unknown",
      evidenceSufficiency: "insufficient",
      gaps: [...new Set([...assessment.gaps, statement, "模型对未见到的页面内容给出的风险定级已由服务端撤下"])],
      summary: `${DOCUMENT_GAP_LABEL[gap.shape]}，无法判断该链接的风险；以下只保留实际取得的事实。`,
      findings: [
        ...ctx.staticFindings.map((f, i) => ({
          id: `f-static-${i + 1}`,
          statement: `${f.title}：${f.detail}`,
          kind: "observed_fact" as const,
          evidenceIds: [f.id],
          alternativeExplanations: [],
        })),
        {
          id: "f-document-gap",
          statement,
          kind: "observed_fact",
          evidenceIds: [gapEvidenceId],
          alternativeExplanations: [],
        },
      ],
      unknowns: [
        ...new Set([...assessment.unknowns, "目标页面的身份、内容与行为均未核验"]),
      ],
      recommendedAction: "证据不足：建议改从官方入口核实，或稍后重试；不要仅凭当前页面提示输入任何信息。",
    },
    extraEvidence: [
      {
        id: gapEvidenceId,
        type: "text",
        capturedAt,
        source: "playwright:主文档形态判断（标题、可见正文、表单）",
        locator: "document.body",
        excerpt: statement,
      },
    ],
    overridden: true,
  };
}

// ---------------------------------------------------------------------------
// 快照组装与收尾校验
// ---------------------------------------------------------------------------

function buildSnapshot(
  input: { displayUrl: string; registrableDomain: string },
  assessment: Assessment,
  coverage: CoverageEntry[],
  evidence: EvidenceItem[],
  artifactIds: string[],
  knowledgeVersion: string,
): CaseSnapshot {
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    inputSummary: {
      displayUrl: input.displayUrl.trim() || "(未提供 URL)",
      registrableDomain: input.registrableDomain,
    },
    versions: {
      reportSchema: "1.0",
      model: process.env.VERIPAGE_TEXT_MODEL ?? "agnes-2.5-flash",
      prompt: PROMPT_VERSION,
      policy: "1.0",
      knowledge: knowledgeVersion,
    },
    originalAssessment: assessment,
    coverage,
    evidence,
    artifactIds,
  };
}

/**
 * 统一收尾：跑 validateSnapshot → 记 validate 覆盖条目 → 需要时给 summary 打前缀。
 * 校验不通过也照样返回快照（调用方决定怎么展示），但 ok=false 时 summary 加
 * "[校验未过]" 前缀，避免一份自相矛盾的报告被当成干净结论呈现。
 */
function finalizeSnapshot(snapshot: CaseSnapshot, emitStep: EmitStep): CaseSnapshot {
  const result = validateSnapshot(snapshot);
  const hardErrors = result.errors.filter((e) => !e.startsWith("[warn]"));
  const state: StepState = result.ok ? "completed" : hardErrors.length > 0 ? "failed" : "partial";
  const detail = result.errors.slice(0, 3).join(" | ");

  if (!result.ok) {
    snapshot.originalAssessment = {
      ...snapshot.originalAssessment,
      summary: `[校验未过] ${snapshot.originalAssessment.summary}`,
    };
  }
  // validate 条目在快照组装后通过唯一 emitStep 写入，避免 coverage 双写。
  emitStep(
    STEP_VALIDATE,
    state,
    result.ok ? "快照结构与证据绑定校验通过" : detail,
    result.ok ? undefined : detail || "校验未通过",
  );
  return snapshot;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 执行一次完整检测。
 * @param rawUrl   用户提交的 URL
 * @param onEvent 过程事件回调（step 事件；report 事件由路由层发送）
 * @returns        快照。即使部分步骤失败 / 校验未过也一定返回可展示的快照。
 */
export async function runScan(
  rawUrl: string,
  onEvent: (ev: ScanEvent) => void,
  options: RunScanOptions = {},
): Promise<CaseSnapshot> {
  const services: ScanServices = { ...defaultScanServices, ...options.services };
  const throwIfAborted = (): void => options.signal?.throwIfAborted();
  const coverage: CoverageEntry[] = [];
  const coverageIndex = new Map<string, number>();
  /** 发一个过程事件，同时把它聚合进快照的「检测覆盖」维度 */
  const emitStep: EmitStep = (step, state, detail, reason) => {
    const entry = { step, state, ...(reason !== undefined ? { reason } : {}) };
    const previousIndex = coverageIndex.get(step);
    if (previousIndex === undefined) {
      coverageIndex.set(step, coverage.length);
      coverage.push(entry);
    } else {
      coverage[previousIndex] = entry;
    }
    onEvent({
      type: "step",
      step,
      state,
      ...(detail !== undefined ? { detail } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  };

  // ---- S0 访问边界：先于一切网络访问 --------------------------------------
  throwIfAborted();
  const guard = await services.guard(rawUrl);
  throwIfAborted();
  if (!guard.allowed) {
    const reason = guard.reason ?? "S0 访问边界拒绝";
    emitStep(STEP_S0, "completed", undefined, reason);
    // 阻断路径：后续采集步骤全部标记 skipped，绝不发起任何网络访问
    for (const step of [STEP_STATIC, STEP_FETCH, STEP_VISION, STEP_ANALYZER]) {
      emitStep(step, "skipped", undefined, BLOCKED_REASON);
    }
    const now = new Date().toISOString();
    // 展示出口最小化（审计 F01）：报告与日志不回显凭据样参数值
    const blockedDisplayUrl = minimizeUrlForDisplay(rawUrl.trim());
    const blockedWarnings: string[] = [];
    const rawUrlArtifactId = blockedDisplayUrl !== rawUrl.trim()
      ? await preserveRawUrlArtifact(rawUrl.trim(), options, services, blockedWarnings)
      : undefined;
    const evidence: EvidenceItem[] = [
      {
        id: "ev-url",
        type: "url",
        capturedAt: now,
        source: "user-input",
        locator: blockedDisplayUrl,
        excerpt: blockedDisplayUrl || "(未提供 URL)",
        ...(rawUrlArtifactId ? { artifactId: rawUrlArtifactId } : {}),
      },
    ];
    const assessment: Assessment = {
      risk: "unknown",
      evidenceSufficiency: "insufficient",
      gaps: [
        `S0 访问边界拒绝访问：${reason}`,
        "闸门①静态分析、闸门②沙箱代访、闸门③AI 取证均未执行，无任何页面证据",
        ...blockedWarnings,
      ],
      summary: `未发起检测：${reason}`,
      findings: [
        {
          id: "f1",
          statement: `访问边界拒绝访问该 URL：${reason}`,
          kind: "observed_fact",
          evidenceIds: ["ev-url"],
          alternativeExplanations: [],
        },
      ],
      unknowns: ["该地址是否为可公开访问的有效站点未知（访问边界已拒绝，无法取证）"],
      recommendedAction:
        "内网、回环、链路本地等保留地址不在检测范围内；如确需检测，请更换为可公开访问的 http/https 地址。",
    };
    return finalizeSnapshot(
      buildSnapshot(
        { displayUrl: blockedDisplayUrl, registrableDomain: safeRegistrableDomain(rawUrl) },
        assessment,
        coverage,
        evidence,
        rawUrlArtifactId ? [rawUrlArtifactId] : [],
        KNOWLEDGE_VERSION,
      ),
      emitStep,
    );
  }
  emitStep(
    STEP_S0,
    "completed",
    `访问边界放行（解析地址：${(guard.resolvedIps ?? []).join(", ") || "未知"}）`,
  );

  // ---- 闸门①：URL 静态分析（纯确定性规则，不访问网络） --------------------
  const staticReport: UrlStaticReport = services.analyzeUrl(rawUrl);
  emitStep(
    STEP_STATIC,
    "completed",
    `命中 ${staticReport.findings.length} 项，静态分 ${staticReport.score}`,
  );
  // 展示用 URL（审计 F01）：后续访问/采集仍用原始 URL，两个出口（传模/报告）用最小化形态
  const displayUrl = minimizeUrlForDisplay(staticReport.normalizedUrl);

  // ---- 闸门②：沙箱代访 ----------------------------------------------------
  const page = await services.fetchPage(rawUrl, { signal: options.signal });
  throwIfAborted();
  const warnings: string[] = [];
  let pageEvidence: PageEvidence[] = [];
  let redirectChain: string[] = [staticReport.normalizedUrl];
  let redirectChainCaptured = false;

  if (page.blocked) {
    // 理论上 S0 已放行不会走到这里；仍然只降级不抛异常，靠 gaps 把真相写清楚
    warnings.push(`闸门②被访问边界拒绝：${page.reason ?? "原因未说明"}`);
    emitStep(STEP_FETCH, "partial", undefined, page.reason ?? "访问边界拒绝");
  } else {
    if (page.error) warnings.push(`闸门②沙箱代访未完成：${page.error}`);
    warnings.push(...page.warnings);
    pageEvidence = page.evidence.length > 0 ? page.evidence : (page.partialEvidence ?? []);
    redirectChainCaptured = !page.error && page.redirectChain.length > 0;
    if (page.redirectChain.length > 0) redirectChain = page.redirectChain;
  }

  // 从闸门②证据里取出主分析需要的字段（id 与证据池同源）
  const textEvidence = pageEvidence.find((e) => e.type === "text");
  const formsEvidence = pageEvidence.find((e) => e.type === "forms");
  const scriptsEvidence = pageEvidence.find((e) => e.type === "externalScripts");
  const screenshotEvidence = pageEvidence.find((e) => e.type === "screenshot");
  const formsCaptured = formsEvidence?.type === "forms";
  const externalScriptsCaptured = scriptsEvidence?.type === "externalScripts";

  if (!page.blocked && !formsCaptured) {
    warnings.push("DOM/表单未成功采集；不能推断页面没有表单");
  }
  if (!page.blocked && !externalScriptsCaptured) {
    warnings.push("script[src] 列表未成功采集；不能推断页面没有第三方脚本");
  }
  if (!page.blocked && !redirectChainCaptured) {
    warnings.push("导航/跳转链未成功采集；不能推断没有发生跳转");
  }
  if (!page.blocked && !screenshotEvidence) {
    warnings.push("整页截图未采集；视觉核验未覆盖");
  }

  // 主文档形态（闸门②只报事实）：空白 / 仅验证页 / 仅错误提示时没有可核验的页面主体。
  // 先写进告警让主分析看到，最终是否压过模型结论由 adjudicateDocumentGap 统一裁决。
  let documentGap: DocumentGap | undefined;
  if (!page.blocked && page.documentShape && page.documentShape !== "normal" && !page.error) {
    documentGap = {
      shape: page.documentShape,
      reason: page.documentShapeReason ?? "主文档没有可用于核验的内容",
    };
    warnings.push(`${DOCUMENT_GAP_LABEL[documentGap.shape]}：${documentGap.reason}`);
  } else if (!page.blocked && !textEvidence) {
    // 导航失败 / DOM 未采到：主文档本身没拿到，同样没有可核验的页面主体
    documentGap = {
      shape: "missing",
      reason: page.error ?? "主文档 DOM 未采集",
    };
    warnings.push(`${DOCUMENT_GAP_LABEL.missing}：${documentGap.reason}`);
  }

  const pageTitle = textEvidence && textEvidence.type === "text" ? textEvidence.title : undefined;
  const pageText = textEvidence && textEvidence.type === "text" ? textEvidence.text : undefined;
  const forms =
    formsEvidence && formsEvidence.type === "forms"
      ? formsEvidence.forms.map((f, i) => ({
          id: `ev-form-${i + 1}`,
          action: f.action,
          method: f.method,
          hasPasswordInput: f.hasPasswordInput,
          inputCount: f.inputCount,
        }))
      : [];
  const externalScriptDomains =
    scriptsEvidence && scriptsEvidence.type === "externalScripts" ? scriptsEvidence.domains : [];
  /**
   * 知识核验用脚本 src 的完整 hostname（审计 F08）：知识库按精确 hostname 收录
   * （cdn.jsdelivr.net），可注册域（jsdelivr.net）只用于上面 ev-scripts 的
   * 「是否第三方域」展示与关系判断。scripts 为空的旧形态证据退回 domains
   * （真实采集器 fetch-page 总是带完整 src 列表）。
   */
  const externalScriptSrcHosts = (() => {
    const scripts = scriptsEvidence && scriptsEvidence.type === "externalScripts" ? scriptsEvidence.scripts : [];
    const hosts = scripts.length > 0
      ? scripts.map((s) => {
          try {
            return new URL(s.src).hostname.toLowerCase();
          } catch {
            return "";
          }
        })
      : externalScriptDomains.map((d) => d.trim().toLowerCase());
    return [...new Set(hosts.filter((h) => h !== ""))];
  })();

  // ---- 闸门③视觉：截图交给视觉模型，失败不阻断 ----------------------------
  let visionAnswer: string | undefined;
  const shot = screenshotEvidence && screenshotEvidence.type === "screenshot" ? screenshotEvidence : undefined;
  let storedScreenshot: StoredArtifact | undefined;
  if (shot && options.artifactSession) {
    try {
      const base64 = shot.data.replace(/^data:image\/png;base64,/i, "");
      const estimatedBytes = Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
      if (estimatedBytes > MAX_ARTIFACT_BYTES) {
        throw new Error("整页截图超过短期证据文件大小限制");
      }
      const bytes = Buffer.from(base64, "base64");
      storedScreenshot = await services.saveArtifact(
        options.artifactSession.taskId,
        options.artifactSession.token,
        bytes,
        { mediaType: "image/png", width: shot.width, height: shot.height },
        options.signal,
      );
    } catch (err) {
      throwIfAborted();
      warnings.push(`截图已用于当次分析，但未能保存为临时证据：${errMsg(err)}`);
    }
  } else if (shot) {
    warnings.push("截图仅用于当次分析；本次运行未建立短期产物会话，无法在报告中回看");
  }

  if (!page.blocked) {
    const incomplete = Boolean(
      page.error || page.warnings.length > 0 || !textEvidence || !formsCaptured || !screenshotEvidence || (shot && !storedScreenshot) || documentGap,
    );
    // 主文档不可核验时覆盖记录要写明原因，即使其余采集都成功
    const documentGapReason = documentGap ? `${DOCUMENT_GAP_LABEL[documentGap.shape]}：${documentGap.reason}` : undefined;
    emitStep(
      STEP_FETCH,
      // 导航失败且没有拿到主文档：整页取证失败，而不是「部分完成」
      page.error && !textEvidence ? "failed" : incomplete ? "partial" : "completed",
      `跳转链 ${page.redirectChain.length} 跳，证据 ${pageEvidence.length} 项`,
      page.error && !textEvidence
        ? page.error
        : incomplete
          ? [page.error, documentGapReason].filter(Boolean).join("；") || warnings.join("；")
          : undefined,
    );
  }

  if (!shot) {
    emitStep(STEP_VISION, "skipped", undefined, "未采集到整页截图，跳过视觉核验");
  } else {
    try {
      const res = await services.visionChat(visionAnalysisPrompt(), shot.data, { signal: options.signal });
      throwIfAborted();
      const answer = res.content.trim();
      if (answer.length > 0) {
        visionAnswer = answer;
        // 视觉答复是模型看截图的描述，可能把推测写成观察；先和采集事实核对
        const contradictions = crossCheckVision(answer, {
          pageTitle,
          pageText,
          formsCaptured,
          formCount: forms.length,
        });
        for (const item of contradictions) {
          warnings.push(`视觉核验与页面采集不一致：${item}；视觉答复可能包含推测，引用前请对照截图与采集事实`);
        }
        emitStep(
          STEP_VISION,
          contradictions.length > 0 ? "partial" : "completed",
          `视觉核验完成（答复 ${answer.length} 字）`,
          contradictions.length > 0 ? contradictions.join("；") : undefined,
        );
      } else {
        emitStep(STEP_VISION, "partial", undefined, "视觉模型返回空内容");
      }
    } catch (err) {
      throwIfAborted();
      emitStep(STEP_VISION, "skipped", undefined, `视觉核验失败：${errMsg(err)}`);
    }
  }

  // ---- 闸门③主分析：先建 evidence，再用同一份数据生成 user 消息 ------------
  // URL 发生展示最小化时保存原始完整 URL 的取证副本（审计 F01）
  const rawUrlArtifactId =
    displayUrl !== staticReport.normalizedUrl
      ? await preserveRawUrlArtifact(staticReport.normalizedUrl, options, services, warnings)
      : undefined;
  const ctx: ScanContext = {
    displayUrl,
    registrableDomain: staticReport.registrableDomain,
    staticFindings: staticReport.findings,
    staticScore: staticReport.score,
    redirectChain,
    redirectChainCaptured,
    pageTitle,
    pageText,
    forms,
    formsCaptured,
    externalScriptDomains,
    externalScriptSrcHosts,
    externalScriptsCaptured,
    visionAnswer,
    warnings,
    domCapturedAt: textEvidence?.capturedAt,
    documentGap,
    screenshot: shot && storedScreenshot
      ? {
          capturedAt: shot.capturedAt,
          width: shot.width,
          height: shot.height,
          artifactId: storedScreenshot.id,
        }
      : undefined,
    rawUrlArtifactId,
  };

  // ---- 知识库初始核验（离线只读）：主域归属 / 第三方目标域 / 相似案例 --------
  const knowledge = buildInitialKnowledgeState(ctx, services);
  ctx.knowledge = knowledge;

  const builtEvidence = buildEvidence(ctx);
  // 证据池同 ID 防撞兜底（审计 F11）：同 ID 同内容合并；同 ID 不同内容改名并可见报警
  const { evidence: pooledEvidence, conflicts: evidenceIdConflicts } = mergeEvidenceIdCollisions(
    builtEvidence.evidence,
  );
  const evidence = pooledEvidence;
  if (evidenceIdConflicts.length > 0) {
    evidence.push({
      id: "ev-evidence-conflicts",
      type: "text",
      capturedAt: new Date().toISOString(),
      source: "orchestrator:evidence-pool",
      locator: "evidence pool",
      excerpt:
        `证据池出现同 ID 不同内容的冲突（生成侧缺陷，请上报修复），已自动改名保留两条避免覆盖：` +
        evidenceIdConflicts.join("；"),
    });
  }
  const analyzerInput = builtEvidence.analyzerInput;
  let evidenceIds = new Set(evidence.map((e) => e.id));
  let knowledgeIds = new Set(evidence.filter((e) => e.type === "knowledge").map((e) => e.id));

  const messages: ChatMessage[] = [
    { role: "system", content: analyzerSystemPrompt() },
    { role: "user", content: buildAnalyzerUserMessage(analyzerInput) },
  ];

  let assessment: Assessment | null = null;
  let failure: string | undefined;
  let pendingUnsupported: AssessmentParseResult | undefined;
  /** 首次成功解析出的评估：补证轮启动过时必须保留，补证失败也不丢第一次有效分析 */
  let firstParsedAssessment: Assessment | undefined;
  let supplementUsed = false;
  const maxTurns = options.analyzerTurns ?? 2;
  for (let attempt = 1; attempt <= maxTurns && !assessment; attempt += 1) {
    throwIfAborted();
    let content: string;
    try {
      const res = await services.chat(messages, { temperature: 0.2, maxTokens: analyzerMaxTokens(), signal: options.signal });
      throwIfAborted();
      content = res.content;
    } catch (err) {
      throwIfAborted();
      failure = `主分析器调用失败：${errMsg(err)}`;
      if (pendingUnsupported && !firstParsedAssessment) {
        assessment = finalizeUnsupportedFindings(
          pendingUnsupported.assessment,
          pendingUnsupported.unsupportedFindingCount,
          pendingUnsupported.unsupportedRisk,
        );
        assessment.gaps.push(`无依据结论修复轮未能完成：${failure}`);
        assessment.summary = `${assessment.summary} 修复分析未能完成，结果需要人工复核。`;
      }
      break;
    }
    const parsed = parseAssessment(content, evidenceIds, knowledgeIds);
    if (!parsed) {
      if (attempt < maxTurns) {
        // 输出不可解析：在 messages 末尾追加一条纠偏 user 消息，重试一次
        messages.push({ role: "user", content: RETRY_HINT });
      } else {
        failure = supplementUsed
          ? "知识补证轮输出无法解析为合法 JSON（保留补证前的分析结果）"
          : maxTurns === 1
            ? "主分析器单轮输出无法解析为合法 JSON（JSON 损坏或 risk 枚举非法）"
            : "主分析器两次输出均无法解析为合法 JSON（JSON 损坏或 risk 枚举非法）";
      }
      continue;
    }

    if (attempt === 1 && !supplementUsed && maxTurns > 1 && (options.supplementEnabled ?? true)) {
      // 有界知识补证：gaps 指向知识核验且确有新证据可补时启动，占用第二次调用额度。
      // 若首次输出同时有无依据结论，补证与修复合并进同一次重分析。
      const supplement = buildKnowledgeSupplement(ctx, knowledge, services, parsed.assessment);
      if (supplement.length > 0) {
        supplementUsed = true;
        firstParsedAssessment = parsed.assessment;
        const appendedAt = new Date().toISOString();
        for (const draft of supplement) {
          evidence.push({
            id: draft.id,
            type: "knowledge",
            capturedAt: appendedAt,
            source: draft.source,
            locator: draft.locator,
            excerpt: draft.summary,
          });
        }
        analyzerInput.knowledge = [
          ...(analyzerInput.knowledge ?? []),
          ...supplement.map(({ id, summary }) => ({ id, summary })),
        ];
        evidenceIds = new Set(evidence.map((e) => e.id));
        knowledgeIds = new Set(evidence.filter((e) => e.type === "knowledge").map((e) => e.id));
        const needsRepair = parsed.unsupportedFindingCount > 0 || parsed.unsupportedRisk;
        if (needsRepair) pendingUnsupported = parsed;
        // 重建完整 user 消息：模型必须看到含补证证据摘录的更新版证据清单，才能绑定引用
        messages[1] = { role: "user", content: buildAnalyzerUserMessage(analyzerInput) };
        messages.push({
          role: "user",
          content:
            `【补证轮】已按你上一次输出的 gaps/unknowns 补充知识库证据：${supplement.map((s) => s.id).join("、")}（已并入上方证据清单）。` +
            (needsRepair ? `\n\n${FINDING_REPAIR_HINT}` : "") +
            "\n请基于更新后的完整证据清单重新输出完整 JSON。",
        });
        continue;
      }
    }

    if ((parsed.unsupportedFindingCount > 0 || parsed.unsupportedRisk) && attempt < maxTurns && !supplementUsed) {
      // 单次有界修复；无论此前是否遇到解析错误，总主分析调用数不超过两次。
      pendingUnsupported = parsed;
      messages.push({ role: "user", content: FINDING_REPAIR_HINT });
      continue;
    }

    assessment = finalizeUnsupportedFindings(
      parsed.assessment,
      parsed.unsupportedFindingCount,
      parsed.unsupportedRisk,
    );
    if ((parsed.unsupportedFindingCount > 0 || parsed.unsupportedRisk) && attempt > 1 && pendingUnsupported) {
      pendingUnsupported = undefined;
    }
  }

  if (!assessment && firstParsedAssessment) {
    // 补证轮调用失败/输出不可解析：保留第一次有效分析，补证未完成如实写入 gaps
    assessment = pendingUnsupported
      ? finalizeUnsupportedFindings(
          pendingUnsupported.assessment,
          pendingUnsupported.unsupportedFindingCount,
          pendingUnsupported.unsupportedRisk,
        )
      : firstParsedAssessment;
    const reason = failure ?? "补证轮未返回可解析且有依据的完整输出";
    assessment.gaps.push(`知识补证轮未能完成：${reason}`);
    assessment.summary = `${assessment.summary} 补证分析未能完成，结果基于补证前证据，需要人工复核。`;
    failure = reason;
  } else if (!assessment && pendingUnsupported) {
    assessment = finalizeUnsupportedFindings(
      pendingUnsupported.assessment,
      pendingUnsupported.unsupportedFindingCount,
      pendingUnsupported.unsupportedRisk,
    );
    const reason = failure ?? "修复轮仍未返回可解析且有依据的完整输出";
    assessment.gaps.push(`无依据结论修复轮未能完成：${reason}`);
    assessment.summary = `${assessment.summary} 修复分析未能完成，结果需要人工复核。`;
    failure = reason;
  }

  if (assessment && !failure) {
    emitStep(
      STEP_ANALYZER,
      "completed",
      `风险=${assessment.risk}，findings=${assessment.findings.length} 条，充分度=${assessment.evidenceSufficiency}`,
    );
  } else if (assessment) {
    emitStep(STEP_ANALYZER, "failed", undefined, failure);
  } else {
    emitStep(STEP_ANALYZER, "failed", undefined, failure);
    assessment = fallbackAssessment(ctx, failure ?? "主分析器未产出可用结论");
  }

  // ---- 发送前的服务端裁决：主文档不可核验时，模型的低风险不能覆盖 ----------
  const adjudicated = adjudicateDocumentGap(assessment, ctx);
  evidence.push(...adjudicated.extraEvidence);
  if (adjudicated.overridden) {
    emitStep(
      STEP_ANALYZER,
      "partial",
      undefined,
      `模型给出 ${assessment.risk}，但主文档没有可核验内容，服务端已改判为 unknown`,
    );
  }
  assessment = adjudicated.assessment;

  // ---- 组装快照 + 校验 ----------------------------------------------------
  const artifactIds = [
    ...(ctx.screenshot ? [ctx.screenshot.artifactId] : []),
    ...(ctx.rawUrlArtifactId ? [ctx.rawUrlArtifactId] : []),
  ];
  return finalizeSnapshot(
    buildSnapshot(
      { displayUrl, registrableDomain: staticReport.registrableDomain },
      assessment,
      coverage,
      evidence,
      artifactIds,
      knowledge.knowledgeVersion || KNOWLEDGE_VERSION,
    ),
    emitStep,
  );
}
