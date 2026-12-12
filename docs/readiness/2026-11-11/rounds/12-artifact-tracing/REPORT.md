# D6 / R15：输出文件追踪实查与运行验证

> 2026-11-11；HEAD `dcd5fe7f01a09fc00ec6504ae1857b7a6500bec7`。
> 基于当前未提交工作区，保留前轮成果。用户中断后从已完成的清单对照、16/35 项检查继续收尾，没有重跑这些已通过内容。**R15 已关闭。**

## 1. 基线事实与最小修正

当前 Next **16.4.3** 构建诊断明确指出 `FileArtifactStore.save` 的动态 `path.join` 导致整项目追踪。实际 NFT 清单也含非运行所需的 Git、文档、评测及源码，不只是警告文字。

临时产物在请求执行时创建：私有 `mkdtemp` 根目录、随机 UUID 文件、进程内会话/产物注册表；不能把构建时已有文件当作启动数据。唯一产品改动是：

```ts
// Generated in private runtime storage; these files are not deployment assets.
filePath = path.join(/* turbopackIgnore: true */ root, `${id}.${extension}`);
```

标注采用本版本编译诊断明确建议的 `path.join(/*turbopackIgnore: true*/ ...)` 用法。未调整 Next 全局 excludes/includes、存储路径、权限、会话、配额或清理逻辑；未改 Docker 配置。
输出语义另依据安装包文档 `next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/output.md`：NFT 的文件路径相对清单，用于部署复制，包含依赖和 fs 访问分析结果。一般 import magic-comment 文档没有被冒充成 FS 标注依据。

## 2. 实际清单对照

| NFT | 修前条目 | 修后条目 | 修前引用文件字节 | 修后引用文件字节 |
| --- | ---: | ---: | ---: | ---: |
| `/api/scan` | 843 | 214 | 23,755,526 | 13,566,547 |
| `/api/scans/[id]/artifacts/[artifactId]` | 744 | 115 | 11,878,687 | 1,689,708 |
| 全部 trace 的去重路径并集 | 1,742 | 1,113 | 56,785,259 | 46,596,280 |

- 两条相关路由各移除 **629** 条路径；修前分别包含 `.git` 246、docs 125、eval 188 等，修后上述类别为0。
- 第三方 `node_modules/` 依赖路径集合没有增删。根目录 `knowledge/*.json` 不再随整项目拖入，但 **3 份生成后 `.next/server/assets/*.json`** 名称集合保持，未丢知识数据；没有为此加重复 includes。
- 新构建无原 whole-project 警告，清单无缺失文件；私有 `.env` 路径未出现在这份对照中。未读取 Git 对象/配置或其他被追踪文件的内容，不由此作敏感内容审计结论。
- 字节数为每个归一化引用路径的 `stat` 大小之和，**不是压缩包或 Docker 镜像大小**。当前 Docker 仍复制整个 builder `/app`，本轮没有构建镜像或改变复制策略。

原始路径元数据：[before.json](before.json)、[after.json](after.json)；关系断言与摘要：[comparison.json](comparison.json)。复现用[只读清单脚本](checks/trace-inventory.mjs)，只读 NFT/package 元数据与 stat，不读取被追踪文件正文。

## 3. 运行行为验证

| 检查 | 结果 | 证明范围 |
| --- | --- | --- |
| 编译类 / 真实生产 HTTP | **16 项通过** | 当前 `next start` 构建中的类、PNG/TXT读写、权限、过期、清理和实际 GET |
| `artifact-store.smoke.ts` | **35 项通过** | 原源码级会话/路由/取消回收、尺寸、容量、文件权限等 |
| TypeScript / 全量 ESLint / 构建 | 通过 | 产品标注与测试；原警告消失 |
| NFT 关系、diff-check、资料保留、JSON/链接 | 通过 | 必要资产未被裁掉，历史数据和用户资料未改 |

新增生产验证并未在 preload 导入源码存储类：

1. 仅在自有测试进程安装 global setter，捕获**实际生产路由初始化**的存储实例；隔离构造器来自该实例的 compiled constructor。
2. 在独占临时根目录实际写入 PNG/TXT、比对字节、检查目录0700/文件0600、错误 token/跨任务拒绝、remove 文件消失；注入时钟后 TTL 清理实际删除文件并撤销读取。
3. 同一个生产共享实例种入合成产物，随后通过真实本机 HTTP GET 验证精确字节、类型/文件名、private no-store/same-origin/nosniff、无/错 cookie、跨 task、remove 后404。
4. 实际加载编译后的 scan 路由并提交会先被拒绝的私有 IP 字面量：知识版本可读、采集/视觉/分析均 skipped。没有访问该目标或调用模型；它不是 R10 完整连接/进程隔离验证。
5. 随机测试会话凭据经私有 IPC 交接并用于自有 loopback HTTP，未打印到日志或报告。旧日志尾句“credentials remained in IPC”指未写 stdout，当前脚本已改为准确的“synthetic session tokens not printed”；没有因此重跑已完成检查。

基线编译类14项/源码35项通过；修改后同样通过，补足知识资产/阻断路径检查后最终16项通过。全部阶段日志见 [evidence.txt](evidence.txt)，结构记录见 [verification.json](verification.json)。

运行命令（先 build，从项目根目录执行）：

```bash
TMPDIR=/tmp/opencode node eval/artifact-build.e2e.mjs
TMPDIR=/tmp/opencode node --experimental-strip-types eval/artifact-store.smoke.ts
```

只读复查确认标注依据、必要知识资产、编译类/生产实例/HTTP 关系和凭据日志边界，未发现可靠的新回归；复查未独立重跑。源码/编译产物/实际 HTTP 的结果分别保留，没有仅凭干净构建日志放行。

## 4. 边界与接续

本轮无真实业务模型、不可信目标访问、新依赖、镜像构建、公开预览或部署，也没有主仓库提交/推送。全套 UI 119 项与前轮 SSE/D4 结果沿用，没有重复无关验收。
NFT 收窄只支持本地输出依赖与上述运行行为，不证明镜像已缩小或曾有公开泄露。R10 的公开/受控范围与隔离继续按目标环境验收。

下一步先免费、只读核对 D4 端点/认证条件与当期价格，再提出明确预算选择；真实推理待预算明确。报名材料仍后置。

## 5. 原生回执交接

中断后本次手动收尾调用 `workflow report`，接口返回 `A delivered goal round is required for a report`，未接收该轮原生报告。已调用 `resume` 并登记 `resume_pending`，没有循环重试。
实际代码、清单对照、已完成检查和 D4 接续点已保存。本轮文件与任务检查点用于校正仍指向 R15 的旧原生 nextAction，恢复后不重复已完成验证。
