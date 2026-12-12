# W3 三组对照实验（AI 必要性证据）

> 回答评委必问：「相比黑名单和直接让多模态模型看页面，你们多做了什么？」
> 同一测试集跑三套：**A 黑名单+规则 / B 裸多模态模型 / C 完整 orchestrator**，另在 C 上做两组消融（去视觉 / 去知识库）。

## 快速开始

```bash
cd "D:/work/project/传智杯/veripage"

# 小样本试通（每类 1 个，共 6 个样本；模型组走真实 API，花小额真钱）
# ⚠️ 试跑必须加 --tag <名字>：产物落 results/<名字>/，不覆盖 results/ 下已提交的全量产物
node eval/experiments/run-all.mjs --limit 6 --tag trial-xxx --max-tokens 6000

# 新全量批次（三组 + 两组消融；使用新目录，保留旧正式结果）
node eval/experiments/run-all.mjs --tag run-new --max-tokens 6000

# 单组重跑（--dir 子目录同样用于隔离，避免覆盖正式产物）
node --env-file=.env eval/experiments/run-group.mjs --group C --max-tokens 6000 --dir trial-single
```

## 文件

| 文件 | 职责 |
|---|---|
| `config.mjs` | 判定阈值、预算、消融口径、A 组规则、B 组提示词（**跑前写死**） |
| `dataset.mjs` | 数据集加载（类别轮转排序）与 URL→fixture 路由 |
| `fixture-server.mjs` | 本地 127.0.0.1 HTTP fixture（`/page/:id` + `/hop/:id/:n` 真实 30x） |
| `local-fetcher.mjs` | Playwright 直连本地 fixture，产出对齐 `PageEvidence` 的取证结果；`withScreenshot=false` 为去视觉变体 |
| `metrics.mjs` | 检出/误报/无法判定/可判定子集/证据支持率等指标（程序校验） |
| `run-group.mjs` | 单组运行器（增量 JSONL + 预算计数 + 实时打印；`--dir 子目录` 隔离产物） |
| `run-all.mjs` | 一键跑五组 + 生成报告（`--tag 名字` 把整轮产物隔离到 `results/<名字>/`） |
| `report.mjs` | 汇总 `results/*.jsonl` → `results/report.md`（`--dir` 指定其他结果目录） |
| `provenance.mjs` | 捕获受测 Git 状态，生成批次/单组运行标识（不读取密钥或保存 diff） |
| `paired-baseline.mjs` | 复用同一采集/视觉，比较同初始事实下启用/禁用补证，留存每次输入/原始输出 |
| `paired-fixtures.mjs` | 独立的 SSO/注入/视觉/空白/验证码配对与补证阳性例，不改变旧 61 样本 |
| `paired-offline.mjs` | 真回环采集 + 显式假模型的独立验证入口（不是旧五组效果报告） |

## 产出（`results/`）

- `<组>.jsonl`：逐样本结果（增量落盘，崩了可断点续看）
- `<组>.summary.json`：该组指标/调用/版本汇总
- `report.md`：三组对比表、消融表、注入组专项、误报 Top5 及原因、成本汇总、黑名单未命中专段、失败样本逐个分析、结论
- `trial-2000budget/`：6 样本试跑原始记录（max_tokens=2000 下的截断证据）

## 新批次的运行来源

新运行要求在有 HEAD 的 Git checkout 中执行。每条 JSONL（含 error/budget-stopped）与 summary 都保存同一份 `provenance`：

```text
version: 1
batchId: 整批标识
runId: 本次单组进程的唯一标识
source: { gitSha, dirty, changedFiles }
nodeVersion: Node 运行时版本
```

- `run-all` 默认生成一个 batchId 并传给所有组；也可显式传 `--batch-id <ID>`。单独运行 `run-group` 默认新建批次；只有确实属于同批实验时才显式共享该参数（1–128 位字母数字/下划线/连字符，首位字母数字）。
- 受测范围是 `lib/`、`knowledge/`、`eval/dataset/`、`eval/experiments/*.mjs`、`package.json`、`pnpm-lock.yaml`、`tsconfig.json`。暂存、未暂存、删除和未跟踪的非忽略输入都计入；生成结果、项目说明和 `.env` 不会令其变脏。知识文档属于输入，仍计入。
- `dirty=true` 时仅凭 HEAD 不能重建受测代码；清单只记录路径，不保存内容，也不能识别同一路径在运行期间被再次编辑。正式效果复测应保留受测代码，并保持运行期间输入不变。该元数据不认证结果，也不证明 B/C 已获得同等事实输入。
- 报告先验证每行与其 summary 完全同源，再检查各组 batch、已记录源码状态与 Node 版本一致，组间 runId 独立。缺字段、混批或新旧来源混用均拒绝生成报告。
- 全部没有来源字段的历史五组仍可只读复算，报告明示“历史来源未记录”；不会用当前 Git 版本替旧数据补认来源。旧数据和报告文件保留。

