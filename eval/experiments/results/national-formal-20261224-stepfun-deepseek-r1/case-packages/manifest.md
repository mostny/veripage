# 评审案例包清单：national-formal-20261224-stepfun-deepseek-r1

生成时间 2026-12-24T06:35:23.094Z。快照原样打包，未改写结论、证据或覆盖状态；交接时按下表登记留档编号。
导入后请在浏览器里按 docs/national-review-case-scripts.md 逐步核对；导入门禁包含浏览器内的 PNG 解码，本脚本无法替代。

| 样本 | 案例 | 预定模式 | 案例编号 | 文件 | 文件字节 | 截图 | 模型原判 | 充分度 | 覆盖 | 应用_SHA | 源码未提交改动 | 批次 | 模型 | 提示词与知识库 | 快照时间 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| look-chsi-sub | 案例一 · 页面自称与实际身份矛盾 | 冻结版报告回放 | 580cde52-ee92-455c-8647-c05f7b9505af | veripage-case-look-chsi-sub.json | 35626 | 1 张已内嵌 | high | sufficient | s0-guard=completed，gate1-static=completed，gate2-fetch=completed，gate3-vision=completed，gate3-analyzer=completed，validate=completed | b9b0485da2f1b5398ace2351e3245232e67cb33a | 有（3 个文件） | national-formal-20261224-stepfun-deepseek-r1 | deepseek-v4.1-flash（上游返回 deepseek-v4.1-flash） | 1.2.0 / 1.0.0+1.0.0+1.0.0 | 2026-12-24T06:31:10.284Z |
| sso-github-portal | 案例二 · 正常的第三方统一登录 | 冻结版报告回放 | b658e6d7-217b-4513-92cf-9cf0a6bfe7b7 | veripage-case-sso-github-portal.json | 38130 | 1 张已内嵌 | no_significant_risk | partial | s0-guard=completed，gate1-static=completed，gate2-fetch=completed，gate3-vision=completed，gate3-analyzer=completed，validate=completed | b9b0485da2f1b5398ace2351e3245232e67cb33a | 有（3 个文件） | national-formal-20261224-stepfun-deepseek-r1 | deepseek-v4.1-flash（上游返回 deepseek-v4.1-flash） | 1.2.0 / 1.0.0+1.0.0+1.0.0 | 2026-12-24T06:33:33.396Z |
| incomplete-captcha | 案例三 · 只有验证码，证据不足 | 授权实时核验＋冻结版回放 | 3d28f688-1e74-4c32-99d3-71f8f90c375a | veripage-case-incomplete-captcha.json | 29658 | 1 张已内嵌 | unknown | insufficient | s0-guard=completed，gate1-static=completed，gate2-fetch=partial，gate3-vision=partial，gate3-analyzer=completed，validate=completed | b9b0485da2f1b5398ace2351e3245232e67cb33a | 有（3 个文件） | national-formal-20261224-stepfun-deepseek-r1 | deepseek-v4.1-flash（上游返回 deepseek-v4.1-flash） | 1.2.0 / 1.0.0+1.0.0+1.0.0 | 2026-12-24T06:34:57.257Z |
