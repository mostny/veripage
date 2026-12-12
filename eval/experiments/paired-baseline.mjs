/** Same observed facts, initial knowledge, prompts and parameters; only supplementary knowledge differs. */
import { isDeepStrictEqual } from "node:util";
import { runScan } from "../../lib/agent/orchestrator.ts";

function parameters(options) {
  return Object.fromEntries(["model", "temperature", "maxTokens"].filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));
}

/** Completion check for the offline full-DOM/PNG fixture run, separate from input comparability. */
export function pairedExecutionIssues(pair) {
  const issues = pair.sameInitialInput ? [] : ["初始模型输入或参数不同"];
  const page = pair.observation;
  if (page.blocked || page.error) issues.push("采集未完成或被拒绝");
  const types = new Set(page.evidence.map((item) => item.type));
  if (["text", "forms", "externalScripts"].some((type) => !types.has(type))) issues.push("采集缺少必要的 DOM 事实");
  if (!page.evidence.some((item) => item.type === "screenshot" && item.data.length > 0)) issues.push("采集缺少 PNG 截图");
  if (pair.visionCalls.length !== 1 || !pair.visionCalls[0].response?.content?.trim()) issues.push("共享视觉调用未完成");
  for (const [name, condition] of Object.entries(pair.conditions)) {
    if (condition.calls.some((call) => call.error) || condition.snapshot.coverage.some((entry) => entry.state === "failed")) issues.push(`${name} 分析调用未完成`);
  }
  return issues;
}

async function capture(calls, request, invoke) {
  const call = { request: structuredClone(request), response: null, error: null };
  calls.push(call);
  try {
    const response = await invoke();
    call.response = structuredClone(response);
    return response;
  } catch (error) {
    call.error = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

/**
 * The caller supplies authorized guard/fetch/model services, never implicitly real model APIs.
 * Acquisition and vision run once; both analyses reuse them. Initial knowledge still uses the same
 * read-only library (or supplied stubs). JSON/evidence repair remains capped at two calls per condition.
 */
export async function runSameFactsPair(url, services) {
  for (const name of ["guard", "fetchPage", "visionChat", "chat"]) {
    if (typeof services[name] !== "function") throw new Error(`配对实验需要显式提供 ${name} 服务`);
  }
  const access = await services.guard(url);
  if (!access.allowed) throw new Error("配对实验目标未通过访问边界，未采集或调用模型");
  const observation = await services.fetchPage(url);
  const visionCalls = [];
  let vision;
  const shared = {
    ...services,
    guard: async () => access,
    fetchPage: async () => observation,
    visionChat: (prompt, image, options = {}) => {
      vision ??= capture(visionCalls, { prompt, parameters: parameters(options) }, () => services.visionChat(prompt, image, options));
      return vision;
    },
  };
  const conditions = {};
  for (const [name, knowledgeSupplement] of [["no-supplement", false], ["workflow", true]]) {
    const calls = [], events = [];
    const snapshot = await runScan(url, (event) => events.push(structuredClone(event)), {
      knowledgeSupplement,
      services: {
        ...shared,
        chat: (messages, options = {}) => capture(calls, { messages, parameters: parameters(options) }, () => services.chat(messages, options)),
      },
    });
    conditions[name] = { knowledgeSupplement, snapshot, calls, events };
  }
  const initial = conditions["no-supplement"].calls[0]?.request;
  const other = conditions.workflow.calls[0]?.request;
  return {
    observation, visionCalls, conditions,
    sameInitialInput: initial !== undefined && other !== undefined && isDeepStrictEqual(initial, other),
    logicalCalls: { vision: visionCalls.length, text: Object.values(conditions).reduce((sum, condition) => sum + condition.calls.length, 0) },
  };
}