离线验证（无需 `.env` 或真实模型）：

```bash
node eval/experiments/provenance.test.mjs
node eval/experiments/guards.test.mjs
```

第一条在临时 Git 仓库检查状态，原生运行两例 A 和两例预算前置停止的 C；批次启动使用桩，不调用模型或启动取证浏览器。第二条在内存检查报告，保留历史产物。

## 同事实补证对照（D4 离线链路）

新增对照与旧 B/C 五组分开。`runSameFactsPair` 先通过调用者显式提供的 guard，再采集一次、视觉一次；两条件共享这份结果、初始知识库、系统/用户提示与模型参数，只区别是否允许知识补证。
`no-supplement` 仍有初始知识、JSON 纠偏和无依据结论修复，不是旧 B 裸多模态模型。两条件各至多两次主分析；它回答的是**有界补证这一环是否有帮助**，不能直接推广为通用 Agent 的必要性。

```bash
# 纯离线契约：假采集/假模型，不起浏览器
node --experimental-strip-types eval/experiments/paired-baseline.test.mjs

# 真浏览器只访问可信 loopback fixture；模型仍是显式假实现，不读 .env
# 使用已有可读的 CJK OTF 字体，避免中文截图变成方框；输出目录必须不存在
VERIPAGE_PAIRED_CJK_FONT=/path/to/NotoSansCJKsc-Regular.otf \
VERIPAGE_PAIRED_OUTPUT_DIR=/path/to/fresh-output \
node --experimental-strip-types eval/experiments/paired-offline.mjs
```

未指定输出路径时，在系统临时目录独占创建新目录；Linux 可设置 `TMPDIR=/tmp/opencode`。字体仅注入本次实验页面并等待加载，不安装字体，不改变生产采集器；`local-fetcher` 未传 `fontPath` 的旧路径保持不变。

输出每例 JSON + PNG + index：完整观察、每次不可变的模型请求/参数/原始响应/错误、两份快照、逻辑调用数、版本来源，以及引用原始摘录的 `semanticReview` 待填表。`sameInitialInput` 逐字段比较首次消息和参数，不用两次独立截图/视觉调用假装等信息。
输入相同与执行完成单独判断；采集、DOM/PNG、视觉或主分析失败保留为 incomplete，写完索引后退出 1，不输出 ALL-PASS；无产物会话引起的预期 partial 不自动判失败。
其中 403 是 fixture 声明的 HTTP 状态，当前 fetcher 不独立返回 HTTP 状态码，不能拿该字段冒充浏览器观测。

本入口固定 `mode=offline-fixture`，模型标识明确是假实现；当前没有真实模型 CLI 开关。17 项契约断言、9 例真采集及受控单例失败验证见 [D4 同事实基线交付](../../docs/readiness/2026-11-11/rounds/09-same-facts-baseline/REPORT.md)。这批输出不评价真实模型、注入抵抗力或语义支持率。

## 纪律

1. **判定阈值跑前写死**（config.mjs）：suspicious 及以上计为检出；unknown 单独统计；A 组规则/黑名单口径见报告第 0 节。
2. **成本纪律**：单组默认 300 次文本 + 100 次视觉调用；实时打印计数；超限即停该组并如实记录（`status=budget-stopped`），不偷偷降样本质量。
3. **实验壳偏离如实披露**（报告 0.4/0.5）：S0 放行桩（fixture 在回环地址）、本地 Playwright fetcher、子资源一律中止不触外网。历史编排器 2000 预算的截断记录保留；当前 B 默认 2000、C 默认 6000（环境可覆盖），统一预算须显式传 `--max-tokens 6000`。
4. `.env` 与任何 key 不进库；结果文件可入库（比赛材料）。
