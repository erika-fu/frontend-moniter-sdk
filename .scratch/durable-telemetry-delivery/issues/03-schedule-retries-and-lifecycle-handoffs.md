# 03: Schedule retries and lifecycle handoffs

**What to build:** Make pending normal-report Outbox records retry automatically and transparently. The SDK retries eligible records during normal foreground operation after initialization, when the browser returns online, when the document becomes active, and when a bounded backoff delay expires. During page hiding or termination, it may make a small best-effort lifecycle handoff, but it never removes an Outbox record solely because a browser accepted Beacon or started a keepalive request.

**Blocked by:** 02: Deliver normal reports through durable Outbox.

**Status:** resolved

- [x] Retryable delivery failures use bounded exponential backoff with jitter; server retry-delay guidance is honored when provided.
- [x] Permanent client/protocol rejections do not retry indefinitely and are exposed as delivery-health outcomes.
- [x] SDK startup, `online`, document reactivation, and the scheduled due time can each resume eligible delivery.
- [x] `visibilitychange` to `hidden` and `pagehide` only select pending payloads within the documented lifecycle size budget.
- [x] Beacon acceptance and keepalive handoff do not delete persistent records without a valid service acknowledgement.
- [x] When persistence is unavailable, the SDK explicitly uses a bounded in-memory best-effort fallback and exposes degraded delivery health rather than claiming durability.
- [x] Delivery-health information includes pending records and bytes, retry count, acknowledgement latency, permanent rejection, and persistence failure.
- [x] Regression tests cover offline-to-online recovery, hidden-page delivery, accepted-but-unacknowledged lifecycle handoff, backoff scheduling, retry delay, permanent rejection, and persistence failure.

## Answer

New `src/outbox/` modules: `backoff.ts` (equal-jitter exponential backoff, 1 s base, 5 min cap; `Retry-After` parsing clamped to 1 s – 1 h), `health.ts` + `queue.ts` (synchronous mirror of pending records, bounded in-memory fallback of 20 records / 1 MiB, `getDeliveryHealth()`), and a reworked `deliver.ts` that classifies every response: acknowledged (delete), retry (`attempts`/`nextAttemptAt`/`serverHoldUntil` stored on the record) or permanent rejection (record marked `rejected`, never retried, kept for diagnostics). `src/report.ts` installs `pagehide`/`visibilitychange`/`online`/`pageshow` triggers, starts delivery from `init()` (`startOutboxDelivery`), and arms one retry timer for the earliest due record.

Behaviour notes:

- `online` skips client backoff but still honours server `Retry-After`; `visible`/`pageshow`/timer only attempt due records.
- Hidden/pagehide persists staged reports, then synchronously hands oldest-first pending records within 48 KiB to `fetch({ keepalive: true })` (falls back to `sendBeacon` when `fetch` is missing). Only a response acknowledgement observed while the page is alive deletes a record.
- A `2xx` without `acceptedIds` from a legacy endpoint is treated as a permanent protocol rejection; `202` without a matching id, `408`, `429`, `5xx`, timeouts and network errors retry.
- Explicit `flushReportQueueAsync()` now respects backoff; `flushReportQueueAsync({ ignoreBackoff: true })` is the reconnect path. A staged batch that cannot be serialized is dropped instead of spinning the flush loop.
- Rejected records are not yet reclaimed; capacity/age governance is issue 05.

Tests: `test/retryScheduling.test.ts` (backoff, Retry-After, timer recovery, offline→online, visibility, startup resume, permanent rejection, hidden/pagehide keepalive, Beacon-accepted-but-unacknowledged, size budget, persistence-failure fallback and bound, health fields). Existing outbox/report tests were adjusted to reset the new runtime state and to use `ignoreBackoff` for immediate resends; `test/sdk.test.ts` mocks `startOutboxDelivery`.
