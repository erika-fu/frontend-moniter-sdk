# 02: Demonstrate attribute-gated clicks in the Vue demo

**What to build:** Make the Vue scenario lab demonstrate the SDK's explicit click opt-in boundary. Configure behavior monitoring to allow `clstag`, mark the controls whose clicks should be reported with stable and meaningful values, and provide a clear unmarked comparison interaction that continues to work without producing a click report.

**Blocked by:** 01/Add attribute-gated click reporting to the SDK.

**Status:** ready-for-agent

- [ ] The Vue demo starts behavior monitoring with `clstag` as an allowed click attribute.
- [ ] Controls intended to demonstrate monitored interactions use stable `clstag` values that describe the action rather than user data or mutable display text.
- [ ] At least one visible, functional control is intentionally unmarked so a developer can compare marked and unmarked behavior.
- [ ] Visible demo guidance states that only controls carrying an allowed marker produce behavior click reports.
- [ ] Focused automated verification covers the demo configuration and both marked and unmarked examples.
- [ ] Existing error, network, page-view, and replay scenarios continue to work.
- [ ] Vue demo tests, type checking, and production build pass against the updated SDK.
