# 模型端点说明与实测记录

> 仓库示例与历史端点（2026-10-30）：**StepFun**（OpenAI 兼容协议）
> - Base URL：`https://api.stepfun.com/step_plan/v1`（`lib/models.ts` 在其后拼接 `/chat/completions`）
> - 模型：`step-5-preview`（文本补全 / 视觉 `image_url` / 工具调用 / 流式 SSE）
> - 环境变量名保持历史命名 `VERIPAGE_AGNES_*`；Key 使用受控 `.env` 或限定项目的运行时注入。

## 2026-11-11 当前核对

当前云会话按 Next 生产环境加载规则未发现项目端点、模型或 API Key；这不判断用户 Windows/其他部署环境是否已配置。鉴权、余额与真实模型效果均未验证。`node eval/model-config-status.mjs` 仅输出非秘密元数据，不发网络请求。

官方仍公布 `step-5-preview` 的图片/视频/文本能力；按量 `/v1` 的输入未缓存/缓存/输出分别为 **¥7 / ¥0.70 / ¥20 每百万 token**（部分老账户缓存价另有规则）。Step Plan 的 `/step_plan/v1` 扣套餐额度，两通道不可混作同一费用来源。
官方接入使用平台个人 API Key，未要求独立 Plan Key；**组织项目 Key 不支持 Step Plan**。Bitwarden 的项目只是凭据注入范围，与 StepFun 的组织项目 Key 不是同一个概念。401 不自动切换计费通道。

用户已选择现有Step Plan额度与Bitwarden项目，范围为先1例、最多9例/45推理请求、显式6000输出上限及关闭自动HTTP重试，不含购买/充值。当前工具进程缺BWS机器访问令牌、项目ID尚未提供，认证与真实调用待安全接入。当前生产视觉调用未传 `max_tokens`，真实runner须落实已选参数，不能据主分析器6000预算假设视觉也有上限。
来源与完整待选方案见 [D4 条件核对](readiness/2026-11-11/rounds/13-model-conditions/REPORT.md)。

## 端点切换记录（2026-10-30）

| 项 | 原（2026-10-29 实测） | 现（2026-10-30 起） |
|---|---|---|
| 端点 | `https://api.agnes-ai.cn/v1` | `https://api.stepfun.com/step_plan/v1` |
| 模型 | `agnes-2.5-flash` / `agnes-2.5-pro` | `step-5-preview`（文本/视觉/预留三者同名） |
| 协议 | OpenAI 兼容 | OpenAI 兼容（不变） |

- **切换不动代码**：`lib/models.ts` 只依赖 OpenAI 兼容协议（Bearer 认证 + `/chat/completions` + 标准 SSE chunk + `image_url` 视觉输入），端点与模型全部走环境变量，换端点不需要改任何源码。
- **变量名不改名**（仍为 `VERIPAGE_AGNES_*`）：在飞分支（P1/P2/P3）都在用旧名，此时改名会给跨分支合并制造冲突；名字里的 "AGNES" 只是历史命名，`.env.example` 注释与 README 均已注明实际端点是 StepFun。
- **任何 OpenAI 兼容端点都可替换**（包括换回 Agnes）：只改 `.env` 的 `VERIPAGE_AGNES_BASE_URL` / `VERIPAGE_AGNES_API_KEY` / `VERIPAGE_TEXT_MODEL` / `VERIPAGE_VISION_MODEL` / `VERIPAGE_PRO_MODEL`。

## StepFun 端点的实测证据

- **历史 W3（2026-10-30）**：已合并的61样本三组/两消融记录保留在 `eval/experiments/results/`，声明使用 StepFun、`step-5-preview`、prompt1.1.0；旧数据未记录受测 SHA，不能作为当前修复版复测。
- **历史预算限制**：2000预算试跑中 C 有9次 length 调用，涉及5例，4例最终解析失败；B有1次 length 且该例解析失败。全量五组显式统一6000；当前主分析默认6000且可配置，不再把原2000硬编码写成现状。详见历史报告 §0.5 及当前运行器说明。

## 历史实测：Agnes 端点（2026-10-29，保留作能力基线与方法论）

> 以下矩阵是切换前对特定端点/模型的能力实测，仅支持当时的选型证据；其他端点/模型仍需各自验证，不能仅凭 OpenAI 兼容协议推广能力。
> 可复跑：`node --env-file=.env eval/env-check.mjs`

### 结论矩阵（agnes-2.5-flash）

| 能力 | 结果 | 证据 |
|---|---|---|
| 文本补全 | ✅ 200 | 回复"正常" |
| 流式 SSE | ✅ 200 | 首帧 `data: {"object":"chat.completion.chunk",...}`，标准 OpenAI chunk 格式 |
| Function Calling | ✅ 200 | 正确返回 `tool_calls`，参数 `{"city":"北京"}` 与 schema 吻合 |
| 视觉输入（image_url） | ✅ 200 | 1×1 红色像素图正确识别为"红色" |

**一个模型同时覆盖文本 + 视觉 + 工具调用 + 流式，无需任何降级方案。**

### 模型可用性（Agnes 侧历史状态）

| 模型 | 状态 |
|---|---|
| agnes-2.5-flash | ✅ 主力（文本/视觉/工具/流式全通过） |
| agnes-2.5-pro | 待验证（预留复杂判断场景，未测） |
| agnes-3.0-flash | ❌ 当时不可用（网关报"无效的令牌"或挂起；同 key 在 2.5-flash 上正常，判定为模型权限/稳定性问题，非 key 问题） |
| agnes-image-2.5-flash | 生图模型（非本项目所需，未测） |

### 历史选型设想与当前实现

1. **能力与生产实现分开**：历史模型可返回 tool_calls；当前产品采用宿主阶段编排与有界知识补证，尚非自由原生 Function Calling。视觉通过 `image_url` 输入，能力以具体模型为准。
2. **前端流式**：标准 SSE chunk，可直接对接 `app/api/scan` 的流式响应。
3. 密钥经 `VERIPAGE_` 前缀环境变量注入（见下）。

## 踩坑记录：环境变量前缀冲突

本机 shell 已存在全局 `AGNES_API_KEY`（Yan Agent 内部视觉中继使用，`cpk-` 前缀、指向另一主机）。Node 的 `--env-file` **不覆盖已存在的环境变量**，导致脚本误用全局 key 报 401"无效的令牌"。

**约定：项目模型变量使用 `VERIPAGE_` 前缀**，减少与宿主通用变量撞名；既有进程变量仍有加载优先级，应以当前启动上下文的元数据和已选通道核对，不能据前缀推断已连接或已鉴权。
