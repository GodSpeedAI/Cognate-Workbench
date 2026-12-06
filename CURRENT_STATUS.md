# Current status

**Status revision:** 83

**Stage:** #137: 25 vendored Cognate tarballs replaced by exact npm 0.11.0; pin gate added

**Summary:** 25 override tarballs byte-identical to the npm 0.11.0 release are removed and pinned from the registry. Five (realitytrace, runtime-api, runtime-bun, store-postgres, store-sqlite) differ from the published 0.11.0 (it lacks the RLM APIs src compiles against) and stay vendored, allowlisted in scripts/check-cognate-pins.ts, which CI runs after install.

**Verified:**

- bun run typecheck: exit 0
- bun test receipt-relay + governance-env: 4 pass 0 fail
- check-cognate-pins: ok, fails on ^0.11.0

**Limits:**

- Full bun test not completed: partial run showed environment failures (missing realitytrace binary, SSH, PostgreSQL-dependent E2E); no baseline comparison.

**Next:** Republish the five packages so the Workbench can drop the last tarballs.
