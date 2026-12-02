# 02: Deliver normal reports through durable Outbox

**What to build:** Deliver Behavior, Performance, and Error reports through a browser-persistent Outbox. After normal batching, the SDK creates one immutable report envelope and persists it locally before foreground HTTP delivery. The record remains available across reloads and transient failures, and is removed only when the service acknowledges the same stable envelope identifier. Existing global `subscribe()` and observer-local `onReport` notifications keep their current behavior and order.

**Blocked by:** 01: Define durable delivery protocol.

**Status:** resolved

- [x] A successfully persisted pending envelope survives SDK reinitialization and browser-page reload, retaining the original encoded payload and identifier.
- [x] A foreground HTTP delivery deletes only records named by a valid service acknowledgement.
- [x] A network failure, timeout, malformed acknowledgement, or retryable service response retains the original record for later delivery.
- [x] Resending an envelope after an uncertain result uses the same identifier and produces one stored envelope and one set of normalized events at the service.
- [x] Behavior, Performance, and Error reports remain observable through global `subscribe()` and their observer-local `onReport` callbacks in their existing dispatch order, independent of durable delivery outcome.
- [x] IndexedDB persistence, reload recovery, timeout-after-server-acceptance, duplicate acknowledgement, invalid acknowledgement, and legacy endpoint compatibility have regression coverage.
- [x] The service integration test proves pending reports become queryable through the existing error and performance APIs after acknowledgement.

## Answer

`src/outbox/` adds an IndexedDB store (`store.ts`), acknowledgement parsing (`ack.ts`), and a foreground `fetch` deliverer with a 10 s abort timeout (`deliver.ts`). `src/report.ts` now snapshots staged reports into one immutable envelope, persists it, then delivers; the record is deleted only when a `202 { status: "accepted", acceptedIds }` names its id. `flushReportQueueAsync()` is the awaitable entry point; `flushReportQueue()` / `lazyReportBatch()` still return synchronously, meaning "staging had data", not collector acknowledgement.

Behaviour notes:

- Image mode (`isImageUpload`) and Replay (`dispatchReportBatch`) stay on the legacy best-effort transport; durable Replay chunks belong to issue 04.
- A legacy `/reportData` `200 ok` does not delete a record.
- Pending records are drained on each flush, not yet automatically on startup, `online`, or backoff; that is issue 03.
- "Browser reload" is covered by closing and reopening the IndexedDB connection with SDK state reset (`fake-indexeddb`), not a real navigation.

Tests: `test/durableOutbox.test.ts` (persist/reinit, ack delete, retain on network/500/malformed/legacy, timeout abort, timeout-after-acceptance resend, mismatched ack, subscribe ordering, SQLite service integration for errors and performance requests). `test/report.test.ts` and `test/initReporting.test.ts` were updated for the fetch path.
