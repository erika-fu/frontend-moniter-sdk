# Reporting Pipeline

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
  -> server validation, normalization, and storage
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

Lifecycle listeners are installed lazily on the first queued report and only once per `Window`. The SDK does not use `beforeunload`, periodically flush partial batches, persist the queue, or impose a general queue-size limit. A partial batch can therefore remain in memory until another report, an explicit flush, or a lifecycle event provides a trigger.

`flushReportQueue()` reports whether a non-empty queue was accepted by a transport. It is useful before application-controlled transitions where best-effort delivery should begin immediately.

## 5. Envelope

At flush time, the queued array is wrapped in one protocol envelope:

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

`id` identifies one envelope for tracing and server-side deduplication. `sessionId` is generated lazily and remains stable for the lifetime of the loaded SDK module. `timestamp` and `environment` describe the flush, while module-specific report fields describe the original event.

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

## 7. Delivery and failure semantics

Delivery is best-effort rather than acknowledged:

- JSON serialization failure, missing browser transport, or immediate Beacon rejection returns `false` and leaves the queue intact.
- A Beacon return value of `true` only means the browser accepted the payload for delivery.
- Image success only means `src` was assigned.
- XHR success only means the asynchronous send was scheduled.
- Later network errors and HTTP 4xx/5xx responses are not inspected, retried, or restored to the queue.

The SDK has no timed retry, exponential backoff, durable queue, or delivery acknowledgement. Once a transport accepts or schedules a payload, the in-memory queue is cleared. Lifecycle delivery is therefore also best-effort; Beacon is preferred, while an asynchronous XHR fallback may not complete during page termination.

All queued values must remain JSON-serializable. A value that cannot be serialized prevents that queue snapshot from flushing and may block later reports behind it.

## 8. Replay reporting

Replay uses an additional rrweb buffer before entering the shared reporting queue. It normally retains a bounded pre-error window; when an error occurs, the SDK emits the error with Replay identifiers, flushes the relevant pre-error events, and continues collecting the configured post-error window.

Replay batches bypass ordinary `batchSize` so a coherent replay segment is not split by the general count threshold. Large batches are divided at approximately 512 KiB of serialized item data. Because Replay ultimately uses the shared report queue, a Replay-triggered flush may include ordinary reports already waiting there.

Replay events still held only in the pre-error buffer are not uploaded merely because the page is hidden or unloaded. See [Replay](replay.md) for its lifecycle, privacy controls, and limits.

## 9. Server ingestion

The bundled server:

1. accepts JSON POST bodies or Image-mode query data;
2. validates the protocol envelope and report limits;
3. resolves supported error stacks with uploaded SourceMaps;
4. stores the envelope and normalized event rows transactionally;
5. ignores an already stored envelope `id`, making resubmission of the same envelope idempotent.

A successful versioned request returns HTTP `202` with `{ "status": "accepted" }`. Invalid input returns `400`, oversized reports or Replay-limit violations return `413`, unsupported methods return `405`, and unexpected processing failures return `500`. The default request-size limit is 1 MiB.

For endpoint setup, persistence, SourceMaps, and query APIs, see [Server](server.md).
