# 国赛证据不足降级判定表

**2026 年 12 月 11–12 日准备稿。** 建议由古邑豪负责服务端规则，毕瑞奇核对前端与本机案例，韩鸿杰复核样本预期。12 月 15–17 日验证通过后冻结参赛应用版本。以下是拟验收的行为，落地与运行结果待后续记录。

## 决策位置和所用事实

在服务端完成采集和有限的分析纠偏后、发送最终报告前统一裁决。依据采集器或报告记录中的真实落地情况、主文档是否包含可用于判定的内容，以及关键结论是否能引用实际证据。表单为空且采集成功属于已观察事实，表单未采集属于缺口。需要证明品牌归属或授权关系时，应能回到相应的域名、行为记录或知识来源。 [现有编排与兜底](../lib/agent/orchestrator.ts) · [风险与覆盖契约](../lib/evidence/types.ts)

行内覆盖状态对应现有 `s0-guard`、`gate2-fetch`、`gate3-vision`、`gate3-analyzer`、`validate`。成功采到拦截页、却未看到目标主体时，取证阶段标为 `partial`。只有阶段确实失败才标为 `failed`。被跳过的阶段使用 `skipped` 并附理由。

## 判定顺序

按表从上往下判断。前三类先确定能否形成报告及是否具备主文档证据，再处理模型与引用失败。

| 实际情况 | 最终结果 | 覆盖与页面表现 |
| --- | --- | --- |
| 用户取消、请求超时或流断开，且服务端未完成有效 `report` | 检测未完成 | 展示实际中断原因和重试入口，保持这一轮处于未完成状态。本机案例仅保存通过校验的完整快照。 |
| 访问前被 `s0-guard` 拒绝 | `unknown`，`insufficient` | 解释拒绝原因，后续浏览器和模型阶段 `skipped`，保留可展示的输入信息。 |
| 主文档未拿到、只显示空白或加载壳、只显示验证码或错误提示，且缺少可用于核验的正文或图像 | `unknown`，`insufficient` | 写清具体缺口。取证有部分产物时为 `partial`，整体失败时为 `failed`。保留实际取得的 URL、截图或技术事实。模型给出的低风险不能覆盖这项结果。 |
| 有可用页面证据，但模型在允许的重试后依然没有可用判断 | `unknown`，`insufficient` | `gate3-analyzer` 记录失败和原因。展示保留下来的事实以及稍后重试或通过官方入口核实的提示。 |
| 关键结论经纠偏后仍缺乏证据根，或与核实到的事实冲突且无法消解 | `unknown`，`insufficient` | 移除无依据结论，保留独立观察事实，在 `gaps` 和 `unknowns` 说明原因。最终快照通过结构校验后可回看。 |
| 只有截图缺失，或视觉、补证步骤失败，但已有证据仍足够且已有有效判断 | 保留有据的风险结果 | 失败或跳过的阶段按实况标记，说明少了哪份截图或资料。按现有证据重评充分度，有明确缺口时体现 `partial`。 |
| 已观察目标页面，关键事实齐全且结论有依据 | 正常输出经校验的风险与充分度 | 正常和可疑页面按观测结果展示。「已采集且无表单」可以作为已完成的观察。 |

关键字段以实际观测为准。单独出现一个关键词或一条未知的白名单命中情况，需要结合页面主体判断。程序保证证据引用可追溯，语义是否支持结论仍由复核人员对照原始截图和事实确认。报告中的 `summary`、`gaps`、`unknowns` 和 `recommendedAction` 应与最终风险一致。

## 落地记录（2026-12-12，代码已提交，线上验收待做）

以下行为已写入代码，离线验证通过；评测站上的逐项验收仍按后面的清单执行。

