# 03: Schedule retries and lifecycle handoffs

**What to build:** Make pending normal-report Outbox records retry automatically and transparently. The SDK retries eligible records during normal foreground operation after initialization, when the browser returns online, when the document becomes active, and when a bounded backoff delay expires. During page hiding or termination, it may make a small best-effort lifecycle handoff, but it never removes an Outbox record solely because a browser accepted Beacon or started a keepalive request.

**Blocked by:** 02: Deliver normal reports through durable Outbox.

**Status:** ready-for-agent

- [ ] Retryable delivery failures use bounded exponential backoff with jitter; server retry-delay guidance is honored when provided.
- [ ] Permanent client/protocol rejections do not retry indefinitely and are exposed as delivery-health outcomes.
- [ ] SDK startup, `online`, document reactivation, and the scheduled due time can each resume eligible delivery.
- [ ] `visibilitychange` to `hidden` and `pagehide` only select pending payloads within the documented lifecycle size budget.
- [ ] Beacon acceptance and keepalive handoff do not delete persistent records without a valid service acknowledgement.
- [ ] When persistence is unavailable, the SDK explicitly uses a bounded in-memory best-effort fallback and exposes degraded delivery health rather than claiming durability.
- [ ] Delivery-health information includes pending records and bytes, retry count, acknowledgement latency, permanent rejection, and persistence failure.
- [ ] Regression tests cover offline-to-online recovery, hidden-page delivery, accepted-but-unacknowledged lifecycle handoff, backoff scheduling, retry delay, permanent rejection, and persistence failure.
