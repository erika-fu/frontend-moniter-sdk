# 03: Document click-marker migration and privacy rules

**What to build:** Publish a coherent migration guide and reference documentation for explicit, attribute-gated click reporting. Explain how applications configure allowed attributes, mark elements, interpret nearest-ancestor attribution and the new report payload, and migrate from automatic collection of every mouse or touch interaction. Make the privacy boundary and safe attribute-value guidance explicit.

**Blocked by:** 01/Add attribute-gated click reporting to the SDK; 02/Demonstrate attribute-gated clicks in the Vue demo.

**Status:** ready-for-agent

- [x] Top-level usage and behavior-monitoring references show `clickAttributes` configuration with a `clstag` example and state that omitted or empty configuration disables click reporting only.
- [x] Documentation explains capture-phase browser `click` semantics, nearest marked ancestor resolution, multiple and empty-value markers, and how unmarked interactions are ignored.
- [x] The documented report contract includes approved attributes and safe metadata, and no longer presents `innerHtml` or `outerHtml` as click fields.
- [x] Migration guidance clearly identifies the behavioral and payload-schema changes from automatic `mousedown`/`touchstart` collection.
- [x] Privacy guidance warns that allowed attribute values are application-controlled and must not contain secrets, personal data, user input, or unbounded identifiers.
- [x] Internal flow and historical event-path documentation preserve the requirement that browser objects are converted before entering the report queue.
- [x] First-party examples are audited so they either opt into click reporting explicitly or state that they demonstrate page-view and navigation behavior only.
- [x] Documentation checks and repository build/test verification pass.

## Comments

- Documented attribute-gated `click` reporting, the `mousedown` / `touchstart` migration, and the privacy boundary. Vue demo opts in with `clstag`; React demo states that it demonstrates page-view and navigation only.
