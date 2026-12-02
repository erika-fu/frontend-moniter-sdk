# 数据上报链路

本文集中说明 SDK 从采集数据到服务端落库的完整链路，以及 `dispatchReport`、`lazyReportBatch`、`report`、Beacon、XHR、Image 等方法为什么同时存在。各监控模块的数据字段分别见 [Performance](performance.md)、[Behavior](behavior.md)、[Error](error.md) 和 [Replay](replay.md)。

## 1. 总体链路

```text
浏览器事件 / Performance API / rrweb / 框架错误
  -> 各观察器转换为可序列化的领域数据
  -> dispatchReport(data, onReport)              普通报告
     或 dispatchReportBatch(data[], onReport)    Replay 相关事件组
       ├─ 网络出口：缓存 -> flush -> report(batch) -> 上报信封（Envelope）
       │                                      ├─ Image（显式配置）
       │                                      ├─ sendBeacon（默认优先）
       │                                      └─ 原始 XHR（降级）
       ├─ 全局本地出口：subscribe(listener)
       └─ 当前观察器出口：onReport(data)
  -> POST/GET /api/v1/reportData
  -> 服务端校验上报信封、解析错误堆栈、校验 Replay 限制
  -> ReportStore 保存上报信封，并将 data[] 拆成事件记录
```

`init(options)` 只更新全局上报配置，不启动采集。调用 `behavior()`、`performance()`、`error()` 或 `replay()` 后，相应观察器才开始产生数据。

## 2. 采集与统一分发

数据转换由各采集模块在进入上报链路前完成：

- **Behavior**：从 `MouseEvent`、DOM 节点、`Window` 等对象中提取事件类型、标签、尺寸、指定属性和字符串形式的节点路径；
- **Performance**：从 `PerformanceEntry`、资源加载记录、Fetch/XHR 等对象中提取时间、URL、状态码和耗时；
- **Error**：从 `Error`、`PromiseRejectionEvent` 和框架异常中提取消息、堆栈、文件位置和发生时间；
- **Replay**：由 rrweb 将 DOM 与用户交互转换为带时间戳的 `eventWithTime` 数据。

转换结果是仅包含字符串、数字、布尔值、数组和普通字段的可序列化监控数据。随后模块才调用：

```ts
dispatchReport(reportData, onReport);
```

`dispatchReport()` 按顺序执行三条互不替代的路径：

1. `lazyReportBatch(data)`：进入网络上报队列；
2. `notifyReportListeners(data)`：通知所有全局 `subscribe` 订阅者；
3. `onReport(data)`：通知本次观察器自己的回调。

三条路径分别隔离异常，一个订阅者或传输失败不会中断其他路径，也不会影响业务代码。入队时会复制数据，本地订阅者和 `onReport` 接收的则是同一个原始对象，因此本地回调的修改不会污染已经入队的数据。

这一步必须由采集模块完成，因为只有采集模块理解原始对象的业务含义，知道应该保留哪些字段。统一上报模块只负责分发、缓存、封装和传输，不负责解析不同类型的浏览器对象。

原始 DOM、`Window`、`Document`、`Event` 等宿主对象通常还包含大量无关字段、动态状态和循环引用。直接入队会增加内存与传输体积，可能使 `JSON.stringify()` 失败；失败记录会留在共享队列中，并阻塞后续 Behavior、Performance、Error 等报告。因此转换既是数据建模边界，也是上报链路的稳定性要求。

Replay 使用 `dispatchReportBatch(data[])`。它把同一回放片段的相关事件直接加入队列并立即 flush，不受普通 `batchSize` 拆分；单次数据过大时按约 512 KiB 分块。每条 Replay 事件仍会分别通知全局订阅者和 `onReport`。

## 3. 缓存、批量与触发时机

`lazyReportBatch(data)` 的作用是“先暂存，攒够一批再发送”。一条普通报告进入它之后，依次执行：

```text
lazyReportBatch(data)
  │
  ├─ 没有配置 url
  │    └─ 不入队，返回 false
  │
  ├─ 将数据副本加入内存队列
  │
  ├─ 队列数量 < batchSize
  │    └─ 暂不发送，返回 false
  │
  └─ 队列数量 >= batchSize
       └─ flushQueue()
            ├─ 读取整个队列的快照
            ├─ report(batch)：组装 Envelope 并选择传输方式
            ├─ 传输被接受或安排：清空队列，返回 true
            └─ 同步阶段未能发送：保留队列，返回 false
```

这里涉及三个仅供 SDK 内部使用的缓存函数，定义在 `src/cache.ts`：

- `addCache(data)`：复制数据并加入队列，避免调用方后续修改原对象；
- `getCache()`：返回当前队列的副本，供计数和发送使用；
- `clearCache()`：传输被接受或安排后清空队列。

因此 `addCache` 不是另一种上报方式，也不是业务需要调用的 API；它只是 `lazyReportBatch()` 内部的“入队”步骤。

