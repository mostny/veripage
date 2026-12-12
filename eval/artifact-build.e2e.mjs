/** Production-bundle artifact regression. Build first; no browser, model, or target scan. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";

const reservation = createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const port = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const child = spawn(process.execPath, ["--import", new URL("./artifact-build-preload.mjs", import.meta.url).href, "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: process.cwd(), detached: process.platform !== "win32",
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", VERIPAGE_AGNES_BASE_URL: "http://127.0.0.1:1/v1", VERIPAGE_AGNES_API_KEY: "offline-artifact-fixture" },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
const inbox = new Map();
const waiters = new Map();
child.on("message", (message) => {
  const waiter = waiters.get(message?.type);
  if (waiter) { waiters.delete(message.type); waiter.resolve(message); }
  else inbox.set(message?.type, message);
});
function message(type) {
  if (inbox.has(type)) { const value = inbox.get(type); inbox.delete(type); return Promise.resolve(value); }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(type); reject(new Error(`Timed out waiting for ${type}`)); }, 15_000);
    waiters.set(type, { resolve(value) { clearTimeout(timer); resolve(value); } });
  });
}
let serverLog = "";
const ready = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Production server did not start")), 25_000);
  child.stdout.on("data", (data) => { serverLog += data.toString(); if (serverLog.includes("Ready in")) { clearTimeout(timer); resolve(); } });
  child.stderr.on("data", (data) => { serverLog += data.toString(); });
  child.once("error", (error) => { clearTimeout(timer); reject(error); });
  child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Production server exited ${code}`)); });
});
let passed = 0;
const check = (name, condition) => { assert.ok(condition, name); passed += 1; console.log(`PASS ${name}`); };
const expectedPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const origin = `http://127.0.0.1:${port}`;
try {
  await ready;
  const fixtureReady = message("artifact-build-ready");
  // A valid-looking unauthenticated GET loads the real route and creates its compiled singleton.
  const initial = await fetch(`${origin}/api/scans/${randomUUID()}/artifacts/${randomUUID()}`);
  check("production route is available but does not reveal unowned artifacts", initial.status === 404);
  const fixture = await Promise.race([fixtureReady, message("artifact-build-error").then((error) => { throw new Error(error.message); })]);
  for (const name of fixture.checks) check(name, true);
  const artifactUrl = `${origin}/api/scans/${fixture.taskId}/artifacts/${fixture.imageId}`;
  const cookie = `vp_scan_${fixture.taskId.replaceAll("-", "")}=${fixture.token}`;
  const owned = await fetch(artifactUrl, { headers: { cookie } });
  check("production GET reads PNG bytes saved by its compiled store", owned.status === 200 && Buffer.from(await owned.arrayBuffer()).equals(expectedPng));
  check("production artifact retains private no-store and same-origin headers", /private, no-store/.test(owned.headers.get("cache-control")) && owned.headers.get("cross-origin-resource-policy") === "same-origin" && owned.headers.get("x-content-type-options") === "nosniff");
  const plain = await fetch(`${origin}/api/scans/${fixture.taskId}/artifacts/${fixture.textId}`, { headers: { cookie } });
  check("production GET preserves the text artifact type and exact content", plain.status === 200 && plain.headers.get("content-type").startsWith("text/plain") && await plain.text() === "controlled runtime evidence" && plain.headers.get("content-disposition").includes("evidence.txt"));
  check("production GET denies absent and incorrect cookies", (await fetch(artifactUrl)).status === 404 && (await fetch(artifactUrl, { headers: { cookie: cookie.replace(/=.*/, "=wrong-test-token") } })).status === 404);
  check("production GET denies a different task ID", (await fetch(`${origin}/api/scans/${randomUUID()}/artifacts/${fixture.imageId}`, { headers: { cookie } })).status === 404);
  // Load the compiled scan route too: knowledge JSON assets must still be available.
  // Literal private IP is rejected before browser/model use, so this is not a target scan.
  const blocked = await fetch(`${origin}/api/scan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: "http://192.168.1.1" }) });
  const events = (await blocked.text()).split(/\r?\n/).filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  const report = events.find((event) => event.type === "report")?.snapshot;
  check("compiled scan route still loads its knowledge assets", blocked.status === 200 && Boolean(report?.versions.knowledge) && report.versions.knowledge !== "none-v1");
  check("production private-address check skips capture and both model stages", ["gate2-fetch", "gate3-vision", "gate3-analyzer"].every((step) => report.coverage.some((entry) => entry.step === step && entry.state === "skipped")));
  const removed = message("artifact-build-removed");
  child.send({ type: "artifact-build-remove" });
  await removed;
  check("production GET no longer serves a removed task", (await fetch(artifactUrl, { headers: { cookie } })).status === 404);
  const disposed = message("artifact-build-disposed");
  child.send({ type: "artifact-build-dispose" });
  await disposed;
  console.log(`ALL-PASS (${passed} compiled-store/production-HTTP assertions; synthetic session tokens not printed)`);
} finally {
  for (const waiter of waiters.values()) waiter.resolve({});
  if (child.exitCode === null) {
    if (process.platform === "win32") child.kill("SIGTERM");
    else { try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); } }
    await Promise.race([once(child, "exit"), new Promise((resolve) => { const timer = setTimeout(resolve, 5_000); timer.unref(); })]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}
