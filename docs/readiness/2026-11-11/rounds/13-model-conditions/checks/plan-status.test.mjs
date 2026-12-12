/** Synthetic quota responses only, no network or real credentials. Run from project root. */
import assert from "node:assert/strict";
import { readStepPlanStatus } from "../../../../../../eval/model-plan-status.mjs";

let calls = 0;
const noKey = await readStepPlanStatus(undefined, async () => { calls += 1; });
assert.equal(calls, 0); assert.equal(noKey.authentication, "not-checked");
console.log("PASS absent project API key performs no request");

const key = "SYNTHETIC_USAGE_KEY_123";
const snapshot = await readStepPlanStatus(key, async (url, options) => {
  calls += 1;
  assert.equal(url, "https://api.stepfun.com/step_plan/v1/usage"); assert.equal(options.method, "GET");
  assert.equal(options.redirect, "error"); assert.equal(options.headers.Authorization, `Bearer ${key}`);
  return new Response(JSON.stringify({ schema_version: 1, scope: "personal_account", observed_at_ms: 1000,
    account: { id: "PRIVATE_ACCOUNT_ID" },
    plan: { state: "known", family: "token", subscription: { id: "PRIVATE_SUBSCRIPTION_ID", expires_at_ms: 5000 } },
    quota: { state: "known", allowed: true, windows: [], credit_buckets: [{ type: "subscription", total: "1600000000", remaining: "983000000", expires_at_ms: 5000 }] },
    extraSecret: key,
  }));
});
assert.equal(calls, 1); assert.equal(snapshot.quotaAllowed, true); assert.equal(snapshot.creditBuckets[0].remaining, "983000000");
assert.ok([key, "PRIVATE_ACCOUNT_ID", "PRIVATE_SUBSCRIPTION_ID"].every((secret) => !JSON.stringify(snapshot).includes(secret)));
console.log("PASS one canonical quota GET returns only necessary fields, not credentials or account identifiers");

const rejected = await readStepPlanStatus(key, async () => ({ ok: false, status: 401, json() { throw new Error("raw body must not be read"); } }));
assert.equal(rejected.authentication, "rejected-for-this-channel"); assert.equal(rejected.httpStatus, 401);
assert.equal(rejected.quotaAllowed, null);
console.log("PASS channel rejection does not parse raw error or switch billing endpoint");

const unknown = await readStepPlanStatus(key, async () => new Response("{}"));
const failure = await readStepPlanStatus(key, async () => { throw new Error(key); });
assert.equal(unknown.state, "response-not-recognized"); assert.equal(failure.state, "request-not-established");
assert.ok(!JSON.stringify(failure).includes(key)); assert.equal(failure.quotaAllowed, null);
console.log("PASS malformed/network observations do not become authenticated quota or leak errors");
console.log("ALL-PASS (4 quota-status/privacy assertion groups; synthetic responses only)");
