# Current status

**Status revision:** 88

**Stage:** SLP row 8: binding-and-moving guard (slp/binding-moving-guard)

**Summary:** SLP design row 8 (default 8): session.task.bind and task.move now carry the D26-shaped operator guard inside their handlers — refused (and recorded as authority.decision.recorded through the agent.config seam) from inside any run, including the user-kind masquerade; the direct operator still binds, rebinds, detaches and moves. The audit of every equivalent authority-changing path extended the same guard to task.create (session-scoped create also binds), task.contract.update (authority scopes), settings.change* (spending/containment/permission ceilings), workspace.select (world choice), execution.world.connect/disconnect, model.configure, and git.checkout.* (was an unrecorded local check; now the shared recorded guard). session.harness.bind was already guarded but recorded its refusal through a ctx.emit cast the 0.16.0 kernel never injects — now recorded through the agent.config seam. Policy layer: the governing-context set in server.ts gained the same capabilities as an outright agent-kind refusal. Excluded with reasons: session.create (identity only, no binding/authority), task.criterion.approve (already guarded), harness.turn.advance (run-internal by construction), skill.bind (no governing-context effect).

**Verified:**

- `bun run typecheck: exit 0`
- `test/slp-binding-moving-guard.test.ts (new, TDD): 22 pass locally — agent-originated bind incl. taskId:null detach refused+recorded, agent-originated move refused+recorded, rebind-widening refused, user-kind-in-run refused, operator bind/rebind/detach/move succeed, every audited equivalent path refused+recorded from inside a run, policy outright refusal, boot-level agent refusal + operator flows`
- Adjacent local: slp-authority + J-WB-task-contract + J-TASK-session-scope.red + J-SET-settings + J-CFG-model-provider: 53 pass; J-CHECKOUT-lifecycle + J-HARNESS-session + SLP-containment-conformance: 15 pass, 1 skip
- Remote worker (rb.sh): 89 pass, 2 fail — both failures are `aimock (llmock) did not report a port in time` (worker env), reproduced in isolation on the worker; the same two tests pass locally

**Limits:**

- Full `just verify` / `bun test` not run to completion: environment-dependent suites (aimock-based journeys) are NOT_RUN on the worker and the local full suite is long; adjacent suites covering every touched handler were run locally and remotely instead.
- Refusal recording from inside a run now goes through a fire-and-forget agent.config recording run (the 0.16.0 kernel injects no ctx.emit into handler contexts); a recording failure never masks the unconditional refusal.
- Cognate deps remain pinned 0.16.0; no pin bump needed (HandlerContext in 0.16.0 has no emit member — noted in code).

**Next:** Merge review: the row-8 guard plus the audited equivalents; then the SLP authority-conservation gate (design req 4) decides what an unbound delegated run is given.
