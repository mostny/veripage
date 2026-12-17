/**
 * 通知截图对照评测运行器（docs/innovation-blueprint.md「同批样本对照评测」）
 * 运行：node --env-file=.env eval/experiments/run-notice.mjs --out <批次名> [--samples id,id]
 *      [--max-text 40] [--max-vision 40] [--max-notice 40] [--max-tokens 6000] [--timeout 180] [--overwrite]
 *      [--fake-model 回复脚本.mjs]
 *
 * 样本单位是「通知截图 + 二维码链接」（notice-set.mjs）。每个样本：
 *   1. 基线组 C：完整链接检测——采集一次 → 视觉一次 → 主分析两轮（与正式批次 C 组同一代码路径）；
 *   2. 蓝图组 C-notice：在 C 的同一份快照上追加通知核对——读一次通知截图，再走规则对照
 *      （lib/agent/notice-check.ts，与线上 /api/scan 走的是同一段代码）。
 * 两组只差「通知核对」这一步，配对是精确的。模型调用 = C 的调用 + 一次读图（解析不了时最多再一次）。
 *
 * 纪律：
 *   - 独立文件，不改动正式批次用的 run-paired.mjs / national-table.mjs；
 *   - fixture 全在 127.0.0.1，S0 访问边界用放行桩（实验壳偏离，写进 run-meta 与汇总表）；
 *   - `--fake-model` 的结果在 run-meta 标 models.mode=fake，不能当作真实成绩；
 *   - 以下参数校验全部通过之前，不创建任何目录、不写任何文件；
 *   - 每个样本开跑前先核对剩余预算，不够就把余下样本如实记为 budget-stopped，不在样本中途截断。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runScan } from "../../lib/agent/orchestrator.ts";
import { applyNoticeCheck, startNoticeReading } from "../../lib/agent/notice-check.ts";
import { chat as realChat, visionChat as realVisionChat } from "../../lib/models.ts";
import { validateSnapshot } from "../../lib/evidence/validate.ts";
import { KNOWLEDGE_VERSION } from "../../lib/knowledge/index.ts";
import { PROMPT_VERSION } from "../../lib/prompts/analyzer.ts";
import { NOTICE_MAX_TOKENS, NOTICE_PROMPT_VERSION } from "../../lib/prompts/notice.ts";

import { loadDataset } from "./dataset.mjs";
import { startFixtureServer } from "./fixture-server.mjs";
import { createLocalFetcher } from "./local-fetcher.mjs";
import { findingSupport } from "./metrics.mjs";
import { parseFinitePositiveInt, parseFlagArgs, resolveIsolatedDir, validateIsolationSegment } from "./guards.mjs";
import { NOTICE_SAMPLES, noticeImagePath } from "./notice-set.mjs";
import { buildNoticeTable } from "./notice-table.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const ANALYZER_STEP = "gate3-analyzer";
const VISION_STEP = "gate3-vision";
/**
 * 页面视觉这一步算不算「模型调用失败」。各状态的来源见 lib/agent/orchestrator.ts 闸门③的视觉段：
 * 调用抛错记成 skipped（原因以「视觉核验失败」开头）；返回空内容记成 partial；
 * 答复与页面采集不一致也记成 partial，但那是收到答复之后的证据告警，不是调用失败。
 * 「未采集到整页截图」的 skipped 是取证缺口。
 */
function visionCallFailed(step) {
  if (step.state === "failed") return true;
  if (step.state === "skipped") return !step.reason?.startsWith("未采集到整页截图");
  return step.state === "partial" && String(step.reason ?? "").includes("空内容");
}
const BASELINE_GROUP = "C";
const NOTICE_GROUP = "C-notice";
const DEFAULT_BUDGET = { text: 40, vision: 40, notice: 40 };
/** 一个样本最多需要的调用数：视觉 1 + 主分析 2 + 读图 2（首次解析不了时重试一次） */
const PER_SAMPLE_NEED = { text: 2, vision: 1, notice: 2 };

