// One controlled acquisition failure; all other fixtures use the real loopback collector.
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import path from "node:path";
const moduleUrl = pathToFileURL(path.resolve("eval/experiments/local-fetcher.mjs")).href;
const { createLocalFetcher } = await import(moduleUrl);
mock.module(moduleUrl, { namedExports: { createLocalFetcher(options) {
  const collector = createLocalFetcher(options);
  return { ...collector, fetchPage: (url) => options.sampleByUrl.get(url)?.id === "incomplete-blank"
    ? Promise.resolve({ blocked: false, startUrl: url, redirectChain: [], evidence: [], warnings: ["controlled blank acquisition failure"], blockedRequests: [], elapsedMs: 0, error: "controlled blank acquisition failure" })
    : collector.fetchPage(url) };
} } });
