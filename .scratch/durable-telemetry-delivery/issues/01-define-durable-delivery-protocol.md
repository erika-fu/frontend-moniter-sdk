# 01: Define durable delivery protocol

**What to build:** Define and document the backward-compatible delivery contract between the browser SDK and the monitoring service. A report envelope has one stable idempotency identifier from its first creation through every retry. The service acknowledges that identifier only after durable acceptance, including safe acknowledgement of a duplicate envelope already stored. The contract defines retryable versus permanent rejection, request-size boundaries, and the separate constraints for normal reports and Replay uploads.

**Blocked by:** None (can start immediately).

**Status:** resolved

- [x] The versioned report endpoint documents an acknowledgement response that names each durably accepted envelope identifier, including an identifier that was already persisted by a prior request.
- [x] The service preserves compatibility for existing SDK and Image-mode clients that expect the current versioned report shape and success status.
- [x] Retryable failures, permanent rejections, and retry-delay guidance have explicit protocol semantics that a browser SDK can act on.
- [x] The protocol documents the lifecycle payload budget separately from normal foreground requests and explicitly excludes large Replay data from Beacon/keepalive delivery.
- [x] Service tests verify successful acknowledgement, duplicate-id acknowledgement without duplicate normalized events, invalid input, permanent rejection, and compatibility with the existing endpoint contract.
- [x] The SDK and service documentation state that browser handoff is not collector persistence and that only the acknowledgement permits durable Outbox deletion.

## Answer

Versioned `/api/v1/reportData` now returns `202 { status: "accepted", acceptedIds: [...] }` after durable `store.save`, including duplicate ids. Permanent failures stay `400`/`413`/`405`; retryable `500` includes `Retry-After: 5`. Docs in `docs/reporting.md` (CN §8 / EN §7) define size lanes (1 MiB foreground, ≤48 KiB lifecycle, Replay excluded from Beacon/keepalive) and handoff≠persistence. Covered by `test/server.test.ts` durable acknowledgement suite.
