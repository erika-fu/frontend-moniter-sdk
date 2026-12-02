# Enterprise Frontend Telemetry Delivery Architecture

## Scope and evidence standard

This note evaluates browser telemetry delivery for this SDK's current reporting path. Product comparisons use only the vendors' official documentation or their maintained source repositories; browser-platform statements link to the owning specifications or MDN's documentation of those APIs. “Accepted” means that an API accepted work locally; it does **not** mean that the collector durably stored it.

The repository has no pre-existing research-note directory or template. Its product and implementation documentation is organized as topical Markdown files directly under `docs/`, so this note follows that convention.

## Executive decision

Use a bounded, persistent outbox plus an idempotent collector protocol for events worth retrying. On normal page lifetime, send bounded batches using `fetch`; on `visibilitychange` to `hidden` and `pagehide`, use small `fetch(..., { keepalive: true })` requests when their aggregate keepalive budget permits, then `navigator.sendBeacon` only where its deliberately constrained POST semantics fit. Treat both as best-effort handoff, retain an outbox record until an ordinary foreground request receives a collector acknowledgement, and deduplicate at the collector by a stable event identifier. Service-worker Background Sync is an optional acceleration path, never the sole delivery mechanism.

This is an at-least-once design **between persistent local storage and a collector acknowledgement**, with server-side deduplication. It cannot guarantee that telemetry survives every browser, storage, network, process, policy, or user-data-clearing failure.

## Browser primitives and actual guarantees

