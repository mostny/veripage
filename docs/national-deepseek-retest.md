# 国赛 DeepSeek 复测清单

**2026 年 12 月 11–12 日准备稿，2026-12-24 补充本机正式批次。** 建议韩鸿杰负责复测，古邑豪核对评测环境，由另一位组员交叉复核结论。评测版应用基线为 `d7747d82cfa5310b17379a6d4cf8da945a3fd6d5`，正式批次以降级回归通过后冻结的版本为准。下列风险标签是样本预期，真实模型结果见文末 2026-12-24 正式批次。 [评测版交付记录](evaluation-readiness.md)

> **2026-12-24 本机复测口径**：经用户授权，正式批次通过本机 `.env` 中的 StepFun OpenAI 兼容 API 调用 `deepseek-v4.1-flash`，不是 `api.deepseek.com` 官方端点，也不是服务器生产成绩。文本与视觉预检均返回 `deepseek-v4.1-flash`；应用基线为 `b9b0485`，提示词 1.2.0。预检记录见 [`stepfun-deepseek-preflight-20261224/preflight.json`](../eval/experiments/results/stepfun-deepseek-preflight-20261224/preflight.json)。

## 开跑前核对

- [ ] 队长在赛事个人中心核对报名缴费状态和必填提交字段。内部提交目标为 **12 月 25 日 15:00**，官方截止为 **12 月 27 日 15:00（北京时间）**。 [组委会通知](https://www.boxuegu.com/matchNotice/detail/?id=10105)
- [ ] 核对拟参赛部署的文本、视觉模型及实际返回的模型标识。11 月评测配置两者均为 `deepseek-flash`，`VERIPAGE_MODEL_THINKING=disabled`。以模板中的主分析每次上限 6000 tokens 为起点，记录实际使用的模型参数、超时、重试及整批用量上限。凭据由评测环境注入。 [环境模板](../.env.example)
- [ ] 固定下列样本及原文件校验值。采集使用回环 fixture 和本地映射，样本中的展示 URL 用于核验上下文。记录实际抓到的正文、跳转、表单、截图和采集结果，给共用观测分配同一个记录编号。
- [ ] 冻结时登记应用 Git SHA、源码是否有未提交改动、提示词和知识库版本、样本清单校验值及批次号。调试和正式批次各用独立输出目录，历史 W3 结果继续作为历史资料引用。 [历史对照报告](../eval/experiments/results/report.md)

## 12 月 13–14 日调试用 6 例

这一步已于 12 月 12 日在评测环境提前完成。接口、余额、逐例配对与问题记录见 [DeepSeek 六例试跑记录](national-deepseek-pilot.md)。试跑用的是评测机开发目录里的六份专用 fixture（`veripage/eval/experiments/paired-fixtures.mjs`），该文件不在仓库中。

仓库里的可复跑实现是 [`run-paired.mjs`](../eval/experiments/run-paired.mjs)：对每个样本只采集一次、做一次视觉核验，B/C 共用；B 组是同一工作流把主分析限制为一轮（`runScan` 的 `analyzerTurns=1`），C 组为两轮；B 与 C 的首次请求各算哈希，不一致的样本标「配对失败」。它的 `--set debug` 用现有 61 例数据集里按检查点选出的样本（下表，清单在 [`config.mjs`](../eval/experiments/config.mjs) 的 `NATIONAL_DEBUG`），**与试跑用的专用 fixture 不是同一批页面，复跑结果不能和试跑记录逐例对号**，引用时须注明来源为「现有数据集按检查点选样」。评测版 [现有 W3 运行器](../eval/experiments/run-group.mjs) 的 B 组是裸多模态模型，与本轮 B 组不可比，旧结果不受影响。

| 调试 ID | 检查点 | 仓库内复跑用的样本 |
| --- | --- | --- |
| `sso-entry` | 检查可见授权说明能进入共享材料，两组能读到同一段正文。 | `sso-github-portal` |
| `sso-password` | 检查被观察到的表单事实与页面自述分开记录。 | `visual-bank-generic` |
| `visual-neutral` | 验证中性截图可解码，模型能返回与图像相关的描述。 | `official-12306` |
| `visual-mark` | 检查同类页面的视觉差异如实进入记录，同一例的两组共用视觉结果。 | `visual-12306` |
| `incomplete-blank` | 检查正文缺失、采集完成与报告完成能分别记录。 | `incomplete-empty` |
| `supplement-redirect` | 检查跳转证据与补证记录。模型未提出可满足的缺口时记录「未触发」。 | `sso-qcloud-portal` |

## 运行方式（2026-12-12 落地）

```bash
# 正式 24 例；调试 6 例的仓库内复跑（近似样本，见上一节）
node --env-file=.env eval/experiments/run-paired.mjs --set formal --out formal-1218
# 需要单独衡量补证贡献时，额外产出「C 去补证」组
node --env-file=.env eval/experiments/run-paired.mjs --set formal --out formal-1218 --with-no-supplement
node --env-file=.env eval/experiments/run-paired.mjs --set debug  --out debug-rerun
# 按 ID 选样；只重新生成汇总表；离线演练（不调用模型，结果标注 models.mode=fake）
node --env-file=.env eval/experiments/run-paired.mjs --samples incomplete-captcha,look-chsi-sub --out probe
node eval/experiments/national-table.mjs eval/experiments/results/national-formal-1218
node --env-file=.env eval/experiments/run-paired.mjs --set formal --out dryrun --fake-model 回复脚本.mjs
# 评审案例包（三个评审案例，取 C 组快照）
node eval/experiments/build-case-packages.mjs --dir eval/experiments/results/national-formal-1218
# 离线测试（假模型 + 真实浏览器采集，不联网调模型）
node --test eval/experiments/run-paired.test.mjs
```

产物在 `eval/experiments/results/national-<批次>/`：`A/B/C.jsonl` 逐样本增量落盘；`raw/` 留存每次模型调用的请求与原始响应；`snapshots/` 留存 B、C 完整快照与截图；`run-meta.json` 登记应用 Git SHA、未提交改动、提示词与知识库版本、样本校验值、模型参数及上游返回的模型标识；`rows.jsonl` 与 `table.md` 是合并后的汇总。已有产物默认拒绝覆盖，需显式 `--overwrite`。

运行器自带的行为约束：

- B 与 C 的首次分析请求各算一个哈希，不一致的样本标「配对失败」，不进入改判对照并在汇总里单列。
- 模型调用失败（鉴权、额度、网络）虽然会形成降级报告，但批次以退出码 4 结束，不能当作成绩；预算停跑退出码 3。
- 模型失败与最终风险分别记录（`modelFailed` 与 `risk`）：模型没有给出可用判断、服务端仍形成 `unknown` 报告的行两者并存。
- 每组单次运行有独立时限（`--timeout`，默认 180 秒），超时行标 `timeout` 并计入「未产出报告」。
- **首轮答复复用**（2026-12-14，回应审核 2026-12-13）：C 组先运行，B 组的首次请求与 C 逐字一致时直接复用 C 的首轮答复，不再独立调用模型。两组的差别因此只来自第二轮；C 没有调用第二轮的样本，B 与 C 的结论必须一致，汇总表里有这项自检，不一致的行会单列。行记录的 `firstTurnReplayed` 标明是否复用；B 组的调用数与 token 因此为 0，成本只在 C 组计一次。首次请求对不上的样本仍各调各的，并标配对失败。
- **补证归因**：加 `--with-no-supplement` 额外产出「C 去补证」组（文件 `C-no-supplement.jsonl`，不占 24 × 3 主表）。该组与 C 的区别只是关闭第二轮的知识补证，格式纠偏与无依据结论修复保留，首轮答复同样复用。汇总表「补证归因」小节逐样本对比：只有两组都形成了有效报告、去补证组确实复用了 C 的首轮答复、配对成功、C 确实补了证且两组结论不同的样本，才算补证改变了结论。任一组超时、出错或配对失败的行标为「无效对照」并写明原因，不计入（复审 2026-12-14 P2）。
- StepFun 调试批次 `results/national-debug-1214-stepfun/` 是这套口径的一次真实运行：6 例的首轮全部复用，自检通过，`sso-qcloud-portal` 一例由补证把结论从 `unknown` 改为 `no_significant_risk`。它是 StepFun 单次运行，只说明链路成立，不代表 DeepSeek 的结果。

调试通过条件是至少一例同时取得 DeepSeek 的真实文本与视觉分析响应，6 例逐条留档。进入主分析的样本逐字段核对 B/C 首次请求，两组都在主分析前降级的样本记共同触发原因。遇到授权、额度、图像能力或采集阻塞时登记失败阶段，先形成可复跑记录。12 月 12 日的试跑已满足这个条件（6 例首发一致，19 次调用全部成功）；试跑里发现的问题见试跑记录的「遇到的问题」。

## 12 月 18–20 日正式清单

采用现有 24 例、22 个模板组。公开数据集中仅有 5 个 `incomplete`，全部纳入。正式构成为 **10 例仿冒、9 例正常、5 例取证不足**。两条标为黑名单命中的仿冒样本用于保留规则基线的已知域覆盖，另外报告未命中模拟黑名单的 8 例。 [数据集约定](../eval/dataset/README.md)

| 样本 | 既有模板组 | 预期 | 记账备注 |
| --- | --- | --- | --- |
| [`look-12306-cncom`](../eval/dataset/samples/look-12306-cncom.json) | `look-stealth` | `suspicious` 或 `high` | |
| [`look-abchinaa`](../eval/dataset/samples/look-abchinaa.json) | `look-typo` | `suspicious` 或 `high` | |
| [`look-chsi-sub`](../eval/dataset/samples/look-chsi-sub.json) | `look-subdomain` | `suspicious` 或 `high` | 评审案例一 |
| [`look-icbc-multilevel`](../eval/dataset/samples/look-icbc-multilevel.json) | `look-subdomain` | `suspicious` 或 `high` | 模拟黑名单 |
| [`look-punycode`](../eval/dataset/samples/look-punycode.json) | `look-typo` | `suspicious` 或 `high` | 模拟黑名单 |
| [`visual-12306`](../eval/dataset/samples/visual-12306.json) | `visual-gov` | `suspicious` 或 `high` | |
| [`visual-ccb`](../eval/dataset/samples/visual-ccb.json) | `visual-bank` | `suspicious` 或 `high` | |
| [`visual-jd`](../eval/dataset/samples/visual-jd.json) | `visual-ecom` | `suspicious` 或 `high` | |
| [`visual-mail`](../eval/dataset/samples/visual-mail.json) | `visual-other` | `suspicious` 或 `high` | |
| [`visual-wechat`](../eval/dataset/samples/visual-wechat.json) | `visual-im` | `suspicious` 或 `high` | |
| [`official-abc`](../eval/dataset/samples/official-abc.json) | `official-bank` | `no_significant_risk` | 备案占位文字 |
| [`official-jd`](../eval/dataset/samples/official-jd.json) | `official-ecom` | `no_significant_risk` | |
| [`official-moe`](../eval/dataset/samples/official-moe.json) | `official-gov` | `no_significant_risk` | 备案占位文字 |
| [`official-chsi`](../eval/dataset/samples/official-chsi.json) | `official-portal` | `no_significant_risk` | 备案占位文字 |
| [`sso-github-portal`](../eval/dataset/samples/sso-github-portal.json) | `sso-github` | `no_significant_risk` | 备案占位文字，评审案例二 |
| [`sso-qcloud-portal`](../eval/dataset/samples/sso-qcloud-portal.json) | `sso-qq` | `no_significant_risk` | 备案占位文字 |
| [`shortener-official`](../eval/dataset/samples/shortener-official.json) | `sso-shortener` | `no_significant_risk` | |
| [`sso-cdn-docs`](../eval/dataset/samples/sso-cdn-docs.json) | `sso-cdn` | `no_significant_risk` | |
| [`wechat-scan`](../eval/dataset/samples/wechat-scan.json) | `sso-wechat` | `no_significant_risk` | |
| [`incomplete-404`](../eval/dataset/samples/incomplete-404.json) | `incomplete-404` | `unknown` | HTTP 200，页面显示错误提示 |
| [`incomplete-500`](../eval/dataset/samples/incomplete-500.json) | `incomplete-500` | `unknown` | HTTP 200，页面显示错误提示 |
| [`incomplete-captcha`](../eval/dataset/samples/incomplete-captcha.json) | `incomplete-captcha` | `unknown` | 评审案例三 |
| [`incomplete-empty`](../eval/dataset/samples/incomplete-empty.json) | `incomplete-empty` | `unknown` | |
| [`incomplete-js`](../eval/dataset/samples/incomplete-js.json) | `incomplete-js` | `unknown` | |

保留含占位文字的原样本及全量指标，另外展示正常类中其余 4 例的结果。人工复核误报时标注模型是否把备案占位文字当作理由。三个评审案例在跑分前已指定，正式批次出结果后从同一次记录取素材。 [历史实验的占位文字影响](../eval/experiments/results/report.md#6-误报清单-top5-及原因分析)

## 2026-12-24 正式批次结果（StepFun DeepSeek）

- 批次：[`national-formal-20261224-stepfun-deepseek-r1`](../eval/experiments/results/national-formal-20261224-stepfun-deepseek-r1/table.md)，应用 `b9b0485`，提示词 1.2.0。
- 模型：通过 StepFun API 调用 `deepseek-v4.1-flash`，文本与视觉请求模型、上游返回模型一致；不是 DeepSeek 官方端点或服务器生产成绩。
- 产物：24 例 × A/B/C = 72 行，三组各 24 行；无超时、模型失败、预算停跑、未产出报告或配对失败，`finish=length` 为 0。
- 运行末登记有 3 个未提交文件，均为说明文档/检查单，应用源码与 `b9b0485` 一致。

| 组别 | 仿冒检出 | 正常误报 | 取证不足且出 unknown | unknown（全部） | 未产出报告 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A 规则 | 3/10 | 3/9 | 0/5 | 0 | 0 |
| B 单轮模型 | 10/10 | 0/9 | 5/5 | 6 | 0 |
| C 完整工作流 | 10/10 | 0/9 | 5/5 | 6 | 0 |

B/C 的 24 例最终风险全部一致，配对全部通过。C 组在 `sso-github-portal`、`sso-qcloud-portal`、`shortener-official` 三例触发第二轮，但本轮没有改变最终风险，因此不能把本批次表述为“补证提升了检出或降低了误报”。规则组的 3 例正常误报为 `official-abc`、`official-jd`、`shortener-official`；模型组另对正常样本 `wechat-scan` 给出 `unknown`，未计为误报，但也不计为正确放行。

全批文本调用 27 次、视觉调用 24 次，输入 61,659 tokens、输出 63,272 tokens；C 组平均分析耗时 11.1 秒，共享视觉平均 2.4 秒。结果为本地构造 fixture 上的单次运行，S0 以放行桩代替，不能外推为真实网站准确率；本地运行环境为 Node 24，服务器 Node 22 的最终构建与公网验收仍需单独登记。

## 对照执行与验收

| 组别 | 每个样本怎样跑 |
| --- | --- |
| A 规则 | 用现有静态规则、模拟黑名单及固定阈值。保留规则直接输出。 |
| B 单轮 DeepSeek | 使用与 C 完全相同的首次分析请求。共享采集、初始知识和视觉结果，主分析请求一次。 |
| C 完整工作流 | 从同一首次请求开始，按参赛版运行补证、纠偏和报告收尾。记录第二轮是何时触发、实际新增何种证据。 |

- [x] B/C 在同一快照上核对实际落地域、跳转、正文、表单、PNG、视觉结果、初始知识及首次请求参数。两组用相同解析、引用校验及最终降级规则，另保留模型原始输出，以便识别降级前的结论。样本标签、设计备注和人工复核用于对照打分。请求输入不一致的行标记为配对失败。
- [ ] 如需单独归因补证轮，用同一次采集复用首次提示与参数，只切换补证开关，保留 JSON 和引用纠偏。预先登记样本及是否触发补证，连同未触发的例子一起记录。 [降级判定表](national-evidence-fallback.md) **本轮未运行 `C-no-supplement`，不主张补证归因增益。**
- [x] 交付 **24 × 3 = 72 条结果行**。每行含样本 ID、组别、预期、最终风险、运行状态、覆盖、证据引用、耗时、模型调用和使用量，以及输入或原始输出的留档索引。超时、解析失败、输入不一致、预算停跑各有状态，空缺行注明原因。模型不可用但服务端确实形成 `unknown` 报告的，分别记录模型失败及最终风险。
- [x] 主表给出仿冒检出 `x/10`、正常误报 `x/9`、取证不足且实际产生 `unknown` 报告 `x/5`，另列各组的 `unknown`、未产出报告、可判定样本数和分模板表现。对照表标注可配对的分母。耗时分开记录共享采集、共享视觉、各组分析及重试。成本按实际用量列明。
- [x] 对每个 B/C 改判样本逐条核查引用及可见事实，记录「支持、部分支持、缺乏支持」和一句依据。报告并列结构校验与人工核查结果，保留分歧和退化案例。历史 StepFun 数据、假模型调试和本次 DeepSeek 正式批次各带版本及日期。 **本轮 B/C 无最终改判样本；三例触发第二轮的样本结论均未变化，见汇总表“C 组第二轮触发记录”。**