默认 `batchSize` 为 `5`；配置为 `0` 时按 `1` 处理。`lazyReportBatch()` 返回 `false` 不一定表示错误，也可能只是尚未攒够一批。

除了达到 `batchSize`，以下情况也会调用 `flushQueue()`，尝试发送未满批次：

- 页面触发 `pagehide`；
- `document.visibilityState` 变为 `hidden`；
- 业务主动调用 `flushReportQueue()`；
- Replay 调用 `dispatchReportBatch()`。

### `flushReportQueue()` 与 `dispatchReportBatch()`

`flushReportQueue()` 不接收新数据，只要求立即发送共享队列中已经存在的数据，即使数量尚未达到 `batchSize`。它返回 `boolean`：`true` 表示传输已被接受或安排；队列为空或同步阶段未能发送时返回 `false`。

它是包根公开的**命名 API**，适合在业务流程结束等明确时机主动 flush：

```ts
import { flushReportQueue } from "frontend-moniter-sdk";

flushReportQueue();
```

它没有挂到默认导出的 `monitor` 对象上，因此不能写成 `monitor.flushReportQueue()`。

`dispatchReportBatch(data[], onReport?)` 则会接收一组**新数据**，把它们加入共享队列并立即 flush，同时把每条数据分别通知全局订阅者和当前 `onReport`。它主要供 Replay 内部使用，使同一回放片段不被普通 `batchSize` 拆散；批次过大时会按约 512 KiB 分块。

`dispatchReportBatch()` 虽然从 `src/report.ts` 导出，但没有从包根 `src/index.ts` 重新导出。包的 `exports` 也不开放内部路径，因此它是 SDK 内部能力，不是业务侧公共 API。

二者最终都会调用内部的 `flushQueue()`：

```text
flushReportQueue()
  -> 发送队列中已有的数据

dispatchReportBatch(newItems)
  -> 新数据入队 -> 立即发送 -> 逐条通知本地消费者

两者
  -> flushQueue() -> report(batch) -> Envelope -> 具体传输
```

缓存只存在于当前页面的内存中，没有定时重试。同步发送失败时，数据会在当前页面存活期间保留，等待后续入队或显式 flush 再次触发；如果页面已经关闭且浏览器未完成发送，这些数据不会跨页面持久化。

## 4. 上报信封（Envelope）组装

Envelope 原意是“信封”，在这里指发送监控数据时使用的**统一外层结构**。其中 `data` 是信封里的具体监控事件，其他字段相当于信封上的寄件信息，用于说明这些事件来自哪个应用、用户、会话和版本，以及何时、从什么页面发出。

不同类型的 Performance、Behavior、Error 和 Replay 数据都使用同一种 Envelope，服务端因此可以统一校验、归属、去重和存储。

`report(data)` 在真正发送前调用 `createEnvelope(data)`，得到：

```ts
interface ReportEnvelope<T> {
  protocolVersion: 1;
  id: string;
  projectName: string;
  appId: string;
  sessionId: string;
  timestamp: number;
  release: string;
  userId: string;
  user: { id: string };
  environment: {
    url: string;
    userAgent: string;
    language: string;
  };
  data: T;
}
```

观察器正常经过批处理时，`data` 是事件数组。直接调用 `report(data)` 时参数会原样放入 `data`；本仓库服务端要求它是数组，因此直接对接 `/api/v1/reportData` 时应调用 `report([event])`。

`sessionId` 在当前 SDK 模块生命周期内稳定。`id` 在 Envelope 首次创建时生成，并在每一次重试中保持不变，作为服务端幂等键。`timestamp`、`environment.url` 等在 flush 时读取，所以批次跨越 SPA 导航时，它们不一定等于单条事件的发生时间和页面；诊断时应优先使用事件自己的 `startTime`、`pageUrl` 等字段。

## 5. 传输选择

`isImageUpload` 由 SDK 使用方通过 `init()` 或公开的 `setConfig()` 设置，默认值为 `false`：

```ts
monitor.init({
  url: "/api/v1/reportData",
  isImageUpload: true,
});
```

它不是浏览器自动判断的结果，而是调用方显式选择的传输模式。`report()` 的选择顺序如下：

```text
无 url 或非浏览器
  -> false
JSON.stringify(envelope) 失败
  -> false
isImageUpload = true
  -> imgRequest()
否则
  -> beaconRequest()
       ├─ 浏览器接受：true
       └─ 不支持、抛错或拒绝：xhrRequest()
```

### `sendBeacon`

在默认 `isImageUpload: false` 时，Beacon 优先级最高，适合页面隐藏或卸载时发送。`navigator.sendBeacon()` 返回 `true` 只表示浏览器接受了发送任务，不表示服务端已经持久化。

### XHR

Beacon 不可用或返回 `false` 时，使用异步 XHR POST，并设置 `Content-Type: application/json`。浏览器中 XHR 包装通常改写的是 `XMLHttpRequest.prototype.open/send`；业务侧一般是 `new XMLHttpRequest()` 后再调用实例方法，查找会走到原型。

