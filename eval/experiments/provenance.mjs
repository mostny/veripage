/** Run identity and the Git state of experiment inputs, never environment secrets or diffs. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// Generated results/docs do not change the tested source state between groups.
export const SOURCE_PATHS = [
  "lib", "knowledge", "eval/dataset", ":(glob)eval/experiments/*.mjs",
  "package.json", "pnpm-lock.yaml", "tsconfig.json",
];

export function validateBatchId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw new Error("--batch-id 必须为 1–128 位字母、数字、下划线或连字符，且以字母数字开头");
  }
  return value;
}

export function captureSourceVersion(root = ROOT) {
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    const gitSha = git(["rev-parse", "--verify", "HEAD"]).trim();
    // Keep both sides: opposite index/worktree edits must not cancel to a clean HEAD diff.
    const staged = git(["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--", ...SOURCE_PATHS]);
    const unstaged = git(["diff", "--name-only", "--no-renames", "-z", "--", ...SOURCE_PATHS]);
    const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...SOURCE_PATHS]);
    const changedFiles = [...new Set((staged + unstaged + untracked).split("\0").filter(Boolean))].sort();
    return { gitSha, dirty: changedFiles.length > 0, changedFiles };
  } catch {
    throw new Error("无法读取受测源码的 Git 版本；请在有 HEAD 的 Git checkout 中运行实验（尚未写入结果）");
  }
}

export function createRunProvenance({ batchId = randomUUID(), root = ROOT } = {}) {
  validateBatchId(batchId);
  return { version: 1, batchId, runId: randomUUID(), source: captureSourceVersion(root), nodeVersion: process.version };
}
