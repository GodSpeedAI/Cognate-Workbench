# Evidence-backed deferred work

Native Experts & Teams release, 2026-10-13. These limits are explicit; none is represented as a
working feature. See `docs/known-gaps.md` and `docs/experts-verification.md`.

| Debt | Evidence and current behavior | Condition for closing |
| --- | --- | --- |
| Autonomous scheduled work — Partially closed — specific remaining limitation | Native Expert/Team schedule evaluator and UI execute real runs; PostgreSQL SIGKILL/restart, recurrence, failure, cancellation and read-only approval tests pass. Legacy workflow intent remains separate; distributed evaluator ownership is still open. | Supported distributed schedule-evaluator ownership and deliberate legacy workflow migration |
| Parallel Expert dispatch — Partially closed — specific remaining limitation | Published SDK0.6.1 is consumed after all45 registry receipts/fresh-consumer proof. Conflict-aware per-resource workspace/world keys (T1) overlap disjoint workspaces and serialize shared ones; authoritative model-only admission reaches actual app peaks1/2/4/8 with unique handoffs; Team admission/batching resolves from authoritative Team limits (T2); default capacity1. | Profiling of the measured capacity8 throughput regression; see docs/experts-concurrency-benchmark.md |
| Live inter-Expert steering — Partially closed — specific remaining limitation | Shared Team inbox now incorporates authorized messages at native recorded decision boundaries, with ordered receipts, ownership, limits and SIGKILL replay evidence. | Generalized SDK inbox and standalone live steering; no arbitrary inference interruption claim |
| Memory scaling and token accounting — Closed — verified | Bounded immutable partitions, tested migration/erasure, scoped cursor pages, measured write reduction, indexed SQL retrieval and fingerprinted global root CAS (T4), model-specific tokenization, durable crash-reconciled billing reservations and fail-closed session/global ceilings (T5) all pass. | Live aggregate memory accounting and multi-tenant application seeding |
| Multiple Workbench processes — Closed — verified | Supported durable distributed run ownership is published (T6) and consumed (T7) behind the verified runOwnership: multi-process configuration; the two-process crash/stale-writer journey passes against actual PostgreSQL. Default is single-process; exactly-once physical effects are not claimed (commitments plus reconciliation remain the contract). | — |
| Production trust boundary — Partially closed — specific remaining limitation | Durable revocable sessions are the default posture (T8) with tenant isolation, aggregate containment across processes, hardened headers/CSP and an independent adversarial security review with all MUST-fix findings remediated. | Production-hardened multi-user deployment, multi-tenant application seeding, live aggregate memory accounting and the review's residual boundaries |
| DomainForge formatter — Closed — verified | The installed 0.19.0 already contains upstream fix `5feeb93`; the recorded difference was canonical formatting, not semantic corruption. `test/sea-format.test.ts` proves AST/comment retention, validation and idempotence; formatting check passes. | Regression gate and upstream four-test evidence: `.sea/interaction/validation/formatter-fidelity.md` |

The exhaustive dispositions and shared dependencies are tracked in `docs/experts-debt-closure.md`.
This mission remains incomplete. Upstream source changes are not Workbench integration until a
supported release is consumed and its journeys pass. Multi-process operation is verified behind
explicit configuration (T7); no production-hardened multi-user closure is claimed.

### E2E screenshots wait on remote web fonts and flake offline

- Date: 2026-10-15
- Location: test/E2E-experts-debt.test.ts (page.screenshot calls); src/server.ts indexHtml preloads fonts.googleapis.com
- Debt: Playwright screenshots internally wait for `document.fonts.ready`; when the remote Google Fonts request hangs on a restricted network, the screenshot times out and an otherwise healthy suite run fails. The app already unblocks startup from remote fonts, but the test-side screenshot wait remains network-sensitive, so `just verify` is intermittently red for reasons unrelated to product behavior.
- Evidence: full `just verify` on 2026-10-15 reported `(fail) a human live update is pending during inference and incorporated into the next Team decision [15490.08ms]` with `TimeoutError: screenshot: Timeout 10000ms exceeded - waiting for fonts to load...`; the same file passes standalone immediately afterward (3 pass / 0 fail).
- Confidence: high
- Closure: Route-block fonts.googleapis.com/gstatic.com in the E2E browser contexts (deterministic fast failure) or otherwise make screenshot capture font-independent; files likely touched: test/E2E-*.test.ts helpers; size S.

### Full-suite E2E/journey flakes under host concurrency

