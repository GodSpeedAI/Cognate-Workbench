# Current status

**Status revision:** 84

**Stage:** #137: all Cognate pins exactly 0.12.0, no vendored tarballs

**Summary:** Every @godspeedai/cognate-* spec and override is exactly 0.12.0 from npm; the last 5 vendored tarballs and the gate allowlist are removed. The gate also checks nested lockfile keys and rejects tarballs only for Cognate entries (test/check-cognate-pins.test.ts). The 0.12.0 breaking changes (createRlmAgent getService, provider.invoke throw as lost response) needed no source change: src/server.ts already passes getService and tsc is clean.

**Verified:**

- bun run typecheck: exit 0
- bun test on 19 settlement, receipt, governance, RLM and expert-model files: 114 pass, 3 skip, 0 fail

**Limits:**

- Full bun test not run (environment-dependent E2E: realitytrace binary, SSH, PostgreSQL); J-RLM-contained-port bwrap lanes not run.

**Next:** Merge after CI.
