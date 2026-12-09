# Current status

**Status revision:** 87

**Stage:** Convergent governed execution 09 (#211): approve a Task criterion and pin its instrument

**Summary:** The operator now approves how a Task is judged. Intent and proposed criteria stay editable drafts; the new operator-only capability `task.criterion.approve` adopts the first effective criterion (or a named one), pins its scoring instrument (executable identity + independently controlled inputs, with the material under test declared separately) and records the approved declaration (kind, expected property, units, required status, measurement inputs, effective invocation, containment scope, unobserved limits) plus the approver, approval reference, Task + contract revision, criterion identity + digest and requirement source. The snapshot's digest is computed from the authenticated record source under the evidence-chain contract's `jcs-nfc-v1` encoding; the Workbench's new canonical encoder reproduces the frozen SEA-Forge golden vectors byte-for-byte. The view folds onto the Task row (`workbench.task.criterion.approved` → `task.approvedCriterion`) and is shown on the Contract chip and the Review ledger with its digest and approver. A later criterion or instrument revision is unusable for settlement until approved again, while the earlier approval stays readable. Agent-written evidence is recorded as an assertion that never closes a criterion.

**Verified:**

- `bun run typecheck`: exit 0
- Focused suites (new + modified + adjacent regression): `test/criterion-approval`, `test/workbench-criterion-approval`, `test/cge-contract-vectors`, `test/ui-contract`, `test/ui-review`, `test/criterion-authority`, `test/workbench-ledger`, `test/workbench-contract`, `test/slp-authority`, `test/SLP-containment-conformance` — 164 pass, 1 skip, 0 fail
- `bun test test/workbench-*`: 746 pass, 0 fail (22 files)
- `bun test test/J-WB-* test/E2E-workbench.test.ts test/criterion-authority.test.ts`: 19 pass, 0 fail (11 files)
- Cross-language gate: the Workbench's `jcs-nfc-v1` encoder reproduces `admission-binding` and `criterion-decision` `canonical_utf8` + sha256 byte-for-byte and the `measured-material` raw digests (`test/cge-contract-vectors.test.ts`)

**Limits:**

- Full `bun test` was stopped after the environment-dependent `E2E-case-assignment-handoff` failed on a 28 s timeout (realitytrace/SSH/PostgreSQL-dependent); it is unrelated to this change. The affected and adjacent suites were run instead.
- An agent's criterion/instrument draft is carried by the editable contract `acceptance` entries and the pure `proposeCriterion` model; there is no separate proposal event or proposal UI yet, so a draft is shown only as an editable contract criterion.
- The UI surfaces display the approved criterion (chip + review ledger); there is no approve button/form wiring yet, so adoption is reached through the `task.criterion.approve` capability.

**Next:** Bind the approved criterion at allow (#210) and into the governed run (#214) reuse `workbench.task.criterion.approved`; a later UI ticket adds the operator's adopt form on the Contract surface.
