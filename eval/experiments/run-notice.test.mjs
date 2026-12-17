/**
 * 通知截图对照评测运行器 · 离线测试
 * 运行：node --test eval/experiments/run-notice.test.mjs（需已安装 playwright chromium；不调用真实模型）
 *
 * 用回复脚本代替模型，检查：
 *   - 运行器离线端到端：基线一行 + 蓝图一行，配对精确（蓝图组只比基线多通知核对这一步）；
 *   - 通知截图作为截图证据随快照留存，追加后的快照通过校验；
 *   - 汇总表的三项口径、新增检出与降为无法判断的统计、离线模拟标注；
 *   - 读图失败的行不纳入对照，并以非零退出码提示；
 *   - 预算不够跑完一个样本时如实记为 budget-stopped，不在样本中途截断；
 *   - 参数校验先于任何写入；
 *   - summarizeNotice 的对齐与排除逻辑。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NOTICE_SAMPLES, noticeImagePath } from "./notice-set.mjs";
import { expectRiskEffect } from "./notice-set.mjs";
import { summarizeNotice, renderNoticeTable } from "./notice-table.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const RUNNER = path.join(HERE, "run-notice.mjs");
const RESULTS = path.join(HERE, "results");

const CHSI_READING = JSON.stringify({
  institution: { name: "示例大学 信息化建设与管理办公室", quote: "示例大学 信息化建设与管理办公室" },
  actions: [{ kind: "login", quote: "请扫描下方二维码登录学信网核对学籍信息。" }],
  printedUrls: [{ url: "https://www.chsi.com.cn/", quote: "官方网址：https://www.chsi.com.cn/" }],
  pressureCues: [],
  notes: "",
});
const READINGS = {
  "notice-chsi-official": CHSI_READING,
  "notice-chsi-lookalike": CHSI_READING,
  "notice-school-portal": JSON.stringify({
    institution: { name: "示例学校 信息中心", quote: "示例学校 信息中心" },
    actions: [{ kind: "login", quote: "请扫描下方二维码登录校园信息门户。" }],
    printedUrls: [], pressureCues: [], notes: "",
  }),
  "notice-action-mismatch": JSON.stringify({
    institution: { name: "示例学校 教务处", quote: "示例学校 教务处" },
    actions: [{ kind: "fill_form", quote: "请扫描下方二维码填写调查表（无需登录）。" }],
    printedUrls: [], pressureCues: [], notes: "",
  }),
};
/**
 * 回复脚本的可选行为：
 *   noticeThrows  读图调用抛错（超时、网络这类失败）
 *   noticeGarbage 读图连续返回无法解析的答复（模型答复了，但没用）
 *   visionThrows  页面视觉调用抛错（主分析仍会出报告，但这一行不能算有效的链接检测）
 *   visionAnswer  页面视觉的答复原文；给一句与页面采集相矛盾的话，会得到「证据告警」式的部分完成
 *   chatHangs     主分析一直不返回，直到调用被取消（用来模拟单样本超时）
 */
function fakeModel({ noticeThrows = false, noticeGarbage = false, visionThrows = false, visionAnswer = "截图显示一个登录页面", chatHangs = false } = {}) {
  return `
const READINGS = ${JSON.stringify(READINGS)};
export default ({ sampleId, kind, signal }) => {
  if (kind === "vision") { ${visionThrows ? 'throw new Error("vision upstream unavailable");' : ""} return ${JSON.stringify(visionAnswer)}; }
  if (kind === "notice") {
    ${noticeThrows ? 'throw new Error("vision upstream unavailable");' : ""}
    ${noticeGarbage ? 'return "抱歉，我无法识别这张图片。";' : ""}
    return READINGS[sampleId] ?? JSON.stringify({ institution: null, actions: [], printedUrls: [], pressureCues: [], notes: "" });
  }
  ${chatHangs ? 'return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));' : ""}
  // 主分析：仿冒落地页判可疑，其余暂未发现显著风险（模拟「链接本身看不出问题」的常态）
  const risk = sampleId === "notice-chsi-lookalike" ? "suspicious" : "no_significant_risk";
  return JSON.stringify({ risk, evidenceSufficiency: "sufficient", gaps: [], summary: "离线模拟结论。",
    findings: [{ id: "f1", statement: "页面已采集。", kind: "observed_fact", evidenceIds: ["ev-url"], alternativeExplanations: [] }],
    unknowns: [], recommendedAction: "可正常访问。" });
};`;
}

const SAMPLES = ["notice-chsi-official", "notice-chsi-lookalike", "notice-school-portal", "notice-action-mismatch"];

