# 01: Establish the Page View lifecycle

**What to build:** Give every initially loaded or client-rendered page presentation a stable Page View identity and timing context that later View Paint Metrics can reference. A routing framework can report when a Navigation Attempt begins and when its destination is committed; automatic History and URL observation remains available as a lower-fidelity fallback. Cancelled destinations never become Page Views, while a redirect chain produces only the final displayed Page View and retains the original start and redirect count. Each emitted Page View carries a unique identity, Page Name when supplied, Route Pattern fallback, sanitized Page URL, and Start Source. Existing automatic page-view behaviour remains compatible. The Vue demo must show manual and automatic integration, the React demo must reflect the public API, and the behaviour and integration documentation must explain the lifecycle and privacy boundaries.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] An initial document presentation and each committed client-side destination emit exactly one Page View with a stable `viewId` and View Start context.
- [x] Framework/manual integration can represent Navigation Attempt start, destination commit, cancellation, and redirects without creating Page Views for destinations that were never displayed.
- [x] Automatic History, Hash, and URL observation continues to work as a lower-fidelity fallback and reports its Start Source.
- [x] Page View reports carry an application Page Name when provided, otherwise a Route Pattern where available, plus a sanitized Page URL suitable for diagnosis.
- [x] Existing page-view deduplication, stop/restart behaviour, and public API compatibility remain covered by automated tests.
- [x] The Vue and React demos and the behaviour/business integration documentation demonstrate the new Page View lifecycle and URL sanitization expectations.