- Date: 2026-10-18
- Location: test/E2E-*.test.ts and several test/J-*.test.ts under the default parallel `bun test`.
- Debt: On a co-tenanted host the default parallel suite intermittently fails 1–8 tests per run with a rotating identity (E2E Experts and Teams, E2E remote-workspaces SSH, E2E cognitive console, J-CFG-model-provider, J-CFG-model-catalog, J-PREFS-shortcuts, J-E-plan, J-H-provider-error), each timing out at or near its deadline; every one passes in isolation. The cause is host resource starvation (shared PostgreSQL store plus CPU), not product behavior.
- Evidence: full runs on 2026-10-18 — plain `just verify` reported 1,177–1,178 pass / 9 skip / 1–8 fail with the failing set differing run to run; the same suite at `--max-concurrency 4` dropped to 0–1 fail; each named failing file passed 2–3× standalone. A pre-fix full run at `--max-concurrency 4` showed only the one genuine race below.
- Confidence: high
- Closure: Cap suite/E2E concurrency for constrained hosts (e.g. set `--max-concurrency` in the test script) or run the gate on an idle host; size S.

### E2E-experts save→reopen editor race (fixed 2026-10-18)

- Date: 2026-10-18
- Location: test/E2E-experts.test.ts (save → reopen Edit).
- Debt (resolved): after "Save Expert" the test waited on a heading that already existed, then reopened the editor before the `experts` projection folded the new instructions. `ExpertEditor` snapshots `initial` in a `useState` initializer at mount and never re-syncs, so a stale projection left `#expert-instructions` showing the old text and the wait timed out. Under load the save→projection gap widened, surfacing the race.
- Fix: wait until the `experts` projection row contains the saved instructions (`waitUntil` + `app.runtime.service.readProjection`) before reopening the editor.
- Evidence: 3/3 passes under a synthetic 3-hog CPU load (previously failed repeatedly at the reopen step); absent from two subsequent full runs.
- Confidence: high

### `ChatMessage.steps` doc comment points at a `known-gaps.md` entry that does not exist

- Date: 2026-10-26
- Location: src/ui/App.tsx:151-157 (doc comment on `ChatMessage.steps`).
- Debt: The comment states the per-step snapshot is not persisted across reload/session-switch and cites `docs/known-gaps.md` for it, but `docs/known-gaps.md` contains no entry about per-step detail, `message.steps`, or the Verbose fallback. A reader chasing the behavior finds nothing, and the limitation is therefore undocumented in the file that is supposed to hold known limitations. The underlying behavior is real: `src/capabilities/sessionHistory.ts:53` returns only `stepCount`, so a reloaded turn always folds even under Workbench "Verbose".
- Evidence: `grep -n 'reload\|session.history\|Verbose\|per-step\|folded' docs/known-gaps.md` returns only an unrelated projection-amplification row at :195; `grep -n 'stepCount' src/capabilities/sessionHistory.ts` returns :40 and :53 (message built with `stepCount: toolCallCount + 1`, no per-step array).
- Confidence: medium
- Closure: Either add the missing `docs/known-gaps.md` row (per-step tool detail is not persisted; Verbose folds after reload) or drop the citation from the comment; files likely touched: docs/known-gaps.md, src/ui/App.tsx; size S.

### `steer.enqueue({mode:"queue-next"})` writes a channel nothing drains

- Date: 2026-10-26
- Location: src/workbench/steering.ts:47-52,71 (`enqueue` nextTurn branch, `drainTurn`); src/capabilities/workbench.ts:528-540; src/workbench/reducer.ts:178-188.
- Debt: The durable next-turn queue is write-only. `steer.enqueue` with `mode:"queue-next"` appends to `inbox.nextTurn`, the reducer folds `workbench.steer.enqueued` into the `inbox/` projection, and `steer.pending` returns it as `queued` — but no production code reads `nextTurn` for delivery. The agent's boundary hook reads only `pending.steer` (`inbox.nextStep`, src/agents/agentCoding.ts:480), and `drainTurn`, the function that would hand a queued message to the run, is called from nowhere outside `test/workbench-steering.test.ts`. Consequence: a caller that queues this way persists a message that is acked, displayed as queued, and never delivered, and the unit tests pass because they test the function rather than the wiring. This blocks the "durable composer queue" affordance: repointing the UI at it uncritically would regress against today's in-memory ref, which does send once the run goes idle (src/ui/App.tsx:5160-5167).
- Evidence: `grep -rn 'drainTurn' src/` returns only its definition at src/workbench/steering.ts:71; `grep -rn 'drainStep' src/` likewise returns only src/workbench/steering.ts:57 (both are referenced solely by test/workbench-steering.test.ts). `grep -rn 'nextTurn' src/` outside src/workbench/steering.ts returns only src/workbench/reducer.ts:188 (prune-by-consumed-id), src/capabilities/workbench.ts:539 (`steer.pending` return value) and src/capabilities/workbench.ts:538 (the read). The agent's only injection site is src/agents/agentCoding.ts:480, which reads `pending.steer` only. The gap is also asserted as intended by test/J-WB-steering.test.ts:55 ("Queue-next was not consumed; it still waits for the next turn").
- Confidence: high
- Closure: Give `nextTurn` the same consumption path `nextStep` already has — read it from `steer.pending().queued` and, when injected as the next user turn, emit `workbench.steer.consumed` for its id (the reducer already prunes both queues by consumed id, src/workbench/reducer.ts:188) — then repoint the composer queue at the capability and derive the rendered queue from the `inbox/` projection. Do not adopt `drainTurn`/`drainStep` for this; they have no production callers and would fork a second consumption mechanism. This changes agent execution behaviour (an extra turn can appear mid-session), so it needs its own replay/idempotency analysis. Files likely touched: src/agents/agentCoding.ts, src/ui/App.tsx (plus a decision on the now-dead drain helpers); size M.