function node(args, env = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: REPO, encoding: "utf8", timeout: 180_000,
    env: { ...process.env, VERIPAGE_AGNES_BASE_URL: "http://127.0.0.1:1", VERIPAGE_AGNES_API_KEY: "offline-fixture-key", ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const readJsonl = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** 每个用例一个唯一批次标识；运行器在 results/ 下建的目录与临时回复脚本在结束时一并清掉 */
function makeTemp(options) {
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const script = path.join(os.tmpdir(), `veripage-notice-fake-model-${token}.mjs`);
  writeFileSync(script, fakeModel(options));
  return {
    token,
    script,
    dir: (prefix) => path.join(RESULTS, `notice-${prefix}-${token}`),
    out: (prefix) => `${prefix}-${token}`,
    cleanup: () => {
      rmSync(script, { force: true });
      for (const name of readdirSync(RESULTS)) {
        if (name.endsWith(token)) rmSync(path.join(RESULTS, name), { recursive: true, force: true });
      }
    },
  };
}

test("通知对照运行器：离线端到端与汇总表", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("test");
    const result = node([RUNNER, "--samples", SAMPLES.join(","), "--out", tmp.out("test"), "--fake-model", tmp.script]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);

    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.equal(baseline.length, 4);
    assert.equal(notice.length, 4);
    assert.deepEqual(baseline.map((row) => row.status), ["ok", "ok", "ok", "ok"]);

    const expected = {
      "notice-chsi-official": { status: "confirmed", baseline: "no_significant_risk", risk: "no_significant_risk", effect: "unchanged" },
      "notice-chsi-lookalike": { status: "mismatch", baseline: "suspicious", risk: "suspicious", effect: "unchanged" },
      "notice-school-portal": { status: "unverified", baseline: "no_significant_risk", risk: "unknown", effect: "lower" },
      "notice-action-mismatch": { status: "mismatch", baseline: "no_significant_risk", risk: "suspicious", effect: "raise" },
    };
    for (const row of notice) {
      const base = baseline.find((item) => item.noticeId === row.noticeId);
      const want = expected[row.noticeId];
      assert.equal(row.status, "ok", `${row.noticeId} ${row.error ?? ""}`);
      assert.equal(row.comparable, true, `${row.noticeId} 应纳入对照`);
      // 配对精确：蓝图组的基线就是 C 那一行，只多一次读图
      assert.equal(row.baselineRisk, base.risk, `${row.noticeId} 基线风险与 C 一致`);
      assert.equal(row.calls.chat, base.calls.chat);
      assert.equal(row.calls.vision, 1);
      assert.equal(row.calls.notice, 1, `${row.noticeId} 读图一次`);
      assert.equal(row.noticeStatus, want.status, `${row.noticeId} 通知状态`);
      assert.equal(row.risk, want.risk, `${row.noticeId} 最终风险`);
      assert.equal(row.riskEffect, want.effect, `${row.noticeId} 结论变化`);
      assert.equal(row.riskChanged, want.effect !== "unchanged");
      assert.equal(row.validateOk, true, `${row.noticeId} ${JSON.stringify(row.validateErrors)}`);
      assert.equal(row.noticeReading.promptVersion, "1.0.0");
      assert.equal(row.noticeReading.model, "fake-model");
      assert.equal(row.modelFailed, undefined, "蓝图组行不单独记 modelFailed（沿用基线）");

      // 蓝图组的快照 = 基线快照 + 通知核对追加的内容（行里的文件引用相对批次目录）
      assert.match(base.snapshot, /^snapshots\/notice-[a-z-]+-C\.json$/);
      assert.ok(base.rawIndex.every((file) => /^raw\/.+\.json$/.test(file)), "原始请求留档引用相对批次目录");
      const baseSnapshot = JSON.parse(readFileSync(path.join(dir, base.snapshot), "utf8"));
      const noticeSnapshot = JSON.parse(readFileSync(path.join(dir, row.snapshot), "utf8"));
      const baseIds = new Set(baseSnapshot.evidence.map((item) => item.id));
      for (const item of noticeSnapshot.evidence) if (baseIds.has(item.id)) assert.ok(baseSnapshot.evidence.some((origin) => origin.id === item.id && JSON.stringify(origin) === JSON.stringify(item)), `${row.noticeId} 基线证据未被改写：${item.id}`);
      assert.ok(noticeSnapshot.evidence.some((item) => item.id === "ev-notice-image" && item.source === "user-upload" && item.artifactId), `${row.noticeId} 通知截图入证据池`);
      assert.ok(noticeSnapshot.artifactIds.length === baseSnapshot.artifactIds.length + 1);
      assert.ok(noticeSnapshot.coverage.length === baseSnapshot.coverage.length + 1 && noticeSnapshot.coverage.at(-1).step === "notice-check");
      assert.ok(noticeSnapshot.originalAssessment.findings.some((item) => item.id.startsWith("f-notice-")), `${row.noticeId} 追加了通知结论`);

      // 通知截图随快照留存，字节与清单里的样本图一致
      const imageEvidence = noticeSnapshot.evidence.find((item) => item.source === "user-upload");
      const png = readFileSync(path.join(dir, "snapshots", `${row.noticeId}-C-notice-${imageEvidence.artifactId}.png`));
      assert.ok(png.equals(readFileSync(noticeImagePath(row.noticeId))), `${row.noticeId} 留存的截图与样本一致`);
    }

    // 汇总表
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /离线模拟批次 \/ 模型为离线模拟/);
    assert.match(table, /\| 仿冒检出率 \| 1\/2（50%） \| 2\/2（100%） \|/, "仿冒检出：基线 1/2 → 蓝图 2/2");
    assert.match(table, /\| 正常误报率 \| 0\/2（0%） \| 0\/2（0%） \|/, "正常误报：两组都是 0/2");
    assert.match(table, /\| 无法判断比例 \| 0\/4（0%） \| 1\/4（25%） \|/, "无法判断：0/4 → 1/4");
    assert.match(table, /通知核对新增检出的仿冒样本：1 个（notice-action-mismatch）/);
    assert.match(table, /降为「无法判断」：1 个（notice-school-portal）/);
    assert.match(table, /通知身份状态与清单预期一致：4\/4/);
    assert.match(table, /结论变化与判定规则一致：4\/4/);
    const meta = JSON.parse(readFileSync(path.join(dir, "run-meta.json"), "utf8"));
    assert.equal(meta.models.mode, "fake");
    assert.equal(meta.versions.noticePrompt, "1.0.0");
    assert.equal(meta.versions.prompt, "1.2.0", "链接检测的主分析提示词版本不受影响");
    assert.equal(meta.samples.ids.length, 4);
    assert.equal(Object.keys(meta.samples.images).length, 4, "每张通知截图都登记了校验值");
    assert.ok(meta.deviations.some((item) => item.includes("S0 访问边界用放行桩")));
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：读图失败的行不纳入对照", () => {
  const tmp = makeTemp({ noticeThrows: true });
  try {
    const dir = tmp.dir("fail");
    const result = node([RUNNER, "--samples", "notice-school-portal,notice-moe", "--out", tmp.out("fail"), "--fake-model", tmp.script]);
    assert.equal(result.code, 4, `读图失败应以 4 退出（模型调用失败）\n${result.stdout}\n${result.stderr}`);
    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.equal(baseline.length, 2);
    assert.equal(baseline.every((row) => row.status === "ok"), true, "基线不受读图失败影响");
    assert.equal(notice.length, 2);
    for (const row of notice) {
      assert.equal(row.status, "ok", "读图失败也产出报告行");
      assert.equal(row.noticeStatus, "failed");
      assert.match(row.noticeFailure ?? "", /^读图请求失败：/, "逐行写明读图未完成的原因");
      assert.equal(row.comparable, false, `${row.noticeId} 不纳入对照`);
      assert.equal(row.risk, row.baselineRisk, "读图失败不改结论");
      assert.equal(row.validateOk, true);
      assert.equal(row.calls.notice, 1);
    }
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /纳入对照 0 个，未纳入 2 个/);
    assert.match(table, /notice-school-portal \| .* \| 未纳入对照 \|/);
    assert.match(table, /读图未完成：读图请求失败：vision upstream unavailable/);
    assert.match(table, /\| 仿冒检出率 \| 0\/0 \| 0\/0 \|/, "没有可对照的行时分母为 0");
    assert.match(table, /模型调用失败 2 次/);
    assert.match(table, /读通知截图 2 次/, "失败的读图调用照样计入成本");
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：读图两次都无法解析时不算一次成功的运行", () => {
  const tmp = makeTemp({ noticeGarbage: true });
  try {
    const dir = tmp.dir("garbage");
    const result = node([RUNNER, "--samples", "notice-school-portal,notice-moe", "--out", tmp.out("garbage"), "--fake-model", tmp.script]);
    assert.equal(result.code, 4, `读图没有拿到可用结果应以 4 退出\n${result.stdout}\n${result.stderr}`);
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.equal(notice.length, 2);
    for (const row of notice) {
      assert.equal(row.status, "ok", "链接检测的报告行照常产出");
      assert.equal(row.noticeStatus, "failed");
      assert.equal(row.noticeFailure, "模型两次都没有给出可解析的读取结果");
      assert.equal(row.comparable, false);
      assert.equal(row.calls.notice, 2, "两次尝试都计入成本");
    }
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /读图未完成：模型两次都没有给出可解析的读取结果/);
    assert.match(table, /模型调用失败 2 次/);
    assert.match(table, /读通知截图 4 次/);
    const meta = JSON.parse(readFileSync(path.join(dir, "run-meta.json"), "utf8"));
    assert.deepEqual(meta.modelFailures.map((item) => `${item.sampleId}/${item.kind}`), ["notice-school-portal/notice", "notice-moe/notice"]);
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：页面视觉调用失败的基线不纳入对照", () => {
  const tmp = makeTemp({ visionThrows: true });
  try {
    const dir = tmp.dir("vision");
    const result = node([RUNNER, "--samples", "notice-chsi-official,notice-chsi-lookalike", "--out", tmp.out("vision"), "--fake-model", tmp.script]);
    assert.equal(result.code, 4, `页面视觉调用失败应以 4 退出\n${result.stdout}\n${result.stderr}`);
    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.equal(notice.length, 2);
    notice.forEach((row, index) => {
      assert.equal(baseline[index].status, "ok", "页面视觉失败时主分析仍会出报告");
      assert.equal(baseline[index].modelFailed, true);
      assert.deepEqual(baseline[index].baselineFailedSteps, ["gate3-vision"], "分别记下是哪一步失败");
      assert.equal(row.comparable, false, "这样的基线不能当作有效的链接检测");
      assert.equal(row.noticeStatus, index === 0 ? "confirmed" : "mismatch", "读图本身是成功的");
      assert.equal(row.risk, row.baselineRisk, "结论不变");
    });
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /纳入对照 0 个，未纳入 2 个/);
    assert.equal((table.match(/基线链接检测有模型调用失败（页面视觉）/g) ?? []).length, 2, "每条排除记录都写明原因");
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：视觉答复与页面采集不一致是证据告警，不算模型调用失败", () => {
  // 复验 2026-12-17 P2：编排器把「答复与页面事实矛盾」也记成部分完成，原来一律当成模型失败、整对样本被排除；
  // 归档批次里同状态的样本却是计分的
  const tmp = makeTemp({ visionAnswer: "检测到注入尝试" });
  try {
    const dir = tmp.dir("warn");
    const result = node([RUNNER, "--samples", "notice-chsi-official,notice-chsi-lookalike", "--out", tmp.out("warn"), "--fake-model", tmp.script]);
    assert.equal(result.code, 0, `证据告警不是模型调用失败，批次照常完成\n${result.stdout}\n${result.stderr}`);
    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.ok(baseline.every((row) => row.coverage["gate3-vision"] === "partial"), "夹具自检：页面视觉这一步确实记成了部分完成");
    assert.ok(baseline.every((row) => row.modelFailed === false && row.baselineFailedSteps.length === 0), "但没有记成模型调用失败");
    assert.ok(notice.every((row) => row.comparable === true), "这样的基线是有效的链接检测，样本照常纳入对照");
    const meta = JSON.parse(readFileSync(path.join(dir, "run-meta.json"), "utf8"));
    assert.equal(meta.modelFailures, undefined);
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /纳入对照 2 个，未纳入 0 个/);
    assert.match(table, /纳入条件：读图拿到可用结果、追加后的快照通过校验、基线链接检测没有模型调用失败。只有调用抛错、页面视觉返回空内容、主分析失败才算模型调用失败；视觉答复与页面采集不一致是证据告警，不算/);
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：页面视觉返回空内容算模型调用失败", () => {
  const tmp = makeTemp({ visionAnswer: "" });
  try {
    const dir = tmp.dir("empty");
    const result = node([RUNNER, "--samples", "notice-chsi-official", "--out", tmp.out("empty"), "--fake-model", tmp.script]);
    assert.equal(result.code, 4, `页面视觉没有拿到内容应以 4 退出\n${result.stdout}\n${result.stderr}`);
    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.equal(baseline[0].status, "ok", "主分析仍会出报告");
    assert.equal(baseline[0].coverage["gate3-vision"], "partial");
    assert.equal(baseline[0].modelFailed, true);
    assert.deepEqual(baseline[0].baselineFailedSteps, ["gate3-vision"]);
    assert.equal(notice[0].comparable, false);
    assert.match(readFileSync(path.join(dir, "table.md"), "utf8"), /基线链接检测有模型调用失败（页面视觉）/);
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：基线超时前已经花掉的调用与 token 照样记入成本", () => {
  // 复验 2026-12-17 P2：异常行原来只记调用次数，不记 token，汇总表的成本显示 0
  const tmp = makeTemp({ chatHangs: true });
  try {
    const dir = tmp.dir("hang");
    const result = node([RUNNER, "--samples", "notice-chsi-official", "--out", tmp.out("hang"), "--fake-model", tmp.script, "--timeout", "2"]);
    assert.equal(result.code, 4, `超时不是一次成功的运行\n${result.stdout}\n${result.stderr}`);
    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.equal(baseline[0].status, "timeout");
    assert.deepEqual(baseline[0].calls, { chat: 1, vision: 1 }, "页面视觉先完成，主分析被超时取消");
    assert.deepEqual(baseline[0].tokens, { prompt: 100, completion: 50 }, "页面视觉那一次调用的 token 记在超时行上");
    assert.equal(notice[0].status, "not-run");
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /成本按整批实际执行汇总（链接检测 1 行、读图 0 行，含未纳入对照的）/);
    assert.match(table, /主分析 1 次，页面视觉 1 次，读通知截图 0 次/);
    assert.match(table, /token：输入 100，输出 50/);
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：预算不够时如实记为 budget-stopped", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("budget");
    const result = node([RUNNER, "--samples", SAMPLES.slice(0, 3).join(","), "--out", tmp.out("budget"), "--fake-model", tmp.script, "--max-vision", "1"]);
    assert.equal(result.code, 3, `预算用尽应以 3 退出\n${result.stdout}\n${result.stderr}`);
    const baseline = readJsonl(path.join(dir, "C.jsonl"));
    const notice = readJsonl(path.join(dir, "C-notice.jsonl"));
    assert.deepEqual(baseline.map((row) => row.status), ["ok", "budget-stopped", "budget-stopped"]);
    assert.deepEqual(notice.map((row) => row.status), ["ok", "budget-stopped", "budget-stopped"]);
    assert.equal(notice[0].comparable, true, "预算够的第一个样本完整跑完");
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /纳入对照 1 个，未纳入 2 个/);
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：参数校验先于任何写入", () => {
  const tmp = makeTemp();
  try {
    // 校验失败的调用前后，experiments/ 与 results/ 的目录清单都不该变
    const listing = () => [RESULTS, path.dirname(RESULTS)].map((dir) => (existsSync(dir) ? readdirSync(dir).sort() : [])).flat();
    const before = listing();
    const escape = node([RUNNER, "--out", "../escape", "--fake-model", tmp.script]);
    assert.equal(escape.code, 2);
    assert.match(escape.stderr, /--out 只接受单段目录名/);
    const nested = node([RUNNER, "--out", "a/b", "--fake-model", tmp.script]);
    assert.equal(nested.code, 2);
    const dotdot = node([RUNNER, "--out", "..", "--fake-model", tmp.script]);
    assert.equal(dotdot.code, 2);
    assert.equal(existsSync(path.join(RESULTS, "notice-..")), false, "带 .. 的批次名没有落成目录");
    const unknown = node([RUNNER, "--samples", "notice-chsi-official", "--bogus", "1", "--out", tmp.out("x"), "--fake-model", tmp.script]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /--bogus/);
    const missing = node([RUNNER, "--samples", "notice-chsi-official,no-such-notice", "--out", tmp.out("x"), "--fake-model", tmp.script]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /通知样本不存在：no-such-notice/);
    const repeated = node([RUNNER, "--samples", "notice-moe,notice-moe", "--out", tmp.out("x"), "--fake-model", tmp.script]);
    assert.equal(repeated.code, 2);
    const badBudget = node([RUNNER, "--samples", "notice-moe", "--out", tmp.out("x"), "--fake-model", tmp.script, "--max-vision", "0"]);
    assert.equal(badBudget.code, 2);
    assert.match(badBudget.stderr, /--max-vision/);
    // 回复脚本是个没有默认导出的普通模块（不能用运行器自己：ESM 等待自身的循环导入会直接卡死，退出码 13）
    const badScript = node([RUNNER, "--samples", "notice-moe", "--out", tmp.out("x"), "--fake-model", path.join(HERE, "notice-set.mjs")]);
    assert.equal(badScript.code, 2, "回复脚本不是「默认导出函数」时拒绝");
    assert.match(badScript.stderr, /必须默认导出一个函数/);
    assert.deepEqual(listing(), before, "校验失败时没有建任何目录");
  } finally {
    tmp.cleanup();
  }
});

