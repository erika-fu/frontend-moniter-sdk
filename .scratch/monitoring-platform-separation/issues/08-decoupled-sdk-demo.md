# 08: 将 demo 收敛为独立 SDK 场景实验台

**What to build:** 让 demo 只展示 SDK 接入并产生可验证的监控事件，所有数据查看、Source Map 管理和回放播放都在独立 platform 中完成。

**Blocked by:** 03/交付错误聚合、详情与状态管理; 06/交付性能分析; 07/交付会话回放.

**Status:** ready-for-agent

- [ ] demo 不再包含报告 store、监控统计、报告列表、Source Map 上传、堆栈解析或回放播放器。
- [ ] demo 保留清晰的 SDK 初始化，并可通过环境配置连接独立 server。
- [ ] demo 可触发页面访问、点击、路由切换、Fetch/XHR 成功与失败、资源异常、JavaScript、Promise 和 Vue 异常。
- [ ] demo 可显式开始和停止录屏，并产生可在 platform 播放的会话。
- [ ] 每种场景都能在 platform 的对应视图中查到，不依赖 demo 页面内存订阅。
- [ ] demo 的类型检查、生产构建和关键触发行为测试通过。
