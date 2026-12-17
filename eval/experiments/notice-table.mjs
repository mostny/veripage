/**
 * 通知截图对照评测的汇总表（纯函数，可被运行器与测试直接导入）
 * 运行：node eval/experiments/notice-table.mjs <结果目录>
 *
 * 读 <结果目录>/C.jsonl、C-notice.jsonl 与 run-meta.json，写 rows.jsonl 与 table.md。
 * 口径（docs/innovation-blueprint.md「同批样本对照评测」）：
 *   - 样本单位是「通知截图 + 二维码链接」，类别按这一对的整体性质划分，不是按落地页单独划分：
 *     official / third-party 是正常样本，lookalike / contradiction 是模拟仿冒，incomplete 是取证不足；
 *   - 只有「读图完成、追加后快照通过校验、基线没有模型调用失败」的行才纳入统计，其余逐条列在「未纳入对照」；
 *     模型调用失败指调用抛错、页面视觉返回空内容、主分析失败（由运行器判定并记在基线行上），
 *     视觉答复与页面采集不一致是证据告警，不算；
 *   - 离线模拟批次（run-meta.models.mode=fake）在表头标明，不能作为成绩引用。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NOTICE_RISK_EFFECT_LABEL, NOTICE_STATUS_LABEL, expectRiskEffect } from "./notice-set.mjs";

export const NOTICE_BASELINE_GROUP = "C";
export const NOTICE_GROUP = "C-notice";

export const NOTICE_RISK_LABEL = {
  high: "高风险",
  suspicious: "可疑",
  no_significant_risk: "暂未发现显著风险",
  unknown: "无法判断",
};
const KIND_LABEL = {
  official: "官方入口",
  "third-party": "学校门户等正常页面",
  lookalike: "模拟仿冒",
  contradiction: "模拟欺骗性通知",
  incomplete: "取证不足",
};
/** 类别 → 这一对样本的整体性质 */
const KIND_CLASS = { official: "benign", "third-party": "benign", lookalike: "malicious", contradiction: "malicious", incomplete: "undecidable" };
const detected = (risk) => risk === "suspicious" || risk === "high";

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const ratio = (numerator, denominator) => `${numerator}/${denominator}${denominator > 0 ? `（${((numerator / denominator) * 100).toFixed(0)}%）` : ""}`;
/** 校验列：没有记录时显示「—」，不把未知显示成「未过」 */
const validationLabel = (validateOk) => (validateOk === true ? "通过" : validateOk === false ? "未过" : "—");
const attemptsLabel = (attempts) => (Number.isInteger(attempts) ? `${attempts} 次` : "—");

/** 一组行上的三项指标；pick 取该组的风险等级 */
function metrics(rows, pick) {
  const malicious = rows.filter((row) => KIND_CLASS[row.kind] === "malicious");
  const benign = rows.filter((row) => KIND_CLASS[row.kind] === "benign");
  return {
    samples: rows.length,
    detection: [malicious.filter((row) => detected(pick(row))).length, malicious.length],
    falsePositive: [benign.filter((row) => detected(pick(row))).length, benign.length],
    unknown: [rows.filter((row) => pick(row) === "unknown").length, rows.length],
  };
}

const STEP_LABEL = { "gate3-vision": "页面视觉", "gate3-analyzer": "主分析" };

/** 这一行为什么不纳入对照。可能同时有多个原因，全部列出：基线没产出报告 / 基线有模型调用失败 / 读图未完成 / 追加后未通过校验 */
function excludedReason(base, blue) {
  if (!base || base.status !== "ok") return `基线未产出报告（${base?.status ?? "缺行"}${base?.error ? `：${base.error}` : ""}）`;
  if (blue?.comparable === false) {
    const reasons = [];
    if (base.modelFailed) {
      // 早期批次只记了主分析是否失败，没有逐条步骤：按当时的状态记作主分析
      const steps = base.baselineFailedSteps?.length ? base.baselineFailedSteps.map((step) => STEP_LABEL[step] ?? step) : ["主分析"];
      reasons.push(`基线链接检测有模型调用失败（${steps.join("、")}）`);
    }
    if (blue.noticeStatus === "failed") reasons.push(`读图未完成：${blue.noticeFailure ?? "超时、出错或输出无法解析"}`);
    if (blue.validateOk === false) reasons.push("追加后的快照未通过校验，已撤回");
    if (reasons.length === 0) reasons.push(`对照不成立（通知状态 ${blue.noticeStatus ?? "未知"}）`);
    return reasons.join("；");
  }
  return `蓝图组未产出（${blue?.status ?? "缺行"}${blue?.error ? `：${blue.error}` : ""}）`;
}

