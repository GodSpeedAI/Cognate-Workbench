# Current status

**Status revision:** 108

**Stage:** SEA-Forge#221 PR #72 CodeRabbit threads: all 13 addressed (detached-session guard, sweep completion, manifest provenance/evidence honesty, UI fixes, browser assert scoping)

**Summary:** All 13 unresolved CodeRabbit threads on PR #72 addressed (36a2bba, e9c6a0f, 0debf81; each verified against current code first, none already-fixed). MAJOR detached sessions (criterionAdmission): cached governing-context bindings were never evicted, so a detached session's later consequential calls could receive operator-resolved approvals minted from an earlier start. Fix: injected binding source (server.ts composition: criterion resolver over projections via projectionReaders) re-checked before every cached presentation — missing/changed current binding evicts the entry and decides plainly (fail-closed, no mint); unit case red-first (setBindingSource missing) then green (detached -> passthrough escalate, zero new mints). MAJOR Workbench approval guard: form now hidden only for OPERATIONALIZED (ACCEPTED re-approval opens new review cycle per server handler+reducer; RUNNING lock preserved). MAJOR screenshots (E2E + verify.yml): captures write to a fresh .tmp/cge221-screenshots/<run> dir, failures propagate (no catch-swallow), manifest lists only successful captures, CI uploads that dir with if-no-files-found:error; tracked stale cge221 PNGs removed. MAJOR AC2 callout: expectCriterionSurface now scopes to the criterion surface element (data-surface-id workbench:criterion:...) asserting state+reason+settled:false inside it, before and after reload (whole-page text search removed). MAJOR S1 verifier output: final evidence row matched to settled observation (observationId assert) + outputSha256 == sha256(printed rev2 sha + newline). MAJOR manifest writer: takes actual recorded criterionBasis + evidence-row facts (qualified/signature/anchor as recorded), row-matches attempt/invocation/observation before building — supplied statuses deleted; AC6 refusals preserved (builder still refuses non-sea-decision/unqualified/unverified/unanchored). Minors: fixture IDs require own catalog entry (constructor refused, unit case added); SEA provenance derived from executable path (pinned-build layout names its rev, validated == pinned; any other executable records local-override tied to measured digest — local manifests now honestly show override:<sha>); stale criterion pick falls back to firstRequired when pick no longer exists; empty controlledInputs allowed (server validates entries); bootCellApp releases app/client when model.configure fails; boot sweep memoized + exposed as settlement.sweepComplete (orchestrator+server AppServer type) and B2 restart leg awaits it before idempotency snapshot (idle() alone insufficient).

**Verified:**

- Local unit/guards: boundary-sfwp + native-select-guard + bridge (incl. new detached case, red-first) + manifest (25+3 cases incl. constructor/override refusals) = 41 pass / 133 expects pre-live; typecheck clean.

- Local live full #221 set (full stack env): verifier + S1 + B2 + Lane C browser = 33 pass / 0 fail / 406 expects [96.08s] — detached-guard wiring exercised by every bound live leg (provider resolves current binding at govern time), sweepComplete awaited in B2 restart leg, scoped callout asserts green both journeys + reload, manifests written with local-override SEA provenance (inspected: rev=override:23bdefd6...).

- Remote rb.sh job 20261211-202619-170f2f (commit 0debf81): succeeded exit_code 0, --check-current fresh=true — typecheck + pins + 13-file bundle (guards, bridge, manifest, verifier fixture, S1/B2/C ungated+skips, version gate, slp binding, why, outcome, ui-menu-select): 178 pass / 6 skip / 0 fail / 1089 expects [29.52s].

**Limits:**

- Binding-source check adds one resolver read (projections) per consequential invocation in bound runs only; unbound runs and all other shapes keep the byte-identical passthrough. Cache eviction is per-process presentation state (restart already loses cache -> plain decide, fail-closed at settlement).

- Tracked Lane C screenshots removed by design (run-specific .tmp dirs + CI artifact upload now carry evidence; committed PNGs were the stale-evidence hazard the threads flagged).

- Commits local until push in this session; not merged. PR threads replied + resolved via GraphQL after push.

**Next:**

- Push 36a2bba+e9c6a0f+0debf81+this status commit; reply+resolve all 13 PR #72 threads with per-thread evidence.

- Coordinator merges PR #72 after CI green (authority-settlement job now also exercises detached-guard wiring via live legs).
