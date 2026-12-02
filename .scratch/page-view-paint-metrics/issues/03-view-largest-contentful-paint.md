# 03: Deliver View Largest Contentful Paint

**What to build:** Let an application measure the largest eligible content painted within a declared above-the-fold region of each Page View. Candidate changes remain local until the metric is finalized; only one final value is reported for a Page View. Public navigation, overlays, advertising, and recommendation regions are excluded unless deliberately included. Finalization occurs on trusted interaction, page hiding, the next Page View, or an observation timeout; a timeout ends observation but is never substituted as a metric value. The metric is queryable and visible in the platform with its finalization reason and source dimensions. The Vue demo must make candidate replacement and excluded larger content easy to inspect.

**Blocked by:** 02: Deliver View First Contentful Paint.

**Status:** done

- [x] A Page View can declare an above-the-fold content region and emit at most one final `view-largest-contentful-paint` report linked by `viewId`.
- [x] Candidate selection is confined to eligible content in the declared region, and excluded shared or non-primary regions cannot become candidates by default.
- [x] Trusted interaction, page hiding, the next Page View, and timeout all stop observation with an explicit finalization reason when a valid candidate exists.
- [x] A timeout or Page View end with no eligible candidate produces no fabricated zero or timeout-valued measurement.
- [x] Server queries and the platform expose page aggregation, percentiles, sample count, Measurement Source, Start Source, and finalization reason without merging the metric with document LCP.
- [x] The Vue demo, collector tests, cleanup tests, server tests, end-to-end test, and documentation cover candidate replacement, exclusions, all finalization paths, and no-candidate behaviour.
