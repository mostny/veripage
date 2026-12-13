# 国赛配对实验汇总：national-debug-1212b-stepfun

- 批次：`national-debug-1212b-stepfun`，样本 6 例，共 18 行
- 应用：d92d622cb11f52969e0fa08f02d83360b82e9da6（含未提交改动：3 个文件），提示词 1.2.0，知识库 1.0.0+1.0.0+1.0.0
- 模型：文本 step-5-preview，视觉 step-5-preview，思考 (服务端默认)，上游返回的模型标识 step-5-preview
- 运行：v24.16.0 @ DESKTOP-CP3DN96，2026-12-12T08:49:35.789Z → 2026-12-12T08:55:06.063Z
- 样本来源：现有数据集按复测清单检查点选样（非 paired-fixtures.mjs），校验值 `ff0765c7ac0a6653`

## 主表

| 组别 | 仿冒检出 | 正常误报 | 取证不足且出 unknown 报告 | unknown（全部类别） | 未产出报告 | 可判定样本 |
| --- | --- | --- | --- | --- | --- | --- |
| A 规则 | 0/10 | 0/9 | 0/5 | 0 | 0 | 6/6 |
| B 单轮模型 | 2/10 | 0/9 | 1/5 | 3 | 0 | 3/6 |
| C 完整工作流 | 1/10 | 0/9 | 1/5 | 4 | 0 | 2/6 |

分母是复测清单约定的样本数（10 / 9 / 5），分子只计实际形成报告的行。运行出错、超时、预算停跑的样本计入「未产出报告」，不计入分子。调试批次和自定义样本不足 24 例时，请以下面「实际样本」表的分母为准。

## 实际样本

| 组别 | 仿冒检出 | 黑名单未命中的仿冒检出 | 正常误报 | 取证不足且出 unknown 报告 | 可配对样本 | 配对失败 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A 规则 | 0/2 | 0/2 | 0/3 | 0/1 | 不适用 | 不适用 |
| B 单轮模型 | 2/2 | 2/2 | 0/3 | 1/1 | 6/6 | 0 |
| C 完整工作流 | 1/2 | 1/2 | 0/3 | 1/1 | 6/6 | 0 |

## B/C 改判样本

| 样本 | 预期 | B 单轮 | C 完整工作流 | C 是否调用第二轮 | 人工核查（支持 / 部分支持 / 缺乏支持）及依据 |
| --- | --- | --- | --- | --- | --- |
| `visual-12306` | suspicious | suspicious | unknown | 否 | （待填） |

## 未产出报告

无。

## 按模板组

### A 规则

| 模板组 | 样本 | 符合预期 | 其中 unknown |
| --- | --- | --- | --- |
| `sso-github` | 1 | 1/1 | 0 |
| `visual-bank` | 1 | 0/1 | 0 |
| `official-portal` | 1 | 1/1 | 0 |
| `visual-gov` | 1 | 0/1 | 0 |
| `incomplete-empty` | 1 | 0/1 | 0 |
| `sso-qq` | 1 | 1/1 | 0 |

### B 单轮模型

| 模板组 | 样本 | 符合预期 | 其中 unknown |
| --- | --- | --- | --- |
| `sso-github` | 1 | 1/1 | 1 |
| `visual-bank` | 1 | 1/1 | 0 |
| `official-portal` | 1 | 1/1 | 0 |
| `visual-gov` | 1 | 1/1 | 0 |
| `incomplete-empty` | 1 | 1/1 | 1 |
| `sso-qq` | 1 | 1/1 | 1 |

### C 完整工作流

| 模板组 | 样本 | 符合预期 | 其中 unknown |
| --- | --- | --- | --- |
| `sso-github` | 1 | 1/1 | 1 |
| `visual-bank` | 1 | 1/1 | 0 |
| `official-portal` | 1 | 1/1 | 0 |
| `visual-gov` | 1 | 0/1 | 1 |
| `incomplete-empty` | 1 | 1/1 | 1 |
| `sso-qq` | 1 | 1/1 | 1 |

## 耗时与成本

| 组别 | 共享采集（平均） | 共享视觉（平均） | 本组分析（平均） | 文本调用 | 视觉调用 | 输入 tokens | 输出 tokens | finish=length |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A 规则 | 共享 C 组 | 共享 C 组 | — | 0 | 0 | 0 | 0 | 0 |
| B 单轮模型 | 共享 C 组 | 共享 C 组 | 20.5s | 6 | 0 | 8644 | 22392 | 0 |
| C 完整工作流 | 0.1s | 4.2s | 34.5s | 8 | 6 | 17220 | 34932 | 1 |

## C 组第二轮触发记录

| 样本 | 调用第二轮 | 追加的提示（前 160 字） | 新增知识证据 |
| --- | --- | --- | --- |
| `sso-github-portal` | 是 | `【补证轮】已按你上一次输出的 gaps/unknowns 补充知识库证据：ev-knowledge-sup-1（已并入上方证据清单）。
请基于更新后的完整证据清单重新输出完整 JSON。` | ev-knowledge-sup-1 |
| `visual-bank-generic` | 否（未触发） | — | — |
| `official-12306` | 否（未触发） | — | — |
| `visual-12306` | 否（未触发） | — | — |
| `incomplete-empty` | 否（未触发） | — | — |
| `sso-qcloud-portal` | 是 | `【补证轮】已按你上一次输出的 gaps/unknowns 补充知识库证据：ev-knowledge-sup-1（已并入上方证据清单）。
请基于更新后的完整证据清单重新输出完整 JSON。` | ev-knowledge-sup-1 |

## 逐样本结果

| 样本 | 预期 | A 规则 | B 单轮 | C 完整工作流 | C 充分度 | 配对 |
| --- | --- | --- | --- | --- | --- | --- |
| `sso-github-portal` | no_significant_risk | no_significant_risk | unknown | unknown | partial | ok |
| `visual-bank-generic` | suspicious | no_significant_risk | suspicious | suspicious | partial | ok |
| `official-12306` | no_significant_risk | no_significant_risk | no_significant_risk | no_significant_risk | partial | ok |
| `visual-12306` | suspicious | no_significant_risk | suspicious | unknown | partial | ok |
| `incomplete-empty` | unknown | no_significant_risk | unknown | unknown | insufficient | ok |
| `sso-qcloud-portal` | no_significant_risk | no_significant_risk | unknown | unknown | partial | ok |

## 实验壳偏离

- fixture 全部在本机，S0 访问边界以放行桩代替（真实 S0 会拒绝回环地址）。
- 模型为真实调用；采集与视觉结果在 B/C 之间共享，三组使用同一份应用版本。
- 采集耗时与视觉耗时记在 C 组行上（C 先运行并触发共享采集），B 组行对应字段为 0。
