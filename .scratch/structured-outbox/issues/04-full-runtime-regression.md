# 04: Verify structured Outbox delivery across service and demos

**What to build:** Prove that the SDK, collector service, native demo, and React demo remain buildable and runnable with structured Outbox persistence. Demonstrate real end-to-end acknowledgement for ordinary telemetry and Replay where exposed, including recovery after a recoverable delivery failure.

**Blocked by:** 02: Deliver ordinary reports from structured Outbox envelopes; 03: Deliver Replay chunks from structured Outbox envelopes.

**Status:** ready-for-agent

- [ ] Complete type checks, unit/integration tests, browser tests, end-to-end operational test, and all workspace builds pass.
- [ ] The collector service, native demo, and React demo each start successfully using documented project commands.
- [ ] An ordinary event can be observed persisted as a structured IndexedDB record, sent successfully, acknowledged by the service, and removed from the Outbox.
- [ ] A Replay upload, where available through the demos, follows the same structured-persistence and acknowledgement path.
- [ ] A deliberately recoverable delivery failure survives refresh or restored connectivity, retries successfully, and preserves event identity and semantic content.
- [ ] Record the exact commands, runtime prerequisites, and observed results in the implementation report.
