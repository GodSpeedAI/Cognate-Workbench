# Current status

**Status revision:** 85

**Stage:** Convergent governed execution 05 (#207): operator focus is operator-only

**Summary:** An operator's focus now changes only by the operator's own act. The human-only guard is wired into both the focus publish path (`ui.focus.publish`) and the UI request path (`ui.request` op `focus`). A non-operator reaching the publish path is refused, and the refusal names the runtime-authenticated origin (actor kind, id and run), which the transport carries and the input cannot forge. An agent run or page-mediated principal may only propose: the proposal is recorded (`ui.focus.proposed`, plus the in-memory shared attention store exposed on `ui.pending`), raises a salient warn callout, and leaves focus unchanged. Opening a view or approving a capability action leaves focus unchanged.

**Verified:**

- bun run typecheck: exit 0
- bun test J-COG-focus-authority (new): 1 pass, 0 fail — direct operator moves focus; agent and page-mediated proposals recorded and unchanged; an operator-identity claim refused naming `agent "agent.coding"`; warn callout delivered; opening a view and settling leave focus unchanged
- bun test E2E-cognitive-console: 3 pass, 0 fail
- bun test J-COG-attention, J-COG-AFFORDANCE-field, cognitive-focus, cognitive-bindings, workbench-focus, criterion-authority, ui-focus-warning: all pass

**Limits:**

- Full bun test not run (environment-dependent E2E: realitytrace binary, SSH, PostgreSQL); the change is additive to the cognitive family and the affected suites were run.
- A capability handler has no in-run event channel in this runtime, so an in-run focus proposal is recorded by a fire-and-forget cognitive run; it lands after the proposing run completes.

**Next:** Conversation salience (#219) and the shared surface contract (#206) build on `ui.pending.proposals` and the `ui.focus.proposed` record.
