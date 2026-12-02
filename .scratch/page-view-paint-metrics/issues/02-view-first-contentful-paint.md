# 02: Deliver View First Contentful Paint

**What to build:** Let an application observe when meaningful content belonging to a particular Page View first becomes visible. The metric is measured from that Page View's View Start, linked through `viewId`, and remains distinct from document-scoped FCP. Applications can explicitly mark meaningful content or declare a content region for observation; retained content, empty placeholders, spinners, and skeleton-only states do not qualify. The resulting metric flows through ingestion, page-oriented queries, and the monitoring platform with separate Measurement Source and Start Source dimensions. The Vue demo must include a reproducible skeleton-to-content scenario, and documentation must explain the metric semantics and integration choices.

**Blocked by:** 01: Establish the Page View lifecycle.

**Status:** done

- [x] Each measurable Page View can emit at most one final `view-first-contentful-paint` report linked to its Page View identity.
- [x] Application marks and declared-content observation are supported as distinct Measurement Sources, without treating retained, placeholder, spinner, or skeleton-only content as valid.
- [x] Existing document FCP collection and naming remain unchanged and cannot be confused with the View Paint Metric in report types or queries.
- [x] Server queries aggregate primarily by Page Name with Route Pattern fallback and expose Measurement Source, Start Source, sample count, and P50/P75/P95.
- [x] The platform presents View First Contentful Paint separately from document performance and exposes its source dimensions.
- [x] The Vue demo, SDK tests, server aggregation tests, HTTP ingestion-to-query test, and documentation demonstrate an end-to-end delayed-content measurement.
