/**
 * 评审案例包生成：把国赛正式批次里 C 组（完整工作流）的快照打包成可导入「本机案例」的 JSON
 *
 * 用法：
 *   node eval/experiments/build-case-packages.mjs --dir <结果目录> [--group C|C-notice] [--samples id,id] [--overwrite] [--allow-fake]
 *
 * 输入：run-paired.mjs 的结果目录（snapshots/<样本>-C.json 与对应 PNG）；
 *       或 run-notice.mjs 的结果目录加 --group C-notice（snapshots/<通知样本>-C-notice.json，--samples 写通知样本 id）。
 * 输出：<结果目录>/case-packages/veripage-case-<样本>.json 与 manifest.md（交接时登记用）。
 *
 * 格式与边界（docs/case-package-v1.md、lib/cases/package.ts 的 readCasePackage）：
 *   - format=veripage-case，version=1；只写导入时会读取的字段；
 *   - 截图产物标 saved 并内嵌 base64；非截图产物（原始链接副本）不导出，标 omitted 并从快照引用中移除；
 *   - 生成前按导入校验的同一批规则预检；文件大小、PNG 头与尺寸、案例编号、结构校验硬错误都会拦截；
 *   - 导入侧还有一步浏览器内的 PNG 解码，Node 里做不了，必须在浏览器里实际导入一次确认。
 *
 * 回放纪律：快照原样打包，不改写任何结论、证据或覆盖状态；只有上面两类产物留存状态按格式要求处理。
 * 假模型批次（run-meta.models.mode=fake）默认拒绝打包，避免把演练结果当成评审材料。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateSnapshot } from "../../lib/evidence/validate.ts";
import { minimizeUrlForDisplay } from "../../lib/tools/url-display.ts";
import { MAX_ARTIFACT_BYTES, MAX_SCREENSHOT_PIXELS } from "../../lib/artifacts/constants.ts";
import { NATIONAL_GROUPS } from "./config.mjs";
import { parseFlagArgs } from "./guards.mjs";

const MAX_CASE_PACKAGE_BYTES = 16 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** 复测清单指定的三个评审案例（docs/national-review-case-scripts.md） */
const REVIEW_CASES = [
  { sampleId: "look-chsi-sub", title: "案例一 · 页面自称与实际身份矛盾", mode: "冻结版报告回放" },
  { sampleId: "sso-github-portal", title: "案例二 · 正常的第三方统一登录", mode: "冻结版报告回放" },
  { sampleId: "incomplete-captcha", title: "案例三 · 只有验证码，证据不足", mode: "授权实时核验＋冻结版回放" },
];

/** 通知截图核验的评审案例（同一文档的案例四）；只在 --group C-notice 时出现 */
const NOTICE_REVIEW_CASES = [
  { noticeId: "notice-action-mismatch", title: "案例四 · 通知说不用登录，页面却要密码", mode: "冻结版报告回放" },
];

/** 可打包的组：C = 配对实验的完整工作流（默认）；C-notice = 通知对照评测里追加了通知核对的报告 */
const GROUPS = { C: NATIONAL_GROUPS.C.label, "C-notice": "C-notice 通知核对" };

class PackageError extends Error {}

function assert(condition, message) {
  if (!condition) throw new PackageError(message);
}

/** 与 readCasePackage 的 caseId 规则一致 */
function assertCaseId(value) {
  assert(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value), `案例编号不合法：${String(value)}`);
  return value;
}

/** 与 pngFrom 的静态检查一致（浏览器内另有一步真实解码） */
function checkPng(bytes, artifactId) {
  assert(bytes.length >= 24, `${artifactId}：PNG 不足 24 字节`);
  assert(PNG_SIGNATURE.every((n, i) => bytes[i] === n) && bytes.toString("ascii", 12, 16) === "IHDR", `${artifactId}：不是 PNG`);
  assert(bytes.length <= MAX_ARTIFACT_BYTES, `${artifactId}：PNG 超过 ${MAX_ARTIFACT_BYTES} 字节`);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  assert(width > 0 && height > 0 && width * height <= MAX_SCREENSHOT_PIXELS, `${artifactId}：PNG 尺寸超限`);
  return { width, height };
}

/**
 * 由快照字节与 PNG 组装案例包。
 * @param {{ snapshot: object, pngs: Map<string, Buffer>, exportedAt: string }} input
 */
