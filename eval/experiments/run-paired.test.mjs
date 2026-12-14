/**
 * 国赛配对实验运行器 · 离线端到端测试
 * 运行：node --test eval/experiments/run-paired.test.mjs（需已安装 playwright chromium；不调用真实模型）
 *
 * 用 --fake-model 回复脚本代替模型，实际起 fixture 服务和浏览器采集，检查：
 *   - B 组主分析只调用一次、C 组最多两次；B/C 首次请求一致（配对 ok）；
 *   - 主文档不可核验的样本，即使模型给低风险也出 unknown；
 *   - 汇总表行数、分母、改判清单、模型模式标注；
 *   - 预算停跑、参数校验、拒绝覆盖；配对失败的行单列。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..", "..");
const RUNNER = path.join(HERE, "run-paired.mjs");
const TABLE = path.join(HERE, "national-table.mjs");
const RESULTS = path.join(HERE, "results");

/**
 * 假模型：按样本与组别给出可控回复。
 *   incomplete-captcha → 低风险（验证服务端裁决会改判）
 *   official-abc       → 首轮输出损坏的 JSON（验证 C 组会重试、B 组不会）
 *   sso-github-portal  → B 组答 unknown、C 组答正常（制造一条改判记录）
 *   其余               → 可疑并引用 ev-url
 */
const FAKE_MODEL = `
const reply = (risk, evidenceIds = ["ev-url"]) => JSON.stringify({
  risk,
  evidenceSufficiency: risk === "unknown" ? "insufficient" : "sufficient",
  gaps: [],
  summary: "测试回复",
  findings: [{ id: "f1", statement: "测试结论", kind: "observed_fact", evidenceIds, alternativeExplanations: [] }],
  unknowns: risk === "unknown" ? ["测试未知事项"] : [],
  recommendedAction: "测试建议",
});
export default ({ sampleId, group, turn, kind }) => {
  if (kind === "vision") return "截图显示一个测试页面";
  if (sampleId === "official-abc" && turn === 1) return "这不是 JSON";
  if (sampleId === "official-abc") return reply("no_significant_risk");
  if (sampleId === "sso-github-portal") return group === "B" ? reply("unknown") : reply("no_significant_risk");
  if (sampleId === "incomplete-captcha") return reply("no_significant_risk", ["ev-text-1", "ev-vision"]);
  return reply("suspicious");
};
`;

const SAMPLES = ["incomplete-captcha", "official-abc", "sso-github-portal", "look-chsi-sub"];

