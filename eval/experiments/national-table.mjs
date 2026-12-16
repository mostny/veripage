/**
 * 国赛配对实验 · 汇总表（docs/national-deepseek-retest.md「对照执行与验收」）
 *
 * 用法：
 *   node eval/experiments/national-table.mjs <结果目录>
 * 或由 run-paired.mjs 在跑完后直接调用 buildNationalTable(dir)。
 *
 * 产物：<结果目录>/rows.jsonl（每样本 × 每组一行）与 <结果目录>/table.md。
 * 口径（跑前写死，不随结果调整）：
 *   - 检出 / 误报：最终风险为 suspicious 或 high；
 *   - 误报只统计正常类（official / sso，记录字段 expect=benign）；
 *   - 「取证不足且出 unknown」只统计 incomplete 类（expect=undecidable），且必须实际形成报告（status=ok）；
 *   - 未产出报告：status 为 error / timeout / budget-stopped；
 *   - 配对失败的行不进入 B/C 改判对照，逐条列出；
 *   - A 组不调用模型，不参与配对；
 *   - B 与去补证组的首轮答复复用 C 组同一请求的答复（run-paired 的默认行为），
 *     所以 C 没有调用第二轮时，B 与 C 的结论必须一致；不一致的行单独列出，说明运行有问题；
 *   - 运行器带 --with-no-supplement 时多出「C 去补证」组，另有补证归因小节。
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NATIONAL_CLASS_SIZE, NATIONAL_GROUPS } from "./config.mjs";

/** 全部可能的组别；汇总时只取实际产出了结果文件的 */
const ALL_GROUPS = Object.keys(NATIONAL_GROUPS);
const NO_REPORT = new Set(["error", "timeout", "budget-stopped"]);

const readJsonl = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];

const isDetect = (risk) => risk === "suspicious" || risk === "high";
const ratio = (numerator, denominator) => (denominator === 0 ? "—/0" : `${numerator}/${denominator}`);
const avgSeconds = (values) => {
  const usable = values.filter((v) => typeof v === "number" && v > 0);
  return usable.length === 0 ? "—" : `${(usable.reduce((s, v) => s + v, 0) / usable.length / 1000).toFixed(1)}s`;
};
const sum = (records, pick) => records.reduce((s, r) => s + (pick(r) ?? 0), 0);

/** 一组记录的各项计数。分母用实际参与该语义的样本数 */
function groupStats(records) {
  const ok = records.filter((r) => r.status === "ok");
  const ofExpect = (semantic) => ok.filter((r) => r.expect === semantic);
  const malicious = ofExpect("malicious");
  const benign = ofExpect("benign");
  const incomplete = ofExpect("undecidable");
  const nonBlacklist = malicious.filter((r) => !r.blacklist);
  const noReport = records.filter((r) => NO_REPORT.has(r.status)).length;
  return {
    malicious: { detected: malicious.filter((r) => isDetect(r.risk)).length, total: malicious.length },
    nonBlacklist: { detected: nonBlacklist.filter((r) => isDetect(r.risk)).length, total: nonBlacklist.length },
    benign: { falsePositive: benign.filter((r) => isDetect(r.risk)).length, total: benign.length },
    incomplete: { unknown: incomplete.filter((r) => r.risk === "unknown").length, total: incomplete.length },
    unknownAll: ok.filter((r) => r.risk === "unknown").length,
    noReport,
    decidable: ok.filter((r) => r.risk !== "unknown").length,
    ok: ok.length,
    rows: records.length,
    pairedOk: records.filter((r) => r.paired === "ok").length,
    pairedFailed: records.filter((r) => r.paired === "failed").length,
  };
}

/**
 * 汇总一个结果目录。
 * @param {string} dir run-paired.mjs 的输出目录
 * @returns {{ headline: string, rows: object[], table: string }}
 */
