# Current status

**Status revision:** 127

**Stage:** SEA-Forge #111 bounded affordances and local Candidate Promotion

**Summary:** The Case field and focus projection ignore caller eligibility claims. Local promotion requires a direct operator, an applicable criterion, complete observations, matching evidence, a current parent and a legacy writer. Replayed promotions retain evidence for the selected candidate. Tool eligibility remains unverified.

**Verified:**

- 45 focused Bun tests passed across cognitive-affordance-reachability, cognitive-semantics, cognitive-focus, cognitive-bindings and J-COG-focus-authority.
- 10 focused Bun journey tests passed across J-COG-AFFORDANCE-field, cleanup, liveverify, attention, settlement-provenance and realitytrace using the existing RealityTrace CLI as SXR_BIN.
- The focused J-CGE-workspace-cutover R1 world.settle test passed for legacy, converged and paused workspaces.

**Limits:**

- The installed Cognate API cannot preview caller-specific authorization, lease and payment together. The three tool moves stay blocked. Resolver tests exercise verified facts and unit-aware payment checks without asserting live eligibility.
- The settlement-provenance governed peer is a test fixture. This evidence covers local promotion, observation and replay. It supplies no live SEA-Forge settlement receipt.
- Typecheck, the browser console journey and the full verification gate were not run locally. Broader verification belongs to the remote worker.

**Next:**

- Qualify the branch on the remote worker. Keep #111 open for the upstream read-only eligibility and payment preview before exposing tool moves as current.

**Evidence:**

- src/capabilities/cognitive.ts and src/cognitive/{affordance,case,world}.ts
- test/J-COG-AFFORDANCE-field.test.ts and test/cognitive-affordance-reachability.test.ts
- docs/workflows/cognitive-case-settlement.md
