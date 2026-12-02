# 06: Add optional Service Worker retry trigger

**What to build:** Where an application already owns and registers a Service Worker, let it request an additional future opportunity to deliver pending Outbox records. Foreground delivery remains complete and correct without a Service Worker or Background Sync; this capability is only an optional accelerator and uses the same stable identifiers, acknowledgement validation, and deletion rules as foreground delivery.

**Blocked by:** 03: Schedule retries and lifecycle handoffs; 05: Govern Outbox capacity without deleting unacknowledged data.

**Status:** resolved

- [x] Applications without a Service Worker or without Background Sync retain the complete foreground delivery behavior without errors or reduced guarantees.
- [x] When supported and explicitly enabled, a pending Outbox can register an optional background retry trigger.
- [x] A Service Worker delivery uses the same stable envelope identifiers and deletes records only after a valid service acknowledgement.
- [x] Missing support, denied registration, delayed execution, repeated execution, or cleared sync registration leaves records pending for foreground retry.
- [x] Delivery health distinguishes optional background-trigger availability from actual collector acknowledgement.
- [x] Tests cover absent Service Worker support, failed sync registration, repeated background attempts, and acknowledged cleanup.
- [x] Documentation states that Background Sync is an opportunistic retry trigger, not a delivery guarantee.


## Answer

Opt-in `init({ backgroundSync: true })` (default off). `src/outbox/backgroundSync.ts` asks the app's *existing* Service Worker registration (`navigator.serviceWorker.getRegistration()`, never `ready`) for one Background Sync (`BACKGROUND_SYNC_TAG`) whenever a delivery pass or a hide handoff leaves unacknowledged records (`armRetryTriggers()` in `src/report.ts`). `src/outbox/serviceWorker.ts` exports `handleOutboxSync(event, { url })` and `installOutboxSyncHandler(self, { url })` for the app's Service Worker: it reads the same IndexedDB Outbox and reuses `deliverPendingOutbox`, so envelope ids, byte-identical bodies, acknowledgement validation and deletion rules are the foreground ones. If records remain after a sync it rejects `waitUntil` (browser retries) unless `lastChance`.

`getDeliveryHealth().backgroundTrigger` = `{ state: disabled | idle | unsupported | no-registration | registered | failed, registrations, failures, lastRegisteredAt, lastFailure }`; it never touches `lastAckLatencyMs` or `pendingRecords`.

Behaviour notes:

- Registration is requested after every pass that leaves pending records, deduplicated while one request is in flight. Memory-fallback records are not visible to the Service Worker and still wait for the foreground.
- A page and a Service Worker may send the same envelope; the collector acknowledges by id idempotently. A page retry that fails after the Service Worker already acknowledged can re-write that record's retry metadata, causing one extra idempotent resend.
- The handler is exported from the main entry (no separate bundle); bundlers tree-shake it.

Tests: `test/backgroundRetry.test.ts` (no Service Worker support, disabled by default, registration accepted without claiming acknowledgement, nothing pending, denied registration then foreground ack, no registration / no SyncManager, cleared registration, Service Worker delivery + deletion, foreign tags, unacknowledged and last-chance syncs, repeated/concurrent syncs). Docs: `docs/reporting.md`.
