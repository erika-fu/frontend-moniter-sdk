# 07: Validate durable delivery end to end

**What to build:** Establish the release-quality regression and fault-injection suite for durable telemetry delivery. The suite proves that the new delivery path preserves existing Behavior, Performance, Error, Replay, monitoring-service, and platform-query behavior while accurately documenting the guarantee boundary: local persistence plus acknowledged, deduplicated delivery is supported; absolute browser-to-collector delivery is not promised.

**Blocked by:** 03: Schedule retries and lifecycle handoffs; 04: Deliver Replay through acknowledged chunks; 05: Govern Outbox capacity without deleting unacknowledged data; 06: Add optional Service Worker retry trigger (only if Ticket 06 is implemented).

**Status:** ready-for-agent

- [ ] SDK regression coverage preserves ordinary batching compatibility, global `subscribe()` notifications, observer-local `onReport` notifications, and non-throwing callback isolation.
- [ ] Client integration coverage verifies persistence before transport, acknowledgement-only deletion, timeout-after-acceptance retry, offline/reconnect, reload recovery, lifecycle handoff, and storage failure.
- [ ] Service regression coverage verifies acknowledgement semantics, duplicate envelope idempotency, transactional event persistence, protocol validation, retryable and permanent errors, and request-size limits.
- [ ] Replay regression coverage verifies acknowledged chunk retry, duplicate/out-of-order handling, replay completeness classification, and error-offset playback compatibility.
- [ ] Existing error, performance, behavior, Replay, and platform-query end-to-end paths remain green against the persistent SQLite service.
- [ ] SDK and service type checks, unit suites, operational end-to-end tests, and builds pass under the repository's documented commands.
- [ ] Browser automation with network throttling documents observed behavior for hidden pages, reloads, offline recovery, and storage errors, without overstating browser guarantees.
- [ ] SDK, service, Replay, and migration documentation explain how to opt into durable delivery, inspect delivery health, and roll back to best-effort delivery.