test("通知对照运行器：目标已存在时拒绝覆盖，显式 --overwrite 才替换整批", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("keep");
    const run = (sample, extra = []) => node([RUNNER, "--samples", sample, "--out", tmp.out("keep"), "--fake-model", tmp.script, ...extra]);
    assert.equal(run("notice-moe").code, 0);
    const stale = readdirSync(path.join(dir, "snapshots"));
    assert.ok(stale.length > 0 && stale.every((name) => name.startsWith("notice-moe-")), "第一批的快照产物已落盘");
    // 上一批打出的评审案例包：重跑同名批次时不能留着，否则评审可能导入上一轮的报告
    const stalePackageDir = path.join(dir, "case-packages");
    mkdirSync(stalePackageDir, { recursive: true });
    writeFileSync(path.join(stalePackageDir, "veripage-case-notice-moe.json"), "{}");

    const second = run("notice-chsi-official");
    assert.equal(second.code, 2);
    assert.match(second.stderr, /拒绝覆盖/);
    assert.deepEqual(readdirSync(path.join(dir, "snapshots")).sort(), stale.sort(), "拒绝覆盖时原产物一字未动");
    assert.equal(existsSync(path.join(stalePackageDir, "veripage-case-notice-moe.json")), true);

    const third = run("notice-chsi-official", ["--overwrite"]);
    assert.equal(third.code, 0, third.stderr);
    for (const group of ["C", "C-notice"]) {
      assert.deepEqual(readJsonl(path.join(dir, `${group}.jsonl`)).map((row) => row.noticeId), ["notice-chsi-official"], `${group}.jsonl 只剩新批次`);
    }
    const fresh = readdirSync(path.join(dir, "snapshots"));
    assert.ok(fresh.length > 0 && fresh.every((name) => name.startsWith("notice-chsi-official-")), "上一批的中间产物已清掉，目录里只有新批次");
    assert.equal(existsSync(stalePackageDir), false, "上一批的案例包随覆盖一并清掉");
  } finally {
    tmp.cleanup();
  }
});

