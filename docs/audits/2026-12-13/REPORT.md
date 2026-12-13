# VeriPage 新提交审核报告

2026 年 12 月 13 日

本次确认 8 项问题，含 2 项 P1、5 项 P2 和 1 项 P3。两项 P1 涉及评测案例的浏览器数据隔离和证据不足时的风险裁决。

## 审核范围

| 分支 | 审核范围 |
| --- | --- |
| `main` | `d00605a` 至 `79e3b27` 的参赛材料和 README。 [提交差异](https://github.com/mostny/veripage/compare/d00605a...79e3b27) |
| `deploy/public-prep-2026-11-14` | `286571e` 至 `41ce3ea` 的评测部署、新增核验逻辑、配对实验和 StepFun 调试归档。 [提交差异](https://github.com/mostny/veripage/compare/286571e...41ce3ea) |
| `backup/local-main-2026-12-12` | `b2fb272` 的开发备份，重点核对案例包与复核工作台行为。 [提交差异](https://github.com/mostny/veripage/commit/b2fb272862d8449a741e81ccf9aec046a738dc74) |

## 审核发现

### P1 · 仪表盘与评测站共享浏览器的数据边界

本机 Caddy 配置适配结果显示，仪表盘和评测站匹配同一个 HTTPS 站点。两个入口虽由不同服务处理，浏览器仍将其视为同源。能访问仪表盘且在同一浏览器配置中保存过评测案例时，仪表盘页面脚本与评测站共享 IndexedDB 的访问权限，涉及报告、截图及个人复核记录。这一结论来自配置和浏览器同源规则。 [评测入口配置](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/deploy/Caddyfile#L13) · [案例库数据结构](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/lib/cases/repository.ts#L9) · [MDN 同源存储规则](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy#cross-origin_data_storage_access)

验收时确认两个入口使用独立的 HTTPS Origin，并分别检查评测登录和仪表盘的来源限制。

### P1 · 普通域名记录即可让证据不足的高风险结论保留

对只有验证提示的页面运行离线假模型。静态规则零命中，模型给出高风险，同时附带一条普通域名事实和一条关于页面索取资料的推断。服务端保留了推断与 `high`，充分度为 `insufficient`，结构校验通过。去掉普通域名事实后，同一用例才降为 `unknown`。当前裁决检查是否引用了独立于页面的证据，忽略了该证据是否支持这项风险。 [裁决分支](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/lib/agent/orchestrator.ts#L1073) · [降级判定表](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/docs/national-evidence-fallback.md#L19)

验收用例应覆盖域名与跳转均无独立风险信号时降为 `unknown`，以及确有独立风险信号时保留有据结论。

### P2 · B/C 改判表混入首轮模型采样差异

对提示词版本为 1.2.0 的 StepFun 调试批次中的 `visual-12306` 比较两组原始记录。首轮请求及其哈希完全一致，两组各调用主分析一次，首轮模型答复不同。B 单轮为 `suspicious`，C 完整工作流为 `unknown`，C 未触发第二轮。汇总仍将这例列为改判。归档注明了单次运行波动，正式对照如果沿用这类记录，读者无法据此判断第二轮的贡献。 [配对执行与判定](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/eval/experiments/run-paired.mjs#L555) · [StepFun 批次改判表](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/eval/experiments/results/national-debug-1212b-stepfun/table.md#L31)

用同一份首轮答复执行两组的后续处理，并验证第二轮未触发时，两组在相同证据上得到一致结论。

### P2 · 正常页面的库存数字触发错误页裁决

两次离线核验均模拟返回 HTTP `200` 的商品目录，正文只将库存从 `499 件` 改为 `500 件`。前者保留 `no_significant_risk`，后者因错误页识别降为 `unknown`。短页面正文中的裸数字命中了用于识别 HTTP 错误的正则。 [错误页识别](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/lib/tools/fetch-page.ts#L282)

验收同时覆盖正常库存数字和实际 HTTP 错误页。依据响应状态或明确的错误语境判定错误页。

### P2 · 视觉核对将否定陈述标为事实冲突

在无表单的公开资料页，用“没有输入框，无需付款，也未见验证码”作为视觉答复。交叉核对生成三条告警，编排器将视觉步骤标为 `partial`，同时把告警交给主分析。否定句中的关键词进入了肯定声明的匹配逻辑。 [视觉核对规则](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/lib/agent/vision-crosscheck.ts#L35) · [编排器写入告警的位置](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/lib/agent/orchestrator.ts#L1463)

验收用例应覆盖同一场景的肯定、否定和不确定答复，只有实际表达存在且与可核对事实冲突时才报矛盾。

### P2 · 模拟模型的汇总表写成真实调用

用运行器的 `--fake-model` 模式完成一例配对。生成的 `run-meta.json` 标记 `models.mode=fake`，同一次运行的 `table.md` 固定写着“模型为真实调用”。汇总表可单独转交，错误标注会让读者误判结果来源。 [汇总表生成逻辑](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/eval/experiments/national-table.mjs#L276)

用同一汇总入口分别检查模拟和真实批次，确认表内的模型模式与批次元数据一致。

### P2 · 本机案例只显示首张截图

在 `b2fb272` 的 Chromium 界面通过文件选择器导入含两张不同 PNG 的有效 v1 案例包。留存列表显示两张均已保存，点选引用第二张图的结论后，证据条目正确选中，图像仍停在第一张。另一个有效案例中首张缺失、第二张有图，界面显示无可回看截图。评测部署分支也按首张截图读取图像。 [开发备份中的案例详情](https://github.com/mostny/veripage/blob/b2fb272862d8449a741e81ccf9aec046a738dc74/app/cases/CaseDetail.tsx#L34) · [评测版中的案例详情](https://github.com/mostny/veripage/blob/41ce3ea08b48de542df6716437761a4e382e696e/app/cases/CaseDetail.tsx#L34)

验收时逐张点选证据，核对显示的 PNG 与所选证据一致，并确认首张缺失时仍能打开其他已保存的截图。

### P3 · 参赛材料索引的演示视频下载入口缺失

`main` 的 README 写有“网盘下载”，后面只有 Markdown 注释占位符。通过该索引访问的评审者没有可点击的视频入口。 [参赛材料索引](https://github.com/mostny/veripage/blob/79e3b27c836957a4eb2c3b8ddb4bd7cd7caa5135/README.md#L211)

在 README 补齐可供评审访问的下载链接，并按实际交付权限核对页面可达。

## 验证记录

- 评测部署分支的路由类型生成和 TypeScript 检查通过。ESLint 检出两条未使用变量警告，未报告错误。
- 评测部署分支的主文档、视觉核对和配对实验现有测试全部通过。上列反例通过单独的离线用例复核，StepFun 项另外核对了归档中的首轮请求和响应。
- 本机案例项使用开发备份的构建产物、本地 Chromium、正常导入入口及两份合成 PNG 样本确认。部署同源项依据本机有效配置和浏览器同源存储规则确认。
- 开发备份固定的 Next.js 16.4.3 在首次隔离构建时发出依赖安全提示并返回退出码 1，原样复跑成功，仍有安全提示。官方 11 月安全公告已发布修复版本。 [依赖声明](https://github.com/mostny/veripage/blob/b2fb272862d8449a741e81ccf9aec046a738dc74/package.json#L13) · [Next.js 安全公告](https://nextjs.org/blog/november-2026-security-release)