### `E2E-remote-workspaces` waits for only two of the WSL form's three states

- Date: 2026-10-26
- Location: test/E2E-remote-workspaces.test.ts:135 vs. src/ui/RemoteWorkspaceForm.tsx:250-262.
- Debt: The WSL step of the Add-workspace dialog has three terminal states, but the E2E test waits for only two. `RemoteWorkspaceForm` renders: "Looking for WSL distributions…" while the probe is pending; "WSL did not respond…" plus a Try again button when `reason === "not-responding"`; "WSL isn't available on this machine…" otherwise; and a `<select aria-label="WSL distribution">` when distros exist. The test's locator is `select[aria-label="WSL distribution"], :text("isn't available")`, which matches the last two but not the "did not respond" state. On a host where the WSL probe returns no usable list the test burns its full 15s and fails. This is a test-fidelity gap rather than a product bug — the UI does explain the not-responding case — but it makes the suite red for environmental reasons and can mask real regressions.
- Evidence: `cd /tmp/baseline-wb && bun test test/E2E-remote-workspaces.test.ts` on unmodified `6fc51ab` fails with `TimeoutError: waitFor: Timeout 15000ms exceeded` on exactly that locator, so the failure predates this branch. The host does expose WSL (`/mnt/c/WINDOWS/system32/wsl.exe` is present and `wsl.exe -l -q` exits 0, listing Ubuntu-26.04 and Ubuntu-24.04), which is why the not-responding state is reachable here at all.
- Confidence: high
- Closure: Include the not-responding wording in the locator (or wait on a stable container and assert one of the three messages) so the test distinguishes "WSL absent" from "WSL did not answer". Files likely touched: test/E2E-remote-workspaces.test.ts, possibly src/ui/RemoteWorkspaceForm.tsx if a stable test id is preferred; size S.

### Several J-* integration tests boot three servers inside Bun's default 5s limit
- Date: 2026-10-26
- Location: test/J-I-work-details.test.ts (restart test); test/J-C-tool-execution.test.ts; test/J-WS-select.test.ts; test/J-EXPERT-MODEL-PARALLEL.test.ts (3 tests); test/J-CFG-model-catalog.test.ts; test/J-H-provider-error.test.ts; also the proof-source test emitting `workspace.proof.current`.
- Debt: These tests boot and stop two or three app servers in sequence (some against a shared SQLite file) inside bun's 5000ms default per-test timeout. On a loaded host they time out at 5000–5017ms even when run as a single file with no other `bun test` process running. They fail purely as a function of machine load, so a red suite does not distinguish a real regression from contention — and because the failures cluster in unrelated files, they invite the reader to suspect whichever change happens to be in flight.
- Evidence: On unmodified `6fc51ab` in a clean worktree, `bun test test/J-I-work-details.test.ts test/J-C-tool-execution.test.ts` fails with `(fail) J-I-work-details > Work details preference survives a runtime restart against the same store [5000.11ms]  ^ this test timed out after 5000ms.` Host load average was ~4.4 with an unrelated `du -s` at 44% CPU. The same file's sibling test passed at 4874ms in the same run, i.e. the whole file sits at the limit. The same tests pass inside a larger batch when the machine is quieter.
- Confidence: high
- Closure: Raise the timeout for these tests explicitly (a per-test timeout argument, or a shared `bootApp`-based helper with a documented budget) so the limit reflects the actual work — three server boots — rather than the default. Files likely touched: the listed test files, possibly test/helpers.ts; size S.