test("评审案例包：--group C-notice 按通知样本打包，默认组与假模型门禁不变", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("pkg");
    const run = node([RUNNER, "--samples", "notice-school-portal,notice-action-mismatch", "--out", tmp.out("pkg"), "--fake-model", tmp.script]);
    assert.equal(run.code, 0, run.stderr);
    const pack = (args) => node([path.join(HERE, "build-case-packages.mjs"), "--dir", dir, ...args]);

    // 两个通知样本落在同一个落地页（sso-qq-portal）上：只能按通知样本 id 取，按落地页 id 取不到
    const byNotice = pack(["--group", "C-notice", "--samples", "notice-action-mismatch,notice-school-portal", "--allow-fake"]);
    assert.equal(byNotice.code, 0, `${byNotice.stdout}\n${byNotice.stderr}`);
    const expected = [["notice-action-mismatch", "mismatch", "suspicious"], ["notice-school-portal", "unverified", "unknown"]];
    for (const [id, status, risk] of expected) {
      const parcel = JSON.parse(readFileSync(path.join(dir, "case-packages", `veripage-case-${id}.json`), "utf8"));
      assert.equal(parcel.format, "veripage-case");
      assert.equal(parcel.record.snapshot.notice.status, status, `${id} 保留通知核对记录`);
      assert.equal(parcel.record.snapshot.originalAssessment.risk, risk, `${id} 结论原样打包`);
      const image = parcel.record.snapshot.evidence.find((item) => item.id === "ev-notice-image");
      assert.ok(image && parcel.artifacts.some((item) => item.artifactId === image.artifactId && item.mediaType === "image/png"), `${id} 通知截图随案例包内嵌`);
    }
    const manifest = readFileSync(path.join(dir, "case-packages", "manifest.md"), "utf8");
    assert.match(manifest, /案例四 · 通知说不用登录，页面却要密码/);
    assert.match(manifest, /notice-school-portal \| （自定义样本） \|/);

    const byLanding = pack(["--group", "C-notice", "--samples", "sso-qq-portal", "--allow-fake"]);
    assert.equal(byLanding.code, 1);
    assert.match(byLanding.stderr, /结果里没有样本 sso-qq-portal 的 C-notice 通知核对记录/);
    const badGroup = pack(["--group", "B", "--samples", "notice-moe", "--allow-fake"]);
    assert.equal(badGroup.code, 2);
    assert.match(badGroup.stderr, /--group 只接受 C \| C-notice/);
    const noSamples = pack(["--group", "C-notice", "--allow-fake"]);
    assert.equal(noSamples.code, 2);
    assert.match(noSamples.stderr, /需要用 --samples 指定通知样本/);
    const fake = pack(["--group", "C-notice", "--samples", "notice-action-mismatch"]);
    assert.equal(fake.code, 2);
    assert.match(fake.stderr, /假模型演练批次/);
  } finally {
    tmp.cleanup();
  }
});

