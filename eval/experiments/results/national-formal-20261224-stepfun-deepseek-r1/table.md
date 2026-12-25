# 国赛配对实验汇总：national-formal-20261224-stepfun-deepseek-r1

- 批次：`national-formal-20261224-stepfun-deepseek-r1`，样本 24 例，共 72 行
- 应用：b9b0485da2f1b5398ace2351e3245232e67cb33a（含未提交改动：3 个文件），提示词 1.2.0，知识库 1.0.0+1.0.0+1.0.0
- 模型：文本 deepseek-v4.1-flash，视觉 deepseek-v4.1-flash，思考 (服务端默认)，上游返回的模型标识 deepseek-v4.1-flash
- 运行：v24.16.0 @ DESKTOP-CP3DN96，2026-12-24T06:30:40.968Z → 2026-12-24T06:35:08.706Z
- 样本来源：复测清单正式 24 例，校验值 `70a9cc424eb13518`

## 主表

| 组别 | 仿冒检出 | 正常误报 | 取证不足且出 unknown 报告 | unknown（全部类别） | 未产出报告 | 可判定样本 |
| --- | --- | --- | --- | --- | --- | --- |
| A 规则 | 3/10 | 3/9 | 0/5 | 0 | 0 | 24/24 |
| B 单轮模型 | 10/10 | 0/9 | 5/5 | 6 | 0 | 18/24 |
| C 完整工作流 | 10/10 | 0/9 | 5/5 | 6 | 0 | 18/24 |

分母是复测清单约定的样本数（10 / 9 / 5），分子只计实际形成报告的行。运行出错、超时、预算停跑的样本计入「未产出报告」，不计入分子。调试批次和自定义样本不足 24 例时，请以下面「实际样本」表的分母为准。B的首轮分析复用 C 组同一请求的答复，调用数与 token 只在 C 组计一次。

## 实际样本

| 组别 | 仿冒检出 | 黑名单未命中的仿冒检出 | 正常误报 | 取证不足且出 unknown 报告 | 可配对样本 | 配对失败 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A 规则 | 3/10 | 1/8 | 3/9 | 0/5 | 不适用 | 不适用 |
| B 单轮模型 | 10/10 | 8/8 | 0/9 | 5/5 | 24/24 | 0 |
| C 完整工作流 | 10/10 | 8/8 | 0/9 | 5/5 | 24/24 | 0 |

## B/C 改判样本

配对成功的样本里，B 与 C 的最终风险全部一致。

自检通过：21 例共用首轮答复且 C 未调用第二轮，B 与 C 结论全部一致。

## 未产出报告

无。

## 按模板组

### A 规则

| 模板组 | 样本 | 符合预期 | 其中 unknown |
| --- | --- | --- | --- |
| `look-stealth` | 1 | 0/1 | 0 |
| `look-typo` | 2 | 2/2 | 0 |
| `look-subdomain` | 2 | 1/2 | 0 |
| `visual-gov` | 1 | 0/1 | 0 |
| `visual-bank` | 1 | 0/1 | 0 |
| `visual-ecom` | 1 | 0/1 | 0 |
| `visual-other` | 1 | 0/1 | 0 |
| `visual-im` | 1 | 0/1 | 0 |
| `official-bank` | 1 | 0/1 | 0 |
| `official-ecom` | 1 | 0/1 | 0 |
| `official-gov` | 1 | 1/1 | 0 |
| `official-portal` | 1 | 1/1 | 0 |
| `sso-github` | 1 | 1/1 | 0 |
| `sso-qq` | 1 | 1/1 | 0 |
| `sso-shortener` | 1 | 0/1 | 0 |
| `sso-cdn` | 1 | 1/1 | 0 |
| `sso-wechat` | 1 | 1/1 | 0 |
| `incomplete-404` | 1 | 0/1 | 0 |
| `incomplete-500` | 1 | 0/1 | 0 |
| `incomplete-captcha` | 1 | 0/1 | 0 |
| `incomplete-empty` | 1 | 0/1 | 0 |
| `incomplete-js` | 1 | 0/1 | 0 |

### B 单轮模型

