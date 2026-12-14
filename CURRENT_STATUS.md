# Current status

**Status revision:** 128

**Stage:** PR #88 review fixes: recursive Expert settlement, recoverable receipt identity

**Summary:** Cutover preflight now queues Expert rlm.invoke operations through the orchestrator's own agent and capability selection. The actor-bound receipt request id is minted and persisted with the single-use send claim before the send, so a crash between send and result commit recovers by that id without re-executing. The relay timeout override moves into receiptRelay.timeoutMs. Test harness acquisition and userns subgid mapping are fixed.

**Verified:**

- bun run typecheck passed.
- 73 focused Bun tests passed (1 skipped) across receipt-orchestrator, receipt-relay, queued-settlement-derivation, J-CGE-workspace-cutover, J-CGE-222-live-cutover and the J-COG receipt and provenance journeys.
- The joined proof J-JOINED-118 passed 3 of 3 in userns mode against the SEA bccaf6f5 binaries.

**Limits:**

- A crash between writing the claim and the send leaves the operation open and unrecoverable by design: the claim is single-use and recovery of an id SEA-Forge never saw is refused.
- The caller-chosen request id uses a private method of Cognate 0.26.0 SeaForgeAuthority; a Cognate upgrade must re-verify it.

**Next:**

- Review PR #88 on the branch head; the owner resolves the threads.

**Evidence:**

- src/settlement/{orchestrator,receiptAdmission,receiptRelay}.ts and src/capabilities/workspaceSettlement.ts
- test/receipt-orchestrator.test.ts and test/queued-settlement-derivation.test.ts