### E2E-experts second test is load-sensitive and fails on an unmodified tree
- Date: 2026-10-26
- Location: test/E2E-experts.test.ts:98 (`creates, edits and copies a routed Expert, then reopens solo and private history`).
- Debt: This test takes ~33–55s wall-clock (two Playwright journeys in one test) and fails under load in two different ways, which makes a red suite ambiguous: it looks like a UI regression and lands at a different line each time. Its failure signature is not stable, so grep-for-the-known-error triage does not identify it.
- Evidence: On the working tree it failed at line 111 (`getByRole("button", { name: "Experts and Teams" }).click()`) with `TimeoutError: click: Timeout 30000ms exceeded` and `<div class="modal-backdrop">…</div> intercepts pointer events`; run alone on the same tree it passes both tests (`EXIT:0`, 37s + 32s). On unmodified `6fc51ab` in a clean worktree, run alone, it failed at line 131 with `TimeoutError: waitForFunction: Timeout 30000ms exceeded` after 44s. Same test, three different outcomes, two of them on unmodified code.
- Confidence: high
- Closure: Split the two journeys into separate tests and reduce fixed 20s/30s waits so the duration reflects real readiness rather than a timeout budget; the modal-backdrop interception suggests the first journey leaves a dialog open when the second starts. Files likely touched: test/E2E-experts.test.ts; size M.

### Task checkouts are refused on local workspaces under the default contained posture, with an agent-effects message
- Date: 2026-10-27
- Location: src/capabilities/taskCheckout.ts (all Git capabilities via `providerFor` → `runGit`); src/ui/workbench/CheckoutChip.tsx openForm error surface.
- Debt: The checkout capabilities are operator actions, but they spawn `git` through the same execution-world provider path as agent effects. Under the default contained execution posture, a workspace whose world is `local` (uncontained) refuses `process.exec`, so `git.branch.list`, `git.checkout.attach` and the rest fail with the generic posture message ("Refused process.exec in uncontained world "local": … restart with COGNATE_EXECUTION_POSTURE=uncontained-local"). The refusal is honest and the journey tests (which run `uncontained-local`) never see it, but an operator on a default-posture boot who opens the isolate form gets an error aimed at agent effects, with no mention that task checkouts specifically require `uncontained-local` or a Linux-containment config that includes the repository and its sibling `-worktrees` directory (the worktree path must be writable inside the sandbox too).
- Evidence: Live walkthrough on commit `78926ed`, default posture: booting `bun src/server.ts` on a scratch home, selecting a local Git repository as workspace (world kind `local`), creating a task, binding it, and opening "Isolate in a worktree…" left the start-point select empty and rendered the posture message verbatim in the chip's notice area. Restarting the same home with `COGNATE_EXECUTION_POSTURE=uncontained-local` made the identical flow succeed end-to-end (screenshot set `screenshots/workbench/checkout-live-01..07.png`).
- Confidence: high
- Closure: Either give the Git capabilities a deliberate operator-exec path (a design decision: these are operator-invoked, operator-only capabilities, so the agent-effect posture argument does not obviously apply), or keep the refusal but make it checkout-specific ("task checkouts need an uncontained-local posture or a containment config that includes <repo> and <repo>-worktrees; see docs/linux-contained-workspaces.md") and cover the refusal in a journey test. Files likely touched: src/capabilities/taskCheckout.ts, possibly src/workbench/gitOps.ts (message), test/J-CHECKOUT-lifecycle.test.ts; size M.

### The checkout chip's facts go stale after commits made outside the app
- Date: 2026-10-27
- Location: src/ui/workbench/CheckoutChip.tsx:55-69 (refresh only on mount/binding change) and the finally-blocks at :115/:132/:161.
- Debt: The chip observes `git.checkout.status` only when it mounts, when the binding changes, and after its own attach/merge/recreate actions. An operator who commits in the worktree with their editor (the normal way to finish work there) sees "clean" and a disabled "Merge into main" indefinitely, because nothing re-observes the status. The capability layer re-checks on every action, so no unsafe merge or removal can happen — but the offered affordances misrepresent the facts until a reload.
- Evidence: In the live walkthrough, after creating the checkout the chip read "clean · Merge into main (disabled)"; committing `tidy: warmer greeting` in the worktree from the shell left the chip text unchanged; a page reload (fresh mount → refresh) changed the chip to "workbench/tidy-the-greeting · 1 commit to merge" and enabled the button, and the merge then succeeded. DOM text captured before/after reload is quoted in `.agents/plans/pandacode-affordance-delta/verification.md` § live walkthrough.
- Confidence: high
- Closure: Re-observe on window focus (or before opening the Change/Remove controls, or a modest poll while a binding exists) — the donor re-queried `worktree_status` each time its worktree dialog opened, which is the same trigger this needs. Files likely touched: src/ui/workbench/CheckoutChip.tsx; size S.

### Cognate execution port cannot host a bidirectional CLI session (harness sessions use a host-process runner)

