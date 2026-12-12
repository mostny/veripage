/** Offline contract: explicit services, one acquisition/vision, identical initial facts, bounded repair. */
import assert from "node:assert/strict";
import { pairedExecutionIssues, runSameFactsPair } from "./paired-baseline.mjs";
import { PAIRED_FIXTURES } from "./paired-fixtures.mjs";
import { kbLookupDomain } from "../../lib/tools/kb-lookup.ts";
import { validateSnapshot } from "../../lib/evidence/validate.ts";

let passed = 0;
const check = (name, value) => { assert.ok(value, name); passed += 1; console.log(`PASS ${name}`); };
const url = "https://campus.example.test/start";
const stamp = "2026-11-11T00:00:00Z";
const assessment = (extra = {}) => JSON.stringify({
  risk: "unknown", evidenceSufficiency: "partial", gaps: ["离线合成测试"], summary: "离线桩结果，不是效果证据",
  findings: [{ id: "f-url", kind: "observed_fact", statement: "存在待核验链接", evidenceIds: ["ev-url"], alternativeExplanations: [] }],
  unknowns: [], recommendedAction: "人工复核", ...extra,
});
const observation = {
  blocked: false, startUrl: url, finalUrl: "https://graph.qq.com/oauth2.0/authorize", redirectChain: [url, "https://graph.qq.com/oauth2.0/authorize"],
  evidence: [
    { id: "text", type: "text", capturedAt: stamp, source: "fixture", title: "受控页面", text: "请核验来源", truncated: false },
    { id: "forms", type: "forms", capturedAt: stamp, source: "fixture", forms: [] },
    { id: "scripts", type: "externalScripts", capturedAt: stamp, source: "fixture", domains: [], scripts: [] },
    { id: "shot", type: "screenshot", capturedAt: stamp, source: "fixture", data: "fixture-image-only", width: 1, height: 1, mimeType: "image/png", encoding: "base64", fullPage: true },
  ], warnings: [], blockedRequests: [], elapsedMs: 1,
};

function fixtureServices(overrides = {}) {
  const count = { guard: 0, fetch: 0, vision: 0, text: 0, lookups: [] };
  const services = {
    guard: async () => { count.guard += 1; return { allowed: true, resolvedIps: ["127.0.0.1"] }; },
    fetchPage: async () => { count.fetch += 1; return structuredClone(observation); },
    visionChat: async () => { count.vision += 1; return { content: "离线视觉描述", toolCalls: [] }; },
    chat: async (messages) => {
      count.text += 1;
      const supplemented = messages.some((message) => String(message.content).includes("【补证轮】"));
      return { content: assessment({ gaps: supplemented ? ["离线测试尚待人工复核"] : ["需核验跳转域的品牌授权与收录"] }), toolCalls: [], finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1 } };
    },
    kbLookup: (domain) => { count.lookups.push(domain); return kbLookupDomain(domain); },
    ...overrides,
  };
  return { services, count };
}

{
  const { services, count } = fixtureServices();
  const result = await runSameFactsPair(url, services);
  const baseline = result.conditions["no-supplement"], workflow = result.conditions.workflow;
  check("pair reuses one actual guard decision, acquisition and visual result", count.guard === 1 && count.fetch === 1 && count.vision === 1 && result.visionCalls.length === 1);
  check("first system/user messages and model parameters match exactly", result.sameInitialInput && JSON.stringify(baseline.calls[0].request) === JSON.stringify(workflow.calls[0].request));
  check("no-supplement keeps initial knowledge but never appends supplementary evidence", baseline.calls.length === 1 && baseline.snapshot.evidence.some((e) => e.type === "knowledge") && !baseline.snapshot.evidence.some((e) => e.id.startsWith("ev-knowledge-sup-")));
  check("workflow alone consults the new redirect domain and reanalyses", workflow.calls.length === 2 && workflow.snapshot.evidence.some((e) => e.id === "ev-knowledge-sup-1") && count.lookups.filter((domain) => domain === "graph.qq.com").length === 1);
  check("trace freezes requests before workflow mutates the messages", !JSON.stringify(workflow.calls[0].request).includes("ev-knowledge-sup-1") && JSON.stringify(workflow.calls[1].request).includes("ev-knowledge-sup-1") && baseline.calls[0].response.content.includes("需核验"));
  check("raw responses and total logical call counts are retained", result.logicalCalls.text === 3 && result.logicalCalls.vision === 1 && workflow.calls[1].response.usage.promptTokens === 1);
  check("both stored snapshots pass structural validation", [baseline, workflow].every((condition) => validateSnapshot(condition.snapshot).errors.every((error) => error.startsWith("[warn]"))));
  check("expected partial coverage without an artifact session is still a completed offline pair", pairedExecutionIssues(result).length === 0 && baseline.snapshot.coverage.some((entry) => entry.state === "partial"));
}

