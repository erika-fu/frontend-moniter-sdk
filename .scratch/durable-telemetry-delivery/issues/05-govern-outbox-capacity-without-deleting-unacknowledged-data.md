# 05: Govern Outbox capacity without deleting unacknowledged data

**What to build:** Give the persistent Outbox explicit, observable capacity governance without silently deleting any record that lacks service acknowledgement. Normal reports, Error reports, and Replay data use independently visible budgets with reserved capacity for errors. When a budget reaches its hard limit, the SDK refuses new durable writes for the affected category and reports degraded delivery health; acknowledged delivery later frees capacity and resumes the category.

**Blocked by:** 02: Deliver normal reports through durable Outbox; 04: Deliver Replay through acknowledged chunks.

**Status:** ready-for-agent

- [ ] The SDK tracks persistent record count, byte usage, oldest pending age, and configured budget separately for normal reports, errors, and Replay data.
- [ ] Error reports retain reserved Outbox capacity so a volume spike of behavior or performance reports cannot consume all durable storage.
- [ ] Soft thresholds expose warning delivery health before a hard capacity refusal occurs.
- [ ] A hard capacity limit never silently deletes an unacknowledged record; it rejects new durable writes for the affected category and exposes a `storage-full`-equivalent delivery-health state.
- [ ] Acknowledged deletion frees capacity and permits durable writes to resume without SDK restart.
- [ ] IndexedDB quota failures, unavailable persistence, long-pending records, and browser storage-persistence refusal are explicit and observable outcomes.
- [ ] Any configured retention, admission, or Replay sampling decision is documented as an explicit product policy rather than a hidden eviction rule.
- [ ] Regression tests cover category isolation, reserved error capacity, soft and hard thresholds, quota failure, capacity recovery after acknowledgement, and restart recovery of capacity state.
