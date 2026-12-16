/**
 * 国赛配对实验 · 运行器（docs/national-deepseek-retest.md）
 *
 * 用法：
 *   node --env-file=.env eval/experiments/run-paired.mjs --set formal|debug [--samples id,id]
 *       [--out 批次名] [--max-text 100] [--max-vision 30] [--max-tokens 6000] [--timeout 180] [--overwrite]
 *       [--fake-model 回复脚本.mjs] [--with-no-supplement]
 *
 * --with-no-supplement：额外产出「C 去补证」组，用于单独衡量第二轮知识补证的贡献。
 *
 * 首轮答复复用（审核 2026-12-13 P2）：C 组先运行，其首次分析的请求与答复按请求指纹留存；
 * B 组（及去补证组）的首次请求与 C 逐字一致时直接复用这份答复，不再独立调用模型。
 * 这样两组的差别只来自第二轮，不会混入首轮采样的随机性。首次请求对不上的样本仍各调各的，并标配对失败。
 *
 * --fake-model：离线试跑，不调用真实模型。回复脚本默认导出一个函数，入参为
 * { sampleId, group, turn, messages, prompt, kind: "chat" | "vision" }，返回字符串作为模型输出。
 * 这类结果在 run-meta.json 标注 models.mode=fake，不得当作真实成绩。
 *
 * 与旧五组实验（run-group.mjs）的区别：
 *   - 这里的 B 组是「同一工作流、主分析只调用一次」（runScan 的 analyzerTurns=1），
 *     与 C 组共用一次采集、一次视觉结果和完全相同的首次分析请求；
 *   - 旧实验的 B 是裸多模态模型（BARE_MODEL_PROMPT），两者不可比。旧结果不受本文件影响。
 *
 * 每个样本的流程：采集一次 → 视觉一次（缓存）→ C 组两轮 → B 组一轮 → A 组规则。
 * B/C 的首次请求各算一个哈希，不一致的样本标「配对失败」。
 *
 * 纪律：
 * - 结果逐样本增量落盘 results/national-<批次>/{A,B,C}.jsonl；原始请求与响应留档到 raw/；
 * - 预算：文本与视觉调用计数跨组累计，超限即停并如实记录（退出码 3）；有样本出错退出码 4；
 * - 所有阈值与样本清单来自 config.mjs（跑前写死）；run-meta.json 记录应用版本、样本校验值与模型参数。
 * - 参数全部验证通过之后才允许任何写入；--out 只接受单段目录名，已存在默认拒绝覆盖，
 *   显式 --overwrite 时整个批次目录重建（上一轮的组、原始留档、评审案例包都不保留）。
 */

import { appendFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import os from "node:os";

import { runScan } from "../../lib/agent/orchestrator.ts";
import { chat as realChat, visionChat as realVisionChat } from "../../lib/models.ts";
import { validateSnapshot } from "../../lib/evidence/validate.ts";
import { analyzeUrlStatic } from "../../lib/tools/url-static.ts";
import { KNOWLEDGE_VERSION } from "../../lib/knowledge/index.ts";
import { PROMPT_VERSION } from "../../lib/prompts/analyzer.ts";

import {
  CATEGORY_EXPECT,
  DEFAULT_BUDGET,
  GROUP_A_RULE,
  NATIONAL_DEBUG,
  NATIONAL_FORMAL_IDS,
  NATIONAL_GROUPS,
} from "./config.mjs";
import { loadDataset } from "./dataset.mjs";
import { startFixtureServer } from "./fixture-server.mjs";
import {
  parseFinitePositiveInt,
  parseFlagArgs,
  resolveIsolatedDir,
  runnerExitCode,
  validateIsolationSegment,
} from "./guards.mjs";
import { createLocalFetcher } from "./local-fetcher.mjs";
import { classify, findingSupport } from "./metrics.mjs";
import { buildNationalTable } from "./national-table.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, "..", "..");
const GROUP_KEYS = ["A", "B", "C"];
const ANALYZER_STEP = "gate3-analyzer";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const parsed = parseFlagArgs(argv, {
    valueKeys: ["set", "samples", "out", "max-text", "max-vision", "max-tokens", "timeout", "fake-model"],
    booleanKeys: ["overwrite", "with-no-supplement"],
    flagsLabel: "run-paired",
  });
  return {
    set: parsed.args.set ?? null,
    samples: parsed.args.samples ?? null,
    out: parsed.args.out ?? null,
    maxText: parsed.args["max-text"] ?? DEFAULT_BUDGET.text,
    maxVision: parsed.args["max-vision"] ?? DEFAULT_BUDGET.vision,
    maxTokens: parsed.args["max-tokens"] ?? null,
    timeoutSec: parsed.args.timeout ?? "180",
    fakeModel: parsed.args["fake-model"] ?? null,
    // 布尔参数在 parseFlagArgs 的返回值里位于 args 下；原来读的是 parsed.overwrite，恒为 false，
    // --overwrite 一直无效，同名批次永远「拒绝覆盖」
    overwrite: parsed.args.overwrite === true,
    withNoSupplement: parsed.args["with-no-supplement"] === true,
    error: parsed.error,
  };
}

