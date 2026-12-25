# 生产同步记录：`0531c84`

北京时间 2026-12-25 20:01，评测应用已由 `b9b0485` 切到 `0531c8483f0d8a0d7275c5041c0c2e90fa956893`。切换后核对 GitHub 的 `main` 和 `deploy/public-prep-2026-11-14`，均指向这一提交。

本次更新发布材料与评测记录，应用源码、依赖锁文件和代理模板均未变化。应用在独立 release 使用 Node `22.23.3` / pnpm `11.21.0` 按锁文件从该提交构建；生产进程实际工作目录对应新 checkout，Build ID 为 `pTTIlcRH2rjlI4EJaPt-k`，Next.js 仍为 `16.4.6`。此前 [b9b0485 release](./2026-12-24-production-deployment-b9b0485.md) 保留。已安装的 Caddy 配置与该提交的模板一致，沿用运行中的代理。

- 生产构建（含 TypeScript）、API 运行时追踪和公网 JS 的私密配置检查通过；视觉回归 72 项通过。
- [公网评测登录](https://43.136.20.106/login) 可用，使用现有评测账号实际登录、打开首页和退出通过；未登录扫描返回 401。
- 从公网取得[新 Build ID 的 manifest](https://43.136.20.106/_next/static/pTTIlcRH2rjlI4EJaPt-k/_buildManifest.js)，与该 release 的本地构建产物逐字节一致。
- 首次 Git 拉取超时，按固定 SHA 重试成功。应用重启后第一次本机连接早于端口就绪，重试后本机与公网检查均通过。`systemd-analyze verify` 已通过，保留主机既有的其他服务 PIDFile 路径提示。