const usage = `用法：node --env-file=.env eval/experiments/run-notice.mjs --out <批次名> [--samples id,id]
  --out <批次名>        结果目录 results/notice-<批次名>/（单段目录名）
  --samples id,id       只跑这些通知样本（notice-set.mjs 里的 id）；缺省全部
  --max-text N          整批文本模型调用上限（默认 ${DEFAULT_BUDGET.text}）
  --max-vision N        整批页面视觉核验上限（默认 ${DEFAULT_BUDGET.vision}）
  --max-notice N        整批读图上限（默认 ${DEFAULT_BUDGET.notice}）
  --max-tokens N        覆盖模型的输出 token 上限
  --timeout 秒          单样本链接检测与读图的时限（默认 180）
  --overwrite           目标产物已存在时允许覆盖（raw/、snapshots/、case-packages/ 一并重建）
  --fake-model 脚本.mjs  离线试跑：脚本默认导出 ({ sampleId, kind, turn, prompt, signal }) => string，
                        kind 为 "chat"（主分析）、"vision"（页面视觉）、"notice"（读通知截图）；signal 是本次调用的取消信号`;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const rel = (file) => path.relative(REPO_ROOT, file).split(path.sep).join("/");
const pngSize = (buffer) => ({ width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) });

const args = (() => {
  const parsed = parseFlagArgs(process.argv.slice(2), {
    valueKeys: ["samples", "out", "max-text", "max-vision", "max-notice", "max-tokens", "timeout", "fake-model"],
    booleanKeys: ["overwrite"],
    flagsLabel: "run-notice",
  });
  return {
    samples: parsed.args.samples ?? null,
    out: parsed.args.out ?? null,
    fakeModel: parsed.args["fake-model"] ?? null,
    overwrite: parsed.args.overwrite === true,
    error: parsed.error,
    maxText: parsed.args["max-text"] ?? String(DEFAULT_BUDGET.text),
    maxVision: parsed.args["max-vision"] ?? String(DEFAULT_BUDGET.vision),
    maxNotice: parsed.args["max-notice"] ?? String(DEFAULT_BUDGET.notice),
    maxTokens: parsed.args["max-tokens"] ?? null,
    timeoutSec: parsed.args.timeout ?? "180",
  };
})();