上报侧为了绕过 Performance 的 XHR 监控，不依赖 `init()`，而是在 `src/report.ts` **模块加载时**就把当时的原型方法存进常量：

```ts
const originalOpen = XMLHttpRequest.prototype.open;
const originalSend = XMLHttpRequest.prototype.send;
```

之后 `xhrRequest()` 始终调用这两个常量，不再读取原型上当前的方法。时间顺序是：

```text
1. 业务 import SDK
2. 加载 report.ts → 立刻保存原始 open/send
3. 业务调用 init()
4. 业务调用 performance() / observeXHR()
5. observeXHR 才替换 XMLHttpRequest.prototype.open/send
6. 上报时仍调用第 2 步保存的原始方法
```

这里的「安装之前」指的是 **XHR 监控包装安装之前**，不是业务 `init` 之前。`observeXHR` 只有被调用时才会改写原型，导入模块本身不会包装；因此即使原型后来被换成包装函数，上报仍走最初保存的引用，避免“上报请求又被监控并再次上报”的递归。

XHR 通过 `requestIdleCallback` 调度，旧环境退化为 `setTimeout(..., 0)`。返回 `true` 只表示任务已经安排，后续网络错误不会重新放回已经清空的队列。

### Image

只有调用方显式设置 `isImageUpload: true` 才使用；此时 SDK 强制走 Image，不再尝试 Beacon 或 XHR：

```text
GET <url>?data=<encodeURIComponent(envelope)>
```

Image 模式用于兼容更容易发起图片 GET、只能接收 GET，或不需要读取跨域响应的旧式上报场景。它不代表比 Beacon 更可靠，并且仍可能被页面的 CSP `img-src` 策略拦截。

该模式受 URL 长度限制，载荷还会出现在 URL、代理和访问日志中，不适合 Replay、大批次或敏感数据，不建议作为现代浏览器的默认方案。返回 `true` 仅表示已设置图片 `src`。

### 三种传输方式如何选择

**Image**

- 优点：实现简单；兼容只接收 GET 的旧式打点接口；调用方不需要读取响应。
- 缺点：受 URL 长度限制；数据可能进入代理和访问日志；可能被 CSP `img-src` 拦截；无法确认服务端状态。
- 条件：调用方显式设置 `isImageUpload: true`，并且运行环境提供 `Image`。
- 场景：兼容旧式图片打点接口；不适合 Replay、大批次或敏感数据。

**sendBeacon**

- 优点：专为统计上报设计；异步且不阻塞页面；页面隐藏、跳转或卸载时通常比 XHR 更可靠。
- 缺点：浏览器存在载荷配额；不能读取响应或确认 HTTP 状态；不能自由选择方法和请求头。
- 条件：`isImageUpload: false`，并且浏览器提供 `navigator.sendBeacon()`；浏览器拒绝数据时会返回 `false`。
- 场景：普通 Behavior、Performance、Error 等小型批次，尤其适合页面离开阶段，是本项目的默认首选。

**XHR**

- 优点：使用 POST JSON，没有 Image 的 URL 长度限制；可承载更大的批次；兼容常规 JSON 接口。
- 缺点：页面卸载时可能被取消；当前实现不等待响应、不检查状态码，也没有异步失败重试。
- 条件：未启用 Image，并且 Beacon 不支持、抛错或返回 `false`；模块加载时必须能够取得原始 XHR 方法。
- 场景：Beacon 不可用或拒绝当前载荷时的自动降级。

推荐顺序是：

```text
现代浏览器普通上报
  -> sendBeacon
       └─ 不支持、抛错或拒绝 -> XHR

只接收 GET 的旧式打点接口
  -> 显式配置 isImageUpload: true -> Image
```

当前 SDK 没有“强制使用 XHR”的配置；非 Image 模式总是先尝试 Beacon。

## 6. 为什么上报异常通常不影响业务

正常观察器不会直接调用具体 transport，而是先进入 `dispatchReport()`。该函数使用 `invokeSafely()` 包裹可能失败的分支：

```ts
function invokeSafely(callback: () => void): void {
  try {
    callback();
  } catch {
    // 上报失败不能影响页面业务
  }
}
```

隔离分为三层：

1. **网络分支单独隔离**：`lazyReportBatch(data)` 的缓存、序列化或同步传输异常被捕获，不会阻止本地通知；
2. **订阅者逐个隔离**：每个全局 `subscribe` 监听器分别执行，一个监听器抛错不会影响其他监听器；
3. **局部回调单独隔离**：当前观察器的 `onReport(data)` 抛错不会回传到业务事件处理流程。

```text
dispatchReport(data, onReport)
  ├─ invokeSafely(() => lazyReportBatch(data))
  ├─ 对每个订阅者分别 invokeSafely(listener)
  └─ invokeSafely(() => onReport(data))
```

传输层本身还有额外防护：

