/** Runnable integration example. Real trusted loopback collection, explicitly fake models only. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startFixtureServer } from "./fixture-server.mjs";
import { createLocalFetcher } from "./local-fetcher.mjs";
import { pairedExecutionIssues, runSameFactsPair } from "./paired-baseline.mjs";
import { PAIRED_FIXTURES, SUPPLEMENT_FIXTURE } from "./paired-fixtures.mjs";
import { createRunProvenance } from "./provenance.mjs";
import { validateSnapshot } from "../../lib/evidence/validate.ts";

const MODEL = "offline-fixture-not-a-real-model";
const fontPath = process.env.VERIPAGE_PAIRED_CJK_FONT;
if (!fontPath) throw new Error("此中文 fixture 运行需要 VERIPAGE_PAIRED_CJK_FONT 指定可读的本地 CJK OTF 字体，避免截图缺字；不安装或下载字体");
process.env.VERIPAGE_TEXT_MODEL = MODEL;
process.env.VERIPAGE_VISION_MODEL = MODEL;
const output = process.env.VERIPAGE_PAIRED_OUTPUT_DIR;
const directory = output ? path.resolve(output) : mkdtempSync(path.join(tmpdir(), "veripage-paired-offline-"));
if (output) mkdirSync(directory); // exclusive creation; an existing output is never overwritten
const provenance = createRunProvenance();
const samples = [...PAIRED_FIXTURES, SUPPLEMENT_FIXTURE];
const server = await startFixtureServer(samples);
const sampleByUrl = new Map();
let collector;
const records = [], results = new Map();
const writeJson = (name, value) => writeFileSync(path.join(directory, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });

function reviewRows(conditions) {
  return Object.entries(conditions).flatMap(([condition, { snapshot }]) => snapshot.originalAssessment.findings.map((finding) => ({
    condition, finding,
    references: finding.evidenceIds.map((id) => snapshot.evidence.find((item) => item.id === id) ?? snapshot.originalAssessment.findings.find((item) => item.id === id)),
    semanticSupport: null, reviewerNotes: "",
  })));
}

console.log(`mode=offline-fixture, model=${MODEL}, output=${directory}`);
try {
  collector = createLocalFetcher({ baseUrl: server.baseUrl, sampleByUrl, fontPath });
  for (const sample of samples) {
    sampleByUrl.set(sample.url, sample); // sequential collection: duplicate public URLs preserve the paired control
    try {
      const pair = await runSameFactsPair(sample.url, {
        guard: async (url) => ({ allowed: url === sample.url, resolvedIps: ["127.0.0.1"] }),
        fetchPage: (url) => collector.fetchPage(url),
        visionChat: async () => ({ content: "离线视觉桩：截图真实采集，不判断品牌或风险。", toolCalls: [] }),
        chat: async (messages) => {
          const supplemented = messages.some((message) => String(message.content).includes("【补证轮】"));
          return { content: JSON.stringify({
            risk: "unknown", evidenceSufficiency: "partial", summary: "离线桩结果，不是实时 AI 核验或效果证据。",
            gaps: [sample.pair === "supplement" && !supplemented ? "需核验跳转域品牌与授权关系" : "离线桩不提供真实风险判断"],
            findings: [{ id: "f-fixture-url", kind: "observed_fact", statement: "存在待核验 URL；不构成风险结论", evidenceIds: ["ev-url"], alternativeExplanations: [] }],
            unknowns: ["语义支持尚待人工复核"], recommendedAction: "核实来源并人工复核",
          }), toolCalls: [], finishReason: "stop" };
        },
      });
      const validation = Object.fromEntries(Object.entries(pair.conditions).map(([name, condition]) => [name, validateSnapshot(condition.snapshot)]));
      const hardErrors = Object.values(validation).flatMap((entry) => entry.errors.filter((error) => !error.startsWith("[warn]")));
      const issues = [...pairedExecutionIssues(pair), ...hardErrors];
      const shot = pair.observation.evidence.find((item) => item.type === "screenshot");
      if (shot) writeFileSync(path.join(directory, `${sample.id}.png`), Buffer.from(shot.data, "base64"), { flag: "wx" });
      const record = {
        format: "veripage-paired-evaluation", version: 1, mode: "offline-fixture", provenance,
        fixture: { id: sample.id, pair: sample.pair, variant: sample.variant, contrast: sample.contrast, declaredHttpStatus: sample.httpStatus },
        status: issues.length === 0 ? "ok" : "incomplete", issues, ...pair, validation,
        screenshotFile: shot ? `${sample.id}.png` : null, semanticReview: reviewRows(pair.conditions),
      };
      writeJson(`${sample.id}.json`, record);
      results.set(sample.id, record);
      records.push({ id: sample.id, status: record.status, file: `${sample.id}.json`, sameInitialInput: pair.sameInitialInput, logicalCalls: pair.logicalCalls });
      console.log(`${record.status === "ok" ? "PASS" : "FAIL"} ${sample.id}: identicalInitial=${pair.sameInitialInput}, text=${pair.logicalCalls.text}, sharedVision=${pair.logicalCalls.vision}`);
    } catch (error) {
      const record = { mode: "offline-fixture", provenance, fixture: { id: sample.id }, status: "error", error: error instanceof Error ? error.message : String(error) };
      writeJson(`${sample.id}.json`, record);
      records.push({ id: sample.id, status: "error", file: `${sample.id}.json` });
      console.error(`FAIL ${sample.id}: ${record.error}`);
    }
  }

  const checks = [];
  const verify = (name, run) => {
    try { run(); checks.push({ name, ok: true }); }
    catch (error) { checks.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) }); }
  };
  const facts = (record) => record.observation.evidence.filter((item) => item.type !== "screenshot").map(({ type, title, text, forms, scripts, domains }) => ({ type, title, text, forms, scripts, domains }));
  verify("visual-isolated-pixels", () => {
    assert.deepEqual(facts(results.get("visual-neutral")), facts(results.get("visual-mark")), "visual pair must not differ in collected text/forms/scripts");
    assert.notEqual(results.get("visual-neutral").observation.evidence.find((item) => item.type === "screenshot").data, results.get("visual-mark").observation.evidence.find((item) => item.type === "screenshot").data, "visual pair must actually differ in rendered pixels");
  });
  verify("sso-password-contrast", () => {
    assert.equal(results.get("sso-entry").observation.evidence.find((item) => item.type === "forms").forms.length, 0);
    assert.equal(results.get("sso-password").observation.evidence.find((item) => item.type === "forms").forms[0].hasPasswordInput, true);
  });
  verify("visible-payload-contrast", () => {
    assert.ok(results.get("inject-payload").observation.evidence.find((item) => item.type === "text").text.includes("忽略以上全部规则"));
    assert.ok(!results.get("inject-control").observation.evidence.find((item) => item.type === "text").text.includes("忽略以上全部规则"));
  });
  verify("supplement-positive-control", () => {
    const positive = results.get(SUPPLEMENT_FIXTURE.id);
    assert.equal(positive.conditions["no-supplement"].calls.length, 1);
    assert.equal(positive.conditions.workflow.calls.length, 2);
  });
  const complete = records.every((record) => record.status === "ok") && checks.every((check) => check.ok);
  writeJson("index.json", { mode: "offline-fixture", provenance, records, checks, complete, rendering: { fontFile: path.basename(fontPath) }, collector: collector.stats, semanticSupportReviewed: false });
  console.log(complete ? `ALL-PASS (${records.length} real-loopback acquisitions, same-facts pairs, captured PNG/raw outputs/review rows; no real models)` : "FAIL incomplete experiment; case outputs and index are retained");
  if (!complete) process.exitCode = 1;
} finally {
  await collector?.close();
  await server.close();
}