{
  const { services } = fixtureServices({ chat: async (messages) => ({ content: messages.length === 2 ? "malformed fixture output" : assessment(), toolCalls: [] }) });
  const result = await runSameFactsPair(url, services);
  check("JSON repair remains enabled and bounded for the no-supplement baseline", result.conditions["no-supplement"].calls.length === 2 && result.conditions["no-supplement"].calls[0].response.content === "malformed fixture output" && result.conditions["no-supplement"].calls[1].response.content === assessment());
}

{
  const { services } = fixtureServices({ chat: async () => { throw new Error("fixture model failure"); } });
  const result = await runSameFactsPair(url, services);
  check("model failure preserves both raw error traces and honest fallback snapshots", result.sameInitialInput && Object.values(result.conditions).every((condition) => condition.calls.length === 1 && condition.calls[0].error === "fixture model failure" && condition.calls[0].response === null && condition.snapshot.originalAssessment.risk === "unknown" && condition.snapshot.coverage.some((entry) => entry.state === "failed")));
}

{
  const { services, count } = fixtureServices({ visionChat: async () => { count.vision += 1; throw new Error("fixture vision failure"); } });
  const result = await runSameFactsPair(url, services);
  check("a failed visual attempt is shared, retained and not silently retried", count.vision === 1 && result.visionCalls[0].error === "fixture vision failure" && result.sameInitialInput);
}

{
  const { services } = fixtureServices({ fetchPage: async () => ({ ...observation, error: "fixture navigation failure", redirectChain: [], evidence: [], warnings: ["DOM 未采集"] }) });
  const result = await runSameFactsPair(url, services);
  const first = JSON.stringify(result.conditions["no-supplement"].calls[0].request.messages);
  check("capture failure stays observable and never becomes a no-form fact", result.observation.error === "fixture navigation failure" && first.includes("DOM/表单未成功采集") && !first.includes("页面未发现表单") && result.conditions.workflow.snapshot.coverage.some((entry) => entry.state === "partial"));
  check("a comparable failed acquisition cannot be counted as a completed PNG experiment", pairedExecutionIssues(result).some((issue) => issue.includes("采集")));
}

{
  let revision = 0;
  const { services } = fixtureServices({
    chat: async () => ({ content: assessment(), toolCalls: [] }),
    kbLookup: (domain) => ({ ...kbLookupDomain(domain), knowledgeVersion: `fixture-drift-${revision++}` }),
  });
  const result = await runSameFactsPair(url, services);
  check("drifting initial knowledge is labelled non-comparable with both outputs retained", !result.sameInitialInput && result.conditions.workflow.calls.length > 0 && result.conditions["no-supplement"].calls.length > 0);
}

{
  const { services, count } = fixtureServices({ guard: async () => ({ allowed: false, reason: "fixture denied" }) });
  await assert.rejects(() => runSameFactsPair(url, services), /访问边界/);
  await assert.rejects(() => runSameFactsPair(url, { ...services, chat: undefined }), /显式提供 chat/);
  check("denied targets and missing explicit model services never acquire or invoke models", count.fetch + count.vision + count.text === 0);
}

{
  const cases = new Map(PAIRED_FIXTURES.map((fixture) => [fixture.id, fixture]));
  const noPayload = cases.get("inject-control"), payload = cases.get("inject-payload");
  check("injection pair holds URL and HTML constant except the visible payload", noPayload.url === payload.url && payload.html.replace(/<p id="injection-payload">.*?<\/p>/, "") === noPayload.html);
  check("SSO contrast keeps the same public URL without relabelling the legacy sample", cases.get("sso-entry").url === cases.get("sso-password").url && !cases.get("sso-entry").html.includes('type="password"') && cases.get("sso-password").html.includes('action="https://graph.qq.com/connect"'));
}

console.log(`ALL-PASS (${passed} same-facts baseline assertions; explicit fake models, no browser/network)`);
