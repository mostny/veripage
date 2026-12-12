# D4：真实模型条件与预算口径

> 2026-11-11；HEAD `dcd5fe7`，前轮成果保留，未提交/推送。R15 已完成，本轮不重复追踪、UI、SSE或离线实验。

## 当前运行条件

`eval/model-config-status.mjs` 按当前 Next 的生产环境规则检查指定非秘密元数据，不请求账户或模型。
项目根目录仅有 `.env.example`，没有实际环境文件；本次云会话的生产启动上下文未发现有效 `VERIPAGE_*` 端点/模型/Key配置，见 [config-status.json](config-status.json)。这不判断用户 Windows/部署环境；鉴权与余额未验证。
`bws 2.1.0` 已安装。用户选择现有Plan额度与Bitwarden项目后，目标项目元数据定位尝试返回CLI退出1、缺少机器访问令牌，未取得项目列表或秘密；见 [bws-status.json](bws-status.json)。这不能判定项目不存在或无权限。
合成输入的 **4 组安全检查通过**：Key和URL用户/密码/查询值不输出，保留origin/已知通道分类，配置存在不冒充鉴权成功。

## 官方公开能力与价格

| 通道 | 已核实的公开口径 | 未核实 |
| --- | --- | --- |
| OpenAPI `/v1` | Step5输入未缓存/缓存/输出 ¥7 / ¥0.70 / ¥20 每百万token；旧账户缓存价有例外 | 本账户Key、余额、权益和实际usage |
| Step Plan `/step_plan/v1` | Mini/Plus/Pro/Max月价49/99/199/699，额度400M/1600M/8000M/40000M Credits；按月过期清零 | 当前订阅、结账优惠、余额/旧权益 |
| Plan分时 | Step5工作日北京时间09–12、14–18为低谷扣减2倍，旧订阅可能例外 | 本账户是否例外 |

官方 Step5 规格为文本/图片/视频、1M上下文、64k最大输出。Credit不是token；两通道分开扣费。
官方接入使用平台个人 Key，未要求独立Plan Key；**组织项目Key不能使用Plan**。Bitwarden项目只是秘密注入范围，与供应商组织项目不是一回事。401不能触发未经选择的按量通道切换。
`GET /step_plan/v1/usage` 可查额度快照、不含调用明细；本轮没有凭据，未调用。账户快照变化不能自动归因为本项目费用。

完整出处见 [sources.json](sources.json)：[API价](https://platform.stepfun.com/docs/zh/guides/pricing/details.md)、[Plan价](https://platform.stepfun.com/docs/zh/step-plan/pricing.md)、[用量查询](https://platform.stepfun.com/docs/zh/step-plan/usage.md)、[Key限制](https://platform.stepfun.com/docs/zh/guides/organization/api-keys.md)。不自创“仅编程工具可用”的限制，仍按官方支持的接口/环境和账户权益执行。

## 用户已选范围与待接入

沿用历史候选 `step-5-preview`；先1例兼容/参数/usage检查（计入9例），再决定继续其余受控fixture。每pair至多4文本+1共享视觉，9例至多45次主动推理请求；拟全部显式 `max_tokens=6000`、关闭HTTP自动重试，记录实际参数、失败和unknown，不改变推理强度。

用户已选择“现有Step Plan额度”和“Bitwarden项目”，批准上述有界代表复测；不包含新增订阅、充值或加油包。当前还没有机器账号令牌/项目ID，真实执行尚未开始。
当前视觉调用未传max_tokens，不能把主分析6000当成视觉也有上限；适配器默认一次HTTP重试也不等于逻辑调用数。真实runner须先落实已选参数，生产参数未改。
45×6000=270,000输出token，对应按量**输出部分**上限¥5.40，未含文本/图像输入，不能当总价。旧视觉169 tokens示例不适用于Step5。金额上限需在请求前落实，usage不明或无法安全继续时保留部分批次并确认。
按量金额未获授权，当前保持Plan通道；结构化批准范围：[budget-proposal.json](budget-proposal.json)。

## 安全接入入口

新增 `eval/model-plan-status.mjs` 固定官方 `GET /step_plan/v1/usage`、无重试且拒绝重定向，仅返回授权/额度必要字段，不输出Key、账号/订阅ID或原错误体。它只查账户条件，不调用推理；Key缺失、HTTP拒绝、未知schema/网络失败均不当额度可用。**4组合成响应检查通过**，无Key fixture退出2且不发请求；真实账户仍未查询。

机器令牌通过可信机制提供给真正执行 `bws` 的云后端后，用限定项目命令：

```bash
bws project get '<VERIPAGE_PROJECT_ID>' --output none
bws run --project-id '<VERIPAGE_PROJECT_ID>' -- 'node eval/model-config-status.mjs'
bws run --project-id '<VERIPAGE_PROJECT_ID>' -- 'node eval/model-plan-status.mjs'
```

Bitwarden项目需有 `VERIPAGE_AGNES_API_KEY`（用于已选Plan的个人平台Key）；非秘密端点/模型按已选配置核对。当前 `BWS_ACCESS_TOKEN` 未进入工具进程，还需VeriPage项目ID（非秘密）或注入完成状态。令牌/Key不放聊天；另一个终端的export不会自动更新已运行后端。后端启动入口未知时先确认部署方式，不猜设置项或自行重启服务。

## 完成、阻塞与操作记录

已交付元数据工具、当前配置缺口、官方费用及待选方案；`.env.example`值、业务端点/模型和生产参数未改。README/model-notes已区分历史与当前配置，修正过时的合并状态、2000预算及原生Function Calling陈述；历史results/knowledge保持。
当前待输入：**向实际云工具后端安全注入BWS_ACCESS_TOKEN，并提供VeriPage项目ID或说明已完成接入。** 通道和有界复测范围已记录，不重复索取相同授权。本轮供应商账户鉴权/推理请求均0，无订阅/试用/加油包/充值或公开部署；R10范围另定，报名材料后置。

- 两次搜索无结果，改从官方首页导航到Markdown文档；www首页没取到可用文本，没有据此判服务不可用。
- Plan订阅页SSR价为“--”，官方Markdown有公开价；未冒充登录/结账页观察。
- 两次说明补丁分别因结束标记/单词上下文不符被预检拒绝，未应用；读取最新文本后分拆补齐并成功，不改配置值。
- 研究子会话只读Plan公开文档；主会话直接核对模型、API价、图片计量与Plan价/用量/Key限制。没有真实模型验证。

证据：[verification.json](verification.json)、[evidence.txt](evidence.txt)。
