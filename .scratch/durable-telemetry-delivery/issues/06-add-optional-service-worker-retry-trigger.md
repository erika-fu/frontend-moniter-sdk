# 06: Add optional Service Worker retry trigger

**What to build:** Where an application already owns and registers a Service Worker, let it request an additional future opportunity to deliver pending Outbox records. Foreground delivery remains complete and correct without a Service Worker or Background Sync; this capability is only an optional accelerator and uses the same stable identifiers, acknowledgement validation, and deletion rules as foreground delivery.

**Blocked by:** 03: Schedule retries and lifecycle handoffs; 05: Govern Outbox capacity without deleting unacknowledged data.

**Status:** ready-for-agent

- [ ] Applications without a Service Worker or without Background Sync retain the complete foreground delivery behavior without errors or reduced guarantees.
- [ ] When supported and explicitly enabled, a pending Outbox can register an optional background retry trigger.
- [ ] A Service Worker delivery uses the same stable envelope identifiers and deletes records only after a valid service acknowledgement.
- [ ] Missing support, denied registration, delayed execution, repeated execution, or cleared sync registration leaves records pending for foreground retry.
- [ ] Delivery health distinguishes optional background-trigger availability from actual collector acknowledgement.
- [ ] Tests cover absent Service Worker support, failed sync registration, repeated background attempts, and acknowledged cleanup.
- [ ] Documentation states that Background Sync is an opportunistic retry trigger, not a delivery guarantee.