const args = parseArgs(process.argv.slice(2));
const usage =
  "用法：node --env-file=.env eval/experiments/run-paired.mjs --set <formal|debug> [--samples id,id] " +
  "[--out 批次名] [--max-text 300] [--max-vision 100] [--max-tokens 6000] [--timeout 180] [--overwrite] [--fake-model 回复脚本.mjs] [--with-no-supplement]";
if (args.error) {
  console.error(args.error);
  console.error(usage);
  process.exit(2);
}
if (args.samples === null && args.set !== "formal" && args.set !== "debug") {
  console.error("--set 必须是 formal 或 debug（或改用 --samples 指定样本）");
  console.error(usage);
  process.exit(2);
}
if (args.samples !== null && args.set !== null) {
  console.error("--set 与 --samples 只能用一个");
  process.exit(2);
}

const allSamples = loadDataset();
const sampleById = new Map(allSamples.map((s) => [s.id, s]));

/** 样本选择：按 ID，不依赖数据集默认排序 */
function resolveSamples() {
  if (args.samples !== null) {
    const ids = args.samples.split(",").map((id) => id.trim()).filter((id) => id.length > 0);
    if (ids.length === 0 || new Set(ids).size !== ids.length) {
      throw new Error("--samples 不能为空且不能重复");
    }
    const missing = ids.filter((id) => !sampleById.has(id));
    if (missing.length > 0) throw new Error(`--samples 含不存在的样本：${missing.join(", ")}`);
    return ids.map((sampleId) => ({ sampleId, checkpoint: null, check: null }));
  }
  if (args.set === "formal") {
    return NATIONAL_FORMAL_IDS.map((sampleId) => ({ sampleId, checkpoint: null, check: null }));
  }
  return NATIONAL_DEBUG;
}

