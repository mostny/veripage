/** Read NFT path lists and file metadata only, not the contents of traced files. Run from project root. */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const output = process.argv[2];
if (!output) throw new Error("Specify a fresh inventory JSON output path");
const traces = readdirSync(path.join(root, ".next"), { recursive: true }).filter((name) => name.endsWith(".nft.json")).sort();
const all = new Set();
const metadata = (files) => {
  const categories = {};
  const missing = [];
  let bytes = 0;
  const paths = [...files].sort().map((file) => {
    const relative = path.relative(root, file).split(path.sep).join("/");
    const category = relative.startsWith("../") ? "outside-project" : relative.split("/")[0];
    categories[category] = (categories[category] ?? 0) + 1;
    try { const info = statSync(file); if (info.isFile()) bytes += info.size; }
    catch (error) { if (error.code !== "ENOENT") throw error; missing.push(relative); }
    return relative;
  });
  return {
    files: paths, count: paths.length, referencedFileBytes: bytes, categories, missing,
    privateEnvPaths: paths.filter((file) => !file.startsWith("node_modules/") && path.basename(file).startsWith(".env") && path.basename(file) !== ".env.example"),
  };
};
const manifests = traces.map((trace) => {
  const file = path.join(root, ".next", trace);
  const data = JSON.parse(readFileSync(file, "utf8"));
  const sources = [{ base: path.dirname(file), files: data.files }, ...(data.additionalRoots ?? []).map((source) => ({ base: path.resolve(path.dirname(file), source.path), files: source.files }))];
  const files = new Set(sources.flatMap((source) => source.files.map((name) => path.resolve(source.base, name))));
  for (const file of files) all.add(file);
  return { manifest: `.next/${trace.split(path.sep).join("/")}`, ...metadata(files) };
});
const result = {
  nextVersion: JSON.parse(readFileSync(path.join(root, "node_modules/next/package.json"), "utf8")).version,
  byteMeaning: "sum of stat size per normalized referenced file path, not archive size or Docker image size",
  manifests, union: metadata(all),
};
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ output, nextVersion: result.nextVersion, manifestCount: manifests.length, unionCount: result.union.count, unionBytes: result.union.referencedFileBytes, routes: manifests.filter((entry) => entry.manifest.includes("/api/")).map(({ manifest, count, referencedFileBytes, categories, privateEnvPaths }) => ({ manifest, count, referencedFileBytes, categories, privateEnvPaths })) }, null, 2));
