/** Local configuration metadata only: no HTTP request and no key/value/environment dump. */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const fromNext = createRequire(require.resolve("next/package.json"));
const { loadEnvConfig } = fromNext("@next/env");
const keyName = "VERIPAGE_AGNES_API_KEY";
const value = (name) => process.env[name]?.trim() || undefined;
const inheritedKey = Boolean(value(keyName));
process.env.NODE_ENV = "production"; // Match this project's production file precedence, in this process only.
let loadErrors = 0;
const loaded = loadEnvConfig(process.cwd(), false, { info() {}, error() { loadErrors += 1; } });
const base = value("VERIPAGE_AGNES_BASE_URL");
let endpoint = { configured: Boolean(base), validHttpUrl: false, origin: null, pathClass: "unset", hasInlineCredentialsOrQuery: false };
if (base) {
  try {
    const url = new URL(base);
    const valid = ["http:", "https:"].includes(url.protocol);
    const pathname = url.pathname.replace(/\/+$/, "");
    endpoint = {
      configured: true, validHttpUrl: valid, origin: valid ? url.origin : null,
      pathClass: pathname === "/step_plan/v1" ? "step-plan" : pathname === "/v1" ? "openapi-v1" : "other-hidden",
      hasInlineCredentialsOrQuery: Boolean(url.username || url.password || url.search || url.hash),
    };
  } catch { endpoint.pathClass = "invalid-hidden"; }
}
const key = value(keyName);
const placeholder = Boolean(key && (key === "在此填入你的APIKey" || key === "YOUR_STEP_API_KEY" || key === "YOUR_API_KEY"));
const tokenLimit = value("VERIPAGE_ANALYZER_MAX_TOKENS");
const numericLimit = Number(tokenLimit);
console.log(JSON.stringify({
  target: "current-cloud-session-production-launch-context",
  envFilePaths: loaded.loadedEnvFiles.map((file) => file.path), envLoadErrors: loadErrors,
  endpoint,
  models: { text: value("VERIPAGE_TEXT_MODEL") ?? null, vision: value("VERIPAGE_VISION_MODEL") ?? null, reserved: value("VERIPAGE_PRO_MODEL") ?? null },
  apiKeyConfigured: Boolean(key && !placeholder), apiKeyIsPlaceholder: placeholder,
  credentialSource: !key ? "none" : inheritedKey ? "inherited-project-process-variable" : "project-env-file",
  configuredAnalyzerMaxTokens: tokenLimit && Number.isSafeInteger(numericLimit) && numericLimit > 0 ? numericLimit : null,
  authentication: "not-checked", inferenceRequests: 0,
}, null, 2));
