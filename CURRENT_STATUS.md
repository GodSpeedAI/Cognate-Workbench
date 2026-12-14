# Current status

**Status revision:** 129

**Stage:** PR #88 review fixes: recursive Expert settlement, recoverable receipt identity

**Summary:** Cutover preflight now queues Expert rlm.invoke operations through the orchestrator's own agent and capability selection. The actor-bound receipt request id is minted and persisted with the single-use send claim before the send, so a crash between send and result commit recovers by that id without re-executing. The relay timeout override moves into receiptRelay.timeoutMs. Test harness acquisition and userns subgid mapping are fixed. Settling under the persisted request id now uses Cognate 0.27.0's public settleReceipt(operationId, worldRef, { requestId }) (Cognate#146); Cognate pinned at 0.27.0.

**Verified:**

- bun run typecheck passed.
- 73 focused Bun tests passed (1 skipped) across receipt-orchestrator, receipt-relay, queued-settlement-derivation, J-CGE-workspace-cutover, J-CGE-222-live-cutover and the J-COG receipt and provenance journeys.
- The joined proof J-JOINED-118 passed 3 of 3 in userns mode against the SEA bccaf6f5 binaries.

**Limits:**

- A crash between writing the claim and the send leaves the operation open and unrecoverable by design: the claim is single-use and recovery of an id SEA-Forge never saw is refused.

**Next:**

- Review PR #88 on the branch head; the owner resolves the threads.

**Evidence:**

- src/settlement/{orchestrator,receiptAdmission,receiptRelay}.ts and src/capabilities/workspaceSettlement.ts
- test/receipt-orchestrator.test.ts and test/queued-settlement-derivation.test.ts