export function buildCasePackage({ snapshot: source, pngs, exportedAt }) {
  assert(source && typeof source === "object", "快照为空");
  const snapshot = structuredClone(source);
  assertCaseId(snapshot.id);
  assert(typeof snapshot.createdAt === "string" && !Number.isNaN(Date.parse(snapshot.createdAt)), "snapshot.createdAt 不可解析");
  const url = new URL(snapshot.inputSummary.displayUrl);
  assert(url.protocol === "http:" || url.protocol === "https:", "displayUrl 必须是 http/https");

  const hardErrors = validateSnapshot(snapshot).errors.filter((error) => !error.startsWith("[warn]"));
  assert(hardErrors.length === 0, `快照结构校验未通过：${hardErrors.join(" | ")}`);

  const screenshotIds = new Set(
    snapshot.evidence.filter((item) => item.type === "screenshot").map((item) => item.artifactId),
  );
  const retention = [];
  const artifacts = [];
  const omitted = new Set();
  for (const artifactId of new Set(snapshot.artifactIds)) {
    const bytes = pngs.get(artifactId);
    if (screenshotIds.has(artifactId) && bytes) {
      checkPng(bytes, artifactId);
      retention.push({ artifactId, state: "saved", byteLength: bytes.byteLength });
      artifacts.push({ artifactId, mediaType: "image/png", data: bytes.toString("base64") });
    } else if (screenshotIds.has(artifactId)) {
      retention.push({ artifactId, state: "missing", reason: "实验批次未留存该截图，未导出图像" });
    } else {
      retention.push({ artifactId, state: "omitted", reason: "原始链接等非截图取证副本未导出" });
      omitted.add(artifactId);
    }
  }
  snapshot.artifactIds = snapshot.artifactIds.filter((artifactId) => !omitted.has(artifactId));
  for (const item of snapshot.evidence) {
    if (item.artifactId && omitted.has(item.artifactId)) delete item.artifactId;
  }
  // 与导出一致：展示 URL 最小化；报告里的证据摘录保持原样
  snapshot.inputSummary.displayUrl = minimizeUrlForDisplay(snapshot.inputSummary.displayUrl);

  const parcel = {
    format: "veripage-case",
    version: 1,
    exportedAt,
    record: { id: snapshot.id, snapshot, savedAt: snapshot.createdAt, retention },
    artifacts,
    reviews: [],
  };
  const text = JSON.stringify(parcel);
  assert(Buffer.byteLength(text) <= MAX_CASE_PACKAGE_BYTES, `案例包超过 ${MAX_CASE_PACKAGE_BYTES} 字节`);
  assertCaseId(parcel.record.id);
  for (const artifactId of snapshot.artifactIds) {
    assert(retention.some((item) => item.artifactId === artifactId && item.state !== "omitted"), `产物 ${artifactId} 缺少留存记录`);
  }
  return { parcel, text, saved: artifacts.length, missing: retention.filter((item) => item.state === "missing").length };
}

