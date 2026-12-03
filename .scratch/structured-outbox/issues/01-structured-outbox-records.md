# 01: Persist structured Outbox envelopes with legacy compatibility

**What to build:** New SDK-generated Outbox records persist an immutable, normalized event envelope as an IndexedDB structured-clone value instead of a pre-encoded JSON request body. Preserve compatibility with pending records written by older SDK versions so an upgrade can still retry, acknowledge, and remove them. Freeze event identity, capture timestamp, context, and payload at enqueue time; retries must never recollect or mutate business event data.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] New ordinary-report and Replay records stored in IndexedDB contain a structured, normalized envelope rather than a pre-encoded JSON string.
- [ ] Existing persisted legacy records can still be loaded, delivered, acknowledged, and removed after an SDK upgrade.
- [ ] Event ID, capture timestamp, environment/context snapshot, and payload remain semantically unchanged after enqueue.
- [ ] Storage failure fallback, capacity accounting, and delivery-health byte metrics continue to work for both record formats.
- [ ] Add focused tests covering structured persistence, semantic immutability, and legacy-record compatibility.