// --- 参数校验：全部通过之前不允许任何 mkdir / write ------------------------------------------
let selection;
let limits;
let maxTokens;
let timeoutMs;
let outSegment;
let fakeReply = null;
try {
  if (args.error) throw new Error(args.error);
  if (args.fakeModel !== null) {
    const loaded = await import(pathToFileURL(path.resolve(args.fakeModel)).href);
    if (typeof loaded.default !== "function") throw new Error("--fake-model 脚本必须默认导出一个函数");
    fakeReply = loaded.default;
  }
  const byId = new Map(NOTICE_SAMPLES.map((sample) => [sample.id, sample]));
  if (args.samples !== null) {
    const ids = args.samples.split(",").map((id) => id.trim()).filter(Boolean);
    if (ids.length === 0) throw new Error("--samples 不能为空");
    if (new Set(ids).size !== ids.length) throw new Error("--samples 含重复 id");
    for (const id of ids) if (!byId.has(id)) throw new Error(`通知样本不存在：${id}`);
    selection = ids.map((id) => byId.get(id));
  } else selection = [...NOTICE_SAMPLES];
  limits = {
    text: parseFinitePositiveInt(args.maxText, "--max-text"),
    vision: parseFinitePositiveInt(args.maxVision, "--max-vision"),
    notice: parseFinitePositiveInt(args.maxNotice, "--max-notice"),
  };
  maxTokens = args.maxTokens === null ? null : parseFinitePositiveInt(args.maxTokens, "--max-tokens");
  timeoutMs = parseFinitePositiveInt(args.timeoutSec, "--timeout") * 1000;
  // 批次名由使用者提供：只接受单段目录名，否则会写出 results 之外
  if (args.out !== null) {
    if (/[\\/]/.test(args.out) || args.out === "." || args.out === "..") throw new Error("--out 只接受单段目录名");
    validateIsolationSegment(args.out, "--out");
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  outSegment = `notice-${args.out ?? `all-${stamp}`}`;
  validateIsolationSegment(outSegment, "批次目录名");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error(usage);
  process.exit(2);
}

const RESULTS_DIR = resolveIsolatedDir(path.join(HERE, "results"), outSegment);
const RAW_DIR = path.join(RESULTS_DIR, "raw");
const SNAPSHOT_DIR = path.join(RESULTS_DIR, "snapshots");
const CASE_DIR = path.join(RESULTS_DIR, "case-packages");
const groupPath = (group) => path.join(RESULTS_DIR, `${group}.jsonl`);
if (!args.overwrite && existsSync(groupPath(BASELINE_GROUP))) {
  console.error(`目标产物已存在，拒绝覆盖：${RESULTS_DIR}（如确要覆盖请显式加 --overwrite）`);
  process.exit(2);
}
// 显式覆盖时清掉上一批的中间产物和由它打出的案例包：一个批次目录只对应一次运行。
// 留着旧案例包的话，评审可能导入上一轮的报告
if (args.overwrite) {
  for (const dir of [RAW_DIR, SNAPSHOT_DIR, CASE_DIR]) rmSync(dir, { recursive: true, force: true });
}
mkdirSync(RAW_DIR, { recursive: true });
mkdirSync(SNAPSHOT_DIR, { recursive: true });
writeFileSync(groupPath(BASELINE_GROUP), "");
writeFileSync(groupPath(NOTICE_GROUP), "");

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
const env = (name) => {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
};

const startedAt = new Date().toISOString();
const images = new Map(selection.map((sample) => [sample.id, readFileSync(noticeImagePath(sample.id))]));
const sampleChecksum = sha256(
  selection.map((sample) => `${sample.id}\u0000${sample.sampleId}\u0000${sample.notice.qrUrl}\u0000${sample.expectStatus}\u0000${sha256(images.get(sample.id))}\n`).join(""),
);
const returnedModels = new Set();
const modelFailures = [];
let budgetStopped = false;
let errorRows = 0;

// 模块在启动时一次性加载，所以应用版本也只在启动时登记一次：运行中工作区的变化不属于这一批
const appAtStart = { gitSha: git("rev-parse HEAD"), gitBranch: git("rev-parse --abbrev-ref HEAD") };
const dirtyFiles = (git("status --porcelain --untracked-files=no") ?? "").split("\n").filter(Boolean);
appAtStart.dirty = dirtyFiles.length > 0;
appAtStart.dirtyFiles = dirtyFiles;

function writeRunMeta(finished) {
  writeFileSync(path.join(RESULTS_DIR, "run-meta.json"), `${JSON.stringify({
    batch: outSegment,
    startedAt,
    ...(finished ? { finishedAt: new Date().toISOString() } : {}),
    app: appAtStart,
    versions: { prompt: PROMPT_VERSION, noticePrompt: NOTICE_PROMPT_VERSION, knowledge: KNOWLEDGE_VERSION, reportSchema: "1.0" },
    models: {
      text: env("VERIPAGE_TEXT_MODEL") ?? "agnes-2.5-flash",
      vision: env("VERIPAGE_VISION_MODEL") ?? env("VERIPAGE_TEXT_MODEL") ?? "agnes-2.5-flash",
      thinking: env("VERIPAGE_MODEL_THINKING") ?? null,
      maxTokens: maxTokens ?? env("VERIPAGE_ANALYZER_MAX_TOKENS") ?? null,
      noticeMaxTokens: NOTICE_MAX_TOKENS,
      mode: fakeReply ? "fake" : "real",
      returned: [...returnedModels],
    },
    params: { timeoutMs, ...limits },
    samples: {
      count: selection.length,
      ids: selection.map((sample) => sample.id),
      checksum: sampleChecksum,
      images: Object.fromEntries([...images].map(([id, bytes]) => [id, { file: rel(noticeImagePath(id)), sha256: sha256(bytes), byteLength: bytes.length }])),
    },
    deviations: [
      "页面来自本地 fixture（127.0.0.1），S0 访问边界用放行桩；真实部署会先做 DNS 与地址段检查",
      ...(fakeReply ? ["模型为离线模拟（--fake-model），不能作为真实成绩"] : []),
    ],
    ...(modelFailures.length > 0 ? { modelFailures } : {}),
  }, null, 2)}\n`);
}
writeRunMeta(false);

// ---------------------------------------------------------------------------
// 数据集 + fixture 服务
// ---------------------------------------------------------------------------

const allSamples = loadDataset();
const landingById = new Map(allSamples.map((sample) => [sample.id, sample]));
const sampleByUrl = new Map(selection.map((sample) => [sample.notice.qrUrl, landingById.get(sample.sampleId)]));
const server = await startFixtureServer(allSamples);
const fetcher = createLocalFetcher({
  baseUrl: server.baseUrl,
  sampleByUrl,
  withScreenshot: true,
  timeoutMs: Math.min(timeoutMs, 60_000),
});

// ---------------------------------------------------------------------------
// 模型调用计数 / 预算
// ---------------------------------------------------------------------------

const counters = { text: 0, vision: 0, notice: 0, promptTokens: 0, completionTokens: 0, finishLength: 0 };
const currentRun = { sampleId: null };

function noteBudget(kind) {
  if (counters[kind] >= limits[kind]) {
    budgetStopped = true;
    throw new Error(`超出整批 ${kind} 调用预算（${limits[kind]}）`);
  }
}
function noteUsage(res) {
  counters.promptTokens += res.usage?.promptTokens ?? 0;
  counters.completionTokens += res.usage?.completionTokens ?? 0;
  if (res.finishReason === "length") counters.finishLength += 1;
  if (typeof res.model === "string") returnedModels.add(res.model);
}
/** 模型调用失败（鉴权、额度、网络、超时）：会形成降级结果，但不算一次有效跑分 */
function noteModelFailure(kind, err) {
  modelFailures.push({ sampleId: currentRun.sampleId, kind, message: err instanceof Error ? err.message : String(err) });
}
/** 假模型的一次调用。回复脚本可以返回 Promise（例如一直等到调用被取消） */
const fakeResult = async (kind, turn, prompt, opts = {}) => ({
  content: await fakeReply({ ...currentRun, kind, turn, prompt, signal: opts.signal }),
  toolCalls: [],
  finishReason: "stop",
  usage: { promptTokens: 100, completionTokens: 50 },
  model: "fake-model",
});

async function countedChat(messages, opts = {}, turn) {
  noteBudget("text");
  counters.text += 1;
  let res;
  try {
    res = fakeReply ? await fakeResult("chat", turn, String(messages.at(-1)?.content ?? ""), opts) : await realChat(messages, opts);
  } catch (err) {
    noteModelFailure("chat", err);
    throw err;
  }
  noteUsage(res);
  return res;
}
async function countedVisionChat(prompt, imageBase64, opts = {}) {
  noteBudget("vision");
  counters.vision += 1;
  let res;
  try {
    res = fakeReply ? await fakeResult("vision", 1, prompt, opts) : await realVisionChat(prompt, imageBase64, opts);
  } catch (err) {
    noteModelFailure("vision", err);
    throw err;
  }
  noteUsage(res);
  return res;
}
/**
 * 读通知截图：计入单独的 notice 预算；输出上限与线上一致（--max-tokens 显式给出时以它为准）。
 * 读图失败不在这里记：startNoticeReading 会把抛错、超时、两次无法解析统一成 ok:false 的结果，主循环按它记一次
 */
async function countedReadNotice(prompt, imageBase64, opts = {}) {
  noteBudget("notice");
  counters.notice += 1;
  const res = fakeReply
    ? await fakeResult("notice", counters.notice, prompt, opts)
    : await realVisionChat(prompt, imageBase64, { ...opts, maxTokens: maxTokens ?? NOTICE_MAX_TOKENS });
  noteUsage(res);
  return res;
}

// ---------------------------------------------------------------------------
// 内存产物库：与线上接口一致，快照结构与线上一致，可直接打包成案例包
// ---------------------------------------------------------------------------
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

/** S0 放行桩：fixture 全在 127.0.0.1，真实 S0 会拒绝回环地址（实验壳偏离，须在结果里写明） */
const allowGuard = async () => ({ allowed: true, resolvedIps: ["127.0.0.1"] });

// 行里的文件引用与配对运行器同一约定：相对批次目录、正斜杠（build-case-packages.mjs 等按此读取）
const inside = (file) => path.relative(RESULTS_DIR, file).split(path.sep).join("/");

function persistSnapshot(snapshot, fileStem) {
  const snapshotFile = path.join(SNAPSHOT_DIR, `${fileStem}.json`);
  writeFileSync(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
  // 截图随快照留存：按 artifactId 命名，与快照里的引用一一对应
  for (const artifactId of snapshot.artifactIds) {
    const stored = artifactStore.get(artifactId);
    if (stored?.metadata.mediaType !== "image/png") continue;
    writeFileSync(path.join(SNAPSHOT_DIR, `${fileStem}-${artifactId}.png`), stored.bytes);
  }
  return inside(snapshotFile);
}
const persistRaw = (name, payload) => {
  const file = path.join(RAW_DIR, `${name}.json`);
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  return inside(file);
};
const appendRow = (group, row) => appendFileSync(groupPath(group), `${JSON.stringify(row)}\n`);

// ---------------------------------------------------------------------------
// 结果行
// ---------------------------------------------------------------------------

const summaryOf = (snapshot) => {
  const assessment = snapshot.originalAssessment;
  const validation = validateSnapshot(snapshot);
  return {
    risk: assessment.risk,
    sufficiency: assessment.evidenceSufficiency,
    summary: assessment.summary,
    gaps: assessment.gaps,
    unknowns: assessment.unknowns,
    recommendedAction: assessment.recommendedAction,
    findings: assessment.findings.map((f) => ({ id: f.id, kind: f.kind, statement: f.statement, evidenceIds: f.evidenceIds })),
    evidenceIds: snapshot.evidence.map((e) => `${e.id}:${e.type}`),
    coverage: Object.fromEntries(snapshot.coverage.map((c) => [c.step, c.state])),
    coverageReasons: Object.fromEntries(snapshot.coverage.filter((c) => c.reason).map((c) => [c.step, c.reason])),
    findingSupport: findingSupport(snapshot),
    validateOk: validation.ok,
    validateErrors: validation.errors,
  };
};
/** 相对基线的风险变化：raise = 升为可疑/高风险，lower = 降为无法判断 */
const riskEffectOf = (before, after) => (before === after ? "unchanged" : after === "suspicious" || after === "high" ? "raise" : "lower");

// ---------------------------------------------------------------------------
// 主循环（逐样本增量落盘）
// ---------------------------------------------------------------------------

for (const entry of selection) {
  currentRun.sampleId = entry.id;
  const base = {
    noticeId: entry.id,
    sampleId: entry.sampleId,
    kind: entry.kind,
    checkpoint: entry.checkpoint,
    url: entry.notice.qrUrl,
    expectStatus: entry.expectStatus,
  };

  // --- 预算不够跑完一个样本：如实记为 budget-stopped，不在样本中途截断 ---
  if (budgetStopped || Object.entries(PER_SAMPLE_NEED).some(([kind, need]) => counters[kind] + need > limits[kind])) {
    budgetStopped = true;
    for (const group of [BASELINE_GROUP, NOTICE_GROUP]) appendRow(group, { ...base, group, status: "budget-stopped" });
    continue;
  }

  // --- 1. 基线：完整链接检测 ---
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const taskId = `notice-C-${entry.id}-${randomUUID()}`;
  const calls = [];
  const before = { ...counters };
  let collectionMs = 0;
  let visionMs = 0;
  const started = Date.now();
  let baseline;
  try {
    const snapshot = await runScan(entry.notice.qrUrl, () => undefined, {
      signal: controller.signal,
      artifactSession: { taskId, token: `token-${taskId}` },
      services: {
        guard: allowGuard,
        saveArtifact,
        fetchPage: async (url) => {
          const mark = Date.now();
          const page = await fetcher.fetchPage(url);
          collectionMs += Date.now() - mark;
          return page;
        },
        visionChat: async (prompt, image, opts = {}) => {
          const mark = Date.now();
          const res = await countedVisionChat(prompt, image, { ...opts, ...(maxTokens ? { maxTokens } : {}) });
          visionMs += Date.now() - mark;
          return res;
        },
        chat: async (messages, opts = {}) => {
          const turn = calls.length + 1;
          // 编排器会在两轮之间修改 messages 数组，必须在调用当下留档
          const record = { turn, messages: structuredClone(messages), opts: { ...opts, signal: undefined, ...(maxTokens ? { maxTokens } : {}) } };
          calls.push(record);
          const res = await countedChat(messages, { ...opts, ...(maxTokens ? { maxTokens } : {}) }, turn);
          record.response = { content: res.content, finishReason: res.finishReason ?? null, usage: res.usage ?? null, model: res.model ?? null };
          return res;
        },
      },
    });
    clearTimeout(timer);
    const snapshotRef = persistSnapshot(snapshot, `${entry.id}-${BASELINE_GROUP}`);
    // 页面视觉和主分析分别记：页面视觉没有拿到结果时主分析仍可能出报告，但这一行不能当作一次有效的链接检测。
    // 算「模型调用失败」的只有三类：调用抛错（编排器把页面视觉的调用失败记成 skipped，原因以「视觉核验失败」开头）、
    // 页面视觉返回空内容（记成 partial）、主分析失败。「未采集到整页截图」是取证缺口，不算。
    // 视觉答复与页面采集不一致也记成 partial，但那是收到答复之后的证据告警，不是调用失败，不能据此排除样本
    // （复验 2026-12-17 P2：原来把所有 partial 都当成失败，归档里同状态的样本却是计分的）
    const baselineFailedSteps = snapshot.coverage
      .filter((step) => step.step === ANALYZER_STEP ? step.state === "failed" : step.step === VISION_STEP && visionCallFailed(step))
      .map((step) => step.step);
    // 模型答复了却没有给出可用内容（页面视觉返回空、主分析两轮都解析不了）时没有异常可接，
    // 这里补记一次模型调用失败：整批才会以非零状态退出，不会被当成一次成功的运行
    for (const step of baselineFailedSteps) {
      const kind = step === VISION_STEP ? "vision" : "chat";
      if (!modelFailures.some((item) => item.sampleId === entry.id && item.kind === kind)) {
        modelFailures.push({ sampleId: entry.id, kind, message: step === VISION_STEP ? "页面视觉返回空内容" : "主分析未给出可用判断" });
      }
    }
    const row = {
      ...base,
      group: BASELINE_GROUP,
      status: "ok",
      modelFailed: baselineFailedSteps.length > 0,
      baselineFailedSteps,
      ...summaryOf(snapshot),
      latencyMs: { collection: collectionMs, vision: visionMs, group: Date.now() - started },
      calls: { chat: counters.text - before.text, vision: counters.vision - before.vision },
      tokens: { prompt: counters.promptTokens - before.promptTokens, completion: counters.completionTokens - before.completionTokens },
      rawIndex: calls.map((call, index) => persistRaw(`${entry.id}-${BASELINE_GROUP}-${index + 1}`, call)),
      snapshot: snapshotRef,
    };
    appendRow(BASELINE_GROUP, row);
    baseline = { snapshot, row };
  } catch (err) {
    clearTimeout(timer);
    const message = timedOut ? `超过单样本时限 ${timeoutMs}ms` : err instanceof Error ? err.message : String(err);
    errorRows += 1;
    appendRow(BASELINE_GROUP, {
      ...base, group: BASELINE_GROUP, status: timedOut ? "timeout" : "error", error: message,
      latencyMs: { collection: collectionMs, vision: visionMs, group: Date.now() - started },
      calls: { chat: calls.length, vision: counters.vision - before.vision },
      // 超时或出错之前已经花掉的 token 照样记下：成本按整批实际执行汇总，汇总表读的就是这两个字段
      tokens: { prompt: counters.promptTokens - before.promptTokens, completion: counters.completionTokens - before.completionTokens },
      rawIndex: calls.map((call, index) => persistRaw(`${entry.id}-${BASELINE_GROUP}-${index + 1}`, call)),
    });
    // 基线没有产出报告：蓝图组没有可追加的快照，如实记下，不单独跑
    appendRow(NOTICE_GROUP, { ...base, group: NOTICE_GROUP, status: "not-run", error: "基线链接检测没有产出报告，蓝图组没有可追加的快照" });
    continue;
  }

  // --- 2. 蓝图组：在同一份基线快照上追加通知核对 ---
  const noticeBefore = { ...counters };
  const image = images.get(entry.id);
  const readingStarted = Date.now();
  const reading = startNoticeReading({ pngBase64: image.toString("base64") }, {
    timeoutMs,
    services: { readNotice: (prompt, pngBase64, opts) => countedReadNotice(prompt, pngBase64, opts) },
  });
  try {
    const outcome = await reading.result;
    const readingMs = Date.now() - readingStarted;
    // 没有拿到可用的读图结果（两次答复都无法解析、超时或请求失败）：这一行不纳入对照，
    // 整批按「模型调用失败」以非零状态退出，不能当作一次成功的运行
    if (!outcome.ok) modelFailures.push({ sampleId: entry.id, kind: "notice", message: outcome.reason });
    const readingRaw = persistRaw(`${entry.id}-notice-reading`, {
      noticePrompt: NOTICE_PROMPT_VERSION,
      attempts: outcome.attempts,
      model: outcome.model ?? null,
      elapsedMs: readingMs,
      ...(outcome.ok ? { reading: outcome.reading } : { ok: false, reason: outcome.reason }),
    });
    // 通知截图入产物库（与线上一致），核对结果追加到基线快照的副本上
    const noticeTaskId = `notice-${NOTICE_GROUP}-${entry.id}-${randomUUID()}`;
    const storedImage = await saveArtifact(noticeTaskId, `token-${noticeTaskId}`, image, { mediaType: "image/png", ...pngSize(image) });
    const noticeSteps = [];
    const snapshot = applyNoticeCheck(baseline.snapshot, {
      artifactId: storedImage.id,
      qrUrl: entry.notice.qrUrl,
      outcome,
      emitStep: (state, detail, reason) => noticeSteps.push({ state, detail, reason }),
    });
    const snapshotRef = persistSnapshot(snapshot, `${entry.id}-${NOTICE_GROUP}`);
    const notice = snapshot.notice;
    const final = summaryOf(snapshot);
    appendRow(NOTICE_GROUP, {
      ...base,
      group: NOTICE_GROUP,
      status: "ok",
      baselineRisk: baseline.row.risk,
      baselineSummary: baseline.row.summary,
      riskChanged: notice.riskChanged,
      riskEffect: riskEffectOf(baseline.row.risk, final.risk),
      noticeStatus: notice.status,
      noticeConclusion: notice.conclusion,
      // 读图未完成时的原因，汇总表逐条写明
      ...(outcome.ok ? {} : { noticeFailure: outcome.reason }),
      noticeReading: notice.reading,
      noticeSteps,
      institution: notice.institution,
      actions: notice.actions,
      printedUrls: notice.printedUrls,
      pressureCues: notice.pressureCues,
      comparisons: notice.comparisons,
      // 对照是否成立：读图完成、追加后的快照通过校验、基线没有模型调用失败，这一行才进入汇总表的统计
      comparable: notice.status !== "failed" && final.validateOk && !baseline.row.modelFailed,
      ...final,
      latencyMs: { ...baseline.row.latencyMs, reading: readingMs },
      calls: { ...baseline.row.calls, notice: counters.notice - noticeBefore.notice },
      tokens: { prompt: baseline.row.tokens.prompt + (counters.promptTokens - noticeBefore.promptTokens), completion: baseline.row.tokens.completion + (counters.completionTokens - noticeBefore.completionTokens) },
      rawIndex: [...baseline.row.rawIndex, readingRaw],
      snapshot: snapshotRef,
    });
  } catch (err) {
    // 读图预算在样本中途用尽（或读图接口意外抛错）：基线一行已经落盘，这里如实补记
    budgetStopped = budgetStopped || err instanceof Error && /调用预算/.test(err.message);
    errorRows += 1;
    appendRow(NOTICE_GROUP, {
      ...base, group: NOTICE_GROUP, status: "error", error: err instanceof Error ? err.message : String(err), baselineRisk: baseline.row.risk,
      // 已经花掉的调用照样计入成本
      calls: { ...baseline.row.calls, notice: counters.notice - noticeBefore.notice },
      tokens: { prompt: baseline.row.tokens.prompt + (counters.promptTokens - noticeBefore.promptTokens), completion: baseline.row.tokens.completion + (counters.completionTokens - noticeBefore.completionTokens) },
    });
    if (!/调用预算/.test(String(err?.message))) modelFailures.push({ sampleId: entry.id, kind: "notice", message: err instanceof Error ? err.message : String(err) });
  }
}

writeRunMeta(true);
const table = buildNoticeTable(RESULTS_DIR);
console.log(`完成：${selection.length} 个样本 → ${RESULTS_DIR}`);
console.log(`  模型调用：文本 ${counters.text} / 视觉 ${counters.vision} / 读图 ${counters.notice}`);
console.log(`  汇总表：${table.file}`);
if (modelFailures.length > 0) console.log(`  模型调用失败 ${modelFailures.length} 次（见 run-meta.json 的 modelFailures）`);
if (budgetStopped) console.log("  预算已用尽：余下样本记为 budget-stopped");

await fetcher.close();
await server.close();
// 与配对运行器同一口径：出错或模型调用失败（含读图两次都无法解析）→ 4；预算用尽 → 3；否则 0
process.exit(errorRows > 0 || modelFailures.length > 0 ? 4 : budgetStopped ? 3 : 0);
