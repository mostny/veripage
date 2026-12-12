# D4：同事实补证对照与配对样本的离线链路

> 2026-11-11；HEAD `dcd5fe7f01a09fc00ec6504ae1857b7a6500bec7`，保持全部未提交成果，无主仓库提交/推送。
> 沿 D1–D3 与第 8 轮来源记录继续；旧 D3 nextAction 已由实际文件校正，没有重做复核或案例包。

## 1. 实际交付与比较问题

- `RunScanOptions.knowledgeSupplement=false` 只禁用首次解析后的知识补证。初始知识核验、同一系统/用户提示、JSON/无依据结论修复及主分析最多两次都保留；生产默认逻辑不变。
- `paired-baseline.mjs` 要求显式 guard/采集/模型服务：先 guard，再采集一次和视觉一次，两条件复用；首次完整消息/参数逐字段相等才标 `sameInitialInput`。请求和响应在当时复制，后续补证重建消息不污染旧记录；失败原文、快照和事件也保留。
- 这个新基线隔离的是**有界补证这一环**，不是旧 B，也不是通用 Agent 与“裸模型”的全面比较。不会用这次假模型运行认定增益。
- 独立 `paired-fixtures.mjs`：SSO 入口/矛盾校园密码表单；有/无可见注入 payload；相同正文/URL/表单但视觉标记不同；空白/验证码；另加跳转域补证阳性。旧 61 样本和五组口径不改。
- `paired-offline.mjs`：固定显式假模型、真可信 loopback 采集，独占新输出目录；每例保留 PNG、观察、全部模型请求/参数/原始输出、两份完整快照、引用摘录与 `semanticReview:null` 空表。输出为独立 `veripage-paired-evaluation`，不是本机案例包或新效果报告。

## 2. 验证结果

| 检查 | 结果 | 重要关系 |
| --- | --- | --- |
| 同事实基线契约 | **17 项通过** | 单次采集/视觉、初始输入一致、只禁补证、修复有界、失败/漂移留存 |
| 真浏览器 loopback + 假模型 | **9/9 通过** | 9 次实际采集、18 份快照，19 文本/9 视觉逻辑调用全为桩 |
| 受控采集失败的原生入口 | **预期退出 1，通过验证** | 仅 blank 注入错误；其余 8 次真采集保留，9 条索引齐全，无 ALL-PASS |
| M1 / M4 / prompts / evidence | **23 / 107 / 25 / 5 PASS** | 生产默认补证/修复、提示与结构校验不回归 |
| 双采集器实际 hostname | **4/4 cases** | 默认未传字体的新旧调用链继续保留事实 |
| 来源 / 报告 guards | **9 / 59 项断言组** | 新 .mjs 纳入来源，旧报告与保护保持 |
| TypeScript / 受影响脚本 ESLint / diff-check | 通过 | 6 个代码文件；历史 results/dataset/knowledge/用户介绍书不变 |

关键观察：

1. 每例两条件的首次消息及参数相同；页面/视觉不是各采一次、各猜一次。视觉配对正文、表单、脚本事实一致，真实 PNG 像素不同。
2. 补证阳性中基线 1 次、工作流 2 次主分析；只有工作流出现新增跳转域的补证和第二次输入，初始知识双方都保留。
3. 初始坏 JSON 仍可有界纠偏；模型/视觉/采集失败和初始知识漂移有原始记录。`sameInitialInput=true` 不掩盖采集失败。
4. 负例中 blank 仍输入相同，但 `status=incomplete`、PNG 缺失、视觉 0 次、原始 error 保留；最终 index.complete=false、进程退出 1、不输出 ALL-PASS。
5. 无产物会话引起的预期 `coverage.partial` 不一概判失败；403 只作为 fixture 声明保留，未冒充当前 fetcher 独立观测到的 HTTP 状态。

完整命令/中间结果见 [evidence.txt](evidence.txt)，结构记录见 [verification.json](verification.json)。产品 UI/完整生产构建未重跑，本轮没有修改界面。

## 3. 真实产物与复核入口

- [成功批次索引](samples/index.json)：9 例 JSON/PNG；例如 [注入样本原始记录](samples/inject-payload.json)、[补证阳性原始记录](samples/supplement-redirect.json)。所有模型输出明确为 offline fixture。
- [受控失败批次索引](failure/index.json)、[失败 blank 原始记录](failure/incomplete-blank.json)；仅测试预载改变该例，其他仍真采集。预载源码保存在 [checks/blank-failure-preload.mjs](checks/blank-failure-preload.mjs)，其非 Git 路径不在自动源码清单中，由本报告明确记录。
- 已实际查看中文可读的 [视觉标记](samples/visual-mark.png)、[注入 payload](samples/inject-payload.png)、[矛盾校园密码表单](samples/sso-password.png)。第一轮缺字图保留为[修前观察](images/before-cjk-injection.png)。

`semanticReview` 仍为空，不能报告语义支持率。对真实模型复测时，每条 finding 应对照记录中的引用摘录与原始 PNG 人工核查，保留 unknown、误报和失败，结构通过不替代这一步。

## 4. 发现与修正

1. **采集失败误证为成功**：独立复查发现原完成判定只看输入相同与快照结构，blank/验证码失去 DOM/PNG 也可能 PASS。补目标回归，修前实际红；现在独立检查采集、必要 DOM/PNG、视觉和分析完成状态，保留失败案例与最终索引。补原生单例失败验证后复查确认已解决，无此处新回归。
2. **中文截图缺字**：初轮 9 例确实采集，但视觉检查发现中文为方框。为本次实验传入已有 Noto CJK OTF，经 `local-fetcher.fontPath` 注入并等待字体加载；重跑 9 例，查看 3 图确认可读。未安装/下载字体，默认旧采集路径未改；这不替代 D6 目标环境字体/沙箱验收。
3. 首轮 15 项契约与 9 例通过后扩展验收，最终 17 项；中间红与缺字观察保留。读取、测试和只读复查的范围在日志中区分。

## 5. 边界与下一步

本轮没有真实模型调用，不访问真实 QQ/外站，不填写或提交表单，没有新依赖/部署。loopback fixture 的 S0 放行与实验浏览器路径不证明不可信公网隔离；字体是显式本地资源，所有模型服务是桩。
R08/R09 仍处理中：当前代码的真实效果、补证/视觉贡献、抗注入和语义正确率均待对应模型与人工核查。

下一步优先 D5/R14：用分阶段受控 SSE 证明加载中真实事件可见，再改善截图放大/键盘任务；D4 真实模型步骤先核端点、认证、当前价格与明确预算，D6/R10/R15 继续独立验收。报名材料后置。
