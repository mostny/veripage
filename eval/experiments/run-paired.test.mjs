/**
 * 国赛配对实验运行器 · 离线端到端测试
 * 运行：node --test eval/experiments/run-paired.test.mjs（需已安装 playwright chromium；不调用真实模型）
 *
 * 用 --fake-model 回复脚本代替模型，实际起 fixture 服务和浏览器采集，检查：
 *   - B 组只做一轮分析，且复用 C 组同一请求的首轮答复（不独立采样）；C 组最多两次；B/C 首次请求一致（配对 ok）；
 *   - 主文档不可核验的样本，即使模型给低风险也出 unknown；
 *   - 汇总表行数、分母、改判清单、模型模式标注；
 *   - 预算停跑、参数校验、拒绝覆盖；显式 --overwrite 时整个批次目录重建；配对失败的行单列；
 *   - 补证归因：任一组模型没给出可用判断（例如 C 的补证轮输出无法解析）的行是无效对照，不算补证改判。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, rmSync, readdirSync, mkdirSync } from "node:fs";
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
 *   sso-github-portal  → B、C 各自采样时会答出不同结论（用于确认复用首轮答复后不再出现这类改判）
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

function node(args, env = {}) {
  const result = spawnSync(process.execPath, args, { cwd: REPO, encoding: "utf8", env: { ...process.env, ...env } });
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

    // B 组复用 C 的首轮答复；C 组最多两次；首次请求逐字一致；视觉结果共享
    for (let i = 0; i < b.length; i += 1) {
      const sampleId = b[i].sampleId;
      assert.equal(b[i].calls.chat, 0, `B ${sampleId} 不独立调用，复用 C 的首轮答复`);
      assert.equal(b[i].firstTurnReplayed, true);
      assert.equal(c[i].firstTurnReplayed, false);
      assert.ok(c[i].calls.chat >= 1 && c[i].calls.chat <= 2, `C ${sampleId} 调用次数`);
      assert.equal(b[i].paired, "ok", `${sampleId} 配对`);
      assert.equal(c[i].paired, "ok");
      assert.equal(b[i].firstRequestHash, c[i].firstRequestHash, `${sampleId} 首次请求哈希一致`);
      assert.deepEqual(b[i].firstInput, c[i].firstInput);
      assert.equal(c[i].calls.vision, 1, "视觉结果由 C 组先取得");
      assert.equal(b[i].calls.vision, 0, "B 组复用视觉结果");
      assert.equal(c[i].latencyMs.collection > 0, true, "采集耗时记在 C 组");
      // 首轮答复相同且 C 没有第二轮：两组结论必须一致（审核 2026-12-13 P2）
      if (!c[i].secondTurn.called) assert.equal(b[i].risk, c[i].risk, `${sampleId} 共用首轮答复且无第二轮，结论应一致`);
      assert.equal(b[i].latencyMs.collection, 0);
    }

    // 首轮输出损坏：C 组第二轮拿到有效结果，B 组单轮直接降级
    const bBroken = b.find((r) => r.sampleId === "official-abc");
    const cBroken = c.find((r) => r.sampleId === "official-abc");
    assert.equal(cBroken.calls.chat, 2);
    assert.equal(cBroken.risk, "no_significant_risk");
    assert.equal(cBroken.modelFailed, false);
    assert.equal(bBroken.calls.chat, 0);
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
    assert.match(table, /自检通过：3 例共用首轮答复且 C 未调用第二轮，B 与 C 结论全部一致/);
    // 唯一的改判来自 C 的第二轮纠偏，而不是首轮采样差异
    assert.match(table, /`official-abc` \| no_significant_risk \| unknown \| no_significant_risk \| 是 \| 是 \|/);
    assert.doesNotMatch(table, /配对成功的样本里，B 与 C 的最终风险全部一致。\n\n### `sso-github-portal`/);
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
    // 预算预估按每样本最坏 3 次文本调用（C 2 次 + B 未复用时 1 次）：上限 4 时跑完第 2 例即停
    const dir = tmp.dir("budget");
    const stopped = node([RUNNER, "--samples", SAMPLES.join(","), "--out", `budget-${tmp.token}`, "--fake-model", tmp.script, "--max-text", "4"]);
    assert.equal(stopped.code, 3, stopped.stderr);
    const c = readJsonl(path.join(dir, "C.jsonl"));
    assert.equal(c[0].status, "ok");
    assert.ok(c.slice(2).every((r) => r.status === "budget-stopped" && r.risk === null), c.map((r) => r.status).join(","));
    assert.ok(c.slice(0, 2).every((r) => r.status === "ok"));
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

test("配对运行器：去补证组只关闭知识补证", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("supp");
    // 首轮回复带一个指向知识库的缺口，且引用一个不存在的证据：C 会把补证与修复合并进第二轮
    // 假模型把自己收到的组别与轮次写进日志，用来核对「复用首轮后纠偏是第 2 轮」
    const turnLog = path.join(os.tmpdir(), `veripage-turns-${tmp.token}.log`);
    const script = path.join(os.tmpdir(), `veripage-fake-model-supp-${tmp.token}.mjs`);
    writeFileSync(script, `
      import { appendFileSync } from "node:fs";
      const first = JSON.stringify({
        risk: "unknown", evidenceSufficiency: "insufficient", gaps: ["该站点是否收录于官方域白名单未知"], summary: "测试",
        findings: [{ id: "f1", statement: "页面属于某品牌", kind: "observed_fact", evidenceIds: ["ev-not-exist"], alternativeExplanations: [] }],
        unknowns: ["品牌归属待核验"], recommendedAction: "测试",
      });
      const second = JSON.stringify({
        risk: "no_significant_risk", evidenceSufficiency: "partial", gaps: ["受控缺口"], summary: "测试",
        findings: [{ id: "f1", statement: "测试结论", kind: "observed_fact", evidenceIds: ["ev-url"], alternativeExplanations: [] }],
        unknowns: [], recommendedAction: "测试",
      });
      export default ({ group, turn, kind }) => {
        if (kind === "chat") appendFileSync(process.env.VP_FAKE_TURN_LOG, group + ":" + turn + "\\n");
        return kind === "vision" ? "截图显示一个测试页面" : turn === 1 ? first : second;
      };
    `);
    const env = { VP_FAKE_TURN_LOG: turnLog };
    const result = node([RUNNER, "--samples", "sso-qcloud-portal", "--out", `supp-${tmp.token}`, "--fake-model", script, "--with-no-supplement"], env);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const c = readJsonl(path.join(dir, "C.jsonl"))[0];
    const d = readJsonl(path.join(dir, "C-no-supplement.jsonl"))[0];
    assert.equal(c.secondTurn.called, true, "C 触发第二轮");
    assert.ok(c.secondTurn.addedEvidenceIds.length > 0, "C 的第二轮补了知识证据");
    assert.match(c.secondTurn.prompt, /补证轮/);
    assert.equal(d.secondTurn.called, true, "去补证组仍可用第二轮做引用修复");
    assert.doesNotMatch(d.secondTurn.prompt ?? "", /补证轮/, "去补证组的第二轮不是补证");
    assert.equal(d.secondTurn.addedEvidenceIds.length, 0);
    assert.equal(d.firstTurnReplayed, true, "去补证组复用 C 的首轮答复");
    assert.equal(d.calls.chat, 1);
    assert.equal(d.validateOk, true, JSON.stringify(d.validateErrors));
    // 复审 2026-12-14 P3：复用首轮后，纠偏请求是第 2 轮；被复用的首轮不占实际调用
    const turns = readFileSync(turnLog, "utf8").trim().split("\n");
    assert.deepEqual(turns, ["C:1", "C:2", "C-no-supplement:2"], turns.join(" "));
    assert.equal(d.risk, c.risk, "同一份首轮答复，C 补证后与去补证组结论相同");
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(table, /共 4 行/);
    assert.match(table, /## 补证归因（C 去补证 vs C）/);
    assert.match(table, /`sso-qcloud-portal` \| no_significant_risk \| no_significant_risk \| no_significant_risk \| 是 \| 是 \| 结论相同 \|/);
    assert.match(table, /补证改变了 0 例的结论。C 未补证/);

    // 复审 2026-12-14 P2：去补证组没形成报告时是无效对照，不能算补证改判
    const dFile = path.join(dir, "C-no-supplement.jsonl");
    writeFileSync(dFile, `${JSON.stringify({ ...d, status: "timeout", risk: null, error: "超过单组时限" })}\n`);
    assert.equal(node([TABLE, dir]).code, 0);
    const invalidTable = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(invalidTable, /无效对照：去补证组timeout（超过单组时限）/);
    assert.match(invalidTable, /补证改变了 0 例的结论。另有 1 例是无效对照/);

    // 默认不带该参数时不产出这一组
    const plain = tmp.dir("plain");
    assert.equal(node([RUNNER, "--samples", "official-abc", "--out", `plain-${tmp.token}`, "--fake-model", script], env).code, 0);
    assert.ok(!existsSync(path.join(plain, "C-no-supplement.jsonl")));
    assert.match(readFileSync(path.join(plain, "table.md"), "utf8"), /共 3 行/);
    rmSync(script, { force: true });
    rmSync(turnLog, { force: true });
  } finally {
    tmp.cleanup();
  }
});

test("汇总表：补证归因里任一组模型没给出可用判断的行都是无效对照", () => {
  // 复审 2026-12-16 P2：原来只排除去补证组的模型失败。C 的补证轮失败时结论是服务端降级出来的，
  // 与去补证组的差异会被记成「补证改变了结论」。这里不起浏览器，直接写结果行重出汇总表
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("attr");
    mkdirSync(dir, { recursive: true });
    const base = {
      category: "sso",
      groupField: "sso-qcloud",
      url: "https://example.com/",
      expectRisk: "no_significant_risk",
      expect: "benign",
      blacklist: false,
      status: "ok",
      paired: "ok",
      sufficiency: "sufficient",
      latencyMs: { collection: 10, vision: 10, group: 10 },
      tokens: { prompt: 0, completion: 0 },
      finishLength: 0,
    };
    const second = (called, added, prompt) => ({ called, addedEvidenceIds: added, prompt });
    const writeGroup = (group, row) =>
      writeFileSync(path.join(dir, `${group}.jsonl`), `${JSON.stringify({ ...base, group, sampleId: "sso-qcloud-portal", ...row })}\n`);
    /** @param {object} c C 组行上与默认值不同的字段；d 同理 */
    const build = ({ c = {}, d = {} } = {}) => {
      writeGroup("A", { paired: "n/a", risk: "no_significant_risk", calls: { chat: 0, vision: 0 }, latencyMs: { collection: 0, vision: 0, group: 0 } });
      writeGroup("B", { risk: "unknown", modelFailed: false, calls: { chat: 0, vision: 0 }, firstTurnReplayed: true, secondTurn: second(false, [], null) });
      writeGroup("C", {
        risk: "unknown",
        modelFailed: true,
        calls: { chat: 2, vision: 1 },
        firstTurnReplayed: false,
        secondTurn: second(true, ["ev-knowledge-sup-1"], "补证轮"),
        ...c,
      });
      writeGroup("C-no-supplement", {
        risk: "no_significant_risk",
        modelFailed: false,
        calls: { chat: 1, vision: 0 },
        firstTurnReplayed: true,
        secondTurn: second(true, [], "修复"),
        ...d,
      });
      const result = node([TABLE, dir]);
      assert.equal(result.code, 0, result.stderr);
      return readFileSync(path.join(dir, "table.md"), "utf8");
    };
    // 只取补证归因小节里的那一行（「C 组第二轮触发记录」小节里同样开头的行不是它）
    const rowOf = (table) =>
      table
        .split("## 补证归因（C 去补证 vs C）")[1]
        .split("\n")
        .find((l) => l.startsWith("| `sso-qcloud-portal` |"));

    // C 的补证轮失败、去补证组的纠偏轮成功：不能记成补证改变了结论
    const cFailed = build();
    assert.match(rowOf(cFailed), /无效对照：C 组模型未给出可用判断 \|$/);
    assert.match(cFailed, /补证改变了 0 例的结论。另有 1 例是无效对照/);

    // 反过来：去补证组失败（原有规则）
    const dFailed = build({ c: { risk: "no_significant_risk", modelFailed: false }, d: { risk: "unknown", modelFailed: true } });
    assert.match(rowOf(dFailed), /无效对照：去补证组模型未给出可用判断 \|$/);
    assert.match(dFailed, /补证改变了 0 例的结论。另有 1 例是无效对照/);

    // 两组都失败
    const bothFailed = build({ d: { risk: "unknown", modelFailed: true } });
    assert.match(rowOf(bothFailed), /无效对照：(?:C 组|去补证组)模型未给出可用判断 \|$/);
    assert.match(bothFailed, /补证改变了 0 例的结论。另有 1 例是无效对照/);

    // 两组都正常、C 补了证且结论不同：仍然算补证改判，不因为这次修改而被排除
    const attributed = build({ c: { modelFailed: false } });
    assert.match(rowOf(attributed), /补证改变了结论 \|$/);
    assert.match(attributed, /补证改变了 1 例的结论。C 未补证/);
  } finally {
    tmp.cleanup();
  }
});