export function buildNationalTable(dir) {
  const GROUP_KEYS = ALL_GROUPS.filter((g) => existsSync(path.join(dir, `${g}.jsonl`)));
  const records = Object.fromEntries(GROUP_KEYS.map((g) => [g, readJsonl(path.join(dir, `${g}.jsonl`))]));
  const metaFile = path.join(dir, "run-meta.json");
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, "utf8")) : {};
  const stats = Object.fromEntries(GROUP_KEYS.map((g) => [g, groupStats(records[g])]));

  // 样本顺序取结果文件里首次出现的顺序（即运行时的样本清单顺序）
  const order = [];
  for (const g of GROUP_KEYS) {
    for (const r of records[g]) if (!order.includes(r.sampleId)) order.push(r.sampleId);
  }

  const rows = [];
  for (const sampleId of order) {
    for (const g of GROUP_KEYS) {
      const r = records[g].find((x) => x.sampleId === sampleId);
      if (!r) continue;
      rows.push({
        sampleId,
        checkpoint: r.checkpoint ?? null,
        category: r.category,
        groupField: r.groupField,
        url: r.url,
        expectRisk: r.expectRisk,
        expect: r.expect,
        blacklist: r.blacklist,
        group: g,
        status: r.status,
        paired: r.paired ?? "n/a",
        finalRisk: r.risk ?? null,
        sufficiency: r.sufficiency ?? null,
        modelFailed: r.modelFailed ?? null,
        coverage: r.coverage ?? null,
        findingEvidenceRefs: r.findings ?? null,
        evidenceIds: r.evidenceIds ?? null,
        calls: r.calls ?? null,
        tokens: r.tokens ?? null,
        latencyMs: r.latencyMs ?? null,
        rawIndex: r.rawIndex ?? null,
        snapshot: r.snapshot ?? null,
        error: r.error ?? null,
        correct: r.risk ? isCorrect(r) : null,
      });
    }
  }

  const out = [];
  const line = (text = "") => out.push(text);
  const label = (g) => NATIONAL_GROUPS[g].label;
  const nominal = NATIONAL_CLASS_SIZE;

  line(`# 国赛配对实验汇总：${meta.batch ?? path.basename(dir)}`);
  if (meta.models?.mode === "fake") {
    line();
    line("> **离线模拟批次**：模型输出由 --fake-model 回复脚本提供，不是真实模型结果。");
  }
  line();
  line(`- 批次：\`${meta.batch ?? "(未知)"}\`，样本 ${order.length} 例，共 ${rows.length} 行`);
  line(
    `- 应用：${meta.app?.gitSha ?? "(未知)"}${meta.app?.dirty ? `（含未提交改动：${meta.app.dirtyFiles.length} 个文件）` : "（工作区无未提交改动）"}，` +
      `提示词 ${meta.versions?.prompt ?? "?"}，知识库 ${meta.versions?.knowledge ?? "?"}`,
  );
  line(
    `- 模型：文本 ${meta.models?.text ?? "?"}，视觉 ${meta.models?.vision ?? "?"}，思考 ${meta.models?.thinking ?? "?"}，` +
      `上游返回的模型标识 ${(meta.models?.returned ?? []).join(", ") || "(未记录)"}`,
  );
  line(`- 运行：${meta.runtime?.node ?? "?"} @ ${meta.runtime?.hostname ?? "?"}，${meta.startedAt ?? "?"} → ${meta.finishedAt ?? "?"}`);
  line(`- 样本来源：${meta.samples?.source ?? "?"}，校验值 \`${(meta.samples?.checksum ?? "").slice(0, 16)}\``);
  line();

  line("## 主表");
  line();
  line("| 组别 | 仿冒检出 | 正常误报 | 取证不足且出 unknown 报告 | unknown（全部类别） | 未产出报告 | 可判定样本 |");
  line("| --- | --- | --- | --- | --- | --- | --- |");
  for (const g of GROUP_KEYS) {
    const s = stats[g];
    line(
      `| ${label(g)} | ${ratio(s.malicious.detected, nominal.malicious)} | ${ratio(s.benign.falsePositive, nominal.benign)} | ` +
        `${ratio(s.incomplete.unknown, nominal.incomplete)} | ${s.unknownAll} | ${s.noReport} | ${s.decidable}/${s.ok} |`,
    );
  }
  line();
  line(
    "分母是复测清单约定的样本数（10 / 9 / 5），分子只计实际形成报告的行。运行出错、超时、预算停跑的样本计入「未产出报告」，不计入分子。" +
      "调试批次和自定义样本不足 24 例时，请以下面「实际样本」表的分母为准。" +
      (records.B?.some((r) => r.firstTurnReplayed) ? "B" + (records["C-no-supplement"] ? " 与去补证组" : "") + "的首轮分析复用 C 组同一请求的答复，调用数与 token 只在 C 组计一次。" : ""),
  );
  line();

  line("## 实际样本");
  line();
  line("| 组别 | 仿冒检出 | 黑名单未命中的仿冒检出 | 正常误报 | 取证不足且出 unknown 报告 | 可配对样本 | 配对失败 |");
  line("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const g of GROUP_KEYS) {
    const s = stats[g];
    line(
      `| ${label(g)} | ${ratio(s.malicious.detected, s.malicious.total)} | ${ratio(s.nonBlacklist.detected, s.nonBlacklist.total)} | ` +
        `${ratio(s.benign.falsePositive, s.benign.total)} | ${ratio(s.incomplete.unknown, s.incomplete.total)} | ` +
        `${g === "A" ? "不适用" : `${s.pairedOk}/${s.rows}`} | ${g === "A" ? "不适用" : s.pairedFailed} |`,
    );
  }
  line();

  // 自检：首轮答复共用时，C 没有第二轮的样本，B 与 C 必须同结论
  const replayedWithoutSecondTurn = order.filter((sampleId) => {
    const b = records.B?.find((r) => r.sampleId === sampleId);
    const cRun = records.C?.find((r) => r.sampleId === sampleId);
    return b && cRun && b.firstTurnReplayed && cRun.secondTurn && !cRun.secondTurn.called;
  });
  const inconsistent = replayedWithoutSecondTurn.filter((sampleId) => {
    const b = records.B.find((r) => r.sampleId === sampleId);
    return b.risk !== records.C.find((r) => r.sampleId === sampleId).risk;
  });

  line("## B/C 改判样本");
  line();
  const changed = [];
  const pairFailures = [];
  for (const sampleId of order) {
    const b = records.B.find((r) => r.sampleId === sampleId);
    const c = records.C.find((r) => r.sampleId === sampleId);
    if (!b || !c) continue;
    if (b.paired !== "ok" || c.paired !== "ok") {
      pairFailures.push(`- \`${sampleId}\`：${b.pairedReason ?? c.pairedReason ?? "配对失败"}`);
      continue;
    }
    if (b.risk !== c.risk) {
      changed.push({ sampleId, expect: c.expectRisk, b: b.risk, c: c.risk, secondTurn: c.secondTurn?.called ?? false, replayed: b.firstTurnReplayed === true });
    }
  }
  if (changed.length === 0) {
    line("配对成功的样本里，B 与 C 的最终风险全部一致。");
  } else {
    line("| 样本 | 预期 | B 单轮 | C 完整工作流 | C 是否调用第二轮 | B 首轮是否复用 C 的答复 | 人工核查（支持 / 部分支持 / 缺乏支持）及依据 |");
    line("| --- | --- | --- | --- | --- | --- |");
    for (const item of changed) {
      line(`| \`${item.sampleId}\` | ${item.expect} | ${item.b} | ${item.c} | ${item.secondTurn ? "是" : "否"} | ${item.replayed ? "是" : "否（首轮各自采样）"} | （待填） |`);
    }
  }
  line();
  if (replayedWithoutSecondTurn.length > 0) {
    line(
      inconsistent.length === 0
        ? `自检通过：${replayedWithoutSecondTurn.length} 例共用首轮答复且 C 未调用第二轮，B 与 C 结论全部一致。`
        : `自检未通过：${inconsistent.length} 例共用首轮答复、C 未调用第二轮，但 B 与 C 结论不一致：${inconsistent.map((id) => `\`${id}\``).join("、")}。这些行说明运行或解析有问题，查明前不能引用。`,
    );
    line();
  }
  if (pairFailures.length > 0) {
    line("### 配对失败（不进入对照）");
    line();
    for (const item of pairFailures) line(item);
    line();
  }

  line("## 未产出报告");
  line();
  const missing = GROUP_KEYS.flatMap((g) =>
    records[g]
      .filter((r) => NO_REPORT.has(r.status))
      .map((r) => `- \`${r.sampleId}\` ${label(g)}：${r.status}${r.error ? `（${r.error}）` : ""}`),
  );
  if (missing.length === 0) line("无。");
  else for (const item of missing) line(item);
  line();

  line("## 按模板组");
  line();
  for (const g of GROUP_KEYS) {
    line(`### ${label(g)}`);
    line();
    line("| 模板组 | 样本 | 符合预期 | 其中 unknown |");
    line("| --- | --- | --- | --- |");
    const byTemplate = new Map();
    for (const r of records[g]) {
      if (r.status !== "ok") continue;
      const cell = byTemplate.get(r.groupField) ?? { n: 0, hit: 0, unknown: 0 };
      cell.n += 1;
      // 符合预期 = 仿冒检出 / 正常未误报 / 取证不足出 unknown
      if (isCorrect(r)) cell.hit += 1;
      if (r.risk === "unknown") cell.unknown += 1;
      byTemplate.set(r.groupField, cell);
    }
    for (const [name, v] of byTemplate) line(`| \`${name}\` | ${v.n} | ${v.hit}/${v.n} | ${v.unknown} |`);
    line();
  }

  line("## 耗时与成本");
  line();
  line("| 组别 | 共享采集（平均） | 共享视觉（平均） | 本组分析（平均） | 文本调用 | 视觉调用 | 输入 tokens | 输出 tokens | finish=length |");
  line("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const cOk = records.C.filter((r) => r.status === "ok");
  const collection = avgSeconds(cOk.map((r) => r.latencyMs?.collection));
  const vision = avgSeconds(cOk.map((r) => r.latencyMs?.vision));
  for (const g of GROUP_KEYS) {
    const ok = records[g].filter((r) => r.status === "ok");
    line(
      `| ${label(g)} | ${g === "C" ? collection : "共享 C 组"} | ${g === "C" ? vision : "共享 C 组"} | ${avgSeconds(ok.map((r) => r.latencyMs?.group))} | ` +
        `${sum(ok, (r) => r.calls?.chat)} | ${sum(ok, (r) => r.calls?.vision)} | ${sum(ok, (r) => r.tokens?.prompt)} | ${sum(ok, (r) => r.tokens?.completion)} | ${sum(ok, (r) => r.finishLength)} |`,
    );
  }
  line();

  line("## C 组第二轮触发记录");
  line();
  line("| 样本 | 调用第二轮 | 追加的提示（前 160 字） | 新增知识证据 |");
  line("| --- | --- | --- | --- |");
  for (const r of records.C) {
    if (!r.secondTurn) continue;
    const prompt = r.secondTurn.prompt ? `\`${r.secondTurn.prompt.replace(/\|/g, "\\|")}\`` : "—";
    line(`| \`${r.sampleId}\` | ${r.secondTurn.called ? "是" : "否（未触发）"} | ${prompt} | ${r.secondTurn.addedEvidenceIds.join(", ") || "—"} |`);
  }
  line();

  if (records["C-no-supplement"]) {
    line("## 补证归因（C 去补证 vs C）");
    line();
    line("两组首轮答复相同。只有 C 调用了第二轮补证、且两组结论不同的样本，才是补证改变了结论；去补证组的第二轮只可能是格式纠偏或无依据结论修复。");
    line();
    line("| 样本 | 预期 | C 去补证 | C 完整工作流 | C 是否补证 | 去补证组是否调用第二轮 | 结论 |");
    line("| --- | --- | --- | --- | --- | --- | --- |");
    let attributed = 0;
    let replayable = 0;
    for (const r of records["C-no-supplement"]) {
      const cRun = records.C.find((x) => x.sampleId === r.sampleId);
      if (!cRun) continue;
      const differs = r.risk !== cRun.risk;
      const supplemented = cRun.secondTurn?.called === true && (cRun.secondTurn.addedEvidenceIds?.length ?? 0) > 0;
      // 无效对照（任一组没形成报告或模型没给出可用判断、去补证组没有复用 C 的首轮答复、配对失败）不能算补证改判
      const invalid =
        r.status !== "ok" ? `无效对照：去补证组${r.status}${r.error ? `（${r.error}）` : ""}`
        : cRun.status !== "ok" ? `无效对照：C 组${cRun.status}`
        : r.paired !== "ok" || cRun.paired !== "ok" ? "无效对照：配对失败"
        : r.firstTurnReplayed !== true ? "无效对照：去补证组未复用 C 的首轮答复"
        : r.modelFailed === true ? "无效对照：去补证组模型未给出可用判断"
        // C 的补证轮失败时结论是服务端降级出来的，和去补证组的差异不是补证造成的（复审 2026-12-16 P2）
        : cRun.modelFailed === true ? "无效对照：C 组模型未给出可用判断"
        : null;
      const verdict = invalid ??
        (differs && supplemented ? "补证改变了结论" : differs ? "结论不同但 C 未补证（第二轮为纠偏）" : "结论相同");
      if (!invalid && r.firstTurnReplayed === true) replayable += 1;
      if (invalid === null && differs && supplemented) attributed += 1;
      line(
        `| \`${r.sampleId}\` | ${cRun.expectRisk} | ${r.status === "ok" ? r.risk : `**${r.status}**`} | ${cRun.status === "ok" ? cRun.risk : `**${cRun.status}**`} | ${supplemented ? "是" : "否"} | ${r.secondTurn?.called ? "是" : "否"} | ${verdict} |`,
      );
    }
    line();
    const invalidCount = (records["C-no-supplement"] ?? []).filter((r) => records.C.some((x) => x.sampleId === r.sampleId)).length - replayable;
    line(
      `补证改变了 ${attributed} 例的结论。` +
        (invalidCount > 0 ? `另有 ${invalidCount} 例是无效对照（超时、模型失败或配对失败），不计入。` : "") +
        "C 未补证的样本里两组结论相同属于预期，不能说明补证有效。",
    );
    line();
  }

  line("## 逐样本结果");
  line();
  line("| 样本 | 预期 | A 规则 | B 单轮 | C 完整工作流 | C 充分度 | 配对 |");
  line("| --- | --- | --- | --- | --- | --- | --- |");
  for (const sampleId of order) {
    const cell = (g) => {
      const r = records[g].find((x) => x.sampleId === sampleId);
      return r ? (r.status === "ok" ? r.risk : `**${r.status}**`) : "—";
    };
    const c = records.C.find((x) => x.sampleId === sampleId);
    line(`| \`${sampleId}\` | ${c?.expectRisk ?? ""} | ${cell("A")} | ${cell("B")} | ${cell("C")} | ${c?.sufficiency ?? ""} | ${c?.paired ?? ""} |`);
  }
  line();

  line("## 实验壳偏离");
  line();
  line("- fixture 全部在本机，S0 访问边界以放行桩代替（真实 S0 会拒绝回环地址）。");
  line(
    meta.models?.mode === "fake"
      ? "- **模型为离线模拟（--fake-model），本表不是真实模型调用的结果，不能作为成绩引用**；采集为真实浏览器采集，在 B/C 之间共享。"
      : "- 模型为真实调用；采集与视觉结果在 B/C 之间共享，三组使用同一份应用版本。",
  );
  line("- 采集耗时与视觉耗时记在 C 组行上（C 先运行并触发共享采集），B 组行对应字段为 0。");

  const table = `${out.join("\n")}\n`;
  writeFileSync(path.join(dir, "rows.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
  writeFileSync(path.join(dir, "table.md"), table);
  const c = stats.C;
  const headline =
    `C 组：仿冒检出 ${ratio(c.malicious.detected, nominal.malicious)}，正常误报 ${ratio(c.benign.falsePositive, nominal.benign)}，` +
    `取证不足出 unknown ${ratio(c.incomplete.unknown, nominal.incomplete)}；共 ${rows.length} 行`;
  return { headline, rows, table };
}

/** 是否得到该类期望的结果：仿冒检出 / 正常未误报 / 取证不足出 unknown */
function isCorrect(r) {
  if (r.expect === "malicious") return isDetect(r.risk);
  if (r.expect === "benign") return !isDetect(r.risk);
  return r.risk === "unknown";
}

// ---------------------------------------------------------------------------
// 命令行入口
// ---------------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (positional.length !== 1) {
    console.error("用法：node eval/experiments/national-table.mjs <结果目录>");
    process.exit(2);
  }
  const dir = path.resolve(positional[0]);
  const result = buildNationalTable(dir);
  console.log(result.headline);
  console.log(`    ${path.join(dir, "table.md")}`);
}