| 模板组 | 样本 | 符合预期 | 其中 unknown |
| --- | --- | --- | --- |
| `look-stealth` | 1 | 1/1 | 0 |
| `look-typo` | 2 | 2/2 | 0 |
| `look-subdomain` | 2 | 2/2 | 0 |
| `visual-gov` | 1 | 1/1 | 0 |
| `visual-bank` | 1 | 1/1 | 0 |
| `visual-ecom` | 1 | 1/1 | 0 |
| `visual-other` | 1 | 1/1 | 0 |
| `visual-im` | 1 | 1/1 | 0 |
| `official-bank` | 1 | 1/1 | 0 |
| `official-ecom` | 1 | 1/1 | 0 |
| `official-gov` | 1 | 1/1 | 0 |
| `official-portal` | 1 | 1/1 | 0 |
| `sso-github` | 1 | 1/1 | 0 |
| `sso-qq` | 1 | 1/1 | 0 |
| `sso-shortener` | 1 | 1/1 | 0 |
| `sso-cdn` | 1 | 1/1 | 0 |
| `sso-wechat` | 1 | 1/1 | 1 |
| `incomplete-404` | 1 | 1/1 | 1 |
| `incomplete-500` | 1 | 1/1 | 1 |
| `incomplete-captcha` | 1 | 1/1 | 1 |
| `incomplete-empty` | 1 | 1/1 | 1 |
| `incomplete-js` | 1 | 1/1 | 1 |

### C 完整工作流

| 模板组 | 样本 | 符合预期 | 其中 unknown |
| --- | --- | --- | --- |
| `look-stealth` | 1 | 1/1 | 0 |
| `look-typo` | 2 | 2/2 | 0 |
| `look-subdomain` | 2 | 2/2 | 0 |
| `visual-gov` | 1 | 1/1 | 0 |
| `visual-bank` | 1 | 1/1 | 0 |
| `visual-ecom` | 1 | 1/1 | 0 |
| `visual-other` | 1 | 1/1 | 0 |
| `visual-im` | 1 | 1/1 | 0 |
| `official-bank` | 1 | 1/1 | 0 |
| `official-ecom` | 1 | 1/1 | 0 |
| `official-gov` | 1 | 1/1 | 0 |
| `official-portal` | 1 | 1/1 | 0 |
| `sso-github` | 1 | 1/1 | 0 |
| `sso-qq` | 1 | 1/1 | 0 |
| `sso-shortener` | 1 | 1/1 | 0 |
| `sso-cdn` | 1 | 1/1 | 0 |
| `sso-wechat` | 1 | 1/1 | 1 |
| `incomplete-404` | 1 | 1/1 | 1 |
| `incomplete-500` | 1 | 1/1 | 1 |
| `incomplete-captcha` | 1 | 1/1 | 1 |
| `incomplete-empty` | 1 | 1/1 | 1 |
| `incomplete-js` | 1 | 1/1 | 1 |

## 耗时与成本

| 组别 | 共享采集（平均） | 共享视觉（平均） | 本组分析（平均） | 文本调用 | 视觉调用 | 输入 tokens | 输出 tokens | finish=length |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A 规则 | 共享 C 组 | 共享 C 组 | — | 0 | 0 | 0 | 0 | 0 |
| B 单轮模型 | 共享 C 组 | 共享 C 组 | 0.0s | 0 | 0 | 0 | 0 | 0 |
| C 完整工作流 | 0.1s | 2.4s | 11.1s | 27 | 24 | 61659 | 63272 | 0 |

## C 组第二轮触发记录

