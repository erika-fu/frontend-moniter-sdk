# 错误回放前后窗口

调研问题：错误回放里，错误前、错误后各留多少秒合适。

结论先写在这里。不要做成对称窗口。

- 错误前：可播放增量 **30 秒**，上限 **60 秒**。播放起点必须是这窗口内的一次 FullSnapshot，不能从进页面的第一张快照起算。
- 错误后：空闲 **120 秒**再结束，硬顶 **180 秒**。空闲只看点击、输入、导航，不看鼠标移动。现在的 30 秒空闲太短，5 分钟硬顶对「只为这一次错误留证」偏长。

## 现在为什么会觉得前面长、后面短

已落地的默认值在 `src/replay/index.ts`：

- `preErrorDuration` = 30 秒（同时作为 `checkoutEveryNms`）
- `postErrorDuration` = 3 分钟
- `postErrorIdleTimeout` = 120 秒

Checkout Meta 会替换 `bootstrapEvents`、清掉旧 `snapshot` 与增量缓冲，并把 `session.startedAt` / `startTime` 重锚到该窗口，使 `replayOffset` 与服务端 `duration` 从可播放片段起算，而不是从进页第一张快照起算。错误后继续录制期间的 checkout 直接进上报流，不重锚时钟。

未改：空闲仍按「任意 rrweb 事件」重置（含 mousemove）；meaningful-idle（只认点击/输入/导航）留待后续。

## 一手来源

| 来源 | 错误前 | 错误后 | 出处 |
| --- | --- | --- | --- |
| Sentry Replay | 内存里保留最近约 60 秒；buffer 模式强制 `checkoutEveryNms = 60_000` | 命中错误后改为持续录制。5 分钟没有点击、输入或导航就暂停；会话最长 60 分钟 | [Understanding Sessions](https://docs.sentry.io/platforms/javascript/session-replay/understanding-sessions/)，[Configuration](https://docs.sentry.io/platforms/javascript/session-replay/configuration/)（`replaysOnErrorSampleRate`：错误前最多一分钟，之后录到会话结束），[constants.ts](https://github.com/getsentry/sentry-javascript/blob/master/packages/replay-internal/src/constants.ts) 的 `BUFFER_CHECKOUT_TIME`、`SESSION_IDLE_PAUSE_DURATION`、`MAX_REPLAY_DURATION`，[replay.ts](https://github.com/getsentry/sentry-javascript/blob/master/packages/replay-internal/src/replay.ts) 里 buffer 模式覆盖 `checkoutEveryNms` 的注释 |
| PostHog | 等触发时每分钟一张全量快照，只保留最近一张快照之后的数据，所以错误前是 **0–60 秒**，取决于快照落点 | 触发之后录到本次会话结束 | [How to control which sessions you record](https://posthog.com/docs/session-replay/how-to-control-which-sessions-you-record) 的 “How the trigger buffer works” |
| Datadog Error Tracking Replay Snippets | 错误前 **15 秒** | 错误后 **15 秒** | [Error Tracking Replay Snippets](https://docs.datadoghq.com/error_tracking/frontend/replay_errors/)。这是挂在全量 Session Replay 上的预览剪辑，不是缓冲本身 |
| rrweb | 增量链不能精确截「最后 N 毫秒」。要用 `checkoutEveryNms` 周期打全量快照，保留最近一段才播得出来 | 文档示例是每 5 分钟 checkout，用来切存储，不是错误窗口建议 | [rrweb Guide — Checkout](https://rrweb.com/docs/guide) |

Sentry 用 60 秒回答「出错前这一分钟用户做了什么」，并用 checkout 让可播放片段从最近的快照开始，而不是从页面打开开始。PostHog 明确写了：快照若刚好在触发前 5 秒，就只能看到约 5 秒。Datadog 的 15 秒 + 15 秒只够看报错那一下，他们的完整会话是另外录的。

## 建议怎么取

错误前要回答的是「哪一下操作触发的」。一次点击、一次提交，或填完一个短表单再提交，通常落在最后 15–30 秒。60 秒是 Sentry / PostHog 的上限，适合作为缓冲天花板；默认播放用 30 秒更接近「看完触发动作」，也符合现在「前面太长」的反馈。

错误后要回答的是「用户发现了没有、有没有重试或离开」。读完报错再点一次，常常超过 30 秒。Sentry 因此用 5 分钟无意义交互才暂停。本 SDK 只在出错时上传，服务端还有单片段 1000 个事件、5 MiB、30 分钟的上限，不必照搬 5 分钟到 60 分钟的整段会话。120 秒空闲能接住「看完错误再操作」，180 秒硬顶能挡住一次错误拖成一场长会话。

空闲不能定义成「任意 rrweb 事件」。当前 `mousemove: true`，鼠标一动就会把 30 秒空闲不断重置；鼠标停下，片段又马上结束。Sentry 的 5 分钟暂停只认点击、文本输入和导航。
