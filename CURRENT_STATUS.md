# Current status

**Status revision:** 145

**Stage:** Federation closure #333 (PRIV-2, PRIV-3): model-path config isolation and live context-release proofs

**Summary:** Enforced configuration isolation from personal and externally-selected OpenCode settings across every Workbench model path (direct OpenCode harness via `blockedEnv`/`isolateConfig` in `catalog.ts` and `detect.ts`, governed `sandboxEnv`, and `scripts/opencode-bridge.ts`); added `MODEL_PATH_INVENTORY`; wired `test/context-release.test.ts` into `scripts/test-authority-settlement.sh` so live SEA-Forge provider/class refusal never skips on CI; added service-free deterministic tests (`test/privacy-deterministic.test.ts`) and always-running provider-side HTTP request capture tests with positive control (`test/privacy-capture.test.ts`).

**Verified:**

- `just typecheck`
- `bun test test/privacy-deterministic.test.ts` (6 pass, service-free)
- `bun test test/privacy-capture.test.ts` (1 pass, positive control + direct harness + governed sandbox)
- `bun test test/context-release.test.ts` (4 pass, live SEA-Forge provider + class refusal)
- `bun test test/bridge-alone.test.ts` (1 pass, live `opencode`)

**Limits:**

- SEA-Forge deterministic PRIV-3 policy test and PRIV-1 dated chronology land in a companion SEA-Forge PR.
- Independent re-check under `verify/README.md` runs after merge and release.

**Next:** Open Workbench PR for #333, add companion SEA-Forge PR for PRIV-1/PRIV-3, merge PR #339/#139/#141/#333 cleanly, and begin Group 2 (#325).

**Evidence:**

- test/privacy-deterministic.test.ts
- test/privacy-capture.test.ts
- test/context-release.test.ts
- test/bridge-alone.test.ts
- scripts/test-authority-settlement.sh

**Spec:** https://github.com/GodSpeedAI/SEA-Forge/issues/333
