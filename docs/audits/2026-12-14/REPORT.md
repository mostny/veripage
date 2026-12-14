# VeriPage 新提交复核报告

2026 年 12 月 14 日

本轮确认 6 项问题，包括 2 项 P1、3 项 P2 和 1 项 P3。上轮两项 P1 仍开放，涉及主文档证据不足时的风险裁决，以及仪表盘与评测站的浏览器数据隔离。 [12 月 13 日审核报告](../2026-12-13/REPORT.md)

## 审核范围

评测部署分支 `deploy/public-prep-2026-11-14` 从上轮审核截止的 `41ce3ea` 到 `e17a59f`。新增提交为 `27f9833` 的审核问题修复、`58bd3d2` 的首轮答复复用和去补证对照、`2dff16c` 的多截图切换，以及 `e17a59f` 的 StepFun 调试批次归档。 [提交差异](https://github.com/mostny/veripage/compare/41ce3ea...e17a59f)

## 审核发现

### P1 · 验证页仅命中弱信号仍会保留高风险

离线样本只取得安全验证提示，URL 仅命中权重为 1 的「未使用 HTTPS」。模拟模型引用这条事实，并推断页面正在索取用户资料。报告保留了该推断和 `high`，证据充分度为 `insufficient`，结构校验通过。同一验证页使用 HTTPS、静态规则零命中时，报告降为 `unknown`。当前例外分支将任意静态命中视为足以保留模型评估。 [降级裁决](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/lib/agent/orchestrator.ts#L1068) · [弱信号定义](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/lib/tools/url-static.ts#L216)

验收时覆盖仅有弱信号的验证页，以及确有独立风险证据的验证页，并逐条核对保留的风险等级和推断是否得到证据支持。

### P1 · 仪表盘与评测站仍共享浏览器存储

本机 Caddy 配置解析结果显示，仪表盘和评测站的两个上游位于同一个 HTTPS 源。访问两个入口的同一浏览器配置会共享 IndexedDB 的访问边界，涉及本机案例报告、截图及个人复核记录。该结果依据本机配置和浏览器同源规则。 [评测入口配置](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/deploy/Caddyfile#L13) · [本地案例库](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/lib/cases/repository.ts#L9) · [MDN 同源存储规则](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy#cross-origin_data_storage_access)

验收时确认两个入口使用独立的 HTTPS 源，并分别核对评测登录及仪表盘的访问限制。

### P2 · 汇总表把无效对照计为补证改判

在两份合成批次记录中，C 完整工作流均完成补证并得出 `no_significant_risk`。去补证组分别为 `timeout` 和首轮配对失败。两份汇总都增加了「补证改变了结论」的计数。当前表格只比较风险值及 C 组是否追加补证，缺少对报告状态和首轮答复复用情况的校验。 [补证归因逻辑](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/national-table.mjs#L296)

归因样本应同时满足两组报告有效、去补证组确实复用 C 组的首轮答复，以及 C 组完成补证。验收时加入超时、模型失败和配对失败各一例，确认这些记录在汇总中显示原因。

### P2 · 纯中文库存页仍会触发错误页裁决

离线用例模拟返回 HTTP `200` 的「商品目录」，正文为「库存 499 件」时得到 `no_significant_risk`，改成「库存 500 件」后得到 `unknown`。`ONLY_STATUS` 用 `\W` 匹配状态码周围的字符，中文正文落入该匹配，整页被误判为只包含状态码。 [页面形态识别](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/lib/tools/fetch-page.ts#L247)

验收时覆盖两种库存数字、正文只有状态码，以及实际返回 HTTP 4xx 或 5xx 的页面。

### P2 · 否定词让视觉核对漏掉同句的肯定声明

页面正文和表单都没有验证码。视觉答复「页面有验证码」会产生告警，改为「页面有验证码但无需付款」时，告警消失。肯定声明后面的否定词落入同一个匹配窗口，付款的否定被用来过滤验证码声明。 [视觉声明匹配](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/lib/agent/vision-crosscheck.ts#L41)

验收时让肯定、否定与不确定表述出现在同一句中，核对每项声明对应的告警。

### P3 · 模拟模型在首轮复用后收到错误轮次

离线运行中，C 组第一次收到无法解析的 JSON，第二轮纠偏成功。去补证组复用首轮答复后发送了与 C 组完全相同的纠偏请求，但假模型回调仍收到 `turn=1`，再次返回首轮的无效 JSON。记录器已将请求标为第 2 轮，假模型轮次只随实际调用递增，跳过了被复用的首轮。 [模拟模型计数](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/run-paired.mjs#L337) · [首轮答复复用](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/run-paired.mjs#L448)

验收时断言首轮复用后的纠偏回调收到 `turn=2`，并核对调用量只计入实际请求。

## 验证记录

- 主文档冒烟测试通过 61 项，视觉核对冒烟测试通过 32 项，离线配对运行器测试通过 4 项。离线测试确认静态规则零命中的验证页降为 `unknown`，模拟批次汇总会标注模型来源。另用受控样本核验上述裁决、计数和视觉匹配反例。
- 多截图案例与工作台浏览器测试共通过 135 项断言，其中多截图测试 12 项，工作台 123 项。覆盖案例包导入、证据切换、首张缺失和选中缺失截图时的行为。测试在仅启用回环网络的命名空间运行，Chromium 沙箱在该测试进程中临时关闭。 [多截图测试](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/case-screenshots.e2e.mjs#L138) · [工作台测试](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/workbench.e2e.mjs)
- 逐条比对了 StepFun 调试归档中 6 例的首轮请求与答复。B、C 和 C 去补证三组在同一样本上均一致，其中 4 例的 C 组未触发第二轮，B 与 C 的最终风险也一致。核验依据为归档的原始记录和汇总表。 [StepFun 批次](https://github.com/mostny/veripage/tree/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/results/national-debug-1214-stepfun) · [汇总自检](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/results/national-debug-1214-stepfun/table.md#L29)
- 变更文件通过 ESLint。首次生产构建通过编译与 TypeScript 检查，因 Next.js 16.4.3 的安全提示返回退出码 1。原命令复跑成功，安全提示仍在。 [依赖版本](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/package.json#L15) · [Next.js 安全公告](https://nextjs.org/blog/november-2026-security-release)
- Linux 上的路径守卫测试触发了 Windows 绝对路径的断言失败，该断言及实现与审核基线一致。提交范围的 `git diff --check` 检出了配对测试文件末尾的一处空行。 [路径守卫断言](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/guards.test.mjs#L77) · [文件末尾](https://github.com/mostny/veripage/blob/e17a59f0a6ed7cb07f3a06a70e84f51a82d8dc90/eval/experiments/run-paired.test.mjs#L289)

本轮验证使用本机配置、离线模拟模型、本机浏览器和已提交的 StepFun 归档。
