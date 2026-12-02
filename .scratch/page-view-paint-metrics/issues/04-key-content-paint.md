# 04: Deliver Key Content Paint

**What to build:** Allow applications to measure when named, task-critical content becomes visible in a Page View even when that content is not the largest element. A product price, order status, result list, or similar application-declared target can produce a Key Content Paint linked to the Page View. It is a separate metric rather than a fallback or alias for View Largest Contentful Paint. The complete path includes querying, platform presentation, demos, tests, and integration guidance.

**Blocked by:** 02: Deliver View First Contentful Paint.

**Status:** done

- [x] Applications can report named Key Content Paint measurements from View Start and correlate them with a Page View identity.
- [x] Each Page View and key-content name combination emits at most one final measurement, while different names can coexist on the same Page View.
- [x] Key Content Paint has its own report and query identity and is never included in View Largest Contentful Paint samples or percentiles.
- [x] Server queries support Page Name or Route Pattern aggregation, key-content name filtering, Measurement Source, Start Source, sample count, and percentiles.
- [x] The platform presents Key Content Paint in a distinct section with terminology that does not imply a standard Web Vital.
- [x] The Vue demo contrasts a largest visual candidate with a smaller task-critical element, and SDK/server/end-to-end tests plus documentation preserve that semantic distinction.
