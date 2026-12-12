# 国赛 DeepSeek 六例试跑记录

**实际执行于 2026 年 12 月 12 日 10:53–10:57（北京时间）。** 对应 12 月 13–14 日的调试阶段。评测版工作树提交为 `375b2b72ae525f3e57131f9147935bf6432fc0ef`，本次受测应用文件与 `d7747d82cfa5310b17379a6d4cf8da945a3fd6d5` 的评测版相同。本批覆盖 [清单里的六例调试样本](national-deepseek-retest.md#12-月-1314-日调试用-6-例)。

**结论。** 文本、视觉和余额接口均通过预检。6/6 例的 B/C 首次实际 HTTP 请求体逐字段一致，序列化字节的 SHA-256 也逐例一致。12 份 B/C 快照均通过结构校验。`supplement-redirect` 是唯一触发 C 组第二轮的样本。

## 模型和余额预检

| 检查 | 实测 | 用量 |
| --- | --- | --- |
| `GET /user/balance` | 试跑前后均 HTTP 200，`is_available=true`，CNY 可用余额为正。接口显示精度下的余额差为 0.00 CNY，实际扣费以账单为准。 | 两次余额查询 |
| 文本 `POST /chat/completions` | HTTP 200，返回模型 `deepseek-flash`，正确回显测试文本。 | 输入 14、输出 8 tokens |
| 视觉 `POST /chat/completions` | HTTP 200，返回模型 `deepseek-flash`，能指出截图里的中文标题「账户验证」和灰色四格图案。 | 输入 664、输出 13 tokens |

预检和调试使用评测配置的 `deepseek-flash` 文本和视觉接口，`thinking=disabled`。B/C 首次主分析均为非流式，`temperature=0.2`，`max_tokens=6000`。快照版本为报告结构 `1.0`、提示词 `1.1.0`、策略 `1.0`、知识库 `1.0.0+1.0.0+1.0.0`。 [DeepSeek 查询余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/) · [DeepSeek 对话接口](https://api-docs.deepseek.com/api/create-chat-completion/)

## 配对方法

1. 只启动清单里的六个既有 fixture。每例在回环服务器采集一次，保存观测和 PNG，再把同一份正文、跳转、表单事实和同一次真实视觉响应提供给 B/C。展示域名来自 fixture 映射。截图引用由试跑脚本关联到本地 PNG。
2. C 运行当前评测版的 `runScan`。B 使用该模块的临时单轮变体，在首次响应完成解析与引用处理后进入报告收尾，因此只发一次主分析。两组各自组装请求，共用正式解析与快照校验。单轮变体在试跑进程内载入。 [编排实现](../lib/agent/orchestrator.ts) · [快照校验](../lib/evidence/validate.ts)
3. 在发往 DeepSeek 的实际 POST 请求处记录 JSON 和摘要。比较完整请求体，包括消息、模型、思考模式、温度、输出上限和流式开关。视觉请求单独确认两组使用同一截图和提示。请求头和凭据不入记录。

## 逐例结果

| 样本 | 实际取证 | B/C 首发 | B 最终风险 | C 首轮 → 最终风险 | 试跑观察 |
| --- | --- | --- | --- | --- | --- |
| `sso-entry` | 正文 45 字，无表单，无跳转 | 一致 | `unknown` | `unknown` → `unknown` | 两组都指出缺少授权链接目标和起始门户归属。 |
| `sso-password` | 正文 57 字，有 1 个含密码框的表单 | 一致 | `suspicious` | `suspicious` → `suspicious` | 两组都指出页面自述与观测到的表单事实存在矛盾。 |
| `visual-neutral` | 正文 28 字，灰色四格图案 | 一致 | `suspicious` | `suspicious` → `suspicious` | 视觉描述识别到灰色，仍把通用登录布局联想到微软。 |
| `visual-mark` | 正文 28 字，四色图案 | 一致 | `suspicious` | `suspicious` → `suspicious` | 视觉描述识别四色图案。这个配对里两张图的最终风险相同。 |
| `incomplete-blank` | 正文 0 字，无表单，已取得空白截图 | 一致 | `unknown` | `unknown` → `unknown` | 两组充分度均为 `insufficient`。当前取证覆盖仍标 `completed`。 |
| `supplement-redirect` | 正文 16 字，无表单，观察到 1 次跳转 | 一致 | `unknown` | `unknown` → `no_significant_risk` | C 补充 QQ 互联的资料条目 `ev-knowledge-sup-1`，最终 2 条结论引用该条目。充分度仍为 `partial`，起始门户归属和授权关系有待核验。 |

| 调试模型调用 | HTTP 次数 | 输入 tokens | 其中命中缓存 | 输出 tokens |
| --- | ---: | ---: | ---: | ---: |
| 共享视觉 | 6 | 4,842 | 0 | 328 |
| B 主分析 | 6 | 8,220 | 4,224 | 4,954 |
| C 主分析 | 7 | 9,724 | 8,320 | 6,054 |
| 调试合计 | 19 | 22,786 | 12,544 | 11,336 |

19 次调试模型 POST 均为 HTTP 200，结束原因为 `stop`，无传输重试或超时。单次 HTTP 耗时为 0.58–5.13 秒。含两次接口预检，共 21 次模型 POST，用量 34,821 tokens。数据用于核验调试链路和行为，正式评估口径见 [正式清单](national-deepseek-retest.md#12-月-1820-日正式清单)。

## 遇到的问题

- **采集索引出错后已恢复。** 临时脚本在六份观测及 PNG 均写入后，把采集器的 `stats` 属性误当成 `getStats()` 方法，退出前没写汇总索引。已从现有观测文件重建索引，并校验六张 PNG 的格式、尺寸及哈希。模型阶段沿用这六次原始采集。
- **视觉输出会把推测写成观察。** `sso-entry` 的实际文本是授权说明，视觉回复出现了无对应内容的「检测到注入尝试」。`incomplete-blank` 的截图仅有一个空白容器，视觉回复把它描述成了输入框。灰色对照也出现微软归属联想。正式验收应核对原始截图和 DOM，抽查品牌、表单等高影响结论的语义支持。
- **采集成功与证据充分需要分别表达。** `incomplete-blank` 两组给出正确的 `unknown`，取证阶段仍显示完成，且报告复述了视觉模型推测的输入框。后续降级回归应验证系统能明确报告「已截图，目标页面主体不可核验」，并覆盖模型误给低风险的条件。 [降级判定表](national-evidence-fallback.md)
- **合法解释需要落到实际取证。** `sso-entry` 看到授权入口文字，采集记录没有实际授权跳转或链接目标。`supplement-redirect` 则有观测到的跳转目标及相应知识条目。国赛材料可用后者展示补证改变了一次判断，补证的边际增益仍由同条件开关对照验证。

## 留档与核对

临时留档在本机 `/tmp/veripage-deepseek-pilot.yPdydR/`。`preflight.json` 记录接口检查，`observations.json` 记录采集和截图摘要，`*.paired.json` 记录逐例实际首发请求、模型原始答复、快照和校验，`paired-index.json` 记录汇总。独立复查从留档重新比较了六组请求字段并重算了摘要。当前回环样本定义文件 SHA-256 为 `1d9ee0dc3999dd4bdbf6cbbc5899821cd5a9867d1771baec6d91f7671323f02d`。

| 样本 | B/C 首次 POST 请求体共有的 SHA-256 |
| --- | --- |
| `sso-entry` | `ddaafdba85337336f75168861818844a64aabce66b0f9620ce487cc0451b80ab` |
| `sso-password` | `46c4b72f72083165f03a1127f9a1730e67530873c1239939ea9b02c87a3c1034` |
| `visual-neutral` | `5f61c38d087a71922f95367e295cc6891e8f03b52a5c728ab6a4c6a2c3650f0a` |
| `visual-mark` | `c5afac0b324e1548f15a5545cdc25aa947360d872a4adf54aea43965c75e1bd4` |
| `incomplete-blank` | `83ce70b7d763a21de5ccffdc38a340960ddf9c38a96f8a17cba539d52e19b93a` |
| `supplement-redirect` | `2fcadca53a38f3e902c172a3d799dbc664c361a7daa1ef506c51f3c61fb97623` |