- `report()` 在无 URL、非浏览器或 Envelope 序列化失败时返回 `false`；
- `beaconRequest()` 捕获 `sendBeacon` 的同步异常并返回 `false`，随后可降级到 XHR；
- XHR 的异步调度回调通过 `invokeSafely()` 执行；
- `flushQueue()` 只有在传输返回 `true` 后才清空队列，同步失败时保留数据。

这里的保证有明确边界：

- 强异常隔离从 `dispatchReport()` 开始；采集器在此之前访问浏览器宿主 API 的异常不一定被统一捕获；
- 业务直接调用 `report()`、`imgRequest()`、`xhrRequest()` 等底层 API 时，会绕过 `dispatchReport()` 的外层保护，不能假设所有异常都一定被吞掉；
- 返回 `true` 只代表发送被接受或安排，不代表服务端落库成功；后续网络失败不会以异常形式影响业务，但也不会被当前实现自动重试。

因此“上报错误不影响业务”准确地说，是指**各观察器产生的数据经过正常统一分发链路时，上报、订阅和回调的同步异常彼此隔离**，而不是所有公开底层函数在任意调用方式下都绝不抛错。

## 7. 方法分层

### 总调用图

```text
初始化
└─ init(options)
   └─ setConfig(options)
      └─ 更新模块级 config

普通采集
├─ Behavior / Performance / Error 观察器
├─ 将浏览器对象转换为可序列化数据
└─ dispatchReport(data, onReport)
   ├─ invokeSafely
   │  └─ lazyReportBatch(data)
   │     ├─ installLifecycleFlush()
   │     ├─ addCache(data)                 // 复制并入队
   │     ├─ getCache()                     // 检查队列数量
   │     └─ 达到 batchSize
   │        └─ flushQueue()
   ├─ notifyReportListeners(data)
   │  └─ invokeSafely(listener)            // 每个 subscribe 订阅者
   └─ invokeSafely(onReport)               // 当前观察器回调

Replay 采集
└─ dispatchReportBatch(data[], onReport)
   ├─ installLifecycleFlush()
   ├─ serializedBytes(item)                // 按约 512 KiB 控制分块
   ├─ addCache(item)
   ├─ flushQueue()                         // 不等待普通 batchSize
   ├─ notifyReportListeners(item)
   └─ invokeSafely(onReport)

其他 flush 入口
├─ flushReportQueue()                      // 业务主动发送
├─ pagehide                               // 页面即将离开
└─ visibilitychange(hidden)               // 页面进入隐藏
   └─ flushQueue()

统一发送
└─ flushQueue()
   ├─ getCache()                           // 读取队列快照
   ├─ report(batch)
   │  ├─ createEnvelope(batch)
   │  │  ├─ generateUniqueId()
   │  │  └─ getSessionId()
   │  ├─ JSON.stringify(envelope)
   │  ├─ isImageUpload = true
   │  │  └─ imgRequest()                   // GET ?data=...
   │  └─ isImageUpload = false
   │     ├─ isSupportSendBeacon()
   │     ├─ beaconRequest()                // 默认优先
   │     └─ Beacon 失败 -> xhrRequest()
   │        └─ schedule()
   │           └─ 原始 XHR open/send       // POST JSON
   ├─ report 返回 true  -> clearCache()
   └─ report 返回 false -> 保留队列

服务端
├─ GET/POST /api/v1/reportData
├─ 校验 Envelope 和 data[]
├─ Error SourceMap 解析 / Replay 限制校验
└─ ReportStore 保存 Envelope 并拆分事件
```

`report(data)` 也可以被业务直接调用；这条路径从 `report()` 开始，不经过共享队列、`batchSize`、全局订阅者或观察器 `onReport`。

### 函数职责汇总

**配置与入口**

- `init(options)`：SDK 公共初始化入口，只调用 `setConfig()`，不启动观察器。
- `setConfig(options)`：合并已定义的配置字段，如 `url`、`appId`、`batchSize` 和 `isImageUpload`。
- `getReportConfig()` / `resetReportConfig()`：读取配置副本或恢复默认值；当前未从包根导出。

**统一分发与本地通知**

- `dispatchReport(data, onReport?)`：普通报告的总入口，将数据分别交给网络队列、全局订阅和当前回调。
- `dispatchReportBatch(data[], onReport?)`：相关事件组的入口，主要供 Replay 使用，立即入队并 flush。
- `subscribe(listener)`：包根公共 API，用于注册全局本地监听器并返回取消函数。
- `subscribeReports(listener)`：`report.ts` 中实现订阅注册的内部函数。
- `notifyReportListeners(data)`：逐个通知全局订阅者，并通过 `invokeSafely()` 隔离异常。
- `invokeSafely(callback)`：执行回调并吞掉同步异常，是统一分发后的主要隔离边界。

**缓存与批量**