/**
 * 成本按整批实际执行过的行汇总，含未纳入对照的行：模型额度是实实在在花掉的。
 * 检出、误报这些比例的分母仍只用纳入对照的行（见 metrics）。
 */
function costOf(baselineRows, noticeRows) {
  const baseline = new Map(baselineRows.map((row) => [row.noticeId, row]));
  const calls = { chat: 0, vision: 0, notice: 0 };
  const tokens = { prompt: 0, completion: 0 };
  let linkRows = 0;
  let readingRows = 0;
  for (const row of baselineRows) {
    // budget-stopped、not-run 的行没有执行，不计
    if (!["ok", "error", "timeout"].includes(row.status)) continue;
    linkRows += 1;
    calls.chat += row.calls?.chat ?? 0;
    calls.vision += row.calls?.vision ?? 0;
    tokens.prompt += row.tokens?.prompt ?? 0;
    tokens.completion += row.tokens?.completion ?? 0;
  }
  for (const row of noticeRows) {
    // 读图抛错的行没有形成报告，但调用已经发出，照样计入
    if (!["ok", "error"].includes(row.status)) continue;
    readingRows += 1;
    calls.notice += row.calls?.notice ?? 0;
    // 蓝图行的 token 含基线那一份：读图的部分 = 蓝图行 − 基线行
    const base = baseline.get(row.noticeId);
    if (base?.tokens && row.tokens) {
      tokens.prompt += Math.max(0, row.tokens.prompt - base.tokens.prompt);
      tokens.completion += Math.max(0, row.tokens.completion - base.tokens.completion);
    }
  }
  return { linkRows, readingRows, calls, tokens };
}

/** 把基线行与蓝图行按通知样本对齐，产出统计与逐样本行 */
export function summarizeNotice(baselineRows, noticeRows, order = []) {
  const baseline = new Map(baselineRows.map((row) => [row.noticeId, row]));
  const notice = new Map(noticeRows.map((row) => [row.noticeId, row]));
  const ids = order.length > 0 ? order : [...new Set([...baselineRows.map((row) => row.noticeId), ...noticeRows.map((row) => row.noticeId)])];

  const rows = ids.map((id) => {
    const base = baseline.get(id);
    const blue = notice.get(id);
    const comparable = Boolean(base?.status === "ok" && blue?.status === "ok" && blue.comparable);
    return {
      noticeId: id,
      sampleId: base?.sampleId ?? blue?.sampleId ?? null,
      kind: base?.kind ?? blue?.kind ?? null,
      checkpoint: base?.checkpoint ?? blue?.checkpoint ?? null,
      comparable,
      excludedReason: comparable ? null : excludedReason(base, blue),
      baselineRisk: base?.status === "ok" ? base.risk : null,
      risk: comparable ? blue.risk : null,
      riskChanged: comparable ? blue.riskChanged : null,
      riskEffect: comparable ? blue.riskEffect : null,
      noticeStatus: blue?.noticeStatus ?? null,
      noticeConclusion: blue?.noticeConclusion ?? null,
      noticeFailure: blue?.noticeFailure ?? null,
      expectStatus: base?.expectStatus ?? null,
      // 结论变化不写死在清单里：按判定规则由基线风险与实际状态推出
      expectRiskEffect: base?.status === "ok" && blue?.noticeStatus ? expectRiskEffect(base.risk, blue.noticeStatus) : null,
      readingAttempts: blue?.noticeReading?.attempts ?? null,
      readingModel: blue?.noticeReading?.model ?? null,
      validateOk: blue?.validateOk ?? null,
      calls: blue?.calls ?? null,
      tokens: blue?.tokens ?? null,
      latencyMs: blue?.latencyMs ?? null,
    };
  });

  const included = rows.filter((row) => row.comparable);
  const pairs = included.map((row) => ({ row, base: baseline.get(row.noticeId), blue: notice.get(row.noticeId) }));
  const stats = {
    total: rows.length,
    included: included.length,
    excluded: rows.length - included.length,
    baseline: metrics(included, (row) => row.baselineRisk),
    notice: metrics(included, (row) => row.risk),
    // 通知核对新增的检出：基线未判可疑/高风险，蓝图组判了
    newlyDetected: pairs.filter(({ row }) => KIND_CLASS[row.kind] === "malicious" && !detected(row.baselineRisk) && detected(row.risk)).map(({ row }) => row.noticeId),
    // 通知核对把正常样本从「暂未发现显著风险」降为「无法判断」
    benignLowered: pairs.filter(({ row }) => KIND_CLASS[row.kind] === "benign" && row.baselineRisk === "no_significant_risk" && row.risk === "unknown").map(({ row }) => row.noticeId),
    statusMatches: included.filter((row) => row.noticeStatus === row.expectStatus).length,
    effectMatches: included.filter((row) => row.riskEffect === row.expectRiskEffect).length,
    statusCounts: Object.fromEntries(Object.entries(NOTICE_STATUS_LABEL).map(([status]) => [status, included.filter((row) => row.noticeStatus === status).length])),
    // 成本是整批实际花掉的；比例只看纳入对照的行
    cost: costOf(baselineRows, noticeRows),
  };
  return { rows, stats };
}

