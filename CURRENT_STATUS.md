# Current status

**Status revision:** 99

**Stage:** WP-23 (#120): PR #70 fixes — delegate mapping, brief-to-turn adaptation, durable agent sessions

**Summary:** PR #70 CodeRabbit Major fixes on ticket/120-wp23-workbench (commit ffc5385, pushed to PR #70; PR CI was fully green on 2f2791a): the production SEA admission provider is now constructed directly in src/server.ts with every admitted delegate mapped to the registered agent.coding (seaAssignmentAdmissionFromEnv cannot receive agentOf and defaulted the run agent to the raw delegate id, which the runtime refuses not_found), and its lookup is wrapped with withWorkbenchTurnInput to adapt the approved Brief into the coding turn {sessionId, workspaceId, message, taskId?} from admitted session-assignment/sessions/session-task projection state — never client input — failing closed when no admitted turn state exists. Durable sessions gained an additive identity kind (user by default; legacy rows unchanged): operator-issued agent-kind sessions authenticate delegate assigned starts, which the agent-only SEA provider previously denied for every user session, remain revocable through the same ledger, and are scoped to assigned starts by withAssignedStartScope at the governed service; operator sessions stay kind user unchanged and client-asserted agent tokens without dev auth stay refused.

**Verified:**

- TDD red first: new production-wiring cases failed pre-implementation (missing withAssignedStartScope/withWorkbenchTurnInput exports; suite-load error). Post-implementation local (--timeout 120000): J-WP23-sea-assignment-admission 15 pass / 0 fail / 68 expects (A1-A5 unchanged + B1 production mapping/adaptation with unregistered delegate-1 over session-authenticated Connect and a real-shaped coding agent asserting the frozen turn and probe, B2a operator-user denial, B2b forged dev-agent-token unauthenticated, B2c wrong-delegate denial, B2d revoked agent session unauthenticated, B3 no-admitted-session fail-closed, B4 adaptation passthrough/refusal units, C1 durable kind auth + kind-conflict + colon actorId refusal, C2 identity-admin agent issuance operator-only + one-human rule, C3 assigned-start scoping); targeted bundle (version gate, assignment-binding, criterion vertical, handoff case-context, operator controls, criterion approvals) 54 pass / 0 fail / 346 expects across 8 files; auth-adjacent (J-AUTH-SESSION, remote-restart, J-HARNESS-remote) 6 pass / 0 fail / 58 expects; J-CASE-ASSIGNMENT-handoff baseline-identical 2 pass / 1 fail / 29 expects (same :163 reconciliation-wait timeout, pre-existing #120 baseline). bun run typecheck exit 0; check-cognate-pins ok (35 entries).
- Remote rb.sh job 20261211-115433-bfcdbb (git-ref ticket/120-wp23-workbench @ ffc5385, snapshot 3d575b1a...): succeeded exit_code 0 — bun install --frozen-lockfile + typecheck + pins + the 9-file bundle incl. J-AUTH-SESSION (remote envelope does not parse bun counts; exit-code evidence, counts from local runs). Worktree-mode submit failed closed twice on source-digest mismatch on a clean tree; git-ref mode used instead.

**Limits:**

- Live SEA journey NOT_RUN (no SEA binary/cell in lane; fake SFWP send seam + Connect protocol seam used; gated live tests unchanged). Full bun test not run; scoped bundles above are the gate. pg0 suites NOT_RUN.
- Pre-existing J-CASE-ASSIGNMENT-handoff reconciliation-wait failure unchanged (baseline-verified).
- Agent-auth flag (product decision beyond WB seams, narrowest honest form shipped): durable agent-kind sessions authenticate on the Connect transport generally (authenticate sees headers only, no RPC context in Cognate 0.20.0), confined by withAssignedStartScope to assigned starts at the governed service and by existing capability policy (no governing-context or operator-only surfaces for agent principals); true per-RPC transport scoping needs a Cognate contract change. Delegate actor ids must satisfy the durable-identity charset (no colon), so a SEA delegate outside it cannot be provisioned and fails closed. A remote assigned start also needs prior admitted session state for the assignment (the operator handoff establishes it); with none it fails closed by design.
- No production HandoffSource change (ruled deferral from revision 98 stands).

**Next:**

- Resolve PR #70 CodeRabbit threads with per-thread evidence replies (done with this push); coordinator review/merge decision.
- Live joined SEA + Cognate + Workbench journey at pinned refs once a SEA binary/cell is available.
