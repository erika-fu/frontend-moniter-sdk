# 04: Deliver Replay through acknowledged chunks

**What to build:** Deliver error-triggered Replay data as persistent, independently acknowledged chunks. Replay retains its existing pre-error window, post-error continuation, `replayId`, Replay session, and error-offset semantics, but every chunk can safely retry after reload or offline interruption. Large Replay data is delivered only during normal foreground HTTP operation, never through Beacon or keepalive transport. The service and existing replay query path expose whether each replay remains complete and playable.

**Blocked by:** 01: Define durable delivery protocol; 02: Deliver normal reports through durable Outbox.

**Status:** ready-for-agent

- [ ] A Replay chunk has a stable identifier and is not deleted from persistent storage until its acknowledgement is validated.
- [ ] Replayed chunks may arrive more than once or out of order without duplicating stored Replay events or corrupting event ordering.
- [ ] Replay data larger than lifecycle transport limits uses foreground HTTP chunk delivery and does not attempt Beacon or keepalive delivery.
- [ ] Reloading or temporarily losing network connectivity resumes upload of unacknowledged Replay chunks while retaining the original Replay identifiers and error offsets.
- [ ] The service distinguishes a ready replay from incomplete or unplayable data while retaining compatibility with the existing replay detail and player inputs.
- [ ] Regression and end-to-end coverage includes a Full Snapshot, duplicate and out-of-order chunks, offline recovery, missing chunk state, oversize rejection, and replay navigation to an error offset.