test("配对运行器：C 的补证轮失败、去补证组的纠偏轮成功", () => {
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("attr");
    const script = path.join(os.tmpdir(), `veripage-fake-model-attr-${tmp.token}.mjs`);
    // 首轮同上一例（带知识库缺口、引用了不存在的证据）；第二轮 C 的答复无法解析，其余组的纠偏轮正常
    writeFileSync(script, `
      const first = JSON.stringify({
        risk: "unknown", evidenceSufficiency: "insufficient", gaps: ["该站点是否收录于官方域白名单未知"], summary: "测试",
        findings: [{ id: "f1", statement: "页面属于某品牌", kind: "observed_fact", evidenceIds: ["ev-not-exist"], alternativeExplanations: [] }],
        unknowns: ["品牌归属待核验"], recommendedAction: "测试",
      });
      const second = JSON.stringify({
        risk: "no_significant_risk", evidenceSufficiency: "partial", gaps: ["受控缺口"], summary: "测试",
        findings: [{ id: "f1", statement: "测试结论", kind: "observed_fact", evidenceIds: ["ev-url"], alternativeExplanations: [] }],
        unknowns: [], recommendedAction: "测试",
      });
      export default ({ group, turn, kind }) =>
        kind === "vision" ? "截图显示一个测试页面" : turn === 1 ? first : group === "C" ? "这不是 JSON" : second;
    `);
    const result = node([RUNNER, "--samples", "sso-qcloud-portal", "--out", `attr-${tmp.token}`, "--fake-model", script, "--with-no-supplement"]);
    // 答复无法解析不属于运行器的「模型调用失败」（那类是鉴权、额度、网络、超时，退出码 4），批次照常完成
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const c = readJsonl(path.join(dir, "C.jsonl"))[0];
    const d = readJsonl(path.join(dir, "C-no-supplement.jsonl"))[0];
    assert.equal(c.secondTurn.called, true, "C 触发补证轮");
    assert.ok(c.secondTurn.addedEvidenceIds.length > 0, "C 的第二轮补了知识证据");
    assert.equal(c.analyzerState, "failed", "C 的补证轮输出无法解析");
    assert.equal(c.modelFailed, true, "C 的补证轮没有给出可用判断");
    assert.equal(c.risk, "unknown", "C 的结论是服务端降级出来的");
    assert.equal(d.firstTurnReplayed, true, "去补证组复用 C 的首轮答复");
    assert.equal(d.modelFailed, false);
    assert.equal(d.risk, "no_significant_risk", "去补证组的纠偏轮成功");
    assert.notEqual(d.risk, c.risk, "两组结论不同");
    const table = readFileSync(path.join(dir, "table.md"), "utf8");
    assert.match(
      table,
      /`sso-qcloud-portal` \| no_significant_risk \| no_significant_risk \| unknown \| 是 \| 是 \| 无效对照：C 组模型未给出可用判断 \|/,
    );
    assert.match(table, /补证改变了 0 例的结论。另有 1 例是无效对照/);
    assert.doesNotMatch(table, /补证改变了 1 例/);
    rmSync(script, { force: true });
  } finally {
    tmp.cleanup();
  }
});

