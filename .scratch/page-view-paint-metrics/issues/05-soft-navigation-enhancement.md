# 05: Add native Soft Navigation enhancement

**What to build:** Use browser Soft Navigation capabilities, when reliably available, as a progressive native Measurement Source for View First Contentful Paint and View Largest Contentful Paint. Native entries must correlate with the correct Page View and coexist safely with framework and container-based measurement. For each Page View and metric, the preferred formal source is Soft Navigation, then container observation, then an application mark; lower-priority observations must not create duplicate production samples. Browsers without complete support continue using existing sources without errors. The demo and documentation communicate detected support and the selected source without claiming universal Core Web Vitals coverage.

**Blocked by:** 03: Deliver View Largest Contentful Paint.

**Status:** done

- [x] Supported native Soft Navigation entries correlate with the correct Page View and produce the corresponding View Paint Metric with `soft-navigation` as Measurement Source.
- [x] Source selection follows `soft-navigation > container-observer > application-mark` and emits only one formal sample for each Page View and metric.
- [x] Measurement Source and Start Source remain independent when native paint data and router timing are combined.
- [x] Unsupported, partially supported, or rejected observer registration degrades safely to the existing measurement sources.
- [x] Platform filters and the Vue demo reveal browser support and the selected source without merging native and fallback samples by default.
- [x] Automated tests cover native correlation, priority, deduplication, partial support, fallback, and observer cleanup; documentation records compatibility and real-browser verification guidance.
