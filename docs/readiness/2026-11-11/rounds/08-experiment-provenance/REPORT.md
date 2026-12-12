# D4 离线准备：受测源码与批次来源

> 日期：2026-11-11；HEAD `dcd5fe7f01a09fc00ec6504ae1857b7a6500bec7`。
> D1–D3 已完成，本轮沿保存结果继续，没有重做复核或案例包。新增改动与前轮成果均仍在工作区，未提交/推送。

## 实际交付

- 新增 `eval/experiments/provenance.mjs`：记录 HEAD、受测范围内 staged/unstaged/未跟踪/删除路径、dirty、Node 版本、整批 batchId 与独立单组 runId；不保存环境秘密、文件内容或 diff。
- `run-all` 默认一次生成 batch 并传每组；两个 runner 都支持 `--batch-id`。`run-group` 在写结果前捕获来源，普通/error 与预算停止记录以及 summary 使用同一份元数据。
- 报告逐行核对 summary 来源，再核对各组 batch/已记录源码状态/Node 版本；来源不完整、混批、新旧混用均明确失败，拒绝写报告。全旧记录仍可复算，明确“历史来源未记录”，不从当前 checkout 补认旧 SHA。
- 文档展示与真实记录边界同步；新来源格式与运行命令见[实验 README](../../../../../eval/experiments/README.md)。

## 验证与实际结果

| 验证 | 结果 | 证据范围 |
| --- | --- | --- |
| `TMPDIR=/tmp/opencode node eval/experiments/provenance.test.mjs` | **9 项断言组通过** | 真实临时 Git 状态、原生 runner 与桩启动 |
| `node eval/experiments/guards.test.mjs` | **59 项断言组通过** | 参数/写盘边界、同源/混批报告、历史指标只读复算 |
| ESLint（7 个受影响脚本） | 通过 | 新模块、runner、报告及测试 |
| diff-check、历史 results/knowledge/用户介绍书 | 通过 | 不修改原有实验或用户资料 |

1. **真实入口**：A 组两例正常结果及 C 组两例前置预算停止，均把实际 SHA/dirty、batch/run/Node 保存到 JSONL 与 summary，逐条相等。A 退出 0；C 停止退出 3，调用与 fetch 计数均为 0。非法 batch 退出 2，不创建新结果，也不改前一运行。
2. **真实 Git**：临时独立仓库覆盖 clean、staged、unstaged、删除与未跟踪；输出/项目说明/`.env` 不改变受测状态。测试在自有临时仓库建立 fixture 提交；主仓库无提交操作。临时仓库与独占测试结果目录在测试结束时清理。
3. **启动传递**：执行真实 `run-all` 程序文本，但子进程启动用桩；验证默认生成的 batch 被五组共享，也验证显式指定。此项不证明真实模型组执行成功。
4. **报告关系**：内存构造来源元数据夹具并复用只读历史计数，正常报告展示来源和 dirty 限制；同指标的混 run、缺来源、跨 batch/SHA/改动清单/Node、新旧混用与字段不完整均经明确退出 1 分支拒绝，外部观察到零写盘。这些夹具不是新模型效果结果。

日志：[evidence.txt](evidence.txt)；结构记录：[verification.json](verification.json)。本轮只改 Node 实验链和说明，未重跑已通过的产品 UI/生产构建，也未执行真实模型、不可信目标扫描或部署。

## 复查发现与修正

- 独立只读复查发现：只对最终工作树运行 `git diff HEAD`，会漏掉“先修改并暂存、再仅还原工作文件”的反向 staged/unstaged 状态。
- 补真实临时 Git 反例，修前实际得到 `dirty:false`，回归失败；改为分别读取 `git diff --cached HEAD` 与 `git diff`，再和未跟踪清单合并去重。相同反例与完整受影响测试修后通过；复查确认原发现已解决，未见此处新回归。
- 同时修正拒绝路径的测试观察：写盘数组由外部持有，异常退出后仍能检查；报告还必须经过明确拒绝退出码及对应来源理由，不能用任意测试异常冒充通过。
- 首轮 7/56 组通过后扩展上述边界，最终为 9/59；修前反例日志保留，不隐藏中间失败。

## 完成边界与下一步

此切片解决**今后新实验来源记录与常见误混批**；R08 仍为处理中。
路径清单不保存内容，不能识别同路径运行中再次编辑；dirty 时仅凭 SHA 无法复现。批次一致也不认证真实性、不证明输入公平。
10-30 历史结果保持原样，当前修复版的 AI 效果尚未复测。

下一步准备同事实输入、无补证的模型基线与代表性配对 fixture，先用假模型打通输入/输出/证据复核记录；SSO 矛盾、注入有/无 payload、视觉信息与采集失败分别设计。真实模型调用仍需落实端点、认证、当前价格与预算。D5/R14 和 D6/R10/R15 继续作为独立可推进工作包，报名材料后置。

## 原生执行交接

本轮执行中收到项目指令输入，原生目标转为 `paused/intervening_input`。交付后调用 `workflow report`，接口仍返回 `A delivered goal round is required for a report`，未登记成本轮原生回执。
已调用 `resume`，返回 `resume_pending`（当前回复结束后处理）；没有循环重试。实际实现、9/59 项验证和下一步已写入本目录及任务检查点。引擎旧 nextAction 仍指向 D3，接续时应以本轮文件/检查点为准，避免重做已完成产品功能。
