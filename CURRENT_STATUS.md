# Current status

**Status revision:** 133

**Stage:** Release blocked; E2E-cge221 journeys made deterministic

**Summary:** The #221 journeys wait for the workspace's world badge instead of racing it, and the missing-showing journey asserts the premise that makes it deterministic.

**Verified:**

- Typecheck passed on this change.
- CI is the only live evidence for test/E2E-cge221-journeys.test.ts (it needs the released SEA-Forge stack and bubblewrap); the result of this change's run is on its pull request.
- On main before this change, the last three verify runs failed in that file: the badge was read the moment the workspace row appeared and was still UNKNOWN (runs 50579423382, 50600994711, 50602530139).

**Limits:**

- The journeys' live evidence comes from the authority-settlement job only; nothing live was run on the development machine for this change.
- See Horizon .agents/reports/composition/secondary.md on feat/compositional-workspace for verification scope and remaining blockers. Existing release and authority requirements still apply.

**Next:** Land this change and read the green authority-settlement log, which must contain the line (pass) #221 Lane C (live, browser). Then close #89. Verify draft recovery across workspace changes, remote provider access and multi-source attention before release. Recheck both hosts with a compatible SDK distribution.

**Evidence:**

- test/E2E-cge221-journeys.test.ts
- test/liveSettlement.ts
- scripts/check-explorer.mjs
- scripts/check-highlights.mjs

**Spec:** Cognate surface/2 and existing host contracts, no normative revision