test("配对运行器：--overwrite 显式覆盖时整个批次目录重建", () => {
  // 这个参数原来读错了字段，一直无效：同名批次即使带了 --overwrite 也永远被拒
  const tmp = makeTemp();
  try {
    const dir = tmp.dir("over");
    const first = node([RUNNER, "--samples", "official-abc,incomplete-empty", "--out", `over-${tmp.token}`, "--fake-model", tmp.script, "--with-no-supplement"]);
    assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
    assert.ok(existsSync(path.join(dir, "C-no-supplement.jsonl")));
    // 上一轮留下的派生产物：评审案例包目录和一个别的文件
    mkdirSync(path.join(dir, "case-packages"));
    writeFileSync(path.join(dir, "case-packages", "stale.json"), "{}");
    writeFileSync(path.join(dir, "stale.txt"), "上一轮");

    // 不带 --overwrite：仍然拒绝，目录原样不动
    const refused = node([RUNNER, "--samples", "official-abc", "--out", `over-${tmp.token}`, "--fake-model", tmp.script]);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /拒绝覆盖/);
    assert.equal(readFileSync(path.join(dir, "stale.txt"), "utf8"), "上一轮");

    // 带 --overwrite：整个目录重建，上一轮多出来的组、案例包和别的文件都不保留
    const second = node([RUNNER, "--samples", "official-abc", "--out", `over-${tmp.token}`, "--fake-model", tmp.script, "--overwrite"]);
    assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
    assert.deepEqual(readdirSync(dir).sort(), ["A.summary.json", "B.summary.json", "C.summary.json", "raw", "run-meta.json", "rows.jsonl", "snapshots", "table.md", ...["A", "B", "C"].map((g) => `${g}.jsonl`)].sort(), readdirSync(dir).sort().join(", "));
    assert.equal(readJsonl(path.join(dir, "C.jsonl")).length, 1);
    assert.match(readFileSync(path.join(dir, "table.md"), "utf8"), /共 3 行/, "汇总表里没有上一轮的去补证组");

    // 覆盖不能把删除带到 results/ 之外，也不能指向正式产物根目录：参数校验仍然先于任何写入
    const before = readdirSync(RESULTS).length;
    for (const out of ["..", ".", "../escape", "a/b"]) {
      const bad = node([RUNNER, "--samples", "official-abc", "--out", out, "--fake-model", tmp.script, "--overwrite"]);
      assert.equal(bad.code, 2, `--out ${out} 应退出 2：\n${bad.stdout}\n${bad.stderr}`);
    }
    assert.equal(readdirSync(RESULTS).length, before, "非法的 --out 不产生也不删除任何目录");
  } finally {
    tmp.cleanup();
  }
});