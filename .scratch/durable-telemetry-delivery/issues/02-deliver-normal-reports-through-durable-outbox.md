# 02: Deliver normal reports through durable Outbox

**What to build:** Deliver Behavior, Performance, and Error reports through a browser-persistent Outbox. After normal batching, the SDK creates one immutable report envelope and persists it locally before foreground HTTP delivery. The record remains available across reloads and transient failures, and is removed only when the service acknowledges the same stable envelope identifier. Existing global `subscribe()` and observer-local `onReport` notifications keep their current behavior and order.

**Blocked by:** 01: Define durable delivery protocol.

**Status:** ready-for-agent

- [ ] A successfully persisted pending envelope survives SDK reinitialization and browser-page reload, retaining the original encoded payload and identifier.
- [ ] A foreground HTTP delivery deletes only records named by a valid service acknowledgement.
- [ ] A network failure, timeout, malformed acknowledgement, or retryable service response retains the original record for later delivery.
- [ ] Resending an envelope after an uncertain result uses the same identifier and produces one stored envelope and one set of normalized events at the service.
- [ ] Behavior, Performance, and Error reports remain observable through global `subscribe()` and their observer-local `onReport` callbacks in their existing dispatch order, independent of durable delivery outcome.
- [ ] IndexedDB persistence, reload recovery, timeout-after-server-acceptance, duplicate acknowledgement, invalid acknowledgement, and legacy endpoint compatibility have regression coverage.
- [ ] The service integration test proves pending reports become queryable through the existing error and performance APIs after acknowledgement.