| Primitive | What it provides | Constraint that matters to telemetry | Guarantee boundary |
| --- | --- | --- | --- |
| `navigator.sendBeacon()` | Asynchronously queues an HTTP `POST` request intended for analytics/diagnostics without delaying navigation. It returns a boolean reporting whether the user agent successfully queued the data. [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon) | It cannot select another HTTP method, set request headers, expose a response, or provide a completion acknowledgement. MDN directs cases needing those controls to `fetch()` with `keepalive`. [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon) | `true` is local queue acceptance, not network delivery or collector persistence. Do not delete a durable record solely because it returned `true`. |
| `fetch(..., { keepalive: true })` | A keepalive request may continue when its initiating environment unloads; unlike Beacon it supports normal fetch controls such as method and headers. [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Request/keepalive) | The Fetch Standard rejects a request when its body plus unfinished keepalive bodies in its fetch group exceeds 64 KiB. [Fetch Standard](https://fetch.spec.whatwg.org/#http-network-or-cache-fetch) | A resolved response can be the application-level acknowledgement if the collector defines it as one. Starting the request, a rejected promise, or page teardown supplies no durable-delivery guarantee. |
| IndexedDB outbox | IndexedDB transactions are atomic; a transaction's `durability` option may request `strict`, `relaxed`, or implementation-default persistence semantics. [IndexedDB 3.0](https://www.w3.org/TR/IndexedDB-3/#dom-idbdatabase-transaction) | Browser-managed storage remains subject to quota, eviction and user/site-data clearing; storage persistence can be requested but is not guaranteed. [Storage Standard](https://storage.spec.whatwg.org/#persistence) | A successfully completed transaction is the correct local handoff boundary, not an end-to-end delivery guarantee. Bound byte count, age and record count, and record drops explicitly. |
| one-off Background Sync | A registered service worker can receive a `sync` event after registration; its `waitUntil()` promise controls the lifetime of that event. [Background Sync specification](https://wicg.github.io/background-sync/spec/#sync-registrations) | User agents may delay firing sync while offline and may remove registrations; the specification explicitly permits implementation-defined scheduling and conditions. [Background Sync specification](https://wicg.github.io/background-sync/spec/#fire-a-sync-event) | It is an opportunistic retry trigger, not a deadline or exactly-once mechanism. Foreground retry must remain correct without it. |

### Lifecycle trigger

Flush on `visibilitychange` when the document becomes `hidden`, with `pagehide` as a complementary signal. MDN identifies `visibilitychange` as the more reliable end-of-session signal and warns that `unload`/`beforeunload` are unreliable, especially on mobile. [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon#sending_analytics_at_the_end_of_a_session) These signals are last opportunities, not transactional shutdown hooks: the process can be terminated before JavaScript runs or before a request completes.

## Industry implementation comparison

| System | Officially evidenced delivery approach | Useful lesson | What it does not establish |
| --- | --- | --- | --- |
| Sentry JavaScript | Sentry exposes a transport abstraction and documents `flush(timeout)` as waiting for queued events to be sent. [Sentry transport configuration](https://docs.sentry.io/platforms/javascript/configuration/transports/) Its browser fetch transport is maintained in the SDK source. [Sentry source](https://github.com/getsentry/sentry-javascript/blob/develop/packages/browser/src/transports/fetch.ts) | Separate event capture from the replaceable transport, and make flushing explicit. | A client-side flush result cannot prove collector persistence after teardown; it is still bounded by browser execution and network availability. |
| Datadog RUM | The official browser SDK's transport layer has a batch abstraction and an HTTP-request abstraction, with dedicated RUM batch startup code. [batch source](https://github.com/DataDog/browser-sdk/blob/main/packages/browser-core/src/transport/batch.ts) [HTTP-request source](https://github.com/DataDog/browser-sdk/blob/main/packages/browser-core/src/transport/httpRequest.ts) [RUM batch source](https://github.com/DataDog/browser-sdk/blob/main/packages/browser-rum-core/src/transport/startRumBatch.ts) | Model batching, flush control, request sending and retry policy as distinct components rather than a single `report()` branch. | Source organization alone is not a delivery guarantee; browser unload and server acknowledgement remain independent failure points. |
| Elastic APM RUM | Elastic exposes `flushInterval` and `queueLimit` for the RUM agent. [Elastic RUM configuration](https://www.elastic.co/docs/reference/apm/agents/rum-js/configuration) Its source separates a bounded queue and HTTP adapters. [queue source](https://github.com/elastic/apm-agent-rum-js/blob/main/packages/rum-core/src/common/queue.js) [fetch adapter](https://github.com/elastic/apm-agent-rum-js/blob/main/packages/rum-core/src/common/http/fetch.js) | Queue limits and periodic flushing are product semantics: declare overload loss rather than allowing unbounded memory growth. | A memory queue is lost on document/process termination and cannot offer offline retry across a restart. |
| OpenTelemetry Web / JavaScript | The JavaScript SDK supplies browser OTLP HTTP exporters, including a browser `OTLPTraceExporter`; its processor configuration controls batch size, delay and export timeout. [browser exporter source](https://github.com/open-telemetry/opentelemetry-js/blob/main/experimental/packages/exporter-trace-otlp-http/src/platform/browser/OTLPTraceExporter.ts) [BatchSpanProcessor configuration](https://open-telemetry.io/docs/languages/js/exporters/#batching-span-processor) | Use a standard envelope/protocol boundary and explicitly configure batching rather than coupling instrumentation to the network API. | Batch processing/exporting is not durable spooling or end-to-end acknowledgement; applications that need those semantics must add an outbox and collector contract. |

## Assessment of the current `src/report.ts`

The current pipeline is a volatile module-local array: `lazyReportBatch()` adds each report, `flushQueue()` sends the entire snapshot in one envelope, and clears the array as soon as `report()` returns `true`. `report()` serializes the envelope, uses an image request when configured, otherwise prefers `sendBeacon`, then schedules captured XHR methods. Lifecycle flushing is installed only after data is queued and invokes `flushQueue()` on `pagehide` and `visibilitychange` to `hidden`. See the implementation in [src/report.ts](../src/report.ts) and its in-memory cache in [src/cache.ts](../src/cache.ts).

### Risks specific to this code

1. **A 512 KiB logical replay batch cannot safely use the current Beacon-first path.** `dispatchReportBatch()` allows chunks up to `MAX_REPORT_BATCH_BYTES` (512 KiB), while Beacon/keepalive requests have a shared 64 KiB keepalive budget. A rejected Beacon remains in memory, but the fallback XHR is merely scheduled and may be cancelled during teardown. The current success path clears the cache before a response or collector acknowledgement exists.
2. **The boolean contract conflates handoff and delivery.** Beacon's `true`, Image's assigned `src`, and `xhrRequest()`'s successfully scheduled callback all cause `flushQueue()` to clear its only copy, yet none means the collector received or stored the batch. This is consistent with the source's non-blocking goal but is a best-effort, at-most-once handoff policy.
3. **The queue cannot survive a reload, renderer crash, offline interval, quota event, or operating-system eviction.** `src/cache.ts` is intentionally process-local. This is appropriate for low-value telemetry but not for a stated durable-delivery requirement.
4. **Envelope metadata is computed at flush time.** A batch crossing an SPA navigation can carry the later `environment.url`; event-specific page fields should remain the analytic authority. A persistent outbox should store the complete immutable event/envelope at enqueue time, or deliberately model batch-level metadata.

## Recommended target architecture

### 1. Define records and acknowledgements

Create one immutable outbox record per envelope (or per bounded encoded batch) before transport selection:

- `eventId`: reuse the existing envelope `id`; make it the collector's idempotency/deduplication key.
- `encodedBody`, `createdAt`, `attemptCount`, `nextAttemptAt`, `priority`, and byte length.
- a schema/protocol version and bounded retry metadata.

The collector should return an acknowledgement only after it has durably accepted the listed IDs. On acknowledgement, delete exactly those IDs in a single IndexedDB transaction. If the client times out after the collector accepted a request, retrying is expected; deduplication makes it safe. This deliberately provides at-least-once **attempts**, not exactly-once browser-to-server delivery.

The versioned `/api/v1/reportData` acknowledgement shape, permanent versus retryable failures, size lanes, and “browser handoff is not collector persistence” rule are defined in [reporting.md](reporting.md) (Chinese §8 / English §7).

### 2. Bound the queues independently

Use three separately bounded limits:

1. a small lifecycle lane that stays below the aggregate keepalive budget with safety margin (for example, encoded requests no larger than 48 KiB);
2. a normal foreground batch limit chosen from collector and latency budgets, not from the keepalive limit; and
3. a persistent-outbox byte/count/age cap with priority-aware eviction and a metric recording every eviction, serialization rejection and oversize record.

Do not route replay payloads or the present 512 KiB chunk through Beacon/keepalive. Send them during normal page lifetime, split them into independently acknowledged chunks, or apply an explicit sampling/drop policy. The server must tolerate duplicate chunks and report partial replay availability.

### 3. Choose a transport by lifecycle and capability

| Situation | Recommended action |
| --- | --- |
| Visible/active document | Read eligible durable records and use ordinary `fetch` with an abort timeout. Delete only acknowledged IDs. Apply exponential backoff with jitter for retryable failures. |
| `hidden` / `pagehide` | Persist first if necessary; send a small, already encoded slice via keepalive `fetch` when possible. Use Beacon only for a small POST that needs no custom request controls. Leave records pending unless a response acknowledgement was actually obtained before teardown. |
| Offline or transient failure | Keep the records; retry on a later foreground opportunity (`online`, visibility/activation, timer with backoff). If a service worker is already a supported product dependency, register one-off Background Sync as an additional trigger. |
| No IndexedDB, IDB failure, or storage cap reached | Fall back to the existing bounded in-memory best-effort lane and surface an internal delivery-health counter. Never silently claim durability. |

Avoid automatic fallback from a rejected Beacon to a large unload-time XHR as a reliability strategy: it cannot solve the browser's teardown deadline. Retaining the persistent record and trying later is the reliable action available to JavaScript.

### 4. Preserve local API and observability

Keep `dispatchReport()` non-throwing and continue isolating application callbacks. Replace the overloaded `boolean` semantics with internal outcome states such as `queued-in-memory`, `persisted`, `handoff-accepted`, `acknowledged`, `dropped-oversize`, and `dropped-outbox-cap`; expose delivery-health counters rather than promising synchronous success. Keep the existing captured-XHR self-instrumentation protection if XHR remains as a legacy fallback, but prefer fetch with explicit suppression/exclusion in any fetch instrumentation.

## Browser-achievable guarantees

| Claim | Can the browser SDK honestly make it? | Conditions/wording |
| --- | --- | --- |
| “The SDK did not throw into application code.” | Yes | Preserve the existing exception isolation. |
| “The SDK persisted this encoded record locally.” | Yes, conditionally | Only after a successful IndexedDB transaction; disclose that browser storage can later be cleared or evicted. |
| “The browser accepted this Beacon.” | Yes | Only when `sendBeacon()` returns `true`; do not call it delivered. |
| “The collector durably accepted these IDs.” | Yes, conditionally | Only after a validated collector acknowledgement contract. |
| “Every event will eventually arrive.” | No | Browsers may terminate, storage may be lost, policies/CORS/network may prevent delivery, and Background Sync is discretionary. |
| “Exactly once end-to-end.” | No | Use stable IDs and collector deduplication to obtain effectively-once analysis semantics for accepted duplicates, while retaining at-least-once attempts. |

## Validation checklist for a future implementation

1. Test ordinary acknowledgement, timeout-after-acceptance, retry and collector deduplication by `eventId`.
2. Test lifecycle payload sizes immediately below and above the selected safety limit and concurrent keepalive requests; verify oversize records stay in the outbox rather than being cleared.
3. Test offline/reconnect, reload before request completion, failed IDB write, quota/storage failure, and service-worker absence.
4. Test collector partial acknowledgement, replay chunk reordering/duplication, backoff cap, age/cap eviction and the emitted delivery-health counters.
5. Use browser automation plus real network throttling, but report results as observed coverage—not as a browser guarantee.
