# 01: Add attribute-gated click reporting to the SDK

**What to build:** Allow applications to opt DOM elements into behavior click reporting by configuring an allowlist of attribute names. With no configured attributes, behavior monitoring must continue to collect page views and navigation changes but emit no click reports. When configured, a capture-phase browser `click` on an element or one of its descendants must resolve to the nearest marked ancestor and report only the allowed attributes plus safe, serializable interaction metadata. Full `innerHtml` and `outerHtml` content must no longer be exposed.

**Blocked by:** None (can start immediately).

**Status:** claimed

- [x] The aggregate behavior API and fine-grained click API expose one documented `clickAttributes` option whose values are copied, normalized, de-duplicated, and safely handle blank or invalid names.
- [x] Omitting `clickAttributes` or supplying an empty list emits no click reports and does not install an unnecessary click listener, without changing page-view or navigation reporting.
- [x] A capture-phase browser `click` resolves the nearest element in the composed event path that has at least one allowed attribute; clicks with no matching element are ignored.
- [x] Clicking a descendant of a marked element reports the marked ancestor as the target, including every allowed attribute present on that element; explicitly empty attribute values remain valid markers.
- [x] The click report contains the matched attributes, target tag, event timestamp, event type, dimensions, and an optional serializable node-name path, but does not contain `innerHtml`, `outerHtml`, DOM nodes, or other unapproved attributes.
- [x] Repeated startup on the same window updates both the callback and active attribute allowlist without duplicate listeners; stop, restart, SSR, and non-browser behavior remain safe.
- [x] Public package exports and generated declarations expose the new option and report contracts consistently.
- [x] Tests cover direct and nested matches, unmarked interactions, disallowed attributes, multiple and empty-value attributes, omitted and empty configuration, listener lifecycle, caller mutation of the original option array, and normal package entry points.
- [x] Integration coverage proves the report can be serialized and sent through the normal initialized reporting pipeline, and that a click report cannot block a subsequent error report.
- [x] SDK tests, type checking, and builds pass.

## Comments

- Implemented attribute-gated capture-phase `click` reporting via `clickAttributes` on `observeClick` / `observeBehavior`. Dropped `innerHtml` / `outerHtml`. `npm run check:sdk` passed.
