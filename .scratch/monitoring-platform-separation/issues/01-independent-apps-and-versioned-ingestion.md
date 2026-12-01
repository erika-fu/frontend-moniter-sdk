# 01: 建立独立应用骨架与版本化上报协议

**What to build:** 让 SDK、server、platform 和 demo 成为边界清晰、可独立启动的应用，并让 demo 能通过版本化协议向 server 完成一次上报。升级期间，现有协议仍可被接收。

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] SDK、server、platform 和 demo 均有独立的开发、类型检查和生产构建入口，仓库提供统一的工作区命令。
- [ ] 新上报包含协议版本、稳定应用 ID、会话 ID、客户端时间、发布版本、用户信息和环境信息。
- [ ] 服务端能规范化接收新旧两种信封，并对缺少稳定应用 ID 或数据格式错误的请求返回明确的 4xx 响应。
- [ ] 合法上报返回 `202 Accepted`，健康检查和 API 版本边界可独立验证。
- [ ] 现有 SDK 公开 API 和既有测试保持兼容。
