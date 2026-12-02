# 04: Deliver Replay through acknowledged chunks

**What to build:** Deliver error-triggered Replay data as persistent, independently acknowledged chunks. Replay retains its existing pre-error window, post-error continuation, `replayId`, Replay session, and error-offset semantics, but every chunk can safely retry after reload or offline interruption. Large Replay data is delivered only during normal foreground HTTP operation, never through Beacon or keepalive transport. The service and existing replay query path expose whether each replay remains complete and playable.

**Blocked by:** 01: Define durable delivery protocol; 02: Deliver normal reports through durable Outbox.

**Status:** resolved

- [x] A Replay chunk has a stable identifier and is not deleted from persistent storage until its acknowledgement is validated.
- [x] Replayed chunks may arrive more than once or out of order without duplicating stored Replay events or corrupting event ordering.
- [x] Replay data larger than lifecycle transport limits uses foreground HTTP chunk delivery and does not attempt Beacon or keepalive delivery.
- [x] Reloading or temporarily losing network connectivity resumes upload of unacknowledged Replay chunks while retaining the original Replay identifiers and error offsets.
- [x] The service distinguishes a ready replay from incomplete or unplayable data while retaining compatibility with the existing replay detail and player inputs.
- [x] Regression and end-to-end coverage includes a Full Snapshot, duplicate and out-of-order chunks, offline recovery, missing chunk state, oversize rejection, and replay navigation to an error offset.

## Answer

Replay no longer uses the shared best-effort queue. `dispatchReplayBatch()` (`src/report.ts`) accumulates events per `replayId` into a chunk and seals it into an immutable Outbox record (`kind: "replay-chunk"`) whose envelope `id` is the stable `replay-chunk-<replayId>-<index>` and which carries `replayChunk: { replayId, sessionId?, index }`. Chunks seal on request (pre-error segment, replay end), at ~512 KiB, ~1 s after post-error events, or when the page hides. Delivery reuses the issue 02/03 foreground `fetch` deliverer (ack-only deletion, backoff, `online`/startup resume); `handoffPendingForLifecycle` skips every `replay-chunk` record so none ever reaches Beacon/keepalive. `src/replay/index.ts` passes `seal: false` for per-event post-error emits and seals when a continuation ends or observation stops.

Server (`server/store.ts`, `server/index.ts`): a new `replay_chunks` table records received chunk indexes; `replay_events` gains `chunk_index`/`position`, and replay detail orders by `replay_offset, chunk_index, position, id`, so out-of-order arrival cannot reorder events. `validateReplayReport` now skips already stored envelope ids, so a duplicate of a replay at its event limit is re-acknowledged instead of rejected with `413`. Malformed `replayChunk` metadata is `400` (index 0–4095). Replay `session` objects gain `chunkCount` and `missingChunks`; `status` is `ready` when a Full Snapshot is stored and there is no gap below the highest received index (unchunked legacy uploads: snapshot only), otherwise `incomplete`; `unplayable` is unchanged. Retention cleanup and `clearAll` also delete `replay_chunks`.

Behaviour notes:

- Image mode no longer uploads Replay (it cannot read an acknowledgement); previously it sent Replay as a GET query.
- `dispatchReportBatch` was removed (internal, never exported from the package root); its Beacon test was replaced by `test/replayDelivery.test.ts`.
- A chunk number is consumed even if encoding fails, so the loss shows up as a `missingChunks` gap. Chunk counters are retained (oldest 500 pruned) so late events cannot reuse an acknowledged chunk id.
- Lost trailing chunks are not detectable (no final marker); a replay stays `ready` for what arrived.
- `flushReportQueueAsync()` now runs one extra pass when called during an in-flight pass, so records sealed mid-delivery are not stranded.
- "Replay navigation to an error offset" is covered at the API level (error occurrence `replayOffset` is within the replay's `duration` and matches a stored event offset); the Vue player `goto` itself is not exercised.

Tests: `test/replayChunks.test.ts` (collector: Full Snapshot ack, duplicate, duplicate at event limit, out-of-order + missing chunks, same-offset ordering, no-snapshot, legacy compatibility, invalid metadata, oversize 413, event-limit 413), `test/replayDelivery.test.ts` (outbox persistence/stable id, ack-only deletion, subscriber notification, chunk numbering/coalescing, 512 KiB splitting, lifecycle exclusion, reload resume, `online` resume, 413 permanent rejection, Image mode, unconfigured, and SDK→collector offline recovery with error offset, uncertain-ack resend, oversize rejection), `test/replayObserverDelivery.test.ts` (observer → numbered chunks), and `server/store.test.ts` (cleanup/clearAll drop chunk rows).
