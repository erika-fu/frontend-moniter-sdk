# 05: Govern Outbox capacity without deleting unacknowledged data

**What to build:** Give the persistent Outbox explicit, observable capacity governance without silently deleting any record that lacks service acknowledgement. Normal reports, Error reports, and Replay data use independently visible budgets with reserved capacity for errors. When a budget reaches its hard limit, the SDK refuses new durable writes for the affected category and reports degraded delivery health; acknowledged delivery later frees capacity and resumes the category.

**Blocked by:** 02: Deliver normal reports through durable Outbox; 04: Deliver Replay through acknowledged chunks.

**Status:** resolved

- [x] The SDK tracks persistent record count, byte usage, oldest pending age, and configured budget separately for normal reports, errors, and Replay data.
- [x] Error reports retain reserved Outbox capacity so a volume spike of behavior or performance reports cannot consume all durable storage.
- [x] Soft thresholds expose warning delivery health before a hard capacity refusal occurs.
- [x] A hard capacity limit never silently deletes an unacknowledged record; it rejects new durable writes for the affected category and exposes a `storage-full`-equivalent delivery-health state.
- [x] Acknowledged deletion frees capacity and permits durable writes to resume without SDK restart.
- [x] IndexedDB quota failures, unavailable persistence, long-pending records, and browser storage-persistence refusal are explicit and observable outcomes.
- [x] Any configured retention, admission, or Replay sampling decision is documented as an explicit product policy rather than a hidden eviction rule.
- [x] Regression tests cover category isolation, reserved error capacity, soft and hard thresholds, quota failure, capacity recovery after acknowledgement, and restart recovery of capacity state.


## Answer

`src/outbox/capacity.ts` defines the policy: three independent per-category hard budgets (`normal` 500 records / 4 MiB, `error` 200 / 2 MiB, `replay` 64 / 16 MiB), an 80% soft threshold, and a 24 h long-pending age, tunable with `init({ outbox })`. Error capacity is reserved by construction: `stageBatchRecords()` (`src/report.ts`) envelopes errors apart from other reports (a mixed batch becomes two envelopes; a batch without errors is still exactly one), and every record carries a `category`. `enqueueRecord()` (`src/outbox/queue.ts`) admits against the category budget and otherwise returns `refused`: the write is rejected and counted, and no stored record is ever evicted. `removeRecords()` and a permanent rejection free capacity, so the category resumes with no restart.

`getDeliveryHealth()` gains `state` (`healthy | warning | degraded | storage-full`), `capacity[category]` (records, bytes, `oldestPendingAgeMs`, budget, state, warnings, refused counts), `persistenceFailureKind` (`unavailable | quota-exceeded | error`), `quotaFailures`, `storagePersistence` (from `navigator.storage.persist()`, requested once at `init()`), and `purgedRejectedRecords`. Documented in `docs/reporting.md` ("Outbox capacity governance").

Behaviour notes:

- Writes (`putOutboxRecord`, `deleteOutboxRecords`) now resolve on transaction commit rather than request success, because quota failures usually surface at commit. A failing request's error is kept and used when the transaction aborts, so a `QuotaExceededError` is not downgraded to a generic failure.
- A successful IndexedDB *read* no longer clears a write failure (it used to call `recordPersistenceOk()`); only a successful write or delete does. Otherwise the read that follows every delivery attempt would erase `quota-exceeded` immediately.
- Hydration: reporting kicks `hydrateOutbox()` as soon as it is configured, and the first `enqueueRecord()` waits for it, so usage left by an earlier page load is counted. Records waiting for their admission decision are `provisional`: visible to lifecycle handoff, but not counted toward capacity (so concurrent cold-start records cannot refuse each other) and not written by `saveRecord` (so a failed keepalive retry cannot bypass admission). A record acknowledged while waiting returns `acknowledged` and is not written, so it cannot be resurrected. Residual risk: a `pagehide` that fires before the first IndexedDB read finishes delays that record's write by one read.
- `createdAt` is strictly increasing (`nextCreatedAt()`), so records sealed in the same millisecond keep their sealed order instead of being delivered in random-id order.
- The `storage-full` flag set by a refusal while usage is still below the hard limit (for example a large record against a nearly full byte budget) lives in memory, so after a reload that category shows `ok`/`warning` until the next refused write. Usage, age and limit-based `storage-full` are rebuilt from storage.
- Permanently rejected diagnostic records no longer occupy category budgets, but only the newest 50 are kept (`purgedRejectedRecords`); without that bound they would eventually lock a category forever.
- A refused Replay chunk keeps its number, so the service shows the replay as `incomplete` (missing chunk).
- A record larger than its category's byte budget is refused but does not mark the category `storage-full`.
- Memory-fallback records are not counted as persistent usage; the existing bounded memory lane (and its `droppedMemoryRecords` counter) is unchanged.
- Refused data is not retried or held anywhere: it is gone, and the counters are the only trace.

Tests: `test/outboxCapacity.test.ts` (policy math, option validation, per-category tracking and oldest age, error reserve under a normal spike, mixed-batch splitting, Replay isolation and chunk gap, soft then hard thresholds, no-eviction refusal, byte and oversize refusal, recovery after acknowledgement, restart recovery and hydration before first admission, ack-during-hydration, quota failure at request and at commit, unavailable IndexedDB, long-pending, storage-persistence granted/denied/unsupported/error and once-per-startup, rejected-record retention).