// 以下全部验证通过之前，不允许发生任何 mkdir/write
let selection;
let maxText;
let maxVision;
let maxTokens;
let timeoutMs;
let outSegment;
let fakeReply = null;
try {
  if (args.fakeModel !== null) {
    const loaded = await import(pathToFileURL(path.resolve(args.fakeModel)).href);
    if (typeof loaded.default !== "function") throw new Error("--fake-model 脚本必须默认导出一个函数");
    fakeReply = loaded.default;
  }
  selection = resolveSamples();
  maxText = parseFinitePositiveInt(args.maxText, "--max-text");
  maxVision = parseFinitePositiveInt(args.maxVision, "--max-vision");
  if (args.maxTokens !== null) maxTokens = parseFinitePositiveInt(args.maxTokens, "--max-tokens");
  timeoutMs = parseFinitePositiveInt(args.timeoutSec, "--timeout") * 1000;
  // 批次名由使用者提供：只接受单段目录名（不含路径分隔符、不是 . 或 ..），否则会写出 results 之外
  if (args.out !== null) {
    if (/[\\/]/.test(args.out) || args.out === "." || args.out === "..") throw new Error("--out 只接受单段目录名");
    validateIsolationSegment(args.out, "--out");
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  outSegment = `national-${args.out ?? `${args.set ?? "custom"}-${stamp}`}`;
  validateIsolationSegment(outSegment, "--out");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error(usage);
  process.exit(2);
}

/** 实际产出的组：基础三组，按需追加「去补证」组 */
const NO_SUPPLEMENT_GROUP = "C-no-supplement";
const GROUPS = [...GROUP_KEYS, ...(args.withNoSupplement ? [NO_SUPPLEMENT_GROUP] : [])];
/** 调用模型的组，C 必须最先运行：共享采集、视觉和首轮答复都由它产生 */
const MODEL_GROUPS = ["C", "B", ...(args.withNoSupplement ? [NO_SUPPLEMENT_GROUP] : [])];

const RESULTS_DIR = resolveIsolatedDir(path.join(HERE, "results"), outSegment);
const RAW_DIR = path.join(RESULTS_DIR, "raw");
const SNAPSHOT_DIR = path.join(RESULTS_DIR, "snapshots");
const groupPath = (group) => path.join(RESULTS_DIR, `${group}.jsonl`);
if (!args.overwrite && existsSync(RESULTS_DIR)) {
  console.error(`目标产物已存在，拒绝覆盖：${RESULTS_DIR}（如确要覆盖请显式加 --overwrite）`);
  process.exit(2);
}
// 显式覆盖时整个批次目录重建，一个批次目录只对应一次运行。只清掉本轮会写的文件是不够的：
// 上一轮带 --with-no-supplement 跑出的 C-no-supplement.jsonl 会被汇总表当成本轮的组，
// 上一轮打出的评审案例包也可能被评审导入。目录已由 resolveIsolatedDir 限定在 results/ 之内
if (args.overwrite) rmSync(RESULTS_DIR, { recursive: true, force: true });
mkdirSync(RAW_DIR, { recursive: true });
mkdirSync(SNAPSHOT_DIR, { recursive: true });
for (const g of GROUPS) writeFileSync(groupPath(g), "");

// ---------------------------------------------------------------------------
// 应用版本与批次登记（冻结时随结果一并留档）
// ---------------------------------------------------------------------------

function git(cmd) {
  try {
    return execSync(`git ${cmd}`, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const startedAt = new Date().toISOString();
const sampleChecksum = sha256(
  selection
    .map(({ sampleId }) => {
      const s = sampleById.get(sampleId);
      return `${sampleId}\u0000${s.url}\u0000${sha256(s.html)}\u0000${s.expectRisk}\n`;
    })
    .join(""),
);

function writeRunMeta(finished) {
  const dirtyFiles = (git("status --porcelain --untracked-files=no") ?? "").split("\n").filter(Boolean);
  writeFileSync(
    path.join(RESULTS_DIR, "run-meta.json"),
    `${JSON.stringify(
      {
        batch: outSegment,
        set: args.set ?? "custom",
        startedAt,
        ...(finished ? { finishedAt: new Date().toISOString() } : {}),
        app: {
          gitSha: git("rev-parse HEAD"),
          gitBranch: git("rev-parse --abbrev-ref HEAD"),
          dirty: dirtyFiles.length > 0,
          dirtyFiles,
        },
        versions: { prompt: PROMPT_VERSION, knowledge: KNOWLEDGE_VERSION, reportSchema: "1.0" },
        models: {
          text: process.env.VERIPAGE_TEXT_MODEL ?? "(未设置)",
          vision: process.env.VERIPAGE_VISION_MODEL ?? "(未设置)",
          thinking: process.env.VERIPAGE_MODEL_THINKING ?? "(服务端默认)",
          analyzerMaxTokens: maxTokens ?? process.env.VERIPAGE_ANALYZER_MAX_TOKENS ?? "6000",
          maxTokensOverride: maxTokens,
          retries: "models.ts 默认（网络错误 / 5xx 重试 1 次，300ms 退避）",
          mode: fakeReply ? "fake" : "real",
          returned: [...new Set(returnedModels)].sort(),
        },
        params: { timeoutMs, maxText, maxVision },
        ...(modelFailures.length > 0 ? { modelFailures } : {}),
        samples: {
          count: selection.length,
          ids: selection.map((s) => s.sampleId),
          checksum: sampleChecksum,
          source:
            args.set === "debug"
              ? "现有数据集按复测清单检查点选样（非 paired-fixtures.mjs）"
              : args.set === "formal"
                ? "复测清单正式 24 例"
                : "--samples 指定",
        },
        runtime: { node: process.version, platform: `${os.platform()} ${os.release()}`, hostname: os.hostname() },
      },
      null,
      2,
    )}\n`,
  );
}

const returnedModels = new Set();
const modelFailures = [];
writeRunMeta(false);

// ---------------------------------------------------------------------------
// 数据集 + fixture 服务 + 共享采集 / 视觉缓存
// ---------------------------------------------------------------------------

const fixtureSamples = selection.map(({ sampleId }) => sampleById.get(sampleId));
const sampleByUrl = new Map(fixtureSamples.map((s) => [s.url, s]));
const server = await startFixtureServer(allSamples);
const fetcher = createLocalFetcher({
  baseUrl: server.baseUrl,
  sampleByUrl,
  withScreenshot: true,
  timeoutMs: Math.min(timeoutMs, 60_000),
});

/** 当前样本的首次分析答复，按请求指纹索引；每个样本开始时清空 */
let firstTurnReplay = new Map();

/** 一个样本只采集一次；B/C 两组拿同一份结果 */
const pageCache = new Map();
const pageMs = new Map();
async function cachedFetchPage(url) {
  if (pageCache.has(url)) return pageCache.get(url);
  const started = Date.now();
  const page = await fetcher.fetchPage(url);
  pageMs.set(url, Date.now() - started);
  pageCache.set(url, page);
  return page;
}

// ---------------------------------------------------------------------------
// 模型调用计数 / 预算
// ---------------------------------------------------------------------------

const limits = { text: maxText, vision: maxVision };
const counters = { text: 0, vision: 0, promptTokens: 0, completionTokens: 0, finishLength: 0, errors: [] };
let budgetStopped = false;

function noteBudget(kind) {
  if (counters[kind] >= limits[kind]) {
    budgetStopped = true;
    throw new Error(`BUDGET_${kind.toUpperCase()}_EXCEEDED（已达本批次上限 ${limits[kind]}）`);
  }
}

function noteUsage(res) {
  counters.promptTokens += res.usage?.promptTokens ?? 0;
  counters.completionTokens += res.usage?.completionTokens ?? 0;
  if (res.finishReason === "length") counters.finishLength += 1;
  if (typeof res.model === "string") returnedModels.add(res.model);
}

/** 离线试跑时由回复脚本代替真实模型；不产生任何网络请求 */
const currentRun = { sampleId: null, group: null, chatTurn: 1 };
const fakeResult = (kind, turn, messages, prompt) => ({
  content: fakeReply({ ...currentRun, kind, turn, messages, prompt }),
  toolCalls: [],
  finishReason: "stop",
  usage: { promptTokens: 100, completionTokens: 50 },
  model: "fake-model",
});

/** 模型调用失败（鉴权、额度、网络、超时）。这类失败会形成降级报告，但不算一次有效跑分 */
function noteModelFailure(kind, err) {
  if (budgetStopped) return;
  modelFailures.push({
    sampleId: currentRun.sampleId,
    group: currentRun.group,
    kind,
    message: err instanceof Error ? err.message : String(err),
  });
}

const countedChat = async (messages, opts = {}, turn = currentRun.chatTurn) => {
  noteBudget("text");
  counters.text += 1;
  let res;
  try {
    res = fakeReply ? fakeResult("chat", turn, messages) : await realChat(messages, opts);
  } catch (err) {
    noteModelFailure("chat", err);
    throw err;
  }
  noteUsage(res);
  return res;
};

/** 同一张截图只做一次视觉核验，B/C 共用结果与耗时 */
const visionCache = new Map();
let sharedVisionMs = 0;
async function countedVisionChat(prompt, imageBase64, opts = {}) {
  const key = sha256(`${prompt}\n${imageBase64}`);
  const cached = visionCache.get(key);
  if (cached) return cached;
  noteBudget("vision");
  counters.vision += 1;
  const started = Date.now();
  let res;
  try {
    res = fakeReply ? fakeResult("vision", 1, [], prompt) : await realVisionChat(prompt, imageBase64, opts);
  } catch (err) {
    noteModelFailure("vision", err);
    throw err;
  }
  sharedVisionMs += Date.now() - started;
  noteUsage(res);
  visionCache.set(key, res);
  return res;
}

/** S0 放行桩：fixture 全在 127.0.0.1，真实 S0 会拒绝回环地址（实验壳偏离，须在结果里写明） */
const allowGuard = async () => ({ allowed: true, resolvedIps: ["127.0.0.1"] });

const withMaxTokens = (opts) => (maxTokens ? { ...opts, maxTokens } : opts);

// ---------------------------------------------------------------------------
// 各组 runner
// ---------------------------------------------------------------------------

/** A 组：黑名单 + 闸门①静态规则，不调模型、不访问页面 */
function runGroupA(sample, blacklist) {
  const report = analyzeUrlStatic(sample.url);
  const host = new URL(sample.url).hostname.toLowerCase();
  const blacklistHit = blacklist.has(host);
  const ruleHit = report.findings.some((f) => f.weight >= GROUP_A_RULE.suspiciousMinWeight);
  const risk = blacklistHit ? GROUP_A_RULE.blacklistRisk : ruleHit ? "suspicious" : GROUP_A_RULE.defaultRisk;
  return {
    risk,
    detail: {
      decision: blacklistHit ? "blacklist" : ruleHit ? "rule" : "default",
      blacklistHit,
      staticScore: report.score,
      staticFindings: report.findings.map((f) => ({ id: f.id, weight: f.weight })),
    },
  };
}

/** 发给模型的参数（去掉取消信号，它不属于请求内容） */
function modelOptions(opts) {
  const rest = { ...opts };
  delete rest.signal;
  return rest;
}

/** 首次请求的指纹：只取真正发给模型的内容与参数 */
function requestFingerprint(call) {
  return sha256(JSON.stringify({ messages: call.messages, opts: modelOptions(call.opts) }));
}

/**
 * 内存产物库：线上检测会把截图存成短期证据产物再进报告（ev-screenshot 带 artifactId）。
 * 实验里用同一接口把它接住，快照结构与线上一致，之后可直接打包成案例包。
 */
const artifactStore = new Map();
const saveArtifact = async (taskId, token, bytes, metadata) => {
  const id = randomUUID();
  const buffer = Buffer.from(bytes);
  artifactStore.set(id, { taskId, token, bytes: buffer, metadata, byteLength: buffer.byteLength });
  return {
    id,
    taskId,
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    mediaType: metadata.mediaType,
    ...(metadata.mediaType === "image/png" ? { width: metadata.width, height: metadata.height } : {}),
    byteLength: buffer.byteLength,
  };
};

async function runModelGroup(group, sample) {
  const calls = [];
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const taskId = `national-${group}-${sample.id}-${randomUUID()}`;

  const recordingChat = async (messages, opts = {}) => {
    // 编排器会在两轮之间修改 messages 数组，必须在调用当下留档
    const record = { messages: structuredClone(messages), opts: withMaxTokens(opts) };
    calls.push(record);
    // 轮次按发出的请求计：被复用的首轮也占一轮，否则模拟模型会把它后面的纠偏当成首轮
    const turn = currentRun.chatTurn++;
    // 首次分析与 C 组同一请求时复用 C 的答复，不再独立采样
    const fingerprint = requestFingerprint(record);
    const replay = calls.length === 1 ? firstTurnReplay.get(fingerprint) : undefined;
    if (replay) {
      record.response = { ...replay.response, replayed: true };
      return replay.res;
    }
    try {
      const res = await countedChat(messages, withMaxTokens({ ...opts, signal: controller.signal }), turn);
      record.response = {
        content: res.content,
        finishReason: res.finishReason ?? null,
        usage: res.usage ?? null,
        model: res.model ?? null,
        replayed: false,
      };
      if (calls.length === 1) firstTurnReplay.set(fingerprint, { res, response: record.response });
      return res;
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
  };

  const started = Date.now();
  currentRun.sampleId = sample.id;
  currentRun.group = group;
  currentRun.chatTurn = 1;
  try {
    const snapshot = await runScan(sample.url, () => undefined, {
      signal: controller.signal,
      analyzerTurns: group === "B" ? 1 : 2,
      supplementEnabled: group !== NO_SUPPLEMENT_GROUP,
      artifactSession: { taskId, token: `token-${taskId}` },
      services: {
        guard: allowGuard,
        saveArtifact,
        fetchPage: (url) => cachedFetchPage(url),
        visionChat: (prompt, image, opts = {}) =>
          countedVisionChat(prompt, image, withMaxTokens({ ...opts, signal: controller.signal })),
        chat: recordingChat,
      },
    });
    return { snapshot, calls, latencyMs: Date.now() - started };
  } catch (err) {
    return { error: timedOut ? `超过单组时限 ${timeoutMs}ms` : err instanceof Error ? err.message : String(err), calls, latencyMs: Date.now() - started, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 主循环（逐样本增量落盘）
// ---------------------------------------------------------------------------

const records = Object.fromEntries(GROUPS.map((g) => [g, []]));
const blacklist = new Set(allSamples.filter((s) => s.blacklist).map((s) => new URL(s.url).hostname.toLowerCase()));
const rel = (file) => path.relative(RESULTS_DIR, file).split(path.sep).join("/");

console.log(
  `=== 国赛配对实验 ${outSegment}：${selection.length} 例，预算 text≤${maxText} vision≤${maxVision}，单组时限 ${timeoutMs / 1000}s ===`,
);
console.log(`    fixture: ${server.baseUrl}（本地，无外网请求）`);
console.log(`    应用: ${git("rev-parse HEAD") ?? "(未知)"}${git("status --porcelain --untracked-files=no") ? "（有未提交改动）" : ""}`);

function baseRecord(group, entry, status) {
  const sample = sampleById.get(entry.sampleId);
  return {
    group,
    sampleId: entry.sampleId,
    ...(entry.checkpoint ? { checkpoint: entry.checkpoint, check: entry.check } : {}),
    category: sample.category,
    groupField: sample.group,
    url: sample.url,
    expectRisk: sample.expectRisk,
    expect: CATEGORY_EXPECT[sample.category],
    blacklist: sample.blacklist,
    status,
  };
}

function stoppedRecord(group, entry) {
  return { ...baseRecord(group, entry, "budget-stopped"), risk: null, latencyMs: 0, calls: { chat: 0, vision: 0 }, tokens: { prompt: 0, completion: 0 } };
}

function persistRaw(group, sampleId, calls) {
  const files = [];
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i];
    const file = path.join(RAW_DIR, `${sampleId}-${group}-${i + 1}.json`);
    const opts = modelOptions(call.opts);
    writeFileSync(
      file,
      `${JSON.stringify({
        sampleId,
        group,
        turn: i + 1,
        request: { messages: call.messages, opts },
        response: {
          content: call.response?.content ?? null,
          finishReason: call.response?.finishReason ?? null,
          usage: call.response?.usage ?? null,
          model: call.response?.model ?? null,
        },
        error: call.error ?? null,
      })}\n`,
    );
    files.push(rel(file));
  }
  return files;
}

for (let i = 0; i < selection.length; i += 1) {
  const entry = selection[i];
  const sample = sampleById.get(entry.sampleId);
  const tag = `[${String(i + 1).padStart(2)}/${selection.length}] ${entry.sampleId.padEnd(22)}`;

  // 预算预估：每样本最多 1 视觉 + 3 文本（B 1 次 + C 2 次）；超出即停，不偷偷降质量
  if (counters.vision + 1 > maxVision || counters.text + 3 > maxText) {
    budgetStopped = true;
    console.log(`!! 预算上限将超（text ${counters.text}/${maxText}，vision ${counters.vision}/${maxVision}），停止本批次`);
    for (let j = i; j < selection.length; j += 1) {
      for (const g of GROUPS) {
        const record = stoppedRecord(g, selection[j]);
        appendFileSync(groupPath(g), `${JSON.stringify(record)}\n`);
        records[g].push(record);
      }
    }
    break;
  }

  // 共享采集：C 组先跑，采集耗时记在它身上
  const before = { text: counters.text, vision: counters.vision, promptTokens: counters.promptTokens, completionTokens: counters.completionTokens, finishLength: counters.finishLength };
  const visionBefore = sharedVisionMs;
  firstTurnReplay = new Map();
  const runs = {};
  for (const g of MODEL_GROUPS) {
    const beforeGroup = { text: counters.text, promptTokens: counters.promptTokens, completionTokens: counters.completionTokens, finishLength: counters.finishLength };
    const run = await runModelGroup(g, sample);
    runs[g] = {
      ...run,
      callsMade: { chat: counters.text - beforeGroup.text, vision: 0 },
      tokens: { prompt: counters.promptTokens - beforeGroup.promptTokens, completion: counters.completionTokens - beforeGroup.completionTokens },
      finishLength: counters.finishLength - beforeGroup.finishLength,
    };
  }
  const visionUsed = counters.vision - before.vision;
  const collectionMs = pageMs.get(sample.url) ?? 0;

  // 配对检查：其余模型组的首次请求必须与 C 逐字一致
  const cOk = runs.C.snapshot && runs.C.calls.length > 0;
  const pairing = Object.fromEntries(
    MODEL_GROUPS.filter((g) => g !== "C").map((g) => {
      const own = runs[g];
      if (!cOk || !own.snapshot || own.calls.length === 0) {
        return [g, { paired: "n/a", reason: !cOk ? "C 组未发出主分析请求" : `${g} 组未发出主分析请求` }];
      }
      return requestFingerprint(own.calls[0]) === requestFingerprint(runs.C.calls[0])
        ? [g, { paired: "ok" }]
        : [g, { paired: "failed", reason: `${g} 与 C 的首次分析请求不一致` }];
    }),
  );
  const pairStates = MODEL_GROUPS.filter((g) => g !== "C").map((g) => pairing[g].paired);
  const paired = pairStates.every((v) => v === "ok") ? "ok" : pairStates.includes("failed") ? "failed" : "n/a";

  // 逐字段留档首次请求的输入清单，便于人工核对
  const firstInputs = {};
  for (const g of MODEL_GROUPS) {
    const first = runs[g].calls[0];
    if (first) firstInputs[g] = first.messages.map((m) => ({ role: m.role, chars: typeof m.content === "string" ? m.content.length : -1 }));
  }

  for (const g of GROUPS) {
    let record = baseRecord(g, entry, "ok");
    {
      const own = g === "A" ? { paired: "n/a" } : pairing[g] ?? pairing.B;
      record = { ...record, paired: own.paired, ...(own.reason ? { pairedReason: own.reason } : {}) };
    }
    if (g === "A") {
      const result = runGroupA(sample, blacklist);
      record = { ...record, risk: result.risk, latencyMs: { collection: 0, vision: 0, group: 0 }, calls: { chat: 0, vision: 0 }, tokens: { prompt: 0, completion: 0 }, aDetail: result.detail };
      appendFileSync(groupPath(g), `${JSON.stringify(record)}\n`);
      records[g].push(record);
      continue;
    }
    const run = runs[g];
    const rawIndex = persistRaw(g, entry.sampleId, run.calls);
    if (!run.snapshot) {
      counters.errors.push({ sampleId: entry.sampleId, group: g, message: run.error });
      record = {
        ...record,
        status: run.timedOut ? "timeout" : "error",
        risk: null,
        error: run.error,
        latencyMs: { collection: 0, vision: 0, group: run.latencyMs },
        calls: run.callsMade,
        tokens: run.tokens,
        rawIndex,
        firstInput: firstInputs[g] ?? null,
      };
    } else {
      const snapshot = run.snapshot;
      const assessment = snapshot.originalAssessment;
      const validation = validateSnapshot(snapshot);
      const snapshotFile = path.join(SNAPSHOT_DIR, `${entry.sampleId}-${g}.json`);
      writeFileSync(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
      // 截图随快照留存：按 artifactId 命名，与快照里的引用一一对应
      for (const artifactId of snapshot.artifactIds) {
        const stored = artifactStore.get(artifactId);
        if (stored?.metadata.mediaType !== "image/png") continue;
        writeFileSync(path.join(SNAPSHOT_DIR, `${entry.sampleId}-${g}-${artifactId}.png`), stored.bytes);
      }
      const coverage = Object.fromEntries(snapshot.coverage.map((c) => [c.step, c.state]));
      const analyzerState = snapshot.coverage.find((c) => c.step === ANALYZER_STEP)?.state;
      record = {
        ...record,
        risk: assessment.risk,
        sufficiency: assessment.evidenceSufficiency,
        // 模型失败与最终风险分别记录：模型没给出可用判断时，服务端仍可能形成 unknown 报告
        modelFailed: analyzerState === "failed",
        analyzerState,
        coverage,
        coverageReasons: Object.fromEntries(snapshot.coverage.filter((c) => c.reason).map((c) => [c.step, c.reason])),
        summary: assessment.summary,
        findings: assessment.findings.map((f) => ({ id: f.id, kind: f.kind, statement: f.statement, evidenceIds: f.evidenceIds })),
        evidenceIds: snapshot.evidence.map((e) => `${e.id}:${e.type}`),
        gaps: assessment.gaps,
        unknowns: assessment.unknowns,
        recommendedAction: assessment.recommendedAction,
        findingSupport: findingSupport(snapshot),
        validateOk: validation.ok,
        validateErrors: validation.errors,
        secondTurn:
          g !== "B"
            ? {
                called: run.calls.length > 1,
                // 第二轮追加的是我方自己的纠偏/补证提示，不属于模型输出，可留档
                prompt: run.calls.length > 1 ? String(run.calls[1].messages.at(-1).content).slice(0, 160) : null,
                addedEvidenceIds: snapshot.evidence.filter((e) => e.id.startsWith("ev-knowledge-sup-")).map((e) => e.id),
              }
            : { called: false, prompt: null, addedEvidenceIds: [] },
        latencyMs: {
          collection: g === "C" ? collectionMs : 0,
          vision: g === "C" && visionUsed > 0 ? sharedVisionMs - visionBefore : 0,
          group: run.latencyMs,
        },
        calls: { ...run.callsMade, vision: g === "C" ? visionUsed : 0 },
        tokens: run.tokens,
        finishLength: run.finishLength,
        firstInput: firstInputs[g] ?? null,
        firstRequestHash: run.calls.length > 0 ? requestFingerprint(run.calls[0]) : null,
        // 首次分析是否复用了 C 组同一请求的答复
        firstTurnReplayed: run.calls[0]?.response?.replayed === true,
        rawIndex,
        snapshot: rel(snapshotFile),
      };
    }
    appendFileSync(groupPath(g), `${JSON.stringify(record)}\n`);
    records[g].push(record);
  }

  const describe = (g) => {
    const r = records[g].at(-1);
    return `${g}=${r.status === "ok" ? String(r.risk).padEnd(20) : `${r.status}`.padEnd(20)}`;
  };
  console.log(
    `${tag} ${describe("A")} ${describe("B")} ${describe("C")} 配对=${paired} 采集 ${(collectionMs / 1000).toFixed(1)}s ` +
      `C ${(runs.C.latencyMs / 1000).toFixed(1)}s B ${(runs.B.latencyMs / 1000).toFixed(1)}s 调用 text+${counters.text - before.text} vision+${visionUsed}`,
  );
  for (const g of MODEL_GROUPS.filter((x) => x !== "C")) {
    if (pairing[g].reason) console.log(`    !! ${g}：${pairing[g].reason}`);
  }
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const finishedAt = new Date().toISOString();
for (const g of GROUPS) {
  const okRecords = records[g].filter((r) => r.status === "ok").map((r) => ({ ...r, sample: sampleById.get(r.sampleId) }));
  const byStatus = {};
  for (const r of records[g]) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  const summary = {
    group: g,
    label: NATIONAL_GROUPS[g].label,
    note: NATIONAL_GROUPS[g].note,
    analyzerTurns: g === "B" ? 1 : g === "A" ? null : 2,
    supplementEnabled: g === NO_SUPPLEMENT_GROUP ? false : g !== "A",
    firstTurnReplayed: records[g].filter((r) => r.firstTurnReplayed === true).length,
    batch: outSegment,
    startedAt,
    finishedAt,
    datasetSize: selection.length,
    completed: okRecords.length,
    byStatus,
    paired: g === "A" ? null : {
      ok: records[g].filter((r) => r.paired === "ok").length,
      reference: "与 C 组首次请求比对",
      failed: records[g].filter((r) => r.paired === "failed").length,
    },
    budgetStopped,
    budget: { text: maxText, vision: maxVision },
    verdicts: okRecords.map((r) => ({ sampleId: r.sampleId, ...classify(sampleById.get(r.sampleId), r.risk) })),
    latencyMs: {
      sharedCollection: g === "C" ? [...pageMs.values()] : [],
      sharedVision: g === "C" ? [sharedVisionMs] : [],
      analysis: records[g].filter((r) => r.status === "ok").map((r) => r.latencyMs.group),
    },
    errors: counters.errors.filter((e) => e.group === g),
  };
  writeFileSync(path.join(RESULTS_DIR, `${g}.summary.json`), `${JSON.stringify(summary, null, 2)}\n`);
}

writeRunMeta(true);
const table = buildNationalTable(RESULTS_DIR);
console.log(`=== 完成：${outSegment}，调用 text=${counters.text} vision=${counters.vision}，tokens ${counters.promptTokens}+${counters.completionTokens} ===`);
console.log(`    ${table.headline}`);
console.log(`    结果：${RESULTS_DIR}`);
if (counters.errors.length > 0) {
  console.log(`    !! ${counters.errors.length} 次运行出错，退出码 4`);
  for (const e of counters.errors) console.log(`       - ${e.sampleId} ${e.group}: ${e.message}`);
}
// 模型调用失败虽然会形成降级报告，但不是一次有效的跑分：必须以非零退出码暴露
if (modelFailures.length > 0) {
  console.log(`    !! ${modelFailures.length} 次模型调用失败（已按规则降级，本批次不能作为成绩），退出码 4；首个原因：${modelFailures[0].message}`);
}
await fetcher.close();
await server.close();
process.exit(runnerExitCode({ errorCount: counters.errors.length + modelFailures.length, budgetStopped }));