function mean(values) {
  const list = values.filter((value) => Number.isFinite(value));
  return list.length === 0 ? "—" : `${Math.round(list.reduce((sum, value) => sum + value, 0) / list.length / 100) / 10} 秒`;
}

export function renderNoticeTable({ meta, rows, stats }) {
  const lines = [];
  const fake = meta?.models?.mode === "fake";
  lines.push("# 通知截图对照评测");
  lines.push("");
  if (fake) {
    lines.push("> **离线模拟批次 / 模型为离线模拟**：本表只用于验证运行器与汇总逻辑，不能作为成绩引用。");
    lines.push("");
  }
  lines.push(`- 批次：\`${meta?.batch ?? "未知"}\`；运行时间：${meta?.startedAt ?? "未知"} → ${meta?.finishedAt ?? "未完成"}`);
  lines.push(`- 应用：\`${meta?.app?.gitSha ?? "未知"}\`（${meta?.app?.dirty ? "含未提交改动" : "工作区干净"}）；提示词 ${meta?.versions?.prompt ?? "未知"} · 通知读图 ${meta?.versions?.noticePrompt ?? "未知"} · 知识库 ${meta?.versions?.knowledge ?? "未知"}`);
  lines.push(`- 模型：文本 ${meta?.models?.text ?? "未知"} / 视觉 ${meta?.models?.vision ?? "未知"}；模式：${fake ? "离线模拟" : "真实调用"}${meta?.models?.returned?.length ? `；上游返回 ${meta.models.returned.join(", ")}` : ""}`);
  lines.push(`- 样本：${stats.total} 个「通知截图 + 二维码链接」；纳入对照 ${stats.included} 个，未纳入 ${stats.excluded} 个`);
  lines.push(`- 纳入条件：读图拿到可用结果、追加后的快照通过校验、基线链接检测没有模型调用失败。只有调用抛错、页面视觉返回空内容、主分析失败才算模型调用失败；视觉答复与页面采集不一致是证据告警，不算。未纳入的行在逐样本表里写明原因`);
  lines.push(`- 基线组 ${NOTICE_BASELINE_GROUP} 只收到链接；蓝图组 ${NOTICE_GROUP} 在同一份链接检测结果上追加通知核对（读一次通知截图 + 规则对照）。`);
  lines.push("");
  lines.push("## 主表");
  lines.push("");
  lines.push("| 指标 | 基线：只给链接 | 蓝图：截图 + 链接 |");
  lines.push("| --- | --- | --- |");
  lines.push(`| 仿冒检出率 | ${ratio(...stats.baseline.detection)} | ${ratio(...stats.notice.detection)} |`);
  lines.push(`| 正常误报率 | ${ratio(...stats.baseline.falsePositive)} | ${ratio(...stats.notice.falsePositive)} |`);
  lines.push(`| 无法判断比例 | ${ratio(...stats.baseline.unknown)} | ${ratio(...stats.notice.unknown)} |`);
  lines.push("");
  lines.push(`- 通知核对新增检出的仿冒样本：${stats.newlyDetected.length} 个${stats.newlyDetected.length ? `（${stats.newlyDetected.join("、")}）` : ""}`);
  lines.push(`- 通知核对把正常样本从「暂未发现显著风险」降为「无法判断」：${stats.benignLowered.length} 个${stats.benignLowered.length ? `（${stats.benignLowered.join("、")}）` : ""}`);
  lines.push(`- 通知身份状态分布：${Object.entries(stats.statusCounts).map(([status, count]) => `${NOTICE_STATUS_LABEL[status]} ${count}`).join("，")}`);
  lines.push("");
  lines.push("## 逐样本");
  lines.push("");
  lines.push("| 通知样本 | 类别 | 基线风险 | 通知身份 | 最终风险 | 变化 | 读图 | 校验 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const row of rows) {
    lines.push(row.comparable
      ? `| ${row.noticeId} | ${KIND_LABEL[row.kind] ?? row.kind} | ${NOTICE_RISK_LABEL[row.baselineRisk]} | ${NOTICE_STATUS_LABEL[row.noticeStatus] ?? row.noticeStatus} | ${NOTICE_RISK_LABEL[row.risk]} | ${NOTICE_RISK_EFFECT_LABEL[row.riskEffect] ?? row.riskEffect} | ${attemptsLabel(row.readingAttempts)} | ${validationLabel(row.validateOk)} |`
      : `| ${row.noticeId} | ${KIND_LABEL[row.kind] ?? row.kind ?? "—"} | ${row.baselineRisk ? NOTICE_RISK_LABEL[row.baselineRisk] : "—"} | — | 未纳入对照 | — | — | ${row.excludedReason} |`);
  }
  lines.push("");
  lines.push("## 预期对照");
  lines.push("");
  lines.push(`- 通知身份状态与清单预期一致：${stats.statusMatches}/${stats.included}`);
  lines.push(`- 结论变化与判定规则一致：${stats.effectMatches}/${stats.included}（规则取决于基线风险，不逐样本写死）`);
  for (const row of rows.filter((item) => item.comparable && item.noticeStatus !== item.expectStatus)) {
    lines.push(`- ${row.noticeId}：状态预期 ${NOTICE_STATUS_LABEL[row.expectStatus]}，实际 ${NOTICE_STATUS_LABEL[row.noticeStatus]}`);
  }
  for (const row of rows.filter((item) => item.comparable && item.riskEffect !== item.expectRiskEffect)) {
    lines.push(`- ${row.noticeId}：按判定规则应「${NOTICE_RISK_EFFECT_LABEL[row.expectRiskEffect]}」，实际「${NOTICE_RISK_EFFECT_LABEL[row.riskEffect]}」`);
  }
  lines.push("");
  lines.push("## 成本与耗时");
  lines.push("");
  lines.push(`- 统计范围：成本按整批实际执行汇总（链接检测 ${stats.cost.linkRows} 行、读图 ${stats.cost.readingRows} 行，含未纳入对照的）；耗时只算纳入对照的 ${stats.included} 行`);
  lines.push(`- 模型调用：主分析 ${stats.cost.calls.chat} 次，页面视觉 ${stats.cost.calls.vision} 次，读通知截图 ${stats.cost.calls.notice} 次`);
  lines.push(`- token：输入 ${stats.cost.tokens.prompt}，输出 ${stats.cost.tokens.completion}`);
  lines.push(`- 平均耗时：链接检测 ${mean(rows.filter((row) => row.comparable).map((row) => row.latencyMs?.group))}，读通知截图 ${mean(rows.filter((row) => row.comparable).map((row) => row.latencyMs?.reading))}`);
  lines.push("");
  lines.push("## 实验壳偏离");
  lines.push("");
  for (const deviation of meta?.deviations?.length ? meta.deviations : ["run-meta.json 缺少偏离说明"]) lines.push(`- ${deviation}`);
  if (meta?.modelFailures?.length) lines.push(`- 模型调用失败 ${meta.modelFailures.length} 次：${meta.modelFailures.map((item) => `${item.sampleId}/${item.kind}`).join("，")}`);
  lines.push("");
  return lines.join("\n");
}

/** 读结果目录 → 写 rows.jsonl 与 table.md；返回 { file, markdown, stats } */
export function buildNoticeTable(dir) {
  const metaPath = path.join(dir, "run-meta.json");
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : null;
  const { rows, stats } = summarizeNotice(
    readJsonl(path.join(dir, `${NOTICE_BASELINE_GROUP}.jsonl`)),
    readJsonl(path.join(dir, `${NOTICE_GROUP}.jsonl`)),
    meta?.samples?.ids ?? [],
  );
  const markdown = renderNoticeTable({ meta, rows, stats });
  writeFileSync(path.join(dir, "rows.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
  const file = path.join(dir, "table.md");
  // 以单个换行收尾：renderNoticeTable 的结果末尾自带一个空行，不能再补一个
  writeFileSync(file, `${markdown.trimEnd()}\n`);
  return { file, markdown, stats };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("用法：node eval/experiments/notice-table.mjs <结果目录>");
    process.exit(2);
  }
  const { file, stats } = buildNoticeTable(path.resolve(dir));
  console.log(`已写入 ${file}（纳入对照 ${stats.included}/${stats.total}）`);
}
