# Current status

**Status revision:** 114

**Stage:** SEA-Forge#229 PR #74: scoped correction to the :348 settled-head fix (legacy world.settle writer promotes; judge labels never do)

**Summary:** CI shard 2/4 (run 48906798960) failed test/J-COG-cleanup.test.ts:129 after restart: foldLineage settledHead != c2. Root cause confirmed: rev113's blanket skip (any verdictAuthority:local-label-only record) also neutralised explicit human world.settle acts, because world.settle is the only stamper of that marker — but in a legacy (non-converged) workspace that act IS the legacy writer (#222 cutover keeps it authoritative until cutover; converged workspaces refuse outright, R1). Scoped rule: payload provenance distinguishes the two — world.settle now stamps settlementAct:"human-world-settle" (HUMAN_SETTLE_ACT, src/settlement/provenance.ts) beside the local label, and foldLineage skips promotion only for act-less local-label assertions (judge-derived labels, which travel on experiment round records and never emit world.settled). Historical unlabelled records still promote (replay preserved); converged refusal unchanged; #229 demotion of judgeRound untouched. E2E-cognitive-console re-migrated to scoped semantics (explicit legacy settle promotes + label/act asserted on the event); J-COG-cleanup passes unmodified. Executor/governance paths unchanged, so no live-leg re-run (fold + payload stamp only).

**Verified:**

- Local: typecheck clean; J-COG-cleanup + J-WB-experiment-task (fake legs incl. scoped T1 unit: act-less label no promote, act-stamped promotes, historical promotes) + cognitive-semantics = 42 pass / 2 skip (live gated); E2E-cognitive-console + J-CGE-workspace-cutover + J-COG-settlement-provenance + J-COG-search = 48 pass.
- Remote rb.sh bundle incl. J-COG-cleanup on pushed tree + check-current fresh (job id in session report).

**Limits:**

- NOT_RUN: SW02 offline, pg0, multi-process live. Live J-WB legs not re-run (no executor-path change); last live pass stands at 26aa0f1 ancestry.
- Rev113's T1 wording ('labelled verdicts never promote') is superseded by this scoped rule for explicit human legacy acts only; judge/assertion labels still never promote.

**Next:**

- Coordinator: confirm shard 2/4 green on push; merge when CI clear.
