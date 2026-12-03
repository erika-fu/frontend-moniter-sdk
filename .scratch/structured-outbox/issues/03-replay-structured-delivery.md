# 03: Deliver Replay chunks from structured Outbox envelopes

**What to build:** Replay chunks use the same frozen structured-envelope Outbox model as ordinary reports, encoding only immediately before foreground HTTP delivery. Preserve Replay-specific sequencing, independently acknowledged chunk IDs, sealing, size limits, and the rule that Replay never uses Beacon or keepalive handoff.

**Blocked by:** 01: Persist structured Outbox envelopes with legacy compatibility.

**Status:** ready-for-agent

- [ ] New Replay chunk records persist a structured frozen envelope in IndexedDB.
- [ ] Retries preserve replay ID, chunk index, chunk ID, and recorded Replay content without recollection or mutation.
- [ ] Replay chunk acknowledgement still removes only the acknowledged chunk record.
- [ ] Chunk sizing, timed sealing, page-hide sealing, ordering, and incomplete-gap behaviour continue to work.
- [ ] Replay is excluded from Beacon and keepalive lifecycle handoff and remains foreground-HTTP-only.
- [ ] Add focused tests for structured Replay persistence, retry semantics, acknowledgement, and lifecycle restrictions.
