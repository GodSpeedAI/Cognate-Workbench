# Current status

**Status revision:** 86

**Stage:** Convergent governed execution 03 (#205): pin the integration baseline and record the run manifest

**Summary:** Integration tooling to stand up an isolated workspace from the reviewed refs and freeze a run manifest before a qualification run. `integration/baseline.json` records the reviewed starting refs (SEA-Forge `10c34d8e`, Cognate `7eeac555`, Workbench `6a0eab15`, RealityTrace `1151d0b3`) as full commit SHAs with their short reviewed form. `scripts/run-manifest.ts` has three commands: `prepare` resolves every ref first and refuses, before touching the workspace, if one does not resolve; `manifest --kind isolated-run|rollout` records the commits, lockfile digests, resolved Cognate package identities, the bubblewrap version/SHA-256/provenance, host and toolchain versions and the effective execution profile; `verify` re-reads the workspace and names every loaded artifact that does not match. A rollout is refused when a resolved Cognate package did not come from the npm registry (an isolated run may precede publication; a rollout may not).

**Verified:**

- `bun run typecheck`: exit 0
- `bun test test/run-manifest.test.ts` (new): 8 pass, 0 fail — refuse-on-unresolved-ref, verify-mismatch, isolated-run vs rollout, lockfile package identity, committed baseline refs
- `bun scripts/run-manifest.ts prepare --dir ~/.cache/cge-205/integration`: exit 0, four repos checked out at the recorded SHAs
- `bun scripts/run-manifest.ts manifest --kind isolated-run`: wrote a manifest with 4 lockfile digests, 37 Cognate package identities (0.12.0 registry), bubblewrap 0.13.1 + SHA-256, host/toolchain
- `bun scripts/run-manifest.ts verify`: exit 0 on the matching workspace; exit 1 naming `lockfile:sea-forge:Cargo.lock` after a one-byte tamper

**Limits:**

- Full `bun test` not run (environment-dependent E2E: realitytrace binary, SSH, PostgreSQL); the change adds tooling and one unit test file only.
- `verify` gates on the pinned artifacts (commits, lockfile digests, Cognate package identities, bubblewrap version/SHA-256, execution-profile digest); host and toolchain are recorded but not gated, since a rollout may run on a different host.
- The real `prepare` was run against GitHub with the reviewed refs; the refuse path was exercised with a synthetic unresolved ref.

**Next:** The qualification run consumes the manifest: prepare, apply first-slice changes, then freeze one manifest and verify each built workspace against it before a run.

**Evidence:** `integration/baseline.json`, `integration/README.md`, `scripts/run-manifest.ts`, `test/run-manifest.test.ts`, `justfile`, `scripts/README.md`

**Spec:** GodSpeedAI/SEA-Forge#201 (#205)
