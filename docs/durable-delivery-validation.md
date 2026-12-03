# Durable delivery validation

This note documents the release-quality regression and fault-injection coverage for durable telemetry delivery, and the **guarantee boundary** those tests are allowed to claim.

## Guarantee boundary

| Claim | Supported? |
| --- | --- |
| Local persistence of structured Outbox envelopes (when IndexedDB succeeds); legacy pre-encoded bodies remain readable | Yes |
| Deletion only after a validated collector acknowledgement (`acceptedIds`) | Yes |
| Collector deduplication by stable envelope `id` (at-least-once attempts) | Yes |
| Absolute browser-to-collector delivery under every unload, policy, or storage failure | **No** |

Browser automation results below are **observed coverage**, not browser guarantees. Background Sync, keepalive, and Beacon remain opportunistic handoffs.

## Automated suites

| Command | What it covers |
| --- | --- |
| `npm test` | SDK unit/integration: structured Outbox persistence, ordinary/Replay structured delivery, retries, lifecycle, capacity, Background Sync, callback isolation, collector acknowledgement |
| `npm run test:e2e` | Demo-shaped Error / Performance / Behavior / Replay ingest against the persistent SQLite service and platform-query APIs |
| `npm run test:browser` | Real Chromium + CDP/network fault injection via `vitest.browser.config.ts` (requires `npx playwright install chromium` once) |
| `npm run check` | `typecheck:all` + unit suite + production builds |

### Browser scenarios (`npm run test:browser`)

These are **observed** Chromium results. CDP full-offline also blocks localhost navigation, so only the offline→reconnect case uses CDP `Network.emulateNetworkConditions`; reload/hidden isolate the collector with `page.route` abort instead.

| Scenario | How it is injected | Observed behaviour |
| --- | --- | --- |
| Structured ordinary ack | Collector abort while enqueueing, then unblock + flush | IndexedDB row has `envelope` (no `encodedBody`); after ack, Outbox is empty and collector stores the event |
| Structured identity after reload | Collector abort, capture envelope id, full reload, then `init()` | Same Outbox `id` / `envelope.id` survive reload and deliver once the collector is reachable |
| Structured Replay chunk | `observeReplay({ postErrorDuration: 0 })` + `flushReplayOnError()` under collector abort | Error-window Replay flush persists chunk rows as structured envelopes; after unblock they acknowledge and appear in `/api/v1/replays` |
| Offline → reconnect | CDP offline, then restore + `online` | Record stays in IndexedDB/`pendingRecords` while offline; after reconnect + flush, collector stores the event and pending drops to 0 |
| Full page reload before acknowledgement | Collector route abort, then real `page.goto` + `init()` | Unacked Outbox survives reload; delivery resumes when the collector is reachable again |
| Hidden page while unacked | Collector route abort + synthetic `visibilitychange` → `hidden` | Pending records are **not** cleared (handoff must not imply acknowledgement) |
| IndexedDB unavailable | `indexedDB` removed before first `init` | SDK reports `degraded` / persistence failures and still attempts the in-memory best-effort lane |

Storage-quota, timeout-after-acceptance, and permanent-rejection paths remain covered primarily by the Vitest Outbox/service suites (`test/durableOutbox.test.ts`, `test/retryScheduling.test.ts`, `test/outboxCapacity.test.ts`, `test/server.test.ts`, Replay suites).

## Opt-in, health, and rollback

See [reporting.md](reporting.md) § migration, [business-usage.md](business-usage.md), and [replay.md](replay.md). Short form:

- **Default** (`isImageUpload: false`): durable Outbox + acknowledgement protocol.
- **Inspect**: `getDeliveryHealth()` (`pendingRecords`, `state`, `degraded`, `backgroundTrigger`, …).
- **Roll back to best-effort**: `init({ isImageUpload: true })` (no Replay upload; no ack-gated Outbox).
