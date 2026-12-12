/** Authorized Step Plan quota GET only; never prints a key, account ID, subscription ID or raw error body. */
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE_URL = "https://api.stepfun.com/step_plan/v1/usage";
const empty = { authentication: "not-checked", quotaAllowed: null, inferenceRequests: 0 };
const milliseconds = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const credits = (value) => typeof value === "string" && /^\d+$/.test(value) ? value : null;

export async function readStepPlanStatus(apiKey, fetcher = globalThis.fetch) {
  if (!apiKey?.trim() || ["在此填入你的APIKey", "YOUR_API_KEY", "YOUR_STEP_API_KEY"].includes(apiKey.trim())) {
    return { state: "project-api-key-required", ...empty };
  }
  let response;
  try {
    response = await fetcher(USAGE_URL, {
      method: "GET", headers: { Authorization: `Bearer ${apiKey.trim()}` },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
  } catch { return { state: "request-not-established", ...empty }; }
  if (!response.ok) return {
    state: "http-rejected", ...empty, httpStatus: response.status,
    authentication: [401, 403].includes(response.status) ? "rejected-for-this-channel" : "not-verified",
  };
  let data;
  try { data = await response.json(); } catch { return { state: "response-not-recognized", ...empty, httpStatus: response.status }; }
  if (!data || data.schema_version !== 1 || data.scope !== "personal_account" || typeof data.quota?.allowed !== "boolean") {
    return { state: "response-not-recognized", ...empty, httpStatus: response.status };
  }
  return {
    state: "quota-observed", authentication: "validated-by-quota-endpoint", httpStatus: response.status,
    observedAtMs: milliseconds(data.observed_at_ms),
    planState: data.plan?.state === "known" ? "known" : "not-known", planFamily: data.plan?.family === "token" ? "token" : "other",
    expiresAtMs: milliseconds(data.plan?.subscription?.expires_at_ms),
    quotaState: data.quota.state === "known" ? "known" : "not-known",
    quotaAllowed: data.quota.state === "known" ? data.quota.allowed : null,
    creditBuckets: Array.isArray(data.quota.credit_buckets) ? data.quota.credit_buckets.filter((bucket) => bucket && typeof bucket === "object").map((bucket) => ({
      type: ["subscription", "topup", "addon"].includes(bucket.type) ? bucket.type : "other",
      total: credits(bucket.total), remaining: credits(bucket.remaining), expiresAtMs: milliseconds(bucket.expires_at_ms),
    })) : [],
    windowCount: Array.isArray(data.quota.windows) ? data.quota.windows.length : 0,
    inferenceRequests: 0,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await readStepPlanStatus(process.env.VERIPAGE_AGNES_API_KEY);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.state === "quota-observed" && result.quotaAllowed === true ? 0 : 2;
}
