# Current status

**Status revision:** 89

**Stage:** SLP vertical: session-task-bindings both-checks (standing + recorded establishment)

**Summary:** session-task-bindings now establishes a row only when (a) standing is decision/enforcement — claim, legacy and undefined are refused and counted — and (b) no recorded event.establish refusal contradicts it. The strict rule is scoped to this projection via withEstablishmentAuthority options; other projections keep the fold-and-mark legacy rule. Projection version bumps 1.2.0 -> 1.3.0 and carries +pol-<digest> of ESTABLISHING_PRODUCERS, so a producer-table change rebuilds it. The boot admission check is extracted as assertEventAuthorityEnforced (refuse unless runtime.eventAuthority === enforce) and proven directly. Behavioural proof over the real append seam: agent.coding emitting session.task.bound persists as a claim and establishes nothing; agent.config still binds; a direct store commit with no standing establishes nothing; live fold, catch-up, retry, replay and rebuild agree; the raw ungoverned projection surface folds unchanged.

**Verified:**

- `bun run typecheck: exit 0`
- `bun test test/slp-authority.test.ts test/slp-session-bindings-vertical.test.ts: 50 pass, 0 fail`
- `bun test test/J-TASK-session-scope.red.test.ts: 5 pass, 0 fail (full-app legitimate binding still folds)`
- `bun test test/criterion-authority.test.ts test/workbench-contract.test.ts: 19 pass; test/J-WB-task-contract.test.ts test/J-AUTH-REBIND.test.ts test/cognitive-bindings.test.ts: 5 pass`
- `npm view @godspeedai/cognate-runtime-bun version: 0.16.0 (PR #123 admission release not yet published; pin bump deferred, see DEBT.md)`
- `Remote (rb.sh, job 20261210-001913-38b4d8): bun install --frozen-lockfile && bun run typecheck && bun test slp-authority + slp-session-bindings-vertical — exit 0`
- `Remote (rb.sh, job 20261210-001829-6054c3): same suites + J-TASK-session-scope — 54 pass, 1 environmental fail (aimock llmock port timeout on worker; passes locally)`

**Limits:**

- Full bun test not run; focused + adjacent suites only. PostgreSQL/E2E-env suites NOT_RUN here.
- Cognate pins stay at 0.16.0 until the runtime-admission release (PR #123) publishes; in 0.16 the establish decision is encoded in standing, and an explicit recorded refusal in metadata is honoured when present. See DEBT.md.
- Policy digest is composed into session-task-bindings only (this vertical); extending +pol- to every wrapped projection is deferred.
- Legacy bindings written before enforcement will not fold on rebuild for session-task-bindings (fail-closed per vertical spec); a governed host never creates new legacy records (admission refuses unenforced boot).

**Next:** Bump Cognate pins when PR #123 publishes and align recordedEstablishmentDenies with its metadata shape; consider strictAuthority + policy digest for the remaining wrapped projections.