function readJsonl(file) {
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function main() {
  const parsed = parseFlagArgs(process.argv.slice(2), { valueKeys: ["dir", "samples", "group"], booleanKeys: ["overwrite", "allow-fake"], flagsLabel: "build-case-packages" });
  if (parsed.error || !parsed.args.dir) {
    if (parsed.error) console.error(parsed.error);
    console.error("用法：node eval/experiments/build-case-packages.mjs --dir <结果目录> [--group C|C-notice] [--samples id,id] [--overwrite] [--allow-fake]");
    process.exit(2);
  }
  const dir = path.resolve(parsed.args.dir);
  const group = parsed.args.group ?? "C";
  const overwrite = parsed.args.overwrite === true;
  const allowFake = parsed.args["allow-fake"] === true;
  if (!Object.hasOwn(GROUPS, group)) {
    console.error(`--group 只接受 ${Object.keys(GROUPS).join(" | ")}，收到 ${JSON.stringify(group)}`);
    process.exit(2);
  }
  // 通知对照批次里同一个落地页可能对应多张通知截图，必须指明要打包哪些通知样本
  if (group !== "C" && !parsed.args.samples) {
    console.error(`--group ${group} 需要用 --samples 指定通知样本（如 --samples ${NOTICE_REVIEW_CASES[0].noticeId}）`);
    process.exit(2);
  }
  const wanted = parsed.args.samples
    ? parsed.args.samples.split(",").map((id) => id.trim()).filter(Boolean)
    : REVIEW_CASES.map((c) => c.sampleId);
  if (wanted.length === 0 || new Set(wanted).size !== wanted.length) {
    console.error("--samples 不能为空，也不能含重复 id");
    process.exit(2);
  }

  const meta = JSON.parse(readFileSync(path.join(dir, "run-meta.json"), "utf8"));
  if (meta.models?.mode === "fake" && !allowFake) {
    console.error("这是假模型演练批次，不能作为评审案例包；确需演练打包请加 --allow-fake");
    process.exit(2);
  }
  const records = readJsonl(path.join(dir, `${group}.jsonl`));
  const outDir = path.join(dir, "case-packages");
  // 配对实验的行以落地页样本为单位；通知对照批次的行以通知样本为单位，下面的 sampleId 即 --samples 里写的 id
  const targets = wanted.map((sampleId) => {
    const record = records.find((r) => (r.noticeId ?? r.sampleId) === sampleId);
    if (!record) throw new PackageError(`结果里没有样本 ${sampleId} 的 ${GROUPS[group]}记录`);
    return { sampleId, record };
  });
  for (const { sampleId } of targets) {
    const file = path.join(outDir, `veripage-case-${sampleId}.json`);
    if (!overwrite && existsSync(file)) {
      console.error(`已存在，拒绝覆盖：${file}（如确要覆盖请显式加 --overwrite）`);
      process.exit(2);
    }
  }
  mkdirSync(outDir, { recursive: true });

  const exportedAt = new Date().toISOString();
  const manifest = [];
  for (const { sampleId, record } of targets) {
    if (record.status !== "ok" || !record.snapshot) {
      console.error(`${sampleId}：${group} 组没有形成报告（${record.status}${record.error ? `：${record.error}` : ""}），不能打包`);
      process.exit(1);
    }
    const snapshot = JSON.parse(readFileSync(path.join(dir, record.snapshot), "utf8"));
    const pngs = new Map();
    for (const artifactId of snapshot.artifactIds) {
      const file = path.join(dir, "snapshots", `${sampleId}-${group}-${artifactId}.png`);
      if (existsSync(file)) pngs.set(artifactId, readFileSync(file));
    }
    let built;
    try {
      built = buildCasePackage({ snapshot, pngs, exportedAt });
    } catch (err) {
      console.error(`${sampleId}：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    const file = path.join(outDir, `veripage-case-${sampleId}.json`);
    writeFileSync(file, built.text);
    const a = snapshot.originalAssessment;
    const caseInfo = REVIEW_CASES.find((c) => c.sampleId === sampleId) ?? NOTICE_REVIEW_CASES.find((c) => c.noticeId === sampleId);
    manifest.push({
      样本: sampleId,
      案例: caseInfo?.title ?? "（自定义样本）",
      预定模式: caseInfo?.mode ?? "—",
      案例编号: snapshot.id,
      文件: path.basename(file),
      文件字节: Buffer.byteLength(built.text),
      截图: `${built.saved} 张已内嵌${built.missing ? `，${built.missing} 张缺失` : ""}`,
      模型原判: a.risk,
      充分度: a.evidenceSufficiency,
      覆盖: snapshot.coverage.map((c) => `${c.step}=${c.state}`).join("，"),
      应用_SHA: meta.app?.gitSha ?? "(未知)",
      源码未提交改动: meta.app?.dirty ? `有（${meta.app.dirtyFiles.length} 个文件）` : "无",
      批次: meta.batch,
      模型: `${meta.models?.text ?? "?"}（上游返回 ${(meta.models?.returned ?? []).join(", ") || "未记录"}）`,
      提示词与知识库: `${meta.versions?.prompt ?? "?"} / ${meta.versions?.knowledge ?? "?"}`,
      快照时间: snapshot.createdAt,
    });
    console.log(`${sampleId.padEnd(22)} → ${path.basename(file)}  ${a.risk} / ${a.evidenceSufficiency}  截图 ${built.saved} 张  ${Buffer.byteLength(built.text)} 字节`);
  }

  const keys = Object.keys(manifest[0]);
  const lines = [
    `# 评审案例包清单：${meta.batch ?? path.basename(dir)}`,
    "",
    `生成时间 ${exportedAt}。快照原样打包，未改写结论、证据或覆盖状态；交接时按下表登记留档编号。`,
    "导入后请在浏览器里按 docs/national-review-case-scripts.md 逐步核对；导入门禁包含浏览器内的 PNG 解码，本脚本无法替代。",
    "",
    `| ${keys.join(" | ")} |`,
    `| ${keys.map(() => "---").join(" | ")} |`,
    ...manifest.map((row) => `| ${keys.map((k) => String(row[k])).join(" | ")} |`),
    "",
  ];
  writeFileSync(path.join(outDir, "manifest.md"), lines.join("\n"));
  console.log(`清单：${path.join(outDir, "manifest.md")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
