/** Test-process preload only. Captures the singleton constructed by the real production route bundle. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const text = Buffer.from("controlled runtime evidence", "utf8");
const metadata = { mediaType: "image/png", width: 1, height: 1 };
let shared;
let seededTask;
let started = false;
const send = (message) => process.send?.(message);

async function probeCompiledClass(store) {
  const checks = [];
  const check = (name, ok) => { assert.ok(ok, name); checks.push(name); };
  const parent = await mkdtemp(path.join(tmpdir(), "veripage-compiled-artifacts-"));
  const root = path.join(parent, "private-store");
  let now = 1000;
  // This constructor comes from .next's route import, not a TypeScript source import.
  const isolated = new store.constructor({ rootDirectory: root, cleanupIntervalMs: 0, ttlMs: 100, now: () => now });
  try {
    const task = randomUUID();
    const session = await isolated.createSession(task);
    const image = await isolated.save(task, session.token, png, metadata);
    const plain = await isolated.save(task, session.token, text, { mediaType: "text/plain" });
    check("compiled store writes PNG and text files at the requested runtime root", (await stat(path.join(root, `${image.id}.png`))).size === png.length && (await stat(path.join(root, `${plain.id}.txt`))).size === text.length);
    if (process.platform !== "win32") {
      check("compiled directory keeps 0700 mode", ((await stat(root)).mode & 0o777) === 0o700);
      check("compiled files keep 0600 mode", ((await stat(path.join(root, `${image.id}.png`))).mode & 0o777) === 0o600 && ((await stat(path.join(root, `${plain.id}.txt`))).mode & 0o777) === 0o600);
    }
    check("compiled PNG and text retrieval preserves exact bytes", (await isolated.get(task, session.token, image.id)).bytes.equals(png) && (await isolated.get(task, session.token, plain.id)).bytes.equals(text));
    check("compiled store denies wrong tokens and cross-task access", await isolated.get(task, "wrong-test-token", image.id) === null && await isolated.get(randomUUID(), session.token, image.id) === null);
    await isolated.removeTask(task);
    await assert.rejects(() => stat(path.join(root, `${image.id}.png`)), { code: "ENOENT" });
    await assert.rejects(() => stat(path.join(root, `${plain.id}.txt`)), { code: "ENOENT" });
    check("compiled removal deletes both files and revokes retrieval", await isolated.get(task, session.token, image.id) === null);
    const nextTask = randomUUID();
    const next = await isolated.createSession(nextTask);
    const expiring = await isolated.save(nextTask, next.token, png, metadata);
    now += 101;
    check("compiled expiry cleanup removes the file and record", await isolated.cleanup() === 1 && await isolated.get(nextTask, next.token, expiring.id) === null);
    await assert.rejects(() => stat(path.join(root, `${expiring.id}.png`)), { code: "ENOENT" });
  } finally {
    await isolated.dispose();
    await rm(parent, { recursive: true, force: true });
  }
  seededTask = randomUUID();
  const session = await store.createSession(seededTask);
  const image = await store.save(seededTask, session.token, png, metadata);
  const plain = await store.save(seededTask, session.token, text, { mediaType: "text/plain" });
  // Pass synthetic credentials over private IPC; the parent uses them only for its loopback HTTP test.
  // Neither process prints the token or writes it to evidence files.
  send({ type: "artifact-build-ready", taskId: seededTask, token: session.token, imageId: image.id, textId: plain.id, checks });
}

Object.defineProperty(globalThis, "__veripageArtifactStore", {
  configurable: true,
  get: () => shared,
  set(value) {
    shared = value;
    if (!started) {
      started = true;
      void probeCompiledClass(value).catch(async (error) => {
        await value.dispose();
        send({ type: "artifact-build-error", message: error.message });
      });
    }
  },
});

process.on("message", (message) => {
  if (message?.type === "artifact-build-remove") {
    void shared.removeTask(seededTask).then(() => send({ type: "artifact-build-removed" })).catch((error) => send({ type: "artifact-build-error", message: error.message }));
  } else if (message?.type === "artifact-build-dispose") {
    void shared.dispose().then(() => send({ type: "artifact-build-disposed" })).catch((error) => send({ type: "artifact-build-error", message: error.message }));
  }
});