- Date: 2026-11-01
- Location: `@godspeedai/cognate-execution` `ProcessPort.exec` (buffered, argv-only, no stdin, no streaming, no pid / process group); app workaround `src/agents/harness/hostProcess.ts`, `src/capabilities/harness.ts`.
- Debt: external agent-harness CLIs (Claude Code stream-json, Codex app-server, ACP agents) are long-lived, line-oriented, bidirectional processes (stdin control messages, streamed stdout, permission round-trips, interrupt then group kill). The execution port can only run a command to completion. The app therefore launches harness CLIs with an explicit, named host-process runner (Bun.spawn pipes, process-group kill on POSIX, `taskkill /T /F` on Windows, windowsHide), used ONLY for harness sessions in a `local` world. It bypasses the execution-world registry and the contained-posture guard by design, so remote, contained, SSH and WSL workspaces are refused for harness sessions (with a message) and SEA-Forge governance on refuses binding. Guarantees that do not hold for an external CLI: per-tool authority checks, containment of the CLI's tool effects, protected-evidence blocking, settlement as `agent.coding`. Also: after a server restart mid-turn there is no live process to resume (turn ends session-lost; an interrupted `start` waits for reconciliation).
- Evidence: `test/J-HARNESS-*.test.ts`; proposal in `.agents/reports/ui-production-readiness/framework-gap-streaming-process.md`.
- Confidence: high
- Closure: an upstream streaming `process.spawn` port (stdin, line stream, pid, group kill) implemented for local/ssh/wsl/bubblewrap worlds, consumed here to replace `hostProcess.ts`; size M (upstream) + S (app).

### Per-Expert model routes cannot carry auth or Azure options
- Date: 2026-11-01
- Location: src/experts/service.ts `route()` (allows only providerId, model, baseURL, protocol); src/capabilities/expertModel.ts (builds the provider from the route).
- Debt: `model.configure` now supports `auth: "none"` and Azure OpenAI (`auth: "api-key"` + `apiVersion`) for the app's active route and stored providers, but an Expert route stores configuration only (four fields) and is rebuilt with default auth. A per-Expert route to a remote keyless gateway or to Azure therefore still fails to authenticate; local hosts work because keyless is inferred from the loopback address.
- Evidence: `route()` rejects any other key ("Model routes contain configuration only"); `expertModelGenerateComponent` calls `buildProvider(route, secrets)` with that route.
- Confidence: high
- Closure: let Expert routes reference a stored `providerId` row (resolving auth/apiVersion from `provider-routes` at build time) instead of copying fields; keep the credentials-free rule. Files likely touched: src/experts/service.ts, src/capabilities/expertModel.ts, test/expert-model-routing.test.ts; size M.

### UI polish left open after the production-readiness audit (A2)
- Date: 2026-11-01
- Location: `.agents/reports/ui-production-readiness/recon/A2-final-audit.md` §3 (defect ids); src/ui/App.tsx header (mobile), Workbench/Experts/Automation/ContractEditor panels (native selects).
- Debt: the A2 D-rows are closed. D-9, D-12, D-13, D-15, D-17, D-18, D-19, D-21 (REDESIGN: causes render once per group), D-22, D-24, D-25, D-26, D-27, D-29, D-30 landed in the desktop-native-completion D track (commits e3907ff, d187434, 6f2dee0, a6c9e6b, 102cdbb); D-16 and D-34 had landed earlier (b0bbd87, fb14932) and are recorded. All 42 native `<select>` controls converted to MenuSelect across nine ledger batches (S1-S9, commits 133876b..5b894b9) with the accessibility gate (`test/ui-menu-select.test.tsx`) and the standing guard (`test/native-select-guard.test.ts`). Remaining from this row: the session row menu has no Pin (ledger F1, model-first, next) and remote diagnostics are collected by the open dialog only (ledger F2, model-first, next).
- Evidence: A2 report rows; `.agents/reports/ui-production-readiness/evidence/final/` shots named there.
- Confidence: high
- Closure: one polish pass per A2 row; convert remaining selects to `src/ui/shell/MenuSelect.tsx` and update E2E to click the menu; size M.

### Desktop launch and secret store not exercised on real Windows/macOS
- Date: 2026-11-01
- Location: src/desktopWindow.ts, scripts/package.ts, scripts/installers.ts, src/secrets.ts.
- Debt: Edge/Chrome `--app` launch, the GUI-subsystem `cognate-workbench-desktop.exe`, Start Menu/Desktop shortcuts, the NSIS installer, the macOS `.app` (no icon) and the Credential Manager/Keychain backends are proven only by Linux runs, cross-built PE headers (desktop exe Subsystem=2) and unit tests. The Windows installer was not built (no `makensis` on the Linux host).
- Evidence: `.agents/reports/ui-production-readiness/evidence/package/` (Linux launch log, window argv, pe-subsystem.txt).
- Confidence: medium
- Closure: run the packaged build on a Windows and a macOS host (launch, close, relaunch, store a provider key, reboot, key still there); add a macOS icon (`.icns`); size S.

