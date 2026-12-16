# VeriPage 新提交审查报告

2026 年 12 月 16 日

**建议暂缓上线通知截图核验。** 评测入口的请求体上限会拒绝正常截图；即使请求进入应用，也存在预览和上传内容错配、身份核对漏判和误判。优先修复上传限额、选图一致性和裁决问题，再从实际部署入口验收。现有 StepFun 对照归档的已计分样本中，新增检出仍为 0。

## 审查范围

评测部署分支 `deploy/public-prep-2026-11-14`，从 [12 月 14 日复核](../2026-12-14/REPORT.md) 截止的 `e17a59f` 到远端确认的 `06f5a72645f36eac785fa9e74f6eb94556b896be`，共 15 个提交。前两笔提交（截至 `2c4ae68`）修正上轮发现，后 13 笔新增通知截图入口、核对规则、对照评测和归档。[提交差异](https://github.com/mostny/veripage/compare/e17a59f...06f5a72)

## 上线阻塞

### P1 · Caddy 会拒绝应用允许上传的正常截图

[评测入口](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/deploy/Caddyfile#L22-L27) 的请求体上限是 128 KiB；[扫描接口](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/scans/handler.ts#L31-L40) 允许 4 MiB 的 PNG 和 8 MiB 的 JSON。浏览器按页面的转码方式处理学信网和教育部样图后，对应 JSON 约 199–201 kB。用相同限额的回环 Caddy 验证：较小的学校门户样图请求为 101,094 字节，返回 200；学信网、教育部两份超过限额的正常样图请求返回 413。检测接口无法收到完整截图，读图和报告都不会开始。

**验收：** 仅对 `POST /api/scan` 对齐应用的 JSON 上限，保留其他路由的小限额。从实际代理入口提交入库样图，确认进入 SSE 并生成带通知证据的报告；超过上限仍明确返回 413。

## 通知截图核验

### P2 · 连续选图时，预览可能与实际上传内容错配

[选图处理](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/app/notice/components/NoticeImport.tsx#L55-L102) 中，预览和解码结果分开更新，处理中仍可拖入新图片。按静态调用链，先选 A、再拖入 B，若 A 最后解码完成，预览仍是 B，二维码和上传 PNG 却来自 A。用户确认的是当前预览，送往模型的可能是已经换掉的那张图。

**验收：** 只采纳最后一次选图任务的结果，预览、二维码和 PNG 一起更新。让 A/B 逆序完成，断言三者均来自 B；重置后，旧任务不能恢复预览或提交按钮。

### P2 · 不带协议头的正文网址被跳过，导致漏判

[网址比较](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/agent/notice-check.ts#L368-L383) 直接以 `new URL()` 解析模型按原文提取的网址。离线用例的正文域名和二维码域名不同；正文只写域名时，比较结果为「无法对照」，报告仍为「有依据／暂未发现显著风险」；仅给同一域名加上 `https://` 后，报告改判「与通知不符／可疑」。

**验收：** 比较时规范化可识别的裸域名，展示时保留原引文。同一域名有无协议头应得到相同的匹配或不匹配结果；无法解析的正文仍如实标为无法对照。

### P2 · 截断的读图答复把未读到的操作当成不存在

[解析器](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/prompts/notice.ts#L158-L183) 保留截断的 JSON，随后[操作比较](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/agent/notice-check.ts#L403-L423) 把没有读到登录、注册或付款当成通知只要求其他操作。离线用例中，同一通知既要求查看也要求登录：完整答复判行为相符；答复只读到查看、在登录项前截断时，报告升为「可疑」，核对步骤仍标记为完成。

**验收：** 截断时标为部分完成，必要时有限重试。若动作清单仍不完整，不用缺失项推断通知未要求登录，也不据此改变风险。补充完整与截断答复的对照断言。

### P2 · 还没观测到落地地址，身份核对就显示「一致」

[页面事实提取](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/agent/notice-check.ts#L247-L263) 在 `ev-redirect` 缺失时以送检域名代替落地域名。离线模拟官方入口导航超时，链接报告为「无法判断」，通知区却显示「通知点名的机构与二维码落地域名的登记归属一致」。报告实际只知道入口归属，无法核对跳转终点。

**验收：** 分别表示输入域名和已观测落地域名。仅有入口时可显示入口归属，落地身份应保留为待核实；导航成功且证据充分时才显示落地一致。

## 实验与归档

### P2 · 模型失败的样本可能计分，解析失败的批次也可能退出成功

[通知评测运行器](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/eval/experiments/run-notice.mjs#L430-L541) 只从主分析步骤判断基线 `modelFailed`；页面视觉失败而主分析仍出报告时，该行仍可能计分，与「基线没有模型失败」的纳入条件不符。另用假模型返回两次无法解析的读图答复：行状态为 `failed`、不纳入对照，但运行器退出 `0`。现有测试覆盖读图抛错，没有覆盖两次无法解析的答复。

**验收：** 分别记录页面视觉失败和未获得有效读图结果，为每条排除记录给出原因；失败批次返回约定的非零状态。回归用例分别模拟页面视觉抛错和读图连续解析失败。

### P2 · 成本汇总漏算已执行但未纳入对照的样本

[成本统计](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/eval/experiments/notice-table.mjs#L106-L123) 使用计分行累加成本。[StepFun 归档](https://github.com/mostny/veripage/tree/06f5a72645f36eac785fa9e74f6eb94556b896be/eval/experiments/results/notice-stepfun-1215) 中，计分行主分析／页面视觉／读图为 7／7／7 次，输入／输出为 25,105／44,727 token；计入已执行的排除行后，整批实际为 **9／8／8 次、30,153／56,328 token**。检出和误报比例的分母仍应使用有效对照行。

**验收：** 成本按所有实际执行行汇总，耗时标明统计范围；报告同时保留计分行和排除原因。该归档 8 例中 7 例计分，风险等级均未改变，不能用来证明新增检出。

## 12 月 14 日问题复核

### P2 · 验证页降级后，摘要仍断言页面行为

[主文档裁决](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/agent/orchestrator.ts#L1074-L1103) 已挡住仅有弱信号的原反例；遇到独立静态风险证据时，也会将高风险封顶为可疑并移除无依据推断。但该分支沿用模型摘要和处置建议。[现有测试输入](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/eval/document-gap.smoke.ts#L301-L327) 就包含「该页面正在仿冒银行并索取资料」，裁决删掉索取资料的推断后，这句话仍留在报告顶部。

**验收：** 依据保留的静态证据重写摘要和建议，并明确页面主体未核验；在现有用例补上摘要、建议和发现列表的一致性断言。

### P2 · C 组补证分析失败仍会被计作补证改判

[国赛汇总](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/eval/experiments/national-table.mjs#L297-L315) 已排除去补证组超时、配对失败、未复用首轮和模型失败，但漏查 C 组的 `modelFailed`。用合成行验证归因分支：C 第二轮失败并保留降级报告（`status: "ok", modelFailed: true`），与去补证组风险不同时，仍增加「补证改变了结论」计数。

**验收：** 对称排除两组模型失败，且只在补证分析成功完成时归因。回归测试应覆盖 C 第二轮失败、去补证组纠偏成功的组合。

### P2 · 视觉否定的两个常见写法产生矛盾误报

[否定匹配](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/lib/agent/vision-crosscheck.ts#L43-L65) 已修复「页面有验证码但无需付款」的上一轮反例。离线复测发现：「输入框：无」不报警；只在冒号后加一个空格就报警（模板字符串吃掉了 `\s`）。「未见输入框和密码框」也报警，因为首个名词阻断了第二个名词的共享否定。误报会把视觉覆盖改为部分完成，并把假矛盾传给主分析。

**验收：** 修正正则空白转义，区分共用否定词的并列项和转入肯定的句子。覆盖空格、制表符、并列否定及原肯定反例。

**其余复核状态：** 中文「库存 500 件」及首轮复用后的模拟轮次原反例已通过。上轮 P1「仪表盘与评测站共用浏览器源」的部署配置未改变，仍开放；通知原图保存为本机案例后也进入相同的浏览器存储边界。验收时应确认两个入口使用独立 HTTPS 源。

## 低优先级问题

- **P3 · 二维码定位标记未绘出。** [预览坐标](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/app/notice/components/NoticeImport.tsx#L133-L148) 为 `polygon.points` 生成百分比；Chromium 解析得到 0 个点，改为 `viewBox` 坐标数字后得到 3 个点。现有 E2E 只数属性字符串的字段，应断言实际点数和位置。
- **P3 · 覆盖重跑可能残留旧版评审案例包。** [覆盖分支](https://github.com/mostny/veripage/blob/06f5a72645f36eac785fa9e74f6eb94556b896be/eval/experiments/run-notice.mjs#L130-L145) 只清除 `raw/` 和 `snapshots/`，保留 `case-packages/` 及其清单。同名批次重跑后，评审可能导入上一轮报告。建议检测到旧案例包时要求使用新批次名，或在显式覆盖时一起重建派生产物。

## 验证记录

| 检查 | 结果 |
| --- | --- |
| `next build`（Node 22.23.3，锁定依赖） | 生产构建与 TypeScript 检查通过。原进程因会话重启中断，重跑成功。 |
| 变更源码和测试文件的 ESLint | 39 个文件通过。 |
| `node eval/notice-qr.smoke.mjs`、`node eval/notice-check.smoke.ts`、`node eval/scan-notice.smoke.ts` | 分别通过 49、137、42 条断言。 |
| `node eval/document-gap.smoke.ts`、`node eval/vision-crosscheck.smoke.ts` | 分别通过 72、36 条断言。 |
| `node --test --test-concurrency=1 eval/experiments/run-paired.test.mjs eval/experiments/run-notice.test.mjs` | 12 项离线用例通过。 |
| `git diff --check e17a59f..06f5a72` | 归档 `notice-stepfun-1215/table.md` 末尾有一处多余空行。 |

本轮另外使用回环 Caddy、Chromium 和受控模型答复核验上述反例。未重新运行完整浏览器 E2E，也未调用真实模型或复验线上入口；部署结论以提交中的配置和本机复现为依据。