- `lazyReportBatch(data)`：复制并缓存普通报告，达到 `batchSize` 后调用 `flushQueue()`。
- `addCache(data)`：将数据副本加入模块内部队列。
- `getCache()`：返回队列副本，用于计数和组装批次。
- `clearCache()`：传输被接受或安排后清空队列。
- `flushReportQueue()`：包根命名 API，主动发送当前队列，不要求达到 `batchSize`。
- `flushQueue()`：读取队列、调用 `report(batch)`，并根据返回值决定清空还是保留。
- `clearReportQueue()`：直接清空待发送队列；当前未从包根导出。
- `installLifecycleFlush()`：只为当前 `Window` 安装一次 `pagehide`、`visibilitychange`、`online`、`pageshow` 触发器；隐藏/离开时只做不超过 48 KiB 的尽力交接，恢复前台/联网时重试 Outbox。
- `serializedBytes(value)`：估算 Replay 单条数据的序列化字节数，辅助控制分块。

**Envelope**

- `createEnvelope(data)`：给数据添加协议版本、报告 ID、应用、会话、用户、环境和发送时间。
- `generateUniqueId()`：为每个 Envelope 生成去重和追踪 ID。
- `getSessionId()`：惰性生成并复用当前 SDK 模块生命周期的上报会话 ID。

**传输**

- `report(data)`：创建并序列化 Envelope，根据配置选择 Image，或按 Beacon → XHR 降级。
- `isSupportSendBeacon()`：判断当前环境是否提供 `navigator.sendBeacon`。
- `imgRequest(serialized)`：把序列化载荷放进 Image GET 的 `data` 查询参数。
- `beaconRequest(serialized)`：调用 `navigator.sendBeacon()`，并返回浏览器是否接受任务。
- `xhrRequest(serialized)`：使用模块加载时保存的原始 XHR 方法安排 POST。
- `schedule(callback)`：优先通过 `requestIdleCallback` 调度 XHR，不支持时使用 `setTimeout`。

### 包根 API 与内部函数

| 方法 | 包根公开 | 建议使用者 |
| --- | --- | --- |
| `init`、`subscribe`、各观察器 | 是 | 普通业务接入 |
| `setConfig`、`lazyReportBatch`、`flushReportQueue`、`report` | 是，命名导出 | 有明确自定义上报需求的高级调用方 |
| `isSupportSendBeacon`、`beaconRequest`、`xhrRequest`、`imgRequest` | 是，命名导出 | 自定义传输或兼容性处理 |
| `dispatchReport`、`dispatchReportBatch`、`notifyReportListeners` | 否 | SDK 内部采集模块 |
| `flushQueue`、`installLifecycleFlush`、`createEnvelope`、`schedule` | 否 | `report.ts` 内部 |
| `addCache`、`getCache`、`clearCache` | 否 | `cache.ts` 内部 |

这些方法数量较多，是因为它们解决的是不同问题：

- **分发与传输分离**：一次采集可以同时送往网络、全局订阅和模块回调；
- **批量与立即发送分离**：普通指标减少请求数，Replay 保持可播放片段边界；
- **协议与传输分离**：`report` 统一 envelope，三种 transport 负责浏览器兼容和降级；
- **自动与手动分离**：观察器默认走完整链路，高级调用方仍可主动 flush 或直接上报。

通常业务只需使用 `init`、各观察器和可选的 `subscribe`。直接调用 `lazyReportBatch`、`report` 或具体 transport 时，调用方需要自行保证数据可序列化、批次结构正确，并理解其返回值不代表服务端确认。

## 8. 服务端接收与持久确认

推荐上报地址为 `/api/v1/reportData`。服务端同时兼容旧地址 `/reportData`：

1. GET 从 `data` 查询参数读取 Image 载荷，POST 从请求体读取 Beacon/XHR/fetch 载荷；
2. 校验 `data` 必须为数组；版本化接口还要求 `protocolVersion: 1`、非空 `appId` 及完整 envelope 字段；
3. 对 Error 事件按 `release` 和文件信息尝试解析 SourceMap；
4. 对 Replay 校验事件数、时长和存储体积上限；
5. 持久化保存 envelope，并把 `data[]` 拆成可查询事件；已存在的 envelope `id` 会被忽略，不产生重复规范化事件；
6. 版本化接口在**持久接受之后**返回 HTTP `202`：

```json
{ "status": "accepted", "acceptedIds": ["<envelope.id>"] }
```

`status: "accepted"` 保持兼容；`acceptedIds` 列出本次已持久接受的 envelope 标识，包括此前请求已经落库的重复 `id`。缺少非空 `id` 时仍返回 `status: "accepted"` 且 `acceptedIds` 为空数组；需要耐久投递的客户端必须携带稳定 `id`。旧地址 `/reportData` 仍返回 `200` 与纯文本 `ok`。

### 失败语义（SDK 可执行）

| 类别 | HTTP | 响应要点 | SDK 动作 |
| --- | --- | --- | --- |
| 永久拒绝 | `400` | `{ "error": "invalid_report", "message" }` | 不要重试该 envelope；不得当作确认 |
| 永久拒绝 | `413` | `{ "error": "request_too_large" \| "replay_limit_exceeded", "message" }` | 不要重试同一载荷；不得当作确认 |
| 永久拒绝 | `405` | Method Not Allowed | 不要重试该方法 |
| 可重试 | `500` | `{ "error": "internal_server_error", "message" }`，并带 `Retry-After: 5` | 按 `Retry-After`（秒）或指数退避后重试；保留 Outbox |
| 可重试 | 网络超时 / 无响应 | 无确认体 | 视为未确认，保留 Outbox 并重试 |

