/** Offline provenance contract: temporary Git inputs, native runner outputs and stubbed batch launch. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { DEFAULT_BUDGET, GROUPS } from "./config.mjs";
import { parseFinitePositiveInt, parseFlagArgs, resolveIsolatedDir, validateIsolationSegment } from "./guards.mjs";
import { captureSourceVersion, createRunProvenance, validateBatchId } from "./provenance.mjs";
import { deepEqual, validateRunProvenance } from "./report-guards.mjs";

const HERE = fileURLToPath(new URL("./", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
let passed = 0;
const ok = (name) => { passed += 1; console.log(`PASS ${name}`); };
const temporary = mkdtempSync(path.join(tmpdir(), "veripage-provenance-"));
const gitRoot = path.join(temporary, "source");
mkdirSync(gitRoot);
const git = (...args) => execFileSync("git", args, { cwd: gitRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const writeInput = (relative, contents) => {
  const file = path.join(gitRoot, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
};
const tag = `provenance-test-${randomUUID()}`;
const output = path.join(HERE, "results", tag);

try {
  git("init", "--quiet");
  writeInput("lib/analyzer.ts", "export const version = 1;\n");
  writeInput("knowledge/source.json", '{"fixture":true}\n');
  writeInput("eval/dataset/pages/test.html", "<p>fixture</p>");
  writeInput("eval/experiments/runner.mjs", "/* fixture runner */\n");
  writeInput(".gitignore", ".env\n");
  git("add", ".");
  git("-c", "user.name=Provenance Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture inputs");
  const clean = createRunProvenance({ batchId: "offline-batch", root: gitRoot });
  assert.deepEqual(validateRunProvenance(clean), []);
  assert.equal(clean.source.gitSha, git("rev-parse", "HEAD"));
  assert.equal(clean.source.dirty, false);
  assert.deepEqual(clean.source.changedFiles, []);
  ok("clean input checkout records its actual SHA, batch, run and Node version");

  writeInput("README.md", "unrelated documentation\n");
  writeInput("eval/experiments/README.md", "runner documentation\n");
  writeInput("eval/experiments/results/fixture.jsonl", '{"generated":true}\n');
  writeInput(".env", "SYNTHETIC_SECRET_MUST_NOT_APPEAR=fixture-only\n");
  assert.deepEqual(captureSourceVersion(gitRoot), clean.source);
  ok("results, project documentation and .env do not dirty tested inputs or enter metadata");

  writeInput("lib/analyzer.ts", "export const version = 2;\n");
  git("add", "lib/analyzer.ts");
  writeInput("lib/analyzer.ts", "export const version = 1;\n"); // working tree equals HEAD, index still differs
  const reversed = captureSourceVersion(gitRoot);
  assert.equal(reversed.dirty, true, "opposite staged/unstaged changes must not cancel the dirty marker");
  assert.deepEqual(reversed.changedFiles, ["lib/analyzer.ts"]);
  git("reset", "--quiet", "HEAD", "--", "lib/analyzer.ts");
  ok("opposite staged and unstaged changes remain visible even when the final file equals HEAD");

  writeInput("lib/analyzer.ts", "export const version = 2;\n");
  writeInput("knowledge/source.json", '{"fixture":"staged"}\n');
  git("add", "knowledge/source.json");
  writeInput("eval/experiments/new-input.mjs", "/* untracked tested input */\n");
  git("rm", "--quiet", "eval/dataset/pages/test.html");
  const dirty = captureSourceVersion(gitRoot);
  assert.equal(dirty.gitSha, clean.source.gitSha);
  assert.equal(dirty.dirty, true);
  assert.deepEqual(dirty.changedFiles, ["eval/dataset/pages/test.html", "eval/experiments/new-input.mjs", "knowledge/source.json", "lib/analyzer.ts"]);
  assert.ok(!JSON.stringify(dirty).includes("SYNTHETIC_SECRET_MUST_NOT_APPEAR"));
  ok("unstaged, staged, deleted and untracked inputs are recorded without file contents");

  const another = createRunProvenance({ batchId: clean.batchId, root: gitRoot });
  assert.notEqual(another.runId, clean.runId);
  assert.equal(another.batchId, clean.batchId);
  for (const id of ["", "../out", "batch id", "`markdown`", "a".repeat(129)]) assert.throws(() => validateBatchId(id), /batch-id/);
  const nonGit = path.join(temporary, "non-git");
  mkdirSync(nonGit);
  assert.throws(() => captureSourceVersion(nonGit), /Git checkout/);
  ok("each invocation has its own run id; invalid batch ids and unavailable Git fail explicitly");

  // Real run-group entry point; neither A nor an up-front budget stop invokes fetch/model services.
  mkdirSync(output); // exclusive, task-owned output path
  const batchId = `native-${randomUUID()}`;
  const runGroup = (args, batch = batchId) => spawnSync(process.execPath, ["--experimental-strip-types", path.join(HERE, "run-group.mjs"), ...args, "--dir", tag, "--batch-id", batch], {
    cwd: ROOT, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, VERIPAGE_AGNES_BASE_URL: "http://127.0.0.1:1/v1", VERIPAGE_AGNES_API_KEY: "offline-fixture", VERIPAGE_TEXT_MODEL: "offline-fixture", VERIPAGE_VISION_MODEL: "offline-fixture" },
  });
  const a = runGroup(["--group", "A", "--limit", "2"]);
  assert.equal(a.status, 0, a.stderr || a.stdout);
  const aRows = readFileSync(path.join(output, "A.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const aSummary = JSON.parse(readFileSync(path.join(output, "A.summary.json"), "utf8"));
  assert.equal(aRows.length, 2);
  assert.ok(aRows.every((r) => r.status === "ok" && deepEqual(r.provenance, aSummary.provenance)));
  assert.equal(aSummary.provenance.batchId, batchId);
  assert.deepEqual(aSummary.provenance.source, captureSourceVersion(ROOT));
  assert.equal(aSummary.counters.text + aSummary.counters.vision, 0);
  ok("native A runner persists identical actual provenance in each row and summary, with zero model calls");

  const invalid = runGroup(["--group", "A", "--out", "invalid", "--limit", "1"], "../bad-batch");
  assert.equal(invalid.status, 2);
  assert.ok(!existsSync(path.join(output, "invalid.jsonl")) && !existsSync(path.join(output, "invalid.summary.json")));
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, "A.summary.json"), "utf8")), aSummary);
  ok("native invalid batch input writes no output and leaves the preceding run untouched");

  const stopped = runGroup(["--group", "C", "--limit", "2", "--max-text", "1"]);
  assert.equal(stopped.status, 3, stopped.stderr || stopped.stdout);
  const stopRows = readFileSync(path.join(output, "C.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const stopSummary = JSON.parse(readFileSync(path.join(output, "C.summary.json"), "utf8"));
  assert.equal(stopRows.length, 2);
  assert.ok(stopRows.every((r) => r.status === "budget-stopped" && deepEqual(r.provenance, stopSummary.provenance)));
  assert.equal(stopSummary.provenance.batchId, batchId);
  assert.notEqual(stopSummary.provenance.runId, aSummary.provenance.runId);
  assert.deepEqual(stopSummary.provenance.source, aSummary.provenance.source);
  assert.equal(stopSummary.counters.text + stopSummary.counters.vision, 0);
  assert.equal(stopSummary.fetchStats.fetches, 0);
  ok("native budget-stop rows retain this run's identity; generated output does not change source state");

  // Stub process launch only: execute the actual run-all program without reading .env or launching models.
  const runAllFile = path.join(HERE, "run-all.mjs");
  const runAllSource = readFileSync(runAllFile, "utf8").replace(/^import[^;]+;\s*$/gm, "").replaceAll("import.meta.url", JSON.stringify(new URL("./run-all.mjs", import.meta.url).href));
  async function launchBatch(argv) {
    const children = [];
    const finished = new Error("test-only exit");
    let code;
    const sandbox = {
      DEFAULT_BUDGET, GROUPS, path, fileURLToPath, randomUUID, validateBatchId,
      parseFinitePositiveInt, parseFlagArgs, resolveIsolatedDir, validateIsolationSegment,
      existsSync: () => false, console: { log() {}, error() {} },
      process: { argv: ["node", "run-all.mjs", ...argv], execPath: process.execPath, cwd: () => ROOT, exit(value) { code = value; throw finished; } },
      spawn(command, args) {
        children.push({ command, args });
        return { on(event, callback) { if (event === "exit") queueMicrotask(() => callback(0)); return this; } };
      },
    };
    try { await vm.runInNewContext(`(async () => {\n${runAllSource}\n})()`, sandbox, { timeout: 5_000 }); }
    catch (error) { if (error !== finished) throw error; }
    assert.equal(code, 0);
    return children;
  }
  const launched = await launchBatch(["--limit", "1", "--tag", "offline-fixture"]);
  assert.equal(launched.length, 5);
  const batchIds = launched.map(({ args }) => args[args.indexOf("--batch-id") + 1]);
  assert.equal(new Set(batchIds).size, 1);
  assert.equal(validateBatchId(batchIds[0]), batchIds[0]);
  const explicit = await launchBatch(["--limit", "1", "--groups", "A,C", "--batch-id", "user-batch"]);
  assert.ok(explicit.every(({ args }) => args[args.indexOf("--batch-id") + 1] === "user-batch"));
  ok("run-all forwards one generated or explicit batch id to every child (launches stubbed)");

  console.log(`ALL-PASS (${passed} provenance assertion groups; real Git/native A and budget stop, stubbed batch launch)`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
  if (existsSync(output)) rmSync(output, { recursive: true });
}
