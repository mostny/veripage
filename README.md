# 网鉴 VeriPage

> 核验网页「声称的身份」与「实际行为」是否一致的 AI 反钓鱼检测台
> 第九届传智杯 AI WEB 网页开发挑战赛 · 参赛作品 · [mostny/veripage](https://github.com/mostny/veripage)

📖 **快速了解项目**：[项目介绍书（简明通俗版）](docs/项目介绍书.md)

**演示链接**：（部署后补充 —— 仓库已备好 Vercel 与 Docker 两套部署配置，见下文「部署」）

## 一句话定位

用户发来一个链接，我们替用户「点」进去：把**它声称自己是谁**（标题 / Logo / 话术）与**它实际在做什么**（真实域名 / 跳转链 / 表单提交目标 / 第三方脚本）逐条对照，输出一份**每条结论都绑定证据**的三维核验报告。

## 解决什么问题

| 既有方案 | 解决不好的问题 | VeriPage 的答案 |
|---|---|---|
| 黑名单（PhishTank 等） | 只认识已报案 / 已收录的站，0day 仿冒站天然漏网 | 证据核验不依赖历史报案；黑名单只是闸门①里的一条规则 |
| 直接问聊天 AI | 模型打不开链接、看不到页面，只能凭 URL 字面猜 | Playwright 沙箱代访 + 视觉 / 语义 / 技术三路取证 |
| 传统网页取证工具 | 输出原始数据，不判断「在仿冒谁」，普通人看不懂 | 四问框架 + 证据三级标注 + 可解释报告 |

## 检测线现状（以当前工作区实际代码为准，不夸大）

| 检测线 | 现状 | 合入记录 |
|---|---|---|
| 链接检测线（S0 边界 + 三闸门 + 证据约束报告） | ✅ 已接通受控检测链路；公网执行隔离尚未闭合，见「安全边界」 | main 主线（含 M1 修复，PR #3） |
| 知识检索线（品牌白名单 / 钓鱼案例 / SSO 合法解释） | ✅ main 已合并：知识证据进编排器 + 有界补证轮 + `versions.knowledge` | PR #7 / #11 |
| 文本体检线（AIGC 识别 + 隐私脱敏） | ✅ main 已合并：`/text` 页 + `/api/text` + 本地正则脱敏；判定带 120s 应用层总时限与取消传播（`app/api/text/route.ts` 的 `composeAigcSignal`） | PR #8 |
| W3 对照实验（三组 + 两组消融 + 61 样本 fixture） | ✅ main 已合并：数据集 / 实验壳 / 报告 | PR #12 |
| 复核治理线（会话隔离截图产物 + 结论 ↔ 证据联动工作台） | ✅ main 已合并：ArtifactStore + 会话隔离端点 + 双向联动工作台 | PR #5 / #6 |
| 部署配置与本文档 | ✅ 随本 PR 合并（Vercel + Docker 双方案已备，未绑定账号） | `yan/deploy-readme` · PR #10 |
| 实验产物隔离（`--tag` / `--dir`）与主分析 `max_tokens` 可配置 | ✅ main 已合并 | PR #13 / #14 |

当前已接入 IndexedDB 自动保存、案例回看、个人复核和单案例 JSON 包，支持待复核/更正记录、原判筛选、重试、删除及导出—删除—导入恢复。历史只读本地 Blob，不重扫。截图缺失与敏感副本省略据实标记。

入口隐私：目标链接通过客户端短时内存传到 `/scan`，由 `POST /api/scan` 提交，不放入应用导航 query；页眉和悬浮提示隐藏已知凭据样参数。离开或刷新后不会自动重启扫描，旧 `/scan?url=…` 不再自动启动检测。已提交到本机的报告独立保留；原始 URL 的短期 text/plain 取证副本默认不复制到本机。该最小化不代表截图或任意文本中的敏感信息已全部清除，清理站点数据也可能导致本机记录丢失。

### 链接检测线：一次检测发生了什么

1. **S0 访问边界**（`lib/guard/access.ts`）：协议白名单；域名先解析再校验 IP，拒绝私网 / 链路本地 / 云元数据地址。该检查未固定 Chromium 实际连接 IP，连接级 DNS 重绑定防护尚未闭合。被拒则不启动浏览器，步骤如实标记 `skipped`。
2. **闸门① URL 静态分析**（`lib/tools/url-static.ts`）：纯规则、不联网——域名编辑距离、子域伪装拆穿（`taobao.com.xxx.cn` 的真实可注册主域是 `xxx.cn`）、punycode 同形字符、短链展开预判、黑名单比对、URL 参数 payload 痕迹。
3. **闸门② 沙箱代访**（`lib/tools/fetch-page.ts`）：Playwright 无头浏览器以一次性 context 打开目标页，采集**技术事实**级证据——完整跳转链、整页截图、可见正文、表单 action / method / 是否含密码框、第三方域脚本清单；总预算 20s，任何失败都降级为「取证不完整」而不是抛异常。
4. **闸门③ AI 取证**（`lib/agent/orchestrator.ts`）：视觉模型看截图（在仿冒谁）+ 语义模型读可见正文与结构化证据（话术 / 索要行为）+ 知识库比对（合法解释 / 相似案例引用）；JSON 解析失败自动纠偏重试，两次失败输出 `unknown` 兜底。当前是宿主控制阶段、按缺口触发至多一轮知识补证的受限工作流，不是模型自由 Function Calling；RAG 为本地轻量关键词检索，非向量语义检索。视觉已接线，现有效果证据有限，不能宣称其稳定提升检出率。
5. **validate 证据约束**（`lib/evidence/validate.ts`）：每条结论引用的 evidence id 必须真实存在于证据池——「JSON 可解析」不等于「通过」。
6. **三维报告**：风险判断 × 证据充分程度 × 检测覆盖，由 SSE 传输阶段事件与结果。加载中实时展示已接收的阶段结果、说明与原因；未收到的阶段保留为“待记录”，不推测执行中或伪造百分比。阶段失败与流终态分开，带校验问题的报告明确标警告。整次检测和文本线的应用层总预算均为 120s，分别见 `lib/scans/handler.ts` 与 `app/api/text/route.ts`。

## 快速开始（本地完整版）

环境要求：Node ≥ 20.9（Next 16 的要求；部署侧固定 22.x，见 `package.json` 的 `engines`）、pnpm 11。

```bash
git clone https://github.com/mostny/veripage.git
cd veripage
pnpm install
pnpm exec playwright install chromium
# 国内网络可换镜像：PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright/
cp .env.example .env   # 受控本机配置；也可用限定项目的运行时凭据注入，真实值不提交
pnpm dev               # http://localhost:3000
```

### 模型端点与环境变量

仓库示例与 2026-10-30 历史实测使用 **StepFun**（`https://api.stepfun.com/step_plan/v1`，`step-5-preview`）。2026-11-11 本次云会话未发现项目端点、模型或 Key，鉴权与余额未验证；用户本机/部署环境未检查。`VERIPAGE_AGNES_*` 仅为历史变量名，兼容协议不等于任意模型能力/权益相同。配置与价格条件见 [D4 核对记录](docs/readiness/2026-11-11/rounds/13-model-conditions/REPORT.md)。

| 变量 | 说明 |
|---|---|
| `VERIPAGE_AGNES_BASE_URL` | 端点 base，后拼 `/chat/completions`。示例 Step Plan 与按量 `/v1` 分通道扣费，不自动互切 |
| `VERIPAGE_AGNES_API_KEY` | 通过受控 `.env` 或限定项目运行时注入；真实值不进仓库/日志/对话。个人 Key 权益需核，组织项目 Key 不能用于 Step Plan |
| `VERIPAGE_TEXT_MODEL` | 文本 / 主分析模型（示例 `step-5-preview`） |
| `VERIPAGE_VISION_MODEL` | 视觉模型，需支持 `image_url` 输入（示例 `step-5-preview`） |
| `VERIPAGE_PRO_MODEL` | 预留的复杂判断模型 |
| `VERIPAGE_ANALYZER_MAX_TOKENS` | 主分析器输出预算，默认 6000（推理模型先产 reasoning，预算太小会截断 JSON）；只接受**有限正整数**，非法值（如 `0.5`/`abc`）回落 6000 并打警告 |
| `VERIPAGE_BROWSER_NO_SANDBOX` | 取证浏览器沙箱**逃生阀**，默认不设＝保留 Chromium OS 级沙箱。仅个别内核未开 user namespace、沙箱无法初始化的环境才设 `1`；开启即放弃该层隔离，见下文「安全边界」 |

端点切换记录与历史实测见 [docs/model-notes.md](docs/model-notes.md)。`node eval/model-config-status.mjs` 仅检查非秘密配置元数据，不调用模型；配置存在也不等于已鉴权。

### 测试套件

```bash
# 不花模型额度的冒烟（Node 24 原生运行 TS；access-guard / fetch-page 需联网，fetch-page 还需本地 chromium）
for f in access-guard url-static evidence knowledge fetch-page m1-regressions scan-sse prompts; do
  node eval/$f.smoke.ts
done
# 真实端点冒烟（会消耗 Key 额度，需先有 .env）
node --env-file=.env eval/orchestrator.smoke.ts
node --env-file=.env eval/models.smoke.ts
```

类型检查 / lint / 生产构建：

```bash
pnpm exec next typegen && pnpm exec tsc --noEmit && pnpm exec eslint .
rm -rf .next && pnpm build
```

2026-11-11 D1.1–D1.3 工作区修复已通过实验 guards **46 项断言组**、M4 **107 PASS** 与可信本地 Chromium **4/4 cases**；范围与证据见 [D1 可靠性修复报告](docs/readiness/2026-11-11/rounds/01-d1-reliability/REPORT.md)。这些检查未重跑真实模型实验，也未验收不可信公网执行隔离。

第 3 轮本机保存基础通过 **34 项生产浏览器/真实 IndexedDB 断言**，覆盖保存、部分证据、事务回滚、重试和清除，见 [D2 保存基础记录](docs/readiness/2026-11-11/rounds/03-local-save/REPORT.md)；当轮尚未接入回看界面。

后续 D2 回看界面已通过 **54 项工作台/案例断言 + 35 项文本页断言**；含不同案例图像来源、过期后本地回看、无历史重扫、Object URL 释放与删除，见 [本机案例回看记录](docs/readiness/2026-11-11/rounds/04-local-cases/REPORT.md)。

个人复核已通过 **14 项原生 IndexedDB 不变量检查 + 64 项生产工作台/复核断言**，含并发标记、幂等、旧周期拒绝、时钟倒拨、原判不变和刷新记录，见 [个人复核交付记录](docs/readiness/2026-11-11/rounds/05-local-review/REPORT.md)。

案例包通过 **26 项边界/原生 IDB 检查 + 72 项工作台断言**，包含实际下载、文件选择恢复和 400 节点稠密推理图渲染，见 [格式与隐私边界](docs/case-package-v1.md)、[交付证据](docs/readiness/2026-11-11/rounds/07-case-package/REPORT.md)。

D4 已补新实验的 **Git SHA / 受测源码脏标记 / 批次与运行标识**，报告拒绝混批；9 项来源断言组与 59 项实验守卫组通过。历史结果来源仍标为未知，当前 AI 效果尚待配对复测，见 [来源记录交付](docs/readiness/2026-11-11/rounds/08-experiment-provenance/REPORT.md)。

同事实补证对照的离线链路也已接通：**17 项契约断言、9 个真实回环采集样本**通过，保留可读中文 PNG、模型输入/原始输出及待填语义复核表；采集失败会保留并明确报失败。模型均为桩，真实效果仍待预算确认后的复测，见 [基线与样本记录](docs/readiness/2026-11-11/rounds/09-same-facts-baseline/REPORT.md)。

D5 实时阶段展示通过 **92 项生产浏览器断言、15 项 SSE 生命周期检查**；含报告发出前的分段 HTTP 流、重试/取消、阶段失败后仍收到警告报告和非法报告不保存，见 [交付与截图](docs/readiness/2026-11-11/rounds/10-live-progress/REPORT.md)。

在线与本机静态 PNG 已支持共享放大阅读、适应窗口/原始尺寸、键盘滚动及 Esc/焦点返回；最新 **119 项生产浏览器断言**通过，包含原有 92 项与缺图/过期反馈，见 [截图阅读交付](docs/readiness/2026-11-11/rounds/11-screenshot-reader/REPORT.md)。

R15 输出追踪已修：扫描/产物 GET 的 NFT 引用分别由 **843→214 / 744→115**，去掉非运行所需的 Git、文档、评测等路径；必要知识资产和第三方依赖保留。**16 项编译产物/真实 HTTP、35 项源码存储检查通过**，见 [追踪清单与运行验证](docs/readiness/2026-11-11/rounds/12-artifact-tracing/REPORT.md)。Docker 复制策略未改，未据此声称镜像体积缩小。

## 部署（两套配置已备好，不绑定任何账号）

### 方案 A：Docker 自托管（完整版，演示首选）

```bash
cp .env.example .env          # 填 Key
docker compose up -d --build  # http://localhost:3000
```

`Dockerfile` 已装齐 Playwright chromium 的系统依赖与 Noto CJK 中文字体（服务端取证截图需要中文字形，审计 F17），浏览器二进制固定在 `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`，容器启动不联网下载；容器以专用非 root 用户 `veripage`（uid/gid=10001）运行并叠加 `no-new-privileges:true`（审计 F03）；三闸门全链路可用，行为与本地开发一致。代价：需要一台常驻机器（小型 VPS 即可）。

### 方案 B：Vercel（最快上线）

导入仓库即可构建，**但仅导入仓库不会获得真实模型能力**——部署后必须在项目 Settings → Environment Variables 配置 `VERIPAGE_AGNES_BASE_URL` / `VERIPAGE_AGNES_API_KEY`（按需再加 `VERIPAGE_TEXT_MODEL` / `VERIPAGE_VISION_MODEL` / `VERIPAGE_ANALYZER_MAX_TOKENS`，完整清单见 `.env.example`），否则闸门③的模型调用会明确失败（coverage 如实显示失败步骤，不返回假装完整的报告）。`vercel.json` 已配置：

- `regions: ["hkg1"]` —— 距国内评委最近的区域，且可正常访问模型端点（若套餐不支持自定义函数区域，Vercel 会忽略该字段用默认区域，不影响功能、只影响延迟）；
- `functions["app/api/scan/route.ts"].maxDuration = 120` —— 与 SSE 总预算一致（`lib/scans/handler.ts:25` 的 `TOTAL_TIMEOUT_MS`）；
- Node 版本经 `package.json` 的 `engines.node` 固定为 22.x（Vercel 的 `vercel.json` schema 已不支持 `nodeVersion` 字段，2026-10-30 核对 openapi.vercel.sh/vercel.json）。

**取舍（如实说明）**：Vercel 函数是 serverless 环境，闸门②的 Playwright **没有开箱支持**——要么引入 `@sparticuz/chromium` 一类 Lambda 浏览器方案（需要改 `lib/tools/fetch-page.ts` 的引入方式，本仓库未做此适配），要么接受闸门②降级：扫描以「取证不完整」如实收尾（coverage 维度可见），不会给出假装完整的报告。另外各套餐对函数时长有上限，若低于 120s，平台会在上限处切断连接，前端显示「检测未完成」而不是假结果。**要完整链路演示，请用方案 A。**

### 安全边界（如实分层，审计 2026-10-30 F03）

对「真实不可信公网目标」的执行隔离，当前状态如实分层如下：

**已建立：**

- 容器以专用非 root 用户（`veripage`，uid/gid=10001）运行，`docker-compose.yml` 叠加 `security_opt: no-new-privileges:true`（进程内不得经 setuid/setcap 提权）；
- Chromium 取证浏览器**默认保留 OS 级沙箱**（`lib/tools/fetch-page.ts` 显式 `chromiumSandbox: true`，不再无条件 `--no-sandbox`；仅 `VERIPAGE_BROWSER_NO_SANDBOX=1` 显式逃生阀可关，供个别内核未开 user namespace 的环境使用，开启即放弃该层隔离）；
- S0 目标准入校验：私网 / 链路本地 / 云元数据地址拒绝，浏览器内所有子资源同样过 S0（DNS 重绑定缓解，解析结果缓存 60s）。

**未建立（对公网开放的前置条件，本轮未做、不做虚报）：**

- 采集进程与模型凭据的完全分离——取证浏览器目前仍由持有模型配置的服务进程直接启动；
- 连接级 DNS / 网络出口隔离——Node 侧 DNS 检查放行后由 Chromium 自行发起连接，60s 解析缓存不等于固定实际连接 IP（生产建议独立网络出口/出口代理，并用实际连接记录验收）；
- 弹窗 / 下载 / Service Worker 的全量拦截。

结论：当前部署适合受控 fixture 演示与内部试用；在上述「未建立」项补齐并经验收之前，**不对外提供「隔离取证」性质的公开检测服务**，也不以该词作安全保证。

## 架构（Mermaid）

```mermaid
flowchart TD
    U["用户提交链接"] --> R["POST /api/scan · SSE 流式 · 总预算 120s"]
    R --> S0{"S0 访问边界<br/>协议白名单 · DNS 解析/IP 准入校验<br/>未固定实际连接 IP"}
    S0 -- "拒绝" --> B["返回 blocked<br/>不启动浏览器 · 步骤标记 skipped"]
    S0 -- "放行" --> G1["闸门① URL 静态分析（纯规则，不联网）<br/>编辑距离 · 子域伪装 · punycode · 短链 · 黑名单"]
    G1 --> G2["闸门② 沙箱代访（Playwright 无头）<br/>跳转链 · 截图 · 正文 · 表单 action · 第三方脚本"]
    G2 --> G3["闸门③ AI 取证（宿主控制工作流）<br/>视觉看截图 · 语义读可见正文与结构化证据 · 关键词检索"]
    G3 --> V{"validate 证据约束<br/>结论引用的 evidence id 必须真实存在"}
    V --> REP["三维报告<br/>风险判断 × 证据充分程度 × 检测覆盖"]
    REP --> UI["SSE 步骤时间线 + 结论↔证据联动"]

    EV[("证据池<br/>供观察事实 / 风险推断 / 外部引用绑定")]
    G2 -. "取证写入" .-> EV
    G3 -. "引用" .-> EV
    V -. "校验" .-> EV
    REP --> SNAP[("CaseSnapshot + 本机保存元数据<br/>IndexedDB 事务保存<br/>本机案例列表/详情与 Blob 回看")]
```

**证据模型（原创实现重点）**：每条结论区分观察事实、风险推断、外部引用，带 `evidenceIds`，程序校验引用、推理链与来源等级；结构通过不保证语义支持。`StoredCase.snapshot` 保留原判与版本信息，保存重试只补留存情况；历史页复用证据联动工作台，回看不重跑模型。人的意见只追加 `ReviewEvent`，按本机提交顺序显示，不覆盖模型原判。

## 实验数据

W3 三组对照 + 两组消融（A 黑名单+规则 vs B 裸多模态模型 vs C 完整 orchestrator；消融：去视觉 / 去知识库；61 个本地 fixture 样本，不访问外部真实站点）：

- [W3 三组对照实验报告](eval/experiments/results/report.md) —— **2026-10-30 历史版本**（PR #12），不是当前代码复测；历史 results 文件保持不变。该次恶意检出 A 30.3% / B 63.6% / **C 87.9%**，良性误报 A 17.4% / B 39.1% / **C 0%**，**结构引用率 100%（366/366，程序校验引用存在）**；黑名单未命中样本上 A 仅 14.8% vs C 85.2%。结构引用率不等于语义支持率；该次 C 的完整快照校验为 59/61。视觉消融未显示稳定检出增益，不能由此证明多模态贡献已充分验证。
- 实验运行命令（走真实模型端点、消耗 Key 额度；历史运行耗时见报告第 7 节，当前重跑不等于复刻旧版本结果）：
  - 全量（写 `results/` 正式目录，目标产物已存在时需显式 `--overwrite`）：`node eval/experiments/run-all.mjs --max-tokens 6000`
  - 试跑（必须加 `--tag`，产物落 `results/<tag>/`，不碰 `results/` 下已提交的全量产物）：`node eval/experiments/run-all.mjs --limit 6 --tag trial-xxx --max-tokens 6000`
  - 单组重跑（例）：`node --env-file=.env eval/experiments/run-group.mjs --group C --max-tokens 6000`
  - 预算口径：正式五组统一 `--max-tokens 6000`（A 组不调模型，参数对其无效）。**不带该参数时 B 组默认 2000、C 组走编排器默认 6000，复现不了原统一条件**——历史事实与当前默认的区分见报告 0.5 节（审计 F14）。

## 团队与 Git 历史

- **mostny（hhj）**：main 主检出链路全量实现——Next 16 脚手架、S0 访问边界、闸门①②③、模型适配层、证据契约与校验器、编排器 + SSE、前端两页、PSL 主域解析升级、知识库数据层；以及 P1 知识接线 / P2 文本线 / P3 实验 / 部署与文档等分支任务。
- **Fukaki-Ato（fukaki）**：M1 证据与检测生命周期修复（已合并，PR #3）、改进计划与实测基线文档（已合并，PR #1）、M2 会话隔离临时截图产物（已合并，PR #5）、M3 双向联动证据工作台（已合并，PR #6）。
- 全程细粒度 conventional commits（feat / fix / test / docs / chore / refactor），所有合入走 PR + review；两位提交者的本地 git 身份分别为 `hhj <hhj@veripage.local>` 与 `root <root@localhost.localdomain>`（GitHub 账号即上表两人）。

## 已知边界与诚实声明

- **未提交表单 ≠ 凭据已外传**：表单 action 是观察事实，「可能在索取凭据」是推断，两者分开标注。
- **未收录 ≠ 未授权**：白名单 / 案例库未命中只说明资料未覆盖，不得据此判恶意。
- **取证失败如实输出**：访问失败 / 模型失败 / 短期产物保存失败分别显示；coverage 维度标 `completed / partial / skipped / failed` + 原因。另有独立本机保存状态：失败或截图缺失时保留当前报告，可重试，不把保存成功等同于取证充分。
- **未检出 ≠ 安全**：存储型 / DOM 型 XSS 等运行时行为超出定位，不可靠检出，报告页脚常驻该声明。
- **AIGC 检测本身不确定**：文本线的 AIGC 判定是概率性提示，不构成法律或事实认定。
- **页面内容一律视为不可信数据**：抗提示注入加固 + 自建可控靶场样本验证；演示样本全部本地可控并标注「演示用」。
- **复核边界**：本机使用者可以标记、填写理由、更正或维持原判；状态检查与追加在同一事务中执行，并校验最后事件版本。个人意见不自动进入 RAG 或原始评测，也不等于平台认定。

## 目录结构

```
app/          页面与 API Routes（/api/scan 为 SSE 流式检测接口）
lib/          agent 编排 / tools（url-static · fetch-page · kb-lookup · rag-search）/ evidence 证据模型 / prompts
knowledge/    钓鱼案例库 + 官方域名与 SSO 白名单（JSON 带来源与版本）
eval/         冒烟测试 + W3 对照实验
docs/         大题框架 / 模型端点实测 / 技术文档
```

详细设计见 [docs/framework.md](docs/framework.md)。