缺少或非法的 `Retry-After` 时，客户端使用自选指数退避。

### 请求体与投递通道预算

| 通道 | 上限 | 说明 |
| --- | --- | --- |
| 前台普通请求 | 默认 **1 MiB**（`reportMaxBytes`） | 版本化 collector 的请求体上限 |
| 生命周期 Beacon / keepalive | 编码后 **≤ 48 KiB** | 低于浏览器约 64 KiB keepalive 总预算的安全余量 |
| 大型 Replay | **禁止**走 Beacon/keepalive | 仅在前台生命周期内分块发送，并逐块等待确认 |

### 浏览器交接 ≠ 采集端持久化

`sendBeacon` 返回 `true`、keepalive `fetch` 启动、Image 设置 `src`、或 XHR 任务被安排，都只表示浏览器接受了交接，**不等于** collector 已持久化。只有版本化接口返回的确认（`acceptedIds` 中的标识）才允许耐久 Outbox 删除对应记录。普通 Behavior / Performance / Error 批次现已先写入 IndexedDB Outbox，再用前台 `fetch` 投递，仅在收到 `acceptedIds` 命名该 `id` 的确认后删除；Image 模式与 Replay 仍走尽力而为的旧传输。耐久 Outbox 行为见 [telemetry-delivery-architecture](telemetry-delivery-architecture.md)。

### 自动重试与生命周期交接

SDK 对待投递的普通报告 Outbox 记录自动、透明地重试，无需业务调用：

| 触发 | 行为 |
| --- | --- |
| `init()`（SDK 启动） | 恢复上次页面遗留的待投递记录 |
| `online` | 立即重试，**忽略**客户端退避；服务端 `Retry-After` 仍然生效 |
| `visibilitychange` → `visible` / `pageshow` | 重试已到期的记录 |
| 退避/`Retry-After` 到期 | 单个定时器对最早到期记录触发重试 |

- 可重试失败（网络错误、超时、`408`、`429`、`5xx`、缺失/不匹配的确认）使用有界指数退避并加抖动：第 *n* 次延迟在 `[ceil/2, ceil]` 内，`ceil = min(5 分钟, 1 秒 × 2^(n-1))`。服务端给出 `Retry-After`（秒或 HTTP 日期）时按其执行，最长 1 小时、最短 1 秒。
- 永久拒绝（其他 `4xx`，以及没有确认能力的 `2xx` 旧接口）不再重试：记录标记为 `rejected` 并保留以便诊断，同时计入 `getDeliveryHealth().permanentRejections`。
- `visibilitychange` → `hidden` 与 `pagehide` 只从待投递记录中按时间顺序挑选总计 **≤ 48 KiB** 的载荷，优先用 `fetch(..., { keepalive: true })`，不支持时用 `sendBeacon`。Beacon 返回 `true` 或 keepalive 已发出**都不会**删除记录；只有页面仍存活时收到有效 `acceptedIds` 确认才删除，否则下次前台重试。超出预算的记录和大型 Replay 留在 Outbox 等待前台投递。
- IndexedDB 不可用或写入失败时，SDK 退化为**有界内存**尽力而为通道（最多 20 条 / 1 MiB，超出丢弃最旧并计数），并通过 `degraded: true` 明示不再具备耐久性。

`getDeliveryHealth()` 返回：`pendingRecords`、`pendingBytes`、`rejectedRecords`、`retryCount`、`lastAckLatencyMs`、`permanentRejections`、`lastRejection`、`persistenceFailures`、`degraded`、`memoryFallbackRecords`、`droppedMemoryRecords`。

## 9. 最小配置

```ts
import monitor, { flushReportQueue } from "frontend-moniter-sdk";

monitor.init({
  url: "/api/v1/reportData",
  projectName: "storefront",
  appId: "web",
  userId: "user-1",
  release: "2026.10.26",
  batchSize: 5,
});

monitor.behavior();
monitor.performance();
monitor.error();

// 可选：关键流程结束时发送尚未满批次的数据。
flushReportQueue();
```

---

# Reporting Pipeline (English)

This document explains how collected monitoring data moves from an observer to the monitoring server. Module-specific fields are documented separately in [Behavior](behavior.md), [Performance](performance.md), [Error](error.md), and [Replay](replay.md).

## 1. Overview

```text
Browser event or API result
  -> observeXxx normalizes it into a plain report object
  -> dispatchReport(data, onReport)
       1. queue it for network reporting
       2. notify global subscribers
       3. invoke the observer-local callback
  -> flush the queue when a trigger is reached
  -> create a protocol v1 envelope
  -> Image GET, Beacon, or XHR POST
  -> server validation, durable storage, acknowledgement
```

