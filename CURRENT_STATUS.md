# Current status

**Status revision:** 136

**Stage:** OpenCode under SEA-Forge governance on branch dd/governed-cli (issue #97); three rounds of review findings fixed, not merged; rebase onto the shared file replacement follows #99

**Summary:** With governance on, OpenCode runs in a sandbox on a private copy of the workspace; model calls go through a host relay and each turn's changes are applied only after SEA-Forge allows them.

**Verified:**

- test/J-HARNESS-governed.test.ts (7 cases) and harness-sandbox-start.test.ts: real bubblewrap (and sea-forge-server, OpenCode, a scripted model for the first).
- test/harness-tree, harness-patch, harness-guard, harness-recovery: links, secrets, names that are not text, saves during an apply, killed applies, recovery, listing and removing kept versions.
- test/E2E-harness.test.ts 5/5.
- One real browser run: OpenCode, a free OpenRouter model, approval, restart, apply, removal of the kept versions.

**Limits:**

- The live tests need OpenCode, bubblewrap and sea-forge-server on the host; CI does not run them.
- On a file system without hard links, undoing a failed change can overwrite a save made at that moment (closed by the shared file replacement).
- Originals an apply replaces or deletes are kept until the person removes them in Settings, Agents; nothing limits their size.
- Dependency folders are mounted live: a secret added while the sandbox runs is visible to it.
- Secrets are recognised by file name only.
- Memory and disk limits are watchdogs, not quotas. The sandbox has no .git and no ignored files.
- A first copy of 99,000 files took minutes on a loaded machine.
- A SEA-Forge policy needs a boundary rule for workbench.harness.contained-spawn and, to ask a person, a requires_approval rule for harness.patch.apply ahead of broad allows.

**Next:** Adversarial re-review, then merge.

**Evidence:**

- test/J-HARNESS-governed.test.ts
- test/harness-recovery.test.ts
- test/harness-guard.test.ts
- src/agents/harness/governed/

**Spec:** Cognate surface/2 and existing host contracts, no normative revision
