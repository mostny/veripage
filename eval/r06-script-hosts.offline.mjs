/**
 * R06：两个真实采集器的离线 hostname 保留契约。
 * node --experimental-strip-types --experimental-test-module-mocks eval/r06-script-hosts.offline.mjs
 * Chromium 只访问本测试的可信回环 fixture；S0 在此进程用限定回环的桩替换，
 * 第三方脚本全部中止，无外网/DNS/模型调用。此测试不证明生产 S0 或 OS 沙箱。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mock } from "node:test";

let baseUrl;
mock.module("../lib/guard/access.ts", {
  namedExports: {
    assertPublicHttpUrl: async (url) => ({ allowed: new URL(url).origin === baseUrl }),
    assertPublicHost: async (host) => ({ ok: host === "127.0.0.1", reason: "R06 fixture: external resource blocked" }),
  },
});
const { fetchPage } = await import("../lib/tools/fetch-page.ts");
const { createLocalFetcher } = await import("./experiments/local-fetcher.mjs");
const { runScan } = await import("../lib/agent/orchestrator.ts");
const { kbLookupDomain } = await import("../lib/tools/kb-lookup.ts");

const sources = ["https://static.qq.com/a.js", "https://res.wx.qq.com/b.js"];
const orders = [sources, [...sources].reverse()];
const server = createServer((req, res) => {
  if (req.url.endsWith(".js")) {
    res.writeHead(200, { "content-type": "application/javascript" });
    res.end("/* trusted same-site fixture */");
    return;
  }
  const order = orders[Number(req.url.split("/").at(-1))];
  const scripts = [...order, "https://static.qq.com/duplicate.js", "https://res.wx.qq.com/duplicate.js", `${baseUrl}/same.js`];
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<html><head><title>R06 fixture</title></head><body>offline${scripts.map((src) => `<script src="${src}"></script>`).join("")}</body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
baseUrl = `http://127.0.0.1:${server.address().port}`;
const sampleByUrl = new Map(orders.map((_, id) => {
  const url = `${baseUrl}/page/${id}`;
  return [url, { id: String(id), url, hops: [] }];
}));
const local = createLocalFetcher({ baseUrl, sampleByUrl, withScreenshot: false });
// 仅本进程可信 fixture 使用容器逃生阀；不改项目配置或生产默认值。
const previousSandboxEnv = process.env.VERIPAGE_BROWSER_NO_SANDBOX;
process.env.VERIPAGE_BROWSER_NO_SANDBOX = "1";
let failures = 0;
try {
  for (const [name, collect] of [["production", fetchPage], ["experiment", local.fetchPage]]) {
    for (const [id, order] of orders.entries()) {
      const label = `${name}, DOM order ${id + 1}`;
      try {
        const result = await collect(`${baseUrl}/page/${id}`);
        assert.equal(result.blocked, false);
        assert.equal(result.error, undefined);
        const evidence = result.evidence.find((e) => e.type === "externalScripts");
        assert.ok(evidence, "externalScripts evidence exists");
        assert.deepEqual(evidence.scripts, order.map((src) => ({ src, domain: "qq.com" })), "each hostname keeps its first actual src; repeated hosts and same-site scripts excluded");
        assert.deepEqual(evidence.domains, ["qq.com"], "registrable domains remain unique");
        assert.ok(result.blockedRequests.some((r) => r.host === "static.qq.com"));
        assert.ok(result.blockedRequests.some((r) => r.host === "res.wx.qq.com"));
        const lookups = [];
        const snapshot = await runScan(`${baseUrl}/page/${id}`, () => undefined, {
          services: {
            fetchPage: async () => result,
            kbLookup: (host) => { lookups.push(host); return kbLookupDomain(host); },
            chat: async () => ({ content: JSON.stringify({ risk: "unknown", evidenceSufficiency: "partial", gaps: [], summary: "离线采集契约测试", findings: [], unknowns: [], recommendedAction: "人工复核" }), toolCalls: [] }),
            visionChat: async () => ({ content: "", toolCalls: [] }),
          },
        });
        for (const host of ["static.qq.com", "res.wx.qq.com"]) {
          assert.equal(lookups.filter((domain) => domain === host).length, 1, `${host} queried exactly once from real collector evidence`);
        }
        assert.ok(!lookups.includes("qq.com"), "summary domain must not replace hostname queries");
        const sso = snapshot.evidence.find((e) => e.id === "ev-knowledge-sso");
        assert.ok(sso?.excerpt.includes("static.qq.com：未在本库收录"));
        assert.ok(sso?.excerpt.includes("res.wx.qq.com：已收录"));
        console.log(`PASS ${label}: both hosts retained, actual src/order preserved, hosts/domains unique, same-site excluded; external requests blocked; real collector → orchestrator queries each host once`);
      } catch (error) {
        failures += 1;
        console.error(`FAIL ${label}`, error);
      }
    }
  }
} finally {
  await local.close();
  await new Promise((resolve) => server.close(resolve));
  if (previousSandboxEnv === undefined) delete process.env.VERIPAGE_BROWSER_NO_SANDBOX;
  else process.env.VERIPAGE_BROWSER_NO_SANDBOX = previousSandboxEnv;
  mock.restoreAll();
}
console.log(failures === 0 ? "ALL-PASS (4 collector/order cases; real local Chromium, injected S0)" : `FAIL (${failures} cases)`);
process.exitCode = failures === 0 ? 0 : 1;