Each branch of `dispatchReport` is isolated with `try/catch`. A transport or consumer exception therefore does not propagate into application code or prevent the other consumers from running.

`init()` only updates reporting configuration; it does not start any observer. Applications should initialize the SDK before starting behavior, performance, error, or replay observation.

## 2. Configuration

```ts
monitor.init({
  url: "https://monitor.example.com/api/v1/reportData",
  projectName: "storefront",
  appId: "web",
  userId: "user-1",
  release: "web@2026.10.26",
  batchSize: 5,
  isImageUpload: false,
});
```

| Option | Default | Purpose |
| --- | --- | --- |
| `url` | `""` | Report endpoint. No network data is queued when it is empty. |
| `projectName` | `""` | Project identity added to every envelope. |
| `appId` | `""` | Application identity added to every envelope. |
| `userId` | `""` | Application-provided user identity. |
| `release` | `""` | Release identity, also used for server-side SourceMap resolution. |
| `batchSize` | `5` | Number of ordinary reports required to trigger a flush. Zero is treated as one report per batch. |
| `isImageUpload` | `false` | Use an Image GET request instead of Beacon/XHR. |

Configuration updates only the supplied fields. Identity and environment fields are read when a queue is flushed, so a batch uses the configuration and page environment current at flush time rather than values snapshotted when each item was collected.

## 3. Collection and local delivery

Observers convert browser-owned values into JSON-compatible report objects before dispatch. For example, DOM event paths become string arrays, Fetch/XHR outcomes become normalized request records, and errors may be enriched with release and Replay context.

A report then has three destinations, in this order:

1. `lazyReportBatch(data)` queues a copy for network delivery when `url` is configured.
2. `subscribe(listener)` notifies every global subscriber with the original single report.
3. The observer's optional `onReport` callback receives that same single report.

Without a configured `url`, network queuing is skipped, but subscribers and local callbacks still run. The queue clones values when writing and reading so later consumer mutations do not change the queued copy.

## 4. Queue and flush triggers

Ordinary behavior, performance, and error reports share one in-memory queue. The queue is flushed when any of the following occurs:

- its length reaches `batchSize`;
- the application calls `flushReportQueue()`;
- the page emits `pagehide`;
- document visibility changes to `hidden`;
- a Replay batch forces a shared-queue flush.

Lifecycle listeners (`pagehide`, `visibilitychange`, `online`, `pageshow`) are installed by `init()` or lazily on the first queued report, once per `Window`. The SDK does not use `beforeunload` or periodically flush partial batches. Staged reports become durable Outbox records; see the retry and lifecycle section in §7. A partial batch can therefore remain in memory until another report, an explicit flush, or a lifecycle event provides a trigger.

`flushReportQueue()` reports whether a non-empty queue was accepted by a transport. It is useful before application-controlled transitions where best-effort delivery should begin immediately.

## 5. Envelope

At flush time, the queued array is wrapped in one protocol envelope (same `ReportEnvelope` shape as above). `id` identifies one envelope for tracing and server-side idempotency; it is stable from first creation through every retry. `sessionId` is generated lazily and remains stable for the lifetime of the loaded SDK module. `timestamp` and `environment` describe the flush, while module-specific report fields describe the original event.

The public `report(data)` function can envelope any JSON-serializable value. Normal observers send an array because the bundled server requires `data` to be an array.

## 6. Transport selection

The SDK serializes the envelope once and selects a transport as follows:

```text
isImageUpload = true
  -> Image.src = <url>?data=<encoded envelope>

otherwise
  -> navigator.sendBeacon(url, envelope)
  -> if unsupported, throws, or returns false: XHR POST fallback
```

XHR sends `Content-Type: application/json` during an idle callback with a three-second timeout, or with `setTimeout(0)` where idle callbacks are unavailable. The SDK retains the original `XMLHttpRequest.open` and `send` methods before instrumentation so its own upload is not collected as an application request.

The recommended endpoint is `POST /api/v1/reportData`; Image mode can use `GET /api/v1/reportData?data=...`. The bundled server also supports the legacy `/reportData` routes.

## 7. Delivery and acknowledgement semantics

Browser handoff is not collector persistence:

- JSON serialization failure, missing browser transport, or immediate Beacon rejection returns `false` and leaves the in-memory queue intact.
- A Beacon return value of `true` only means the browser accepted the payload for delivery.
- Image success only means `src` was assigned.
- XHR success only means the asynchronous send was scheduled.
- Only a versioned collector acknowledgement naming an envelope id permits durable Outbox deletion of that id.

Normal Behavior, Performance, and Error batches are now persisted to an IndexedDB Outbox before foreground `fetch` delivery, and are deleted only after an acknowledgement whose `acceptedIds` names the envelope `id`. Image mode and Replay still use the legacy best-effort transport. Durable Outbox behavior is specified in [telemetry-delivery-architecture](telemetry-delivery-architecture.md).

### Automatic retries and lifecycle handoff

Pending normal-report Outbox records are retried transparently:

| Trigger | Behaviour |
| --- | --- |
| `init()` (SDK startup) | Resumes records left pending by an earlier page load |
| `online` | Retries immediately, **skipping** client backoff; server `Retry-After` still applies |
| `visibilitychange` to `visible` / `pageshow` | Retries records whose delay has expired |
| Backoff or `Retry-After` expiry | One timer fires for the earliest due record |

- Retryable failures (network error, timeout, `408`, `429`, `5xx`, a missing or non-matching acknowledgement) use bounded exponential backoff with jitter: attempt *n* waits a uniform delay in `[ceil/2, ceil]` where `ceil = min(5 min, 1 s × 2^(n-1))`. A server `Retry-After` (seconds or HTTP date) is used as given, clamped to 1 s – 1 h.
- Permanent rejections (other `4xx`, and a `2xx` from a legacy endpoint that cannot acknowledge) are not retried. The record is marked `rejected`, kept for diagnostics, and counted in `getDeliveryHealth().permanentRejections`.
- `visibilitychange` to `hidden` and `pagehide` select pending records oldest-first within a combined **48 KiB** budget and hand them to `fetch(..., { keepalive: true })`, or `sendBeacon` when `fetch` is unavailable. Beacon acceptance or a started keepalive request never deletes a record; only a valid `acceptedIds` acknowledgement observed while the page is still alive does. Records over budget, and Replay data, wait for foreground delivery.
- When IndexedDB is unavailable or a write fails, the SDK falls back to a **bounded in-memory** best-effort lane (20 records / 1 MiB; the oldest is dropped and counted) and reports `degraded: true` rather than claiming durability.

`getDeliveryHealth()` returns `pendingRecords`, `pendingBytes`, `rejectedRecords`, `retryCount`, `lastAckLatencyMs`, `permanentRejections`, `lastRejection`, `persistenceFailures`, `degraded`, `memoryFallbackRecords`, and `droppedMemoryRecords`.

### Collector acknowledgement

After durable acceptance, `POST`/`GET /api/v1/reportData` returns HTTP `202`:

```json
{ "status": "accepted", "acceptedIds": ["<envelope.id>"] }
```

Duplicate resubmission of an already stored `id` still returns `202` with that id in `acceptedIds` and does not create duplicate normalized events. Legacy `/reportData` remains `200` with plain-text `ok`. Clients that only inspect `status` remain compatible.

### Failure classes

| Class | HTTP | Body / headers | Client action |
| --- | --- | --- | --- |
| Permanent | `400` | `{ "error": "invalid_report", "message" }` | Do not retry; not an acknowledgement |
| Permanent | `413` | `{ "error": "request_too_large" \| "replay_limit_exceeded", "message" }` | Do not retry the same payload; not an acknowledgement |
| Permanent | `405` | Method Not Allowed | Do not retry that method |
| Retryable | `500` | `{ "error": "internal_server_error", "message" }` plus `Retry-After: 5` | Retry after the delay (or exponential backoff if the header is absent/invalid); keep Outbox records |
| Retryable | network / timeout | no acknowledgement body | Treat as unacknowledged; keep Outbox records and retry |

### Size lanes

| Lane | Limit | Rule |
| --- | --- | --- |
| Foreground collector body | **1 MiB** default (`reportMaxBytes`) | Ordinary versioned requests |
| Lifecycle Beacon / keepalive | **≤ 48 KiB** encoded | Safety margin under the ~64 KiB keepalive budget |
| Large Replay | **excluded** from Beacon/keepalive | Send only during normal page lifetime as independently acknowledged chunks |

## 8. Replay reporting

Replay uses an additional rrweb buffer before entering the shared reporting queue. It normally retains a bounded pre-error window; when an error occurs, the SDK emits the error with Replay identifiers, flushes the relevant pre-error events, and continues collecting the configured post-error window.

Replay batches bypass ordinary `batchSize` so a coherent replay segment is not split by the general count threshold. Large batches are divided at approximately 512 KiB of serialized item data. Because Replay ultimately uses the shared report queue, a Replay-triggered flush may include ordinary reports already waiting there.

Replay events still held only in the pre-error buffer are not uploaded merely because the page is hidden or unloaded. Large Replay payloads must not use Beacon/keepalive; see [Replay](replay.md) for lifecycle, privacy controls, and limits.

## 9. Server ingestion

The bundled server:

1. accepts JSON POST bodies or Image-mode query data;
2. validates the protocol envelope and report limits;
3. resolves supported error stacks with uploaded SourceMaps;
4. stores the envelope and normalized event rows transactionally;
5. ignores an already stored envelope `id`, making resubmission of the same envelope idempotent;
6. acknowledges durably accepted ids as `{ "status": "accepted", "acceptedIds": [...] }` on the versioned endpoint.

Invalid input returns `400`, oversized reports or Replay-limit violations return `413`, unsupported methods return `405`, and unexpected processing failures return `500` with `Retry-After: 5`. The default request-size limit is 1 MiB.