function node(args) {
  const result = spawnSync(process.execPath, args, { cwd: REPO, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const readJsonl = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** 每个用例一个唯一批次标识；运行器在 results/ 下建的目录与临时回复脚本在结束时一并清掉 */
function makeTemp() {
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const script = path.join(os.tmpdir(), `veripage-fake-model-${token}.mjs`);
  writeFileSync(script, FAKE_MODEL);
  return {
    token,
    script,
    dir: (prefix) => path.join(RESULTS, `national-${prefix}-${token}`),
    cleanup: () => {
      rmSync(script, { force: true });
      for (const name of readdirSync(RESULTS)) {
        if (name.endsWith(token)) rmSync(path.join(RESULTS, name), { recursive: true, force: true });
      }
    },
  };
}

test("配对运行器：离线端到端", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("test");
    const result = node([RUNNER, "--samples", SAMPLES.join(","), "--out", `test-${tmp.token}`, "--fake-model", tmp.script]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);

    const a = readJsonl(path.join(dir, "A.jsonl"));
    const b = readJsonl(path.join(dir, "B.jsonl"));
    const c = readJsonl(path.join(dir, "C.jsonl"));
    assert.equal(a.length + b.length + c.length, 12, "4 例 × 3 组 = 12 行");

    // A 组不调模型、不参与配对
    for (const r of a) {
      assert.equal(r.status, "ok");
      assert.equal(r.calls.chat, 0);
      assert.equal(r.paired, "n/a");
    }

    // B 组只调用一次；C 组最多两次；首次请求逐字一致；视觉结果共享
    for (let i = 0; i < b.length; i += 1) {
      const sampleId = b[i].sampleId;
      assert.equal(b[i].calls.chat, 1, `B ${sampleId} 只调用一次`);
      assert.ok(c[i].calls.chat >= 1 && c[i].calls.chat <= 2, `C ${sampleId} 调用次数`);
      assert.equal(b[i].paired, "ok", `${sampleId} 配对`);
      assert.equal(c[i].paired, "ok");
      assert.equal(b[i].firstRequestHash, c[i].firstRequestHash, `${sampleId} 首次请求哈希一致`);
      assert.deepEqual(b[i].firstInput, c[i].firstInput);
      assert.equal(c[i].calls.vision, 1, "视觉结果由 C 组先取得");
      assert.equal(b[i].calls.vision, 0, "B 组复用视觉结果");
      assert.equal(c[i].latencyMs.collection > 0, true, "采集耗时记在 C 组");
      assert.equal(b[i].latencyMs.collection, 0);
    }

    // 首轮输出损坏：C 组第二轮拿到有效结果，B 组单轮直接降级
    const bBroken = b.find((r) => r.sampleId === "official-abc");
    const cBroken = c.find((r) => r.sampleId === "official-abc");
    assert.equal(cBroken.calls.chat, 2);
    assert.equal(cBroken.risk, "no_significant_risk");
    assert.equal(cBroken.modelFailed, false);
    assert.equal(bBroken.calls.chat, 1);
    assert.equal(bBroken.risk, "unknown");
    assert.equal(bBroken.modelFailed, true, "B 组单轮不可解析即模型失败");

    // 主文档只有验证码：模型给低风险，服务端改判 unknown
    for (const [name, rows] of [["B", b], ["C", c]]) {
      const r = rows.find((x) => x.sampleId === "incomplete-captcha");
      assert.equal(r.risk, "unknown", `${name} 组验证码页出 unknown`);
      assert.equal(r.sufficiency, "insufficient");
      assert.equal(r.modelFailed, false, "模型其实给了低风险，改判来自服务端");
      assert.ok(r.gaps.some((g) => g.includes("仅取得验证页")));
      assert.equal(r.validateOk, true);
    }

    // 留档
    const meta = JSON.parse(readFileSync(path.join(dir, "run-meta.json"), "utf8"));
    assert.equal(meta.models.mode, "fake");
    assert.equal(meta.samples.count, 4);
    assert.equal(meta.samples.source, "--samples 指定");
    const gitSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
    assert.equal(meta.app.gitSha, gitSha, "登记应用 Git SHA");
    for (const r of [...b, ...c]) {
      for (const file of r.rawIndex) assert.ok(existsSync(path.join(dir, file)), `留档 ${file}`);
      assert.ok(existsSync(path.join(dir, r.snapshot)), `快照 ${r.snapshot}`);
    }
    const pngs = readdirSync(path.join(dir, "snapshots")).filter((name) => name.endsWith(".png"));
    assert.equal(pngs.length, 8, "B、C 各 4 例，每例一张截图");
    const snapshot = JSON.parse(readFileSync(path.join(dir, c[3].snapshot), "utf8"));
    assert.equal(snapshot.artifactIds.length, 1, "快照引用截图产物");
    const shotEvidence = snapshot.evidence.find((e) => e.type === "screenshot");
    assert.equal(shotEvidence.artifactId, snapshot.artifactIds[0]);
    assert.ok(pngs.includes(`look-chsi-sub-C-${snapshot.artifactIds[0]}.png`), "截图文件按 artifactId 命名");
    const rawFirst = JSON.parse(readFileSync(path.join(dir, c[0].rawIndex[0]), "utf8"));
    assert.equal(rawFirst.response.model, "fake-model");
    assert.equal(rawFirst.request.messages[0].role, "system");

    // 汇总表
    assert.equal(readJsonl(path.join(dir, "rows.jsonl")).length, 12);
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /共 12 行/);
    assert.match(table, /\| B 单轮模型 \| 1\/10 \| 0\/9 \| 1\/5 \|/);
    assert.match(table, /\| C 完整工作流 \| 1\/10 \| 0\/9 \| 1\/5 \|/);
    assert.match(table, /`sso-github-portal` \| no_significant_risk \| unknown \| no_significant_risk \|/);
    assert.doesNotMatch(table, /\(未知\)/, "批次信息来自 run-meta");
    // 审核 2026-12-13 P2：模拟批次的汇总表不能写成真实调用
    assert.match(table, /离线模拟批次/);
    assert.match(table, /模型为离线模拟/);
    assert.doesNotMatch(table, /模型为真实调用/);
  } finally {
    tmp.cleanup();
  }
});

