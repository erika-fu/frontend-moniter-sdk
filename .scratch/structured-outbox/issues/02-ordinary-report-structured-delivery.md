# 02: Deliver ordinary reports from structured Outbox envelopes

**What to build:** Ordinary behavior, performance, and error report batches travel from collection through batching and IndexedDB as frozen structured envelopes. Encode the already-frozen envelope only at each network transport boundary. Preserve durable acknowledgement, retry, rejection, capacity, and lifecycle handoff behavior without making byte-for-byte request equality a correctness requirement.

**Blocked by:** 01: Persist structured Outbox envelopes with legacy compatibility.

**Status:** ready-for-agent

- [ ] Normal and error batches are persisted as structured envelopes and sent by JSON-encoding the stored envelope immediately before transport.
- [ ] A retry retains the same event ID and business meaning, including captured context, without recollecting data or adding current runtime state.
- [ ] A record is deleted only after the collector acknowledgement names its stable event ID.
- [ ] Retry backoff, server retry guidance, permanent rejection diagnostics, category capacity governance, and memory fallback remain correct.
- [ ] Page-hide and hidden-document handoff keep the existing budget and non-acknowledgement semantics while encoding only at the transport boundary.
- [ ] Add focused tests for first delivery, retry, acknowledgement, lifecycle handoff, and serialization failure handling.
