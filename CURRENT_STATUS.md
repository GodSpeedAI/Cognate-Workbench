# Current status

**Status revision:** 104

**Stage:** SEA-Forge#221 Lane C: real-browser journeys for both paths GREEN (UI entry points, reload persistence)

**Summary:** #221 Lane C (ticket/221-live-journeys @ a138a11, local only, not pushed): test/E2E-cge221-journeys.test.ts drives BOTH journeys through the real browser UI against real SEA-Forge + RealityTrace 0.6.0 on verified bubblewrap — qualified config-migration settles visibly; grep fast-exit missing-showing journey shows unsettled with missing_containment_showing in Conversation + Why panel. Harness probe first: playwright chromium-1243 launched (browser.version 153.0.8010.12; system google-chrome also present); launch failure inside the required run is a test failure, never a skip. UI step map (all journey steps UI-only; harness-side only live-cell/aimock/onboarding/model provisioning per E2E-contained precedent, assertions read folds via service seams): Add-workspace dialog contained radio (E2E-contained-workspace.test.ts:98-140 pattern) -> New Session (durable session fold waited before cockpit, hero composer races session.create) -> Workbench New task in-session (NewTaskForm session scope binds) -> Authority editor Workspace-write yes (default read-only authority blocks agent edits — found in probe) -> Acceptance editor Add criterion -> NEW CriterionApprovalForm (src/ui/workbench/CriterionApprovalForm.tsx wired in TaskDetail contract section; calls operator-only task.criterion.approve with pinned instrument/material, one argv entry per line; a scoping bug found+fixed during probe: criterion pick state initialized before criteria existed) -> approved chip visible -> Conversation composer scenario send (bound run; bridge presents approvals at govern time, approval-card click kept only as fallback poll) -> Conversation criterion surface asserted -> Workbench inspector DoneLadder asserted (task reselection after cockpit reopen) -> Why? button -> WhyDetailPanel (aria-label Why evidence detail; panel text polled until recorded outcome folds past pinned fallback) -> page.reload() -> settled/unsettled surface + Why panel re-asserted. Screenshots in screenshots/workbench/cge221-{qualified,missing-showing}-{approved,conversation,inspector,why,after-reload}.png (tracked, house convention). Flake discipline: fold-lag polls (session/binding folds, panel text, cockpit reselect loop) follow harness until() patterns; no fixed sleeps beyond 50-500ms poll intervals. No os-error-11 daemon failures observed (one rerun class not triggered; failures during development were deterministic selector/fold races fixed above, each reproduced before fixing).

**Verified:**

- Local live browser (full stack env: SEA@7e9f9e6a 23bdefd6..., RT 0.6.0 a7a35dd2..., DF 0.23.0, bwrap 0.12.0 44f8437b... attestation, COGNATE_BWRAP_TESTS=1 COGNATE_REQUIRE_BWRAP=1 COGNATE_REQUIRE_SEA_STACK=1): E2E-cge221-journeys 2 pass / 0 fail / 39 expects [92.73s] — qualified: Conversation 'Criterion ac-1 settled' + Why panel accepted/settled + observation id, inspector Settled, reload re-asserts both; AC2: Conversation missing_containment_showing + never settled, inspector not settled, Why panel inconclusive + missing_containment_showing, reload re-asserts. Chromium: playwright-core chromium.launch() (cache chromium-1243, browser.version 153.0.8010.12).

- Local live regression: J-CGE-verifier-settlement + J-CGE-221-live-journey + J-CGE-221-missing-showing-scope 31 pass / 0 fail / 350 expects [53.63s].

- Remote rb.sh job 20261211-182557-8c0c21 (commit a138a11): succeeded exit_code 0, --check-current fresh=true — bun install + typecheck + pins + 15-file bundle (Lane C live legs skip remotely, ui-contract/ui-settlement/ui-review/ui-governance-approval, why, conversation, verifier fixture, S1/B2 ungated, bridge unit, slp binding, criterion approvals, contract-vectors): 189 pass / 6 skip / 0 fail / 3773 expects [30.61s]. Handoff baseline job 20261211-182604-a10aa6 fresh=true: 2 pass / 1 fail / 29 expects (same :163 timeout, pre-existing baseline rev100-103) — not attributed to Lane C.

**Limits:**

- NOT_RUN: Lane D (run-manifest/CI wiring + structural AC6 stand-in refusal), J-SW02 (no swe-seed binary offline). Browser legs local only (worker lacks bwrap/chromium guarantees); non-live evidence remote.

- Criterion approval UI is new product surface (CriterionApprovalForm): fields are the capability's pin inputs verbatim; no server contract change. Its criterion-pick initialization bug was found by the browser probe and fixed before codifying the journey.

- Browser journey waits on fold seams (sessions/session-task-bindings projections) after UI creates — assertion-side reads per coordinator allowance; journey steps themselves remained UI-only (no capability calls for create/bind/approve/run).

**Next:**

- Coordinator review of a138a11 plus this status commit (full Lane A+B2+C stack).

- Lane D: #221 run-manifest writer (runtime-labelled journey evidence incl. screenshots), CI placement (chromium+SEA stack job or recipe extension with skip=failure), structural AC6 stand-in refusal.