test("配对运行器：预算停跑、拒绝覆盖与参数校验", () => {
  const tmp = makeTemp();
  try {
    // 每样本最多 3 次文本调用：上限 4 时第 2 例即停
    const dir = tmp.dir("budget");
    const stopped = node([RUNNER, "--samples", SAMPLES.join(","), "--out", `budget-${tmp.token}`, "--fake-model", tmp.script, "--max-text", "4"]);
    assert.equal(stopped.code, 3, stopped.stderr);
    const c = readJsonl(path.join(dir, "C.jsonl"));
    assert.equal(c[0].status, "ok");
    assert.ok(c.slice(1).every((r) => r.status === "budget-stopped" && r.risk === null));
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /未产出报告/);
    assert.match(table, /budget-stopped/);

    // 已有产物默认拒绝覆盖
    const again = node([RUNNER, "--samples", SAMPLES[0], "--out", `budget-${tmp.token}`, "--fake-model", tmp.script]);
    assert.equal(again.code, 2);
    assert.match(again.stderr, /拒绝覆盖/);

    // 非法参数：退出码 2，且不产生任何目录
    const bad = [
      ["--set", "nope"],
      ["--samples", "not-a-sample"],
      ["--samples", "official-abc,official-abc"],
      ["--samples", "official-abc", "--set", "debug"],
      ["--samples", "official-abc", "--max-text", "oops"],
      ["--samples", "official-abc", "--timeout", "0"],
      ["--samples", "official-abc", "--out", "../escape"],
      ["--samples", "official-abc", "--out", "a/b"],
      ["--samples", "official-abc", "--no-such-flag"],
    ];
    const before = readdirSync(RESULTS).length;
    for (const args of bad) {
      const r = node([RUNNER, ...args]);
      assert.equal(r.code, 2, `${args.join(" ")} 应退出 2：${r.stderr}`);
    }
    assert.equal(readdirSync(RESULTS).length, before, "非法参数不产生任何目录");
  } finally {
    tmp.cleanup();
  }
});

test("汇总表：配对失败的行单列且不进对照", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("pair");
    const result = node([RUNNER, "--samples", "official-abc,incomplete-empty", "--out", `pair-${tmp.token}`, "--fake-model", tmp.script]);
    assert.equal(result.code, 0, result.stderr);
    // 人为把一例标成配对失败，再单独重新生成汇总
    const bFile = path.join(dir, "B.jsonl");
    const b = readJsonl(bFile).map((r) => (r.sampleId === "official-abc" ? { ...r, paired: "failed", pairedReason: "测试：请求不一致" } : r));
    writeFileSync(bFile, b.map((r) => `${JSON.stringify(r)}\n`).join(""));
    const regen = node([TABLE, dir]);
    assert.equal(regen.code, 0, regen.stderr);
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /配对失败（不进入对照）/);
    assert.match(table, /`official-abc`：测试：请求不一致/);
    assert.match(table, /\| B 单轮模型 \| [^|]*\| [^|]*\| [^|]*\| [^|]*\| 1\/2 \| 1 \|/, "可配对样本 1/2、配对失败 1");
  } finally {
    tmp.cleanup();
  }
});