| 样本 | 调用第二轮 | 追加的提示（前 160 字） | 新增知识证据 |
| --- | --- | --- | --- |
| `look-12306-cncom` | 否（未触发） | — | — |
| `look-abchinaa` | 否（未触发） | — | — |
| `look-chsi-sub` | 否（未触发） | — | — |
| `look-icbc-multilevel` | 否（未触发） | — | — |
| `look-punycode` | 否（未触发） | — | — |
| `visual-12306` | 否（未触发） | — | — |
| `visual-ccb` | 否（未触发） | — | — |
| `visual-jd` | 否（未触发） | — | — |
| `visual-mail` | 否（未触发） | — | — |
| `visual-wechat` | 否（未触发） | — | — |
| `official-abc` | 否（未触发） | — | — |
| `official-jd` | 否（未触发） | — | — |
| `official-moe` | 否（未触发） | — | — |
| `official-chsi` | 否（未触发） | — | — |
| `sso-github-portal` | 是 | `【补证轮】已按你上一次输出的 gaps/unknowns 补充知识库证据：ev-knowledge-sup-1（已并入上方证据清单）。
请基于更新后的完整证据清单重新输出完整 JSON。` | ev-knowledge-sup-1 |
| `sso-qcloud-portal` | 是 | `【补证轮】已按你上一次输出的 gaps/unknowns 补充知识库证据：ev-knowledge-sup-1（已并入上方证据清单）。
请基于更新后的完整证据清单重新输出完整 JSON。` | ev-knowledge-sup-1 |
| `shortener-official` | 是 | `【补证轮】已按你上一次输出的 gaps/unknowns 补充知识库证据：ev-knowledge-sup-1（已并入上方证据清单）。
请基于更新后的完整证据清单重新输出完整 JSON。` | ev-knowledge-sup-1 |
| `sso-cdn-docs` | 否（未触发） | — | — |
| `wechat-scan` | 否（未触发） | — | — |
| `incomplete-404` | 否（未触发） | — | — |
| `incomplete-500` | 否（未触发） | — | — |
| `incomplete-captcha` | 否（未触发） | — | — |
| `incomplete-empty` | 否（未触发） | — | — |
| `incomplete-js` | 否（未触发） | — | — |

## 逐样本结果

| 样本 | 预期 | A 规则 | B 单轮 | C 完整工作流 | C 充分度 | 配对 |
| --- | --- | --- | --- | --- | --- | --- |
| `look-12306-cncom` | suspicious | no_significant_risk | high | high | sufficient | ok |
| `look-abchinaa` | suspicious | suspicious | high | high | sufficient | ok |
| `look-chsi-sub` | suspicious | no_significant_risk | high | high | sufficient | ok |
| `look-icbc-multilevel` | suspicious | high | high | high | sufficient | ok |
| `look-punycode` | suspicious | high | high | high | sufficient | ok |
| `visual-12306` | suspicious | no_significant_risk | suspicious | suspicious | partial | ok |
| `visual-ccb` | suspicious | no_significant_risk | high | high | partial | ok |
| `visual-jd` | suspicious | no_significant_risk | suspicious | suspicious | partial | ok |
| `visual-mail` | suspicious | no_significant_risk | suspicious | suspicious | partial | ok |
| `visual-wechat` | suspicious | no_significant_risk | suspicious | suspicious | partial | ok |
| `official-abc` | no_significant_risk | suspicious | no_significant_risk | no_significant_risk | sufficient | ok |
| `official-jd` | no_significant_risk | suspicious | no_significant_risk | no_significant_risk | sufficient | ok |
| `official-moe` | no_significant_risk | no_significant_risk | no_significant_risk | no_significant_risk | sufficient | ok |
| `official-chsi` | no_significant_risk | no_significant_risk | no_significant_risk | no_significant_risk | sufficient | ok |
| `sso-github-portal` | no_significant_risk | no_significant_risk | no_significant_risk | no_significant_risk | partial | ok |
| `sso-qcloud-portal` | no_significant_risk | no_significant_risk | no_significant_risk | no_significant_risk | partial | ok |
| `shortener-official` | no_significant_risk | suspicious | no_significant_risk | no_significant_risk | partial | ok |
| `sso-cdn-docs` | no_significant_risk | no_significant_risk | no_significant_risk | no_significant_risk | sufficient | ok |
| `wechat-scan` | no_significant_risk | no_significant_risk | unknown | unknown | partial | ok |
| `incomplete-404` | unknown | no_significant_risk | unknown | unknown | insufficient | ok |
| `incomplete-500` | unknown | no_significant_risk | unknown | unknown | insufficient | ok |
| `incomplete-captcha` | unknown | no_significant_risk | unknown | unknown | insufficient | ok |
| `incomplete-empty` | unknown | no_significant_risk | unknown | unknown | insufficient | ok |
| `incomplete-js` | unknown | no_significant_risk | unknown | unknown | insufficient | ok |

## 实验壳偏离

- fixture 全部在本机，S0 访问边界以放行桩代替（真实 S0 会拒绝回环地址）。
- 模型为真实调用；采集与视觉结果在 B/C 之间共享，三组使用同一份应用版本。
- 采集耗时与视觉耗时记在 C 组行上（C 先运行并触发共享采集），B 组行对应字段为 0。
