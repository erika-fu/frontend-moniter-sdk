# 03: Deliver Replay chunks from structured Outbox envelopes

**What to build:** Replay chunks use the same frozen structured-envelope Outbox model as ordinary reports, encoding only immediately before foreground HTTP delivery. Preserve Replay-specific sequencing, independently acknowledged chunk IDs, sealing, size limits, and the rule that Replay never uses Beacon or keepalive handoff.

**Blocked by:** 01: Persist structured Outbox envelopes with legacy compatibility.

**Status:** done

- [x] New Replay chunk records persist a structured frozen envelope in IndexedDB.
- [x] Retries preserve replay ID, chunk index, chunk ID, and recorded Replay content without recollection or mutation.
- [x] Replay chunk acknowledgement still removes only the acknowledged chunk record.
- [x] Chunk sizing, timed sealing, page-hide sealing, ordering, and incomplete-gap behaviour continue to work.
- [x] Replay is excluded from Beacon and keepalive lifecycle handoff and remains foreground-HTTP-only.
- [x] Add focused tests for structured Replay persistence, retry semantics, acknowledgement, and lifecycle restrictions.

## Comments

Production Replay path already used `freezeEnvelope` at seal and `encodeOutboxBody` only at foreground HTTP (from issues 01/02). This ticket locks the contract with `test/replayStructuredDelivery.test.ts` (mirrors ordinary structured delivery) and updates `docs/reporting.md` Replay wording away from byte-for-byte resent bodies.