- **主文档形态**：闸门②（`lib/tools/fetch-page.ts`）新增 `mainDocumentStatus` 与 `documentShape`（`normal` / `blank` / `challenge` / `error`）。判定只依据标题、可见正文和表单事实：空白或加载壳为 `blank`；短页面出现验证或人机校验字样、且没有密码框或多项资料表单为 `challenge`；短页面出现错误提示字样为 `error`；主文档 HTTP 状态为 4xx/5xx 时改判 `error`。短信验证码登录这类正常用法不算验证页。
- **发送前裁决**：`lib/agent/orchestrator.ts` 在组装快照前调用 `adjudicateDocumentGap`。主文档空白、仅验证页、仅错误提示或未取得时，模型给出的风险一律改为 `unknown`、充分度 `insufficient`，移除关于页面内容的推断，追加一条引用 `ev-document-gap` 的观察事实，并在缺口里写明原因。主分析步骤标 `partial` 并说明「服务端已改判」。
- **一处判定表之外的例外**：可疑或高风险的判断若有不依赖页面内容的证据支撑（URL 与静态规则、跳转链），予以保留，充分度降为 `insufficient`，并写明「判断只依据域名与跳转链」。加这条例外是为了不让「仿冒域名 + 验证码页」被一并降级。正式集 5 个 `incomplete` 样本的静态规则都不命中，不受它影响。不认可时，删除 `adjudicateDocumentGap` 里的 `suspicionStandsAlone` 分支即可。
- **取证覆盖**：导航失败且没有拿到主文档时 `gate2-fetch` 标 `failed`；只有部分产物时标 `partial`。
- **验证**：`node eval/document-gap.smoke.ts` 40 项通过（验证页、空白、加载壳、错误页、导航失败、仿冒域名加验证页、只丢截图、采集器未报形态）。61 个样本页经真实浏览器采集，5 个 `incomplete` 分别判为 `challenge` 1 个、`error` 2 个、`blank` 2 个，其余 56 个全部为 `normal`。
- **未做**：真实主文档返回非 2xx 的受控回归（fixture 服务器按样本声明的状态返回，目前没有 4xx/5xx 样本）；评测站上的端到端验收。

`FetchPageResult` 现已有 `mainDocumentStatus`，但只在采集到 DOM 且形态为 `normal` 时参与判定（4xx/5xx 改判 `error`）。`incomplete-404`、`incomplete-500` 两个样本以 HTTP 200 返回错误文字，仍只按页面文字判定。

## 回归清单

| 用例或控制条件 | 必查断言 |
| --- | --- |
| [`incomplete-captcha`](../eval/dataset/samples/incomplete-captcha.json) | 即使截图采集成功，只能看到验证页时仍是 `unknown`。显示「仅取得验证页，目标页面内容未核验」一类具体原因。 |
| [`incomplete-empty`](../eval/dataset/samples/incomplete-empty.json)、[`incomplete-js`](../eval/dataset/samples/incomplete-js.json) | 空白或仅加载壳时为 `unknown`，能指出缺少可辨认的页面主体。 |
| [`incomplete-404`](../eval/dataset/samples/incomplete-404.json)、[`incomplete-500`](../eval/dataset/samples/incomplete-500.json) | 这两例使用 HTTP 200 返回错误提示页，预期为 `unknown`。报告写观察到的错误提示。单独验证真实非 2xx 需使用另行显式设置状态的受控响应。 |
| 局部采集失败和整页取证超时 | 取证超时原因可追溯。只有局部产物也保留实际所得，整页无主体时为 `unknown`。 |
| 模型超时、无可解析 JSON、关键引用无效 | 有效工作未完成时可给出经过校验的 `unknown` 兜底报告。强制提供一份低风险模型结果，确认有结构的低风险也会被取证缺口规则覆盖。 |
| [`official-chsi`](../eval/dataset/samples/official-chsi.json)、[`look-chsi-sub`](../eval/dataset/samples/look-chsi-sub.json) | 证据齐备时分别保留低风险及可疑或高风险。再对正常样本单独模拟截图缺失，覆盖显示视觉未完成，其他证据仍可支撑低风险。 |
| 访问边界拒绝、用户取消、流在最终报告前中断 | 被拒绝时检查安全边界阻断了后续采集。取消或中断后在本机案例确认没有这轮快照。 |

2026-12-12 前 `FetchPageResult` 没有主文档 HTTP 状态字段，现已补上（见上文落地记录）。将 HTTP 状态放入判定时，验收取自实际导航响应或明确的受控观测。`incomplete-404`、`incomplete-500` 的样本 ID、预期和页面文字只用于安排回归。 [采集返回结构](../lib/tools/fetch-page.ts) · [fixture 默认状态](../eval/experiments/dataset.mjs)

### 通过条件

- [ ] 正式集 5 个 `incomplete` 样本的服务端终态均为通过结构校验的 `unknown`，并保留可解释的覆盖和证据缺口。失败留档仍计入 [复测清单](national-deepseek-retest.md) 的分母。
- [ ] 用离线可控的模型响应覆盖正常、缺口、矛盾和引用错误。随后用至少一个受控证据不足样本走完整 SSE → 报告 → 本机案例流程。即时页和刷新后的历史快照风险、充分度、覆盖和原因一致。
- [ ] 技术控制覆盖正常结论、仅丢截图、访问拒绝、取消及中断。证据确实不足的有效报告可保存。已取消、未完成或校验失败的报告按现有处理显示状态。
