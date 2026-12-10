# F21 — narrow file fast path

Single-root TypeScript fixture for the experimental file fast path
(`NEXUS_FILE_FASTPATH=1`). `src/core.ts` holds the kinds of declarations the
detector must classify (exported function, class method, arrow const, exported
const, interface), `src/service.ts` / `src/panel.ts` / `src/index.ts` give it
cross-file references, calls and a barrel re-export so a body-only change can
be compared against a full rebuild with the 12.2 gate.

Used by `packages/core/test/fastpath-integration.test.ts`.
