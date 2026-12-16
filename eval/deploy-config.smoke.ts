/**
 * 部署隔离与配置解析的离线单测（审计 2026-10-30 F03 / F16，本轮修复）
 *
 * 运行：node eval/deploy-config.smoke.ts（零网络、不启动真浏览器、不读 .env）
 *
 * - F03：Chromium 启动参数构造（lib/tools/fetch-page.ts buildChromiumLaunchPlan）——
 *   默认保留沙箱：args 不含 --no-sandbox，且必须显式 chromiumSandbox=true
 *   （Playwright 自身默认是 false、会替我们注入 --no-sandbox，只删参数不够）；
 *   仅 VERIPAGE_BROWSER_NO_SANDBOX=1 显式逃生阀时才关沙箱。
 * - F16：VERIPAGE_ANALYZER_MAX_TOKENS 解析（lib/agent/orchestrator.ts
 *   parseAnalyzerMaxTokens）——只接受有限正整数，非法值回落 6000 并打明确警告。
 * - 审核 2026-12-16 P1：deploy/Caddyfile 的请求体上限——代理在应用之前拒绝请求，
 *   POST /api/scan 的限额不能低于应用的 MAX_SCAN_BODY_BYTES，其余路由保持小限额。
 *   这里只做静态结构检查；从实际代理入口提交截图的验收要在部署主机上做。
 *
 * Dockerfile / docker-compose.yml 的文件级静态断言见 eval/dockerfile.check.mjs。
 */
import { readFileSync } from "node:fs";
import { buildChromiumLaunchPlan, BROWSER_NO_SANDBOX_ENV } from "../lib/tools/fetch-page.ts";
import { parseAnalyzerMaxTokens } from "../lib/agent/orchestrator.ts";
import { MAX_SCAN_BODY_BYTES } from "../lib/scans/handler.ts";