### Stray body-less POST seen once by the provider-switch fake
- Date: 2026-11-01
- Location: test/J-CFG-provider-switch.test.ts ("switching model with the key left blank…"), test/providerFake.ts.
- Debt: In one full `just verify` run the recording fake on an ephemeral port saw a POST without a `model` field before the test's first model call; 9 isolated runs did not reproduce it. The likely source is a late request from an earlier app or fake in the same test process reaching a reused port, but it was not traced. The test now counts only POSTs that carry a model.
- Evidence: the failing run's diff (`+ undefined` before `"model-one"`).
- Confidence: low
- Closure: record the request path and a per-test nonce header in `providerFake.ts` and reject requests without it; size S.

### Assignment controls refused under stream contention until the Cognate bump
- Date: 2026-11-26
- Location: src/capabilities/assignmentControls.ts; Cognate `packages/runtime-bun/src/assignment.ts` (`AssignmentService.append`).
- Debt: an operator Interrupt or Spend that lands while the bound run streams can be refused with "too much contention on run <id>"; the control shows the refusal and stays open (fail closed, nothing lost). The cause is structural in Cognate: `AssignmentService.append` writes control events onto the run stream, which the executor writes with its own serialized version and halts on a conflict. Cognate's `fold.ts` (spec §29.1) forbids such foreign appends. Cognate #91 (DEBT-033, merged e33978a) adds bounded backoff, which only lowers the odds; the structural fix (branch `fix/assignment-controls-off-run-stream`) moves controls off the run stream.
- Evidence: the browser journey failed about 5 of 16 local runs under load (contention persisted until the slow run ended); hosted CI passed it at 6a812e2 and 1a105bf. Both WP-23 tests retry only this refusal (documented in both). Separate from contention: the journey's red on main was a test timing defect, not this debt (the interrupt could land after the 8 s slow stream ended, so no step was in flight and no reconciliation arose); fixed by gating the slow scenario's first model call (about ten minutes, interrupted never waited out) and waiting for the call to be in flight before controls.
- Confidence: high
- Closure: release Cognate with the structural fix (publication needs owner authorization), bump this repo, then remove the contention retries from both tests; size S here.

### Reconciliation card blames a restart for an operator interrupt
- Date: 2026-11-26
- Location: src/ui/AmbiguousStepCard.tsx.
- Debt: the card says the step "was interrupted by a restart" even when the operator interrupted it through the Assignment control. The governed behaviour (no blind repeat, written observation required) is correct; only the cause text is wrong.
- Evidence: screenshots/workbench/e2e-wp23-assignment-06-reconciliation.png.
- Confidence: high
- Closure: carry the interruption cause (restart or operator) to the card and word it accordingly; size S.

### Interrupt records a fixed reason
- Date: 2026-11-26
- Location: src/ui/workbench/AssignmentChip.tsx.
- Debt: the lifecycle requires a reason; the control records a fixed one naming where it came from. There is no free-text reason yet.
- Evidence: AssignmentChip.tsx interrupt handler.
- Confidence: high
- Closure: add an optional reason field to the Interrupt confirmation; size S.

