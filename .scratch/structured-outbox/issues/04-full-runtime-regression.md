# 04: Verify structured Outbox delivery across service and demos

**What to build:** Prove that the SDK, collector service, native demo, and React demo remain buildable and runnable with structured Outbox persistence. Demonstrate real end-to-end acknowledgement for ordinary telemetry and Replay where exposed, including recovery after a recoverable delivery failure.

**Blocked by:** 02: Deliver ordinary reports from structured Outbox envelopes; 03: Deliver Replay chunks from structured Outbox envelopes.

**Status:** done

- [x] Complete type checks, unit/integration tests, browser tests, end-to-end operational test, and all workspace builds pass.
- [x] The collector service, native demo, and React demo each start successfully using documented project commands.
- [x] An ordinary event can be observed persisted as a structured IndexedDB record, sent successfully, acknowledged by the service, and removed from the Outbox.
- [x] A Replay upload, where available through the demos, follows the same structured-persistence and acknowledgement path.
- [x] A deliberately recoverable delivery failure survives refresh or restored connectivity, retries successfully, and preserves event identity and semantic content.
- [x] Record the exact commands, runtime prerequisites, and observed results in the implementation report.

## Comments

### Implementation report

### Runtime prerequisites

- Node.js 18+ (observed: `v20.19.0`) and npm workspaces install
- `better-sqlite3` native binding present (`node_modules/better-sqlite3/build/Release/better_sqlite3.node`). If missing: `npx prebuild-install` inside that package, or reinstall after a Node upgrade
- Playwright Chromium for browser suite: `npx playwright install chromium`

### Commands and observed results

| Command | Result |
| --- | --- |
| `npm run typecheck:all` | Pass (SDK, server, platform, demo, react-demo) |
| `npm test` | Pass — 49 files / 340 tests (includes structured Outbox + ordinary/Replay structured delivery + `operationalE2E`) |
| `npm run test:e2e` | Pass — 2 tests |
| `npm run test:browser` | Pass — 7 tests (3 new structured-observation cases + prior durable fault injection) |
| `npm run build:all` | Pass (SDK, server, platform, demo, react-demo) |
| `npm run dev:server` | Started; `GET http://127.0.0.1:9800/api/v1/health` → `200 {"status":"ok","apiVersion":"v1"}` |
| `npm run dev:demo` | Vite ready on `http://localhost:4173/` → `200` |
| `npm run dev:react-demo` | Vite ready on `http://localhost:4174/` → `200` |

### Structured acknowledgement paths (browser observed)

Seam: `test/browser/fixture.html` `__durableFixture.outboxPeek()` over IndexedDB `frontend-moniter-sdk-outbox` / `pending`.

1. **Ordinary event** — collector abort → IndexedDB row has `envelope` and no `encodedBody` → unblock + flush → pending cleared → event present in `/api/v1/events`.
2. **Recoverable failure (reload)** — same structured row survives full reload with unchanged `id` / `envelope.id` / `target` → `init()` resumes delivery → collector stores that target.
3. **Recoverable failure (connectivity)** — offline→reconnect peeks a structured envelope (`msg: offline-before-ack`) before restore; after online + flush, pending clears and collector stores the event.
4. **Replay** — `observeReplay({ postErrorDuration: 0 })` + `flushReplayOnError()` under collector abort → `kind: "replay-chunk"` structured envelope → unblock → `/api/v1/replays` contains the peeked `replayId`. (Native demo exposes Replay controls; React demo does not start Replay recording.)

### Gaps closed in this ticket

- Browser fixture gained `outboxPeek` / Replay flush helpers so structured persistence is observable in Chromium, not only in Vitest unit seams.
- `docs/durable-delivery-validation.md` updated for structured envelopes and the new browser scenarios.
