# Current status

**Status revision:** 109

**Stage:** SEA-Forge#221 PR #72: all 15 CodeRabbit threads addressed (incl. per-run binding cache + MenuSelect disabled-close from re-review)

**Summary:** All 13 coordinator-listed threads plus 2 re-review threads (found on the fix push) addressed and replied/resolved on PR #72. Behavior fixes: (1) Detached sessions (MAJOR): CriterionAdmissionAuthority re-checks the currently admitted binding via an injected binding source (server.ts wires the criterion resolver over projections at composition) before presenting any cached binding; missing/changed current binding evicts the context cache and decides plainly — no operator-resolved approval from a stale entry (red-first unit case). (2) Per-run attribution (MAJOR, re-review): bindings retained per invocation under governing context; capability invocations carry only the session correlation, so overlapping same-session bound runs are indistinguishable — presentation now fails closed to a plain decide when >1 distinct binding matches, instead of presenting the latest start's binding on another run's operation; single-run path unchanged (unit case: two starts, capability op escalates plainly, zero capability mints, no binding attached). (3) Retained boot sweep: orchestrator sweep memoized + exposed as sweepComplete (server AppServer type updated); B2 restart leg awaits it before the idempotency snapshot (idle() alone insufficient). UI fixes: approval form visible for ACCEPTED (hidden only OPERATIONALIZED; RUNNING lock kept); stale criterion pick falls back to firstRequired when pick no longer exists; empty controlledInputs allowed (server validates entries); MenuSelect closes on disable + guarded onPick (gate test added). Manifest/test honesty: fixture IDs require own catalog entry (constructor refused); SEA provenance derived from executable path (pinned-build layout names its rev and validates == pinned; any other executable records local-override tied to measured digest — local manifests now show override:<sha>); harness writer takes actual recorded criterionBasis + evidence-row facts and row-matches attempt/invocation/observation before building (no supplied statuses; AC6 refusals intact); S1 asserts recorded verifier outputSha256 == sha256(printed rev2 sha + newline) on the observation-matched row; bootCellApp releases app/client when model.configure fails; Lane C screenshots go to fresh .tmp/cge221-screenshots run dirs with failures propagating (CI uploads that dir, error-if-absent; tracked stale PNGs removed) and AC1/AC2 callout state+reason asserted scoped to the criterion surface element before/after reload. No AC6 refusal weakened; bridge fail-closed posture preserved throughout.

**Verified:**

- Local unit/guards: boundary-sfwp + native-select + bridge (9 cases incl. detached red-first + overlapping-starts) + ui-menu-select (incl. disabled-close case) + manifest (25+3 incl. constructor/override refusals) green; typecheck clean.

- Local live full #221 set (full stack env): verifier + S1 + B2 + Lane C browser = 33 pass / 0 fail / 406 expects [131.75s] after T13/T14 (single-run bridge path + MenuSelect form exercised end-to-end; manifests written with local-override SEA provenance).

- Remote rb.sh bundle at final tree (job id in session report): typecheck + pins + guards/bridge/manifest/verifier-fixture/S1/B2/C/verifier-live-skips/version-gate/WP23/why/outcome — see report for counts + check-current.

**Limits:**

- Overlapping same-session bound runs: per-op presentation fails closed to plain decide (settlement later refuses criterion closed) because capability operations carry no run id to select the owning run — attribution-safe degradation, documented in criterionAdmission.ts header; single-run sessions (the journey norm) unaffected.

- Tracked Lane C screenshots removed by design (run-dir artifacts + CI upload carry evidence; committed PNGs were the stale-evidence hazard).

- Commits local until push in this session; threads replied + resolved via GraphQL after push; not merged.

**Next:**

- Push bdd36e5+3c1b4e9+this status commit; reply-first + resolve all 15 PR #72 threads with per-thread evidence.

- Coordinator merges PR #72 after CI green.