### No production hand-off source
- Date: 2026-11-26
- Location: src/server.ts (`ServerOptions.handoffSource`), src/assignments/handoffSource.ts.
- Debt: the Assignment control works only with a host-supplied hand-off source. Tests use test/handoff-fixture.ts. No production source exists until Horizon's case keeper is wired; the default (absent) fails closed: the control is unavailable and a hand-off is refused.
- Evidence: test/J-CASE-ASSIGNMENT-handoff.test.ts "no source" case.
- Confidence: high
- Closure: Horizon wiring that supplies approved assignments (SEA-Forge #119/#120 track); size M.

### Local WSL host flaps the network under browser tests
- Date: 2026-11-26
- Location: test/E2E-*.test.ts strict console-error assertions.
- Debt: on the development WSL host, Chromium logs `net::ERR_NETWORK_CHANGED` 1-5 times per run; `ip monitor address route` printed 44 address/route changes in 30 s (eth2 deleted and re-added). Every E2E file's strict `expect(errors).toEqual([])` can fail there for a host reason. The assertion is kept strict; qualification uses the hosted CI shards.
- Evidence: the WP-23 browser test passed all 18 behavioural assertions locally and failed only on that console line.
- Confidence: medium (host cause observed, per-event causation not traced)
- Closure: none needed in code; run browser gates on a stable-network runner.

### Cognate 0.11.0 re-enters a provider's invoke after RLM reconciliation — CLOSED (2026-12-03)
- Date: 2026-11-26
- Location: node_modules/@godspeedai/cognate-runtime-bun/src/rlm.ts (`createRlmAgent`: `entry.provider.invoke` runs outside a recorded step); test/J-RLM-child-run.test.ts (`test.failing`, "a provider invoke is entered exactly once per invocation").
- Debt: After an operator reconciles an ambiguous child (`run.invocation.reconcile`), the child body replays and the provider's `invoke` is entered a second time for the same invocation. A real provider could repeat its external work. The Workbench creates no second child run or invocation id, and registers no spawn port, so nothing spawns today.
- Evidence: `provider.invokes` holds 2 requests with one `invocationId` after one reconciliation (observed in the #112 journey).
- Confidence: high
- Closure: Cognate PR #94 fixes it. Consume that release, then delete the `.failing` marker so the test asserts exactly one entry; size S.
- Resolution (2026-12-03): closed by the 0.11.0 consumption plus the consumer-side fix it needed. Since 0.11.0 the accepted outcome is a recorded run step (`run.step.completed`, `metadata.stepId` `step:rlm.outcome`, `payload.result.rlmOutcome`); `src/experts/bridge.ts` read the pre-step `rlm.outcome` event, found no outcome, and reported the completed child as `unknown`, which sent the parent back through the reconcile body. The bridge now reads the step result (and still reads the legacy event), so the reconciled invocation is answered from the accepted outcome and the provider is entered once. The `.failing` marker is gone: `test/J-RLM-child-run.test.ts` asserts it directly (15 pass / 0 fail).

### `worldHash` does not cover the real model, policy and environment
- Date: 2026-11-27
- Location: src/capabilities/cognitive.ts `manifestOf` (the `semanticModelHash`, `policyHash` and `environmentHash` fields).
- Debt: the Execution Manifest hashes the fixed strings `deepseek-harness-model` and `deepseek-harness-app-policy` for the semantic model and policy, and only `{ worldKind }` for the environment. A change to the loaded model, the active policy or the environment (other than the world kind) leaves `worldHash` unchanged, so a matching hash does not show that they are unchanged.
- Evidence: `manifestOf` in src/capabilities/cognitive.ts; the limit is stated in docs/reference/terminology-implementation.md (Execution Manifest).
- Confidence: high
- Closure: hash the real values: the model digest the server records at boot, a canonical digest of the effective policy, and an environment digest (world kind plus the facts the verification depends on, such as runtime and tool versions). Needs a test that changing each input changes `worldHash`, and a note on how existing stored hashes are treated; size M.

### SLP vertical: Cognate pin bump and explicit establishment record still pending upstream

- Date: 2026-12-09
- Location: package.json (`@godspeedai/cognate-*` pinned 0.16.0); `src/workbench/establishment.ts` (`recordedEstablishmentDenies`).
- Debt: The Cognate runtime-admission release (PR #123) is not yet on npm (verified 2026-12-09: `npm view @godspeedai/cognate-runtime-bun version` = 0.16.0), so the Workbench pin stays at 0.16.0. In 0.16 the append seam encodes the `event.establish` decision in `standing` itself; the vertical consumes that encoding and also honours an explicit recorded establishment refusal in event metadata if present, but the upstream record shape is not yet published to pin against.
- Evidence: npm view output above; `node_modules/@godspeedai/cognate-runtime-bun/src/executor.ts:164-172` (standing derived from establish decision, no separate recorded field).
- Confidence: high
- Closure: When the admission release publishes, bump every `@godspeedai/cognate-*` pin and override together, align `recordedEstablishmentDenies` with the published metadata shape, and re-run `test/slp-session-bindings-vertical.test.ts`; size S.

### #215 criterion measurement has no SXR evidence anchor producer — CLOSED (2026-12-10)

- Date: 2026-12-10
- Location: src/settlement/sxrIngest.ts (`source.record_id` = `criterion-verifier:<attempt_id>`); sxr `observed ingest` evidence index (`EvidenceIndex::from_rows`).
- Debt: `observed ingest` only accepts a candidate whose `source.record_id` resolves to an existing `evidence.recorded`/`evidence.created` row in the repo ledger. No sxr-cli command mints such an anchor for a host-measured verifier observation (the `evidence create` path needs a `verify run` observation, which would re-execute the instrument). The #215 Workbench path therefore records the acceptance honestly: with no anchor, SXR rejects `INGEST_REJECTED_EVIDENCE`, the observation stays unqualified, and SEA-Forge (RealityTrace configured) refuses the criterion decision (`sea-refused`) with the reason preserved on the settlement record. A real signed ingest was verified qualified only with the anchor seeded through the ledger API (the same seeding sxr's own CLI tests use).
- Evidence: remote bonus job 20261210-172333-19ab01 (accepted/qualified/verified with seeded anchor, sxr origin/main a23b641 in a temp worktree); sxr-cli has no `evidence.recorded` producer (`grep` over sxr-cli/src).
- Confidence: high
- Closure: an upstream sxr/bridge step that anchors a host verifier measurement as evidence (or accepts the verifier record id directly), after which the live-gated #215 journey should assert `sea-decision` accepted; size M.
- Resolution (2026-12-10): closed. RealityTrace #29 (main cd39957a) ships `sxr evidence anchor --repo <id> --evidence-id <id> [--evidence-type <type>] [--payload <json|file>] [--json]`: idempotent replay (same id + same canonical fingerprint → `already_committed:true`), conflict exit 3, validation exit 2. The Workbench now consumes it in `SxrIngestCli.recordMeasurement` (commit 747c0d4 on ticket/215-anchor-wiring): before ingest it anchors exactly the candidate's `source.record_id` with the deterministic payload `{purpose:"host-measured verifier anchor", evidence_id:<record_id>}` and type `host_measurement`; a conflict/failure/timeout stops ingest fail-closed and records the measurement unqualified with the reason preserved (unsigned mode still anchors — anchor ≠ qualification). Evidence: fixture tests assert anchor-before-ingest with matching id (happy path, unsigned), conflict/failure ⇒ no ingest + recorded unqualified, and the anchor deadline (J-CGE 20 pass / 1 skip local + remote job 20261210-183148-8676fb 86 pass / 1 skip / 0 fail across 10 files); real-sxr bonus against a freshly built realitytrace 0.5.0 (origin/main cd39957a, temp worktree removed after): `recordMeasurement` returned accepted + qualified:true + signature_status:verified + limitations:[] with anchor at append_ordinal 2 before the ingest row at 3, anchor replay `already_committed:true`, and a conflicting re-anchor refused at exit 3. Remaining (not this debt): the live-gated SEA journey still needs SEA_FORGE_SERVER_BIN/REALITYTRACE_BIN + bwrap attestation and a signer/trusted-emitters cell config to assert `sea-decision` end to end.

### Comparison report metrics deferred (#229, rev112)

- Date: 2026-12-12
- Location: SEA `cep_authority` `authority_settle` comparison projection (`record_comparison_settlement` response); Cognate 0.22 `ComparisonSettlementReport` (`sea-forge-authority.ts` `parseComparisonSettlement`)
- Debt: SEA-Forge's frozen rule computes report metrics (bootstrap interval, McNemar, static ratio) and basis, committed in the ledger `comparison_settlement` record — but neither the settle wire projection nor the SDK report type carries `report`/`basis`. Workbench records the inline response (R1: no readback verb) and surfaces counts derived from it (lineage, exclusions by reason, unresolved) with uncertainty explicitly `null`/not-reported (R3). No local computation substitutes: a locally computed interval would fabricate SEA standing. Q37 campaign counts remain #230 scope.
- Evidence: `cep_authority.rs` comparison response fields are version/settlement_id/comparison/rule/outcome/eligible/decision/independent_unit/lineage/exclusions/unresolved (no report/basis); Cognate 0.22 types mirror exactly those fields; asserted in `test/J-WB-experiment-task.test.ts` (`comparison.uncertainty === null`, counts from recorded response) and surfaced in `CURRENT_STATUS.md` rev112 limits.
- Closure: SEA adds `report` (+`basis`) to the `comparison_settlement` wire projection and Cognate surfaces them on `ComparisonSettlementReport`; Workbench then persists and surfaces uncertainty from the recorded response. Follow-up outside #229; re-open when a named consumer beyond the recorded event exists (R1 deferral condition).

### Remote-worker fixture dirs trip contained-launcher writability check (#116, rev115)

- Date: 2026-12-12
- Location: remote-build Oracle ARM worker (`/tmp` and `$HOME` mkdtemp dirs); `src/capabilities/containedLaunch.ts` launcher-dir group/other-writable refusal.
- Debt: contained-port suites (`test/containedProfileAuthority.test.ts`, `test/J-RLM-contained-port-server.test.ts`) fail on the ARM worker because fixture temp dirs are created group-writable there (even under a chmod-700 TMPDIR), so `measureLauncherVersionSync` refuses every fixture before assertions run. Suites are green locally and in GitHub CI; remote bundles must exclude them (recorded in rev115). A remote green for these suites is not obtainable until worker temp-dir modes change or the check accepts an ancestor-private-dir proof.
- Evidence: rb.sh jobs 20261212-140642-4d0090 and 20261212-141138-f92cbc (identical `launcher: …/bin is group- or other-writable` refusals, TMPDIR variant included); local runs 38 pass / 9 pass green.
- Closure: worker temp dirs default to owner-only modes (or the launcher check gains an ancestor-privacy rule), after which remote bundles may include the contained-port suites again.
