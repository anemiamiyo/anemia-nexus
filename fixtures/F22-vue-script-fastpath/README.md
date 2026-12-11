# F22 — Vue root for the narrow file fast path

The experimental narrow file fast path refuses any root that contains `.vue`
files (the Vue shadow SCIP is per-build, see `docs/24-implementation-status.md`
§24.4 item 16) and refuses `.vue` changes with `vue-scip-full-required`. This fixture
exists to prove those refusals fall back to the existing root rebuild and still
match a full build under the 12.2 gate.

Used by `packages/core/test/fastpath-integration.test.ts`.
