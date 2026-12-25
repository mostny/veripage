/**
 * Render the VeriPage technical document from its editable HTML sources.
 *
 * - Body: existing A4 print margins from VeriPage技术文档.html are preserved.
 * - Cover: A4 with zero page margin; the cover HTML already owns its full-page layout.
 * - Merge: local zcode-python + PyMuPDF, with no new npm dependency.
 *
 * The script refuses to produce a final PDF while any required placeholder remains.
 * Existing v1.3 output is never overwritten unless --overwrite is passed.
 */
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const defaultDocDir = path.resolve(projectRoot, "..", "参赛材料", "01-技术文档");

const args = process.argv.slice(2);
const optionValues = new Map();
let overwrite = false;
let help = false;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--overwrite") {
    overwrite = true;
    continue;
  }
  if (arg === "--help" || arg === "-h") {
    help = true;
    continue;
  }
  if (["--html", "--cover", "--output"].includes(arg)) {
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${arg} 需要一个路径`);
    optionValues.set(arg, value);
    index += 1;
    continue;
  }
  throw new Error(`未知参数：${arg}`);
}

if (help) {
  console.log(`用法：
  node scripts/render-tech-doc.mjs [--overwrite] [--html <正文.html>] [--cover <封面.html>] [--output <输出.pdf>]

默认：
  正文   ${path.join(defaultDocDir, "VeriPage技术文档.html")}
  封面   ${path.join(defaultDocDir, "VeriPage技术文档-封面.html")}
  输出   ${path.join(defaultDocDir, "VeriPage技术文档-v1.3.pdf")}

默认不覆盖已存在的输出；只有 --overwrite 允许替换。
正式结果占位与三张截图占位都必须先替换，否则脚本拒绝生成最终 PDF。`);
  process.exit(0);
}

const htmlPath = path.resolve(optionValues.get("--html") ?? path.join(defaultDocDir, "VeriPage技术文档.html"));
const coverPath = path.resolve(optionValues.get("--cover") ?? path.join(defaultDocDir, "VeriPage技术文档-封面.html"));
const outputPath = path.resolve(optionValues.get("--output") ?? path.join(defaultDocDir, "VeriPage技术文档-v1.3.pdf"));

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function assertFile(filePath, label) {
  if (!(await exists(filePath))) throw new Error(`${label}不存在：${filePath}`);
}

function assertNoPlaceholders(html) {
  const required = [
    "FORMAL_RESULTS_TABLE",
    "FORMAL_RESULTS_LIMITS",
    "SHOT_LOGIN",
    "SHOT_REPORT",
    "SHOT_NOTICE",
  ];
  const remaining = required.filter((name) => html.includes(`<!-- ${name} -->`));
  if (remaining.length > 0) {
    throw new Error(`HTML 仍有未替换占位，拒绝生成最终 PDF：${remaining.join(", ")}`);
  }
}

async function renderPdf(browser, filePath, pdfPath, kind) {
  const page = await browser.newPage();
  try {
    await page.emulateMedia({ media: "print" });
    await page.goto(pathToFileURL(filePath).href, { waitUntil: "load" });
    await page.evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });

    if (kind === "cover") {
      await page.addStyleTag({
        content: "@page { size: A4; margin: 0; } html, body { width: 210mm; min-height: 297mm; }",
      });
    }

    await page.pdf({
      path: pdfPath,
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
      ...(kind === "cover" ? { margin: { top: 0, right: 0, bottom: 0, left: 0 } } : {}),
    });
  } finally {
    await page.close();
  }
}

function mergePdfs(coverPdf, bodyPdf, mergedPdf) {
  const python = [
    "import sys",
    "import pymupdf as fitz",
    "cover = fitz.open(sys.argv[1])",
    "body = fitz.open(sys.argv[2])",
    "out = fitz.open()",
    "out.insert_pdf(cover)",
    "out.insert_pdf(body)",
    "out.set_metadata({",
    "    'title': '网鉴 VeriPage 技术文档 v1.3',",
    "    'author': '网鉴 VeriPage',",
    "    'subject': 'AI 反钓鱼检测平台技术文档',",
    "    'creator': 'VeriPage technical document renderer',",
    "})",
    "out.save(sys.argv[3])",
    "print(f'{out.page_count} pages')",
    "out.close()",
    "body.close()",
    "cover.close()",
  ].join("\n");

  const result = spawnSync("zcode-python", ["-I", "-c", python, coverPdf, bodyPdf, mergedPdf], {
    encoding: "utf8",
    windowsHide: true,
  });

  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || "未知错误").trim();
    throw new Error(`合并库不可用或合并失败：需要本机 zcode-python 与 PyMuPDF。${detail}`);
  }
  return result.stdout.trim();
}

async function publish(mergedPdf, outputPath, overwrite) {
  const stagingPath = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.tmp-${process.pid}-${Date.now()}`,
  );
  try {
    await copyFile(mergedPdf, stagingPath, constants.COPYFILE_EXCL);
    if (await exists(outputPath)) {
      if (!overwrite) throw new Error(`输出已存在，未覆盖：${outputPath}（如需替换请加 --overwrite）`);
      await rm(outputPath);
    }
    await rename(stagingPath, outputPath);
  } finally {
    await rm(stagingPath, { force: true });
  }
}

let tempDir;
let preserveTemp = false;
let browser;

try {
  await assertFile(htmlPath, "正文 HTML");
  await assertFile(coverPath, "封面 HTML");
  await assertFile(path.dirname(outputPath), "输出目录");

  if (!overwrite && (await exists(outputPath))) {
    throw new Error(`输出已存在，未覆盖：${outputPath}（如需替换请加 --overwrite）`);
  }

  const html = await readFile(htmlPath, "utf8");
  assertNoPlaceholders(html);

  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch (error) {
    throw new Error(`项目 Playwright 不可用：${error.message}`);
  }

  tempDir = await mkdtemp(path.join(tmpdir(), "veripage-tech-doc-"));
  const coverPdf = path.join(tempDir, "cover.pdf");
  const bodyPdf = path.join(tempDir, "body.pdf");
  const mergedPdf = path.join(tempDir, "VeriPage技术文档-v1.3.pdf");

  browser = await chromium.launch({ headless: true });
  await renderPdf(browser, htmlPath, bodyPdf, "body");
  await renderPdf(browser, coverPath, coverPdf, "cover");
  await browser.close();
  browser = undefined;

  preserveTemp = true;
  const mergeSummary = mergePdfs(coverPdf, bodyPdf, mergedPdf);
  await publish(mergedPdf, outputPath, overwrite);
  preserveTemp = false;
  console.log(`已生成：${outputPath}`);
  if (mergeSummary) console.log(`合并结果：${mergeSummary}`);
} catch (error) {
  if (browser) await browser.close().catch(() => undefined);
  console.error(`渲染失败：${error.message}`);
  if (tempDir && preserveTemp) console.error(`临时分卷保留在：${tempDir}`);
  process.exitCode = 1;
} finally {
  if (tempDir && !preserveTemp) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
}