let failures = 0;
function check(name: string, passed: boolean, detail = ""): void {
  if (!passed) failures += 1;
  console.log(`${passed ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

check("F03 逃生阀环境变量名正确", BROWSER_NO_SANDBOX_ENV === "VERIPAGE_BROWSER_NO_SANDBOX");

// --- F03：Chromium launch 参数（不起真浏览器，纯函数级） ----------------------
{
  const plan = buildChromiumLaunchPlan(undefined);
  check("F03 默认（未设环境变量）：args 不含 --no-sandbox", !plan.args.includes("--no-sandbox"), JSON.stringify(plan.args));
  check(
    "F03 默认：chromiumSandbox 显式开启（Playwright 原生默认 false，不显式开等于没开）",
    plan.chromiumSandbox === true,
  );
  check("F03 默认：headless", plan.headless === true);

  const escaped = buildChromiumLaunchPlan("1");
  check(
    `F03 逃生阀 ${BROWSER_NO_SANDBOX_ENV}=1：args 含 --no-sandbox`,
    escaped.args.includes("--no-sandbox"),
    JSON.stringify(escaped.args),
  );
  check("F03 逃生阀：chromiumSandbox 关闭", escaped.chromiumSandbox === false);

  // 只认严格的 "1"：true/0/空串/带空格等写错形态一律保持沙箱（不静默降级）
  for (const wrong of ["true", "TRUE", "0", "", "yes", " 1", "1 "]) {
    const wrongPlan = buildChromiumLaunchPlan(wrong);
    check(
      `F03 非严格 "1" 写法（${JSON.stringify(wrong)}）不关沙箱`,
      wrongPlan.chromiumSandbox === true && !wrongPlan.args.includes("--no-sandbox"),
    );
  }
  const isolated = buildChromiumLaunchPlan(undefined, {
    HOME: "/fixture/home", PATH: "/fixture/bin", FONTCONFIG_FILE: "/fixture/fonts.conf",
    VERIPAGE_AGNES_API_KEY: "offline-fixture-key", VERIPAGE_SESSION_SECRET: "offline-fixture-secret",
    VERIPAGE_PUBLIC_ORIGIN: "https://fixture.example", BWS_ACCESS_TOKEN: "offline-fixture-token",
  });
  check("浏览器不继承项目凭据或密码库机器令牌", !Object.keys(isolated.env).some((name) => name.startsWith("VERIPAGE_") || name === "BWS_ACCESS_TOKEN"));
  check("浏览器保留运行路径与中文字体配置", isolated.env.HOME === "/fixture/home" && isolated.env.PATH === "/fixture/bin" && isolated.env.FONTCONFIG_FILE === "/fixture/fonts.conf");
}

// --- F16：VERIPAGE_ANALYZER_MAX_TOKENS 只接受有限正整数 ------------------------
{
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
  };
  const cases: Array<{ raw: string | number | undefined; expected: number; shouldWarn: boolean }> = [
    { raw: "0.5", expected: 6000, shouldWarn: true }, // 审计实测：旧实现取整为 0 传模型
    { raw: "abc", expected: 6000, shouldWarn: true },
    { raw: "-1", expected: 6000, shouldWarn: true },
    { raw: "0", expected: 6000, shouldWarn: true },
    { raw: "6000", expected: 6000, shouldWarn: false },
    { raw: 6000, expected: 6000, shouldWarn: false },
    { raw: "8000", expected: 8000, shouldWarn: false },
    { raw: 8000, expected: 8000, shouldWarn: false },
    { raw: undefined, expected: 6000, shouldWarn: false }, // 未配置=默认，不算错
    { raw: "", expected: 6000, shouldWarn: false }, // 空串视为未配置
  ];
  for (const { raw, expected, shouldWarn } of cases) {
    warnings.length = 0;
    const got = parseAnalyzerMaxTokens(raw, warn);
    check(`F16 VERIPAGE_ANALYZER_MAX_TOKENS=${JSON.stringify(raw)} → ${expected}`, got === expected, `实际 ${got}`);
    check(
      `F16 ${JSON.stringify(raw)} 警告${shouldWarn ? "有且仅一条" : "为 0 条"}（不静默）`,
      shouldWarn ? warnings.length === 1 : warnings.length === 0,
      `实际 ${warnings.length} 条`,
    );
    if (shouldWarn) {
      check(
        `F16 ${JSON.stringify(raw)} 警告内容含变量名、原值与默认值`,
        warnings[0].includes("VERIPAGE_ANALYZER_MAX_TOKENS") &&
          warnings[0].includes(String(raw)) &&
          warnings[0].includes("6000"),
        warnings[0],
      );
    }
  }
}

// --- 审核 2026-12-16 P1：代理层请求体上限必须放得下带通知截图的扫描请求 -------------------
// 带截图的扫描请求约 100–200 kB，Caddy 的默认限额只有 128 KiB：代理限额比应用的小，
// 应用自己的 8 MiB 上限就不会生效，正常截图在入口被 413 拒掉，读图和报告都不会开始。
{
  interface CaddyBlock {
    header: string;
    lines: string[];
    children: CaddyBlock[];
  }
  /** 只认本文件用到的 Caddyfile 语法：一行一条指令，`{` 单独或跟在块头后面开块，`#` 起注释 */
  const parse = (text: string): CaddyBlock => {
    const root: CaddyBlock = { header: "", lines: [], children: [] };
    const stack: CaddyBlock[] = [root];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "").trim();
      if (line === "") continue;
      if (line === "}") {
        stack.pop();
        continue;
      }
      const current = stack[stack.length - 1];
      if (line === "{") {
        const block: CaddyBlock = { header: current.lines.pop() ?? "", lines: [], children: [] };
        current.children.push(block);
        stack.push(block);
      } else if (line.endsWith(" {")) {
        const block: CaddyBlock = { header: line.slice(0, -2).trim(), lines: [], children: [] };
        current.children.push(block);
        stack.push(block);
      } else current.lines.push(line);
    }
    return root;
  };
  const sizeBytes = (value: string | undefined): number => {
    const match = /^(\d+)(KiB|MiB|GiB|KB|MB|GB|B)?$/i.exec(value ?? "");
    if (!match) return Number.NaN;
    const unit = (match[2] ?? "B").toLowerCase();
    const scale =
      unit === "kib" ? 1024 : unit === "mib" ? 1024 ** 2 : unit === "gib" ? 1024 ** 3 : unit === "kb" ? 1000 : unit === "mb" ? 1000 ** 2 : unit === "gb" ? 1000 ** 3 : 1;
    return Number(match[1]) * scale;
  };
  const maxSizeOf = (handle: CaddyBlock): number => {
    const body = handle.children.find((child) => child.header === "request_body");
    const line = body?.lines.find((item) => item === "max_size" || item.startsWith("max_size "));
    return line ? sizeBytes(line.split(/\s+/)[1]) : Number.NaN;
  };

  const site = parse(readFileSync(new URL("../deploy/Caddyfile", import.meta.url), "utf8")).children.find((block) => block.header.startsWith("https://"));
  check("代理层：站点块存在", Boolean(site));
  const handles = (site?.children ?? []).filter((block) => block.header === "handle" || block.header.startsWith("handle @"));
  const matcherOf = (handle: CaddyBlock) => {
    const name = handle.header.slice("handle @".length).trim();
    return (site?.children ?? []).find((block) => block.header === `@${name}`) ?? null;
  };
  const scanHandles = handles.filter((handle) => {
    const matcher = matcherOf(handle);
    return Boolean(matcher && matcher.lines.includes("method POST") && matcher.lines.includes("path /api/scan"));
  });
  const fallbackHandles = handles.filter((handle) => handle.header === "handle");
  check("代理层：POST /api/scan 有专门的放行块", scanHandles.length === 1, handles.map((handle) => handle.header).join(" | "));
  const scanLimit = scanHandles[0] ? maxSizeOf(scanHandles[0]) : Number.NaN;
  check(
    "代理层：扫描接口的请求体上限不低于应用的 MAX_SCAN_BODY_BYTES",
    scanLimit >= MAX_SCAN_BODY_BYTES,
    `${scanLimit} 对 ${MAX_SCAN_BODY_BYTES}`,
  );
  const fallbackLimit = fallbackHandles[0] ? maxSizeOf(fallbackHandles[0]) : Number.NaN;
  check("代理层：其余路由仍是 128 KiB 的小限额", fallbackHandles.length === 1 && fallbackLimit === 128 * 1024, String(fallbackLimit));
  const proxyOf = (handle: CaddyBlock) => handle.children.find((child) => child.header.startsWith("reverse_proxy "));
  const scanProxy = scanHandles[0] ? proxyOf(scanHandles[0]) : undefined;
  check(
    "代理层：扫描接口仍转发到应用回环端口并即时刷新（SSE）",
    Boolean(scanProxy && scanProxy.header === "reverse_proxy 127.0.0.1:3080" && scanProxy.lines.includes("flush_interval -1")),
    scanProxy ? `${scanProxy.header} ${scanProxy.lines.join(" ")}` : "缺 reverse_proxy",
  );
  check(
    "代理层：放行块排在兜底块之前（handle 互斥，先匹配的生效）",
    scanHandles.length === 1 && fallbackHandles.length === 1 && (site?.children.indexOf(scanHandles[0]) ?? -1) < (site?.children.indexOf(fallbackHandles[0]) ?? 0),
  );
}

console.log(failures === 0 ? "ALL-PASS" : `FAIL（${failures} 例未过）`);
process.exit(failures === 0 ? 0 : 1);
