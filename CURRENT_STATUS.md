# Current status

**Status revision:** 80

**Stage:** T3 (#139): SQLite local store cutover with a non-blocking legacy pg0 notice

**Summary:** Local Cell durable storage now defaults to `<home>/workbench.sqlite` through `@godspeedai/cognate-store-sqlite` and no longer launches pg0 at startup. `COGNATE_POSTGRES_URL` remains an explicit opt-in PostgreSQL backend, `COGNATE_PG0_OPT_IN=1` keeps the legacy bundled pg0 path for machines that have not exported yet, and a home holding legacy pg0 data gets a non-blocking notice naming the location, the environment variable and the manual export route.

**Verified:**

- `bun run typecheck`: 0 errors
- `bun test test/store-sqlite-cutover.test.ts`: 11 pass, 0 fail (server boot on `workbench.sqlite` without pg0, authority grants persisting across a restart, concurrent reads and writes, the opt-in PostgreSQL path, and the legacy notice without a boot stall)
- `bun test --timeout 60000 test/J-G-persistence.test.ts test/J-CAP-review-r2.test.ts`: 16 pass, 0 fail
- Full `bun test --timeout 15000 test` run: 4 failures, all `this test timed out` under host load (E2E case handoff, `J-G-persistence`, capacity attribution, `J-CAP-review-r2 B6`); every one passes when re-run in isolation

**Limits:**

- The full Workbench suite was not observed green in one run on this host: four long tests exceeded their per-test timeout while a Rust build and a second JS suite shared the machine.
- No automated pg0 → SQLite data export is performed; the notice documents the manual route only.

**Next:**

- Re-run the full Workbench suite on an unloaded host and record the exit status.
- T7 (#143) adds Connect RPC stream replay and idempotency to the same SQLite store.

**Evidence:**

- `src/store.ts`
- `src/cli.ts`
- `src/server.ts`
- `src/capabilities/authorityGrants.ts`
- `package.json`
- `test/store-sqlite-cutover.test.ts`
- `test/helpers.ts`
