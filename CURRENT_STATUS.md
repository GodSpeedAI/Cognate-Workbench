# Current status

**Status revision:** 134

**Stage:** OpenCode under SEA-Forge governance on branch dd/governed-cli (issue #97); eight review findings fixed, not re-reviewed or merged

**Summary:** With governance on, OpenCode runs in a sandbox on a private copy of the workspace; model calls go through a host relay and each turn's changes are applied only after SEA-Forge allows them.

**Verified:**

- test/J-HARNESS-governed.test.ts: real bubblewrap, sea-forge-server and OpenCode with a scripted model.
- test/harness-tree.test.ts, harness-patch.test.ts, J-HARNESS-governed-detect.test.ts: links, nested repositories, saves during an apply, killed applies, copy latency, counts, no CLI execution.
- Typecheck passed.

**Limits:**

- The live test needs OpenCode, bubblewrap and sea-forge-server on the host; CI does not run it.
- A program that keeps writing into an already replaced file after its last check can lose that write; dependency files added while the sandbox runs are not masked.
- Long file work is time-sliced on the server thread, not on a separate thread.
- Memory and disk limits are watchdogs, not quotas. The sandbox has no .git and no ignored files.
- A SEA-Forge policy needs a boundary rule for workbench.harness.contained-spawn and, to ask a person, a requires_approval rule for harness.patch.apply ahead of broad allows.

**Next:** Adversarial re-review, then merge.

**Evidence:**

- test/J-HARNESS-governed.test.ts
- test/harness-tree.test.ts
- src/agents/harness/governed/

**Spec:** Cognate surface/2 and existing host contracts, no normative revision
