# 06: Complete Page View paint analysis

**What to build:** Provide a coherent commercial analysis experience across initial document presentations and later client-rendered Page Views. The query layer projects existing document FCP/LCP onto the initial Page View without duplicate client reports, retains document-versus-view scope, and computes Metric Coverage from measurable Page Views rather than only successful metric samples. Missing paint measurements remain absent. The performance platform presents percentiles, sample sizes, coverage, source composition, and scope filters with Page Name as the primary aggregation and Route Pattern as fallback. The demos and documentation tell one complete story from integration through diagnosis.

**Blocked by:** 03: Deliver View Largest Contentful Paint; 04: Deliver Key Content Paint; 05: Add native Soft Navigation enhancement.

**Status:** done

- [x] Existing document FCP/LCP measurements can be viewed as metrics of the initial Page View without duplicate client emission and while retaining `document` scope.
- [x] View metrics retain `view` scope, and queries do not combine different scopes, Measurement Sources, or Start Sources by default.
- [x] Metric Coverage uses measurable Page Views as its denominator; missing measurements remain absent and are never converted to zero or timeout-valued samples.
- [x] Page-oriented results aggregate by Page Name with Route Pattern fallback and retain sanitized Page URL only for individual diagnosis.
- [x] The platform displays P50/P75/P95, sample count, Metric Coverage, source composition, and document/client-side scope filters without applying Core Web Vitals quality ratings to View Paint Metrics.
- [x] Operational end-to-end tests cover Page View ingestion, present and missing metrics, document projection, grouping, source separation, coverage, and platform response contracts.
- [x] The Vue demo presents the complete analysis flow, the React demo reflects the supported collection surface, and the README plus performance, behaviour, server, internal, and business integration documentation are consistent.