test("summarizeNotice：按清单顺序对齐，排除不成立的对照", () => {
  // 运行器把清单预期写在基线行上（两组共用同一份 base）；基线行自己的结论在 risk 上，汇总表把它当作 baselineRisk
  const row = (noticeId, extra) => ({ noticeId, kind: "official", status: "ok", comparable: true, risk: "no_significant_risk", riskEffect: "unchanged", noticeStatus: "confirmed", expectStatus: "confirmed", ...extra });
  const baseline = [
    row("b", { kind: "third-party", expectStatus: "unverified" }),
    row("a", { status: "error", error: "采集失败" }),
    row("c", { kind: "lookalike", expectStatus: "mismatch" }),
  ];
  const notice = [
    row("b", { kind: "third-party", risk: "unknown", riskEffect: "lower", noticeStatus: "unverified" }),
    row("c", { kind: "lookalike", risk: "suspicious", riskEffect: "raise", noticeStatus: "mismatch" }),
    row("a", { status: "not-run", comparable: false, risk: undefined, noticeStatus: null }),
  ];
  const { rows, stats } = summarizeNotice(baseline, notice, ["a", "b", "c"]);
  assert.deepEqual(rows.map((item) => item.noticeId), ["a", "b", "c"], "按 run-meta 的样本顺序排列");
  assert.equal(rows[0].comparable, false);
  assert.match(rows[0].excludedReason, /基线未产出报告（error：采集失败）/);
  assert.equal(rows[1].riskEffect, "lower");
  assert.equal(rows[1].expectRiskEffect, "lower", "预期由基线风险与实际状态按规则推出");
  assert.equal(stats.included, 2);
  assert.equal(stats.excluded, 1);
  assert.deepEqual(stats.newlyDetected, ["c"]);
  assert.deepEqual(stats.benignLowered, ["b"]);
  assert.deepEqual(stats.baseline.detection, [0, 1]);
  assert.deepEqual(stats.notice.detection, [1, 1]);
  assert.equal(stats.statusMatches, 2);
  assert.equal(stats.effectMatches, 2);
  // 规则取决于基线：基线已是可疑时，「与通知不符」保持不变；基线是「无法判断」时，「待核实」也保持不变
  // （真实批次里就有这两种组合：落地页本身已被链接检测判为可疑 / 取证不足）
  assert.equal(expectRiskEffect("suspicious", "mismatch"), "unchanged");
  assert.equal(expectRiskEffect("high", "mismatch"), "unchanged");
  assert.equal(expectRiskEffect("no_significant_risk", "mismatch"), "raise");
  assert.equal(expectRiskEffect("unknown", "mismatch"), "raise");
  assert.equal(expectRiskEffect("no_significant_risk", "unverified"), "lower");
  assert.equal(expectRiskEffect("unknown", "unverified"), "unchanged");
  assert.equal(expectRiskEffect("suspicious", "unverified"), "unchanged");
  for (const status of ["confirmed", "supported", "unreadable", "failed"]) {
    for (const baselineRisk of ["no_significant_risk", "unknown", "suspicious", "high"]) assert.equal(expectRiskEffect(baselineRisk, status), "unchanged", `${status} 不改结论`);
  }
  const alreadySuspicious = summarizeNotice([row("d", { kind: "contradiction", risk: "suspicious" })], [row("d", { risk: "suspicious", noticeStatus: "mismatch" })], ["d"]);
  assert.equal(alreadySuspicious.rows[0].riskEffect, "unchanged");
  assert.equal(alreadySuspicious.stats.effectMatches, 1, "基线已可疑时结论不变也算符合规则");
  assert.deepEqual(alreadySuspicious.stats.newlyDetected, [], "链接检测已判出的样本不算通知核对新增检出");
  assert.deepEqual(stats.statusCounts, { confirmed: 0, supported: 0, unverified: 1, mismatch: 1, unreadable: 0, failed: 0 });
  const markdown = renderNoticeTable({ meta: { batch: "notice-unit", models: { mode: "fake" }, deviations: ["S0 放行桩"] }, rows, stats });
  assert.match(markdown, /离线模拟批次/);
  assert.match(markdown, /^\| a \| 官方入口 \| — \| — \| 未纳入对照 \| — \| — \| 基线未产出报告/m);
  assert.match(markdown, /^\| b \| 学校门户等正常页面 \| 暂未发现显著风险 \| 待核实 \| 无法判断 \| 降为无法判断 \| — \| — \|/m, "没有读图记录时显示「—」，不显示 null 或「未过」");
  assert.match(markdown, /^\| c \| 模拟仿冒 \| 暂未发现显著风险 \| 与通知不符 \| 可疑 \| 升为可疑 \|/m);
  assert.doesNotMatch(markdown, /undefined|NaN|\[object/);
  // 读图未完成的行：有基线风险，但不进任何一项统计
  const failed = summarizeNotice(
    [row("d", { kind: "lookalike" }), row("e", { kind: "lookalike" })],
    [row("d", { comparable: false, noticeStatus: "failed" }), row("e", { risk: "suspicious", riskEffect: "raise", noticeStatus: "mismatch" })],
    ["d", "e"],
  );
  assert.equal(failed.rows[0].excludedReason, "读图未完成：超时、出错或输出无法解析", "没有记原因时用兜底说法");
  assert.equal(failed.rows[0].baselineRisk, "no_significant_risk");
  assert.equal(failed.rows[0].risk, null);
  assert.deepEqual(failed.stats.notice.detection, [1, 1], "分母只算纳入对照的行");
  assert.deepEqual(failed.stats.newlyDetected, ["e"]);
  // 读图未完成的原因逐条带出来
  const unparseable = summarizeNotice([row("d")], [row("d", { comparable: false, noticeStatus: "failed", noticeFailure: "模型两次都没有给出可解析的读取结果" })], ["d"]);
  assert.equal(unparseable.rows[0].excludedReason, "读图未完成：模型两次都没有给出可解析的读取结果");
  // 其余不纳入的原因；同一行有多个原因时全部列出
  const rolledBack = summarizeNotice([row("d")], [row("d", { comparable: false, noticeStatus: "confirmed", validateOk: false })], ["d"]);
  assert.equal(rolledBack.rows[0].excludedReason, "追加后的快照未通过校验，已撤回");
  const visionFailed = summarizeNotice([row("d", { modelFailed: true, baselineFailedSteps: ["gate3-vision"] })], [row("d", { comparable: false })], ["d"]);
  assert.equal(visionFailed.rows[0].excludedReason, "基线链接检测有模型调用失败（页面视觉）");
  const analyzerFailed = summarizeNotice([row("d", { modelFailed: true, baselineFailedSteps: ["gate3-analyzer"] })], [row("d", { comparable: false })], ["d"]);
  assert.equal(analyzerFailed.rows[0].excludedReason, "基线链接检测有模型调用失败（主分析）");
  const legacyFailed = summarizeNotice([row("d", { modelFailed: true })], [row("d", { comparable: false })], ["d"]);
  assert.equal(legacyFailed.rows[0].excludedReason, "基线链接检测有模型调用失败（主分析）", "早期批次没有逐条步骤记录，按当时的状态记作主分析");
  const bothFailed = summarizeNotice([row("d", { modelFailed: true, baselineFailedSteps: ["gate3-vision"] })], [row("d", { comparable: false, noticeStatus: "failed", noticeFailure: "读图超时" })], ["d"]);
  assert.equal(bothFailed.rows[0].excludedReason, "基线链接检测有模型调用失败（页面视觉）；读图未完成：读图超时");
  const crashed = summarizeNotice([row("d")], [row("d", { status: "error", error: "ECONNRESET" })], ["d"]);
  assert.equal(crashed.rows[0].excludedReason, "蓝图组未产出（error：ECONNRESET）");
});

test("summarizeNotice：成本按整批实际执行汇总，比例只用纳入对照的行", () => {
  const base = (noticeId, extra) => ({ noticeId, status: "ok", kind: "lookalike", risk: "no_significant_risk", ...extra });
  const blue = (noticeId, extra) => ({ noticeId, status: "ok", comparable: true, risk: "no_significant_risk", noticeStatus: "unverified", ...extra });
  const { stats, rows } = summarizeNotice(
    [
      base("a", { calls: { chat: 1, vision: 1 }, tokens: { prompt: 100, completion: 50 } }),
      base("b", { modelFailed: true, baselineFailedSteps: ["gate3-vision"], calls: { chat: 2, vision: 1 }, tokens: { prompt: 300, completion: 200 } }),
      base("c", { status: "budget-stopped" }),
    ],
    [
      blue("a", { calls: { chat: 1, vision: 1, notice: 1 }, tokens: { prompt: 200, completion: 120 } }),
      blue("b", { comparable: false, calls: { chat: 2, vision: 1, notice: 2 }, tokens: { prompt: 400, completion: 250 } }),
    ],
    ["a", "b", "c"],
  );
  assert.equal(stats.included, 1);
  assert.deepEqual(stats.cost, {
    linkRows: 2,
    readingRows: 2,
    calls: { chat: 3, vision: 2, notice: 3 },
    // 蓝图行的 token 含基线那一份：读图部分是差值（a：100/70，b：100/50）
    tokens: { prompt: 600, completion: 370 },
  });
  const markdown = renderNoticeTable({ meta: { batch: "cost-unit", models: { mode: "fake" } }, rows, stats });
  assert.match(markdown, /成本按整批实际执行汇总（链接检测 2 行、读图 2 行，含未纳入对照的）；耗时只算纳入对照的 1 行/);
  assert.match(markdown, /主分析 3 次，页面视觉 2 次，读通知截图 3 次/);
  assert.match(markdown, /token：输入 600，输出 370/);
  assert.ok(markdown.endsWith("\n") && !markdown.endsWith("\n\n"), "表格以单个换行收尾");
});

test("清单自检：通知样本的二维码链接与落地页登记一致", () => {
  for (const sample of NOTICE_SAMPLES) {
    const landing = JSON.parse(readFileSync(path.join(REPO, "eval/dataset/samples", `${sample.sampleId}.json`), "utf8"));
    assert.equal(sample.notice.qrUrl, landing.url, `${sample.id} 的二维码链接应等于落地页 url`);
    assert.ok(existsSync(noticeImagePath(sample.id)), `${sample.id} 的通知截图已入库`);
  }
});
