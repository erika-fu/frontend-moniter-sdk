# 07: Validate durable delivery end to end

**What to build:** Establish the release-quality regression and fault-injection suite for durable telemetry delivery. The suite proves that the new delivery path preserves existing Behavior, Performance, Error, Replay, monitoring-service, and platform-query behavior while accurately documenting the guarantee boundary: local persistence plus acknowledged, deduplicated delivery is supported; absolute browser-to-collector delivery is not promised.

**Blocked by:** 03: Schedule retries and lifecycle handoffs; 04: Deliver Replay through acknowledged chunks; 05: Govern Outbox capacity without deleting unacknowledged data; 06: Add optional Service Worker retry trigger (only if Ticket 06 is implemented).

**Status:** resolved

- [x] SDK regression coverage preserves ordinary batching compatibility, global `subscribe()` notifications, observer-local `onReport` notifications, and non-throwing callback isolation.
- [x] Client integration coverage verifies persistence before transport, acknowledgement-only deletion, timeout-after-acceptance retry, offline/reconnect, reload recovery, lifecycle handoff, and storage failure.
- [x] Service regression coverage verifies acknowledgement semantics, duplicate envelope idempotency, transactional event persistence, protocol validation, retryable and permanent errors, and request-size limits.
- [x] Replay regression coverage verifies acknowledged chunk retry, duplicate/out-of-order handling, replay completeness classification, and error-offset playback compatibility.
- [x] Existing error, performance, behavior, Replay, and platform-query end-to-end paths remain green against the persistent SQLite service.
- [x] SDK and service type checks, unit suites, operational end-to-end tests, and builds pass under the repository's documented commands.
- [x] Browser automation with network throttling documents observed behavior for hidden pages, reloads, offline recovery, and storage errors, without overstating browser guarantees.
- [x] SDK, service, Replay, and migration documentation explain how to opt into durable delivery, inspect delivery health, and roll back to best-effort delivery.

## Answer

Release gate for durable telemetry delivery is established as a combination of existing suites (01–06) plus the gaps closed here.

**New / extended coverage**

- Callback isolation: `test/report.test.ts` — throwing `subscribe` / `onReport` callbacks do not break other listeners or Outbox batching.
- Operational E2E: `test/operationalE2E.test.ts` now asserts Behavior click events via `/api/v1/events` alongside Error / Performance / Replay.
- Browser fault injection: `npm run test:browser` → `test/browser/durableDelivery.browser.ts` (Playwright Chromium). CDP offline+throttle for offline→reconnect; collector `page.route` abort for reload / hidden (CDP offline blocks localhost navigation); IndexedDB removed before first `init` for storage fallback. Documented as **observed coverage** in `docs/durable-delivery-validation.md`.
- Docs: opt-in (default durable), `getDeliveryHealth()`, Image-mode rollback, and service-view notes in `docs/reporting.md`, `docs/business-usage.md`, `docs/replay.md`, `README.md`, and `docs/durable-delivery-validation.md`.

**Pre-existing suites retained as the regression backbone**

- Client: `durableOutbox`, `retryScheduling`, `outboxCapacity`, `backgroundRetry`
- Service: `server.test.ts` durable acknowledgement block
- Replay: `replayChunks`, `replayDelivery`, `replayObserverDelivery`
- Gate: `npm run check` (typecheck:all + unit + build:all), `npm run test:e2e`, `npm run test:browser`

Guarantee boundary stated throughout: local persistence + acknowledged deduplicated delivery is supported; absolute browser-to-collector delivery is not.
