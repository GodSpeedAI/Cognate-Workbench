# Current status

**Status revision:** 117

**Stage:** SEA-Forge#153 WB consumer: resumable mobile SSE envelopes (lane cwb-153, not pushed)

**Summary:** #153 consumer half landed in lane cwb-153 (branch ticket/153-wb-envelopes, local commits 6cf6e19 + 8224cd0 over 4cc4af1, not pushed/merged). Pins: Cognate 0.23.0 -> 0.24.0 as a separate build(deps) commit; all 35 unique @godspeedai/cognate-* names verified individually on npm at 0.24.0, EXPECTED_PIN + check-cognate-pins + bun.lock green. AC(h)/R5/R8: new src/remote/checkpoints.ts — WB-owned wb_mobile_checkpoints/wb_request_outcomes tables in workbench.sqlite (wired in src/server.ts via sqlitePathFor(home), independent of the Cognate event-store backend), per-operator checkpoints (cursor = store position, stable across device re-pairing) and requestId command outcomes, bounded 24h TTL with caller-injected clock; corrupt/expired reads are named (never coerced) and sweep() deletes only expired WB records — the Cognate event store is never pruned. Mobile SSE (src/remote/mobile.ts events()) replaces the coerce-to-0 resume: Last-Event-ID strictly validated (malformed -> one named invalid_cursor SSE terminal and close), resume from the persisted checkpoint when no header is sent, replay from the bounded 512-entry hot ring only when it still holds the cursor (contiguity proof) else store replay from the cursor, every delivered position persists the checkpoint; a >head cursor rejected terminally by the 0.24 service surfaces as the same named SSE terminal; stream opens carry a requestId token (R4). Phone UI (MobileApp.tsx) closes its EventSource on invalid_cursor (no browser reconnect loop) and shows the terminal; the desktop browser entry consumes client.terminalError (logs the named code, never recreates the client).

**Verified:**

- Baseline attributed before changes: test/J-CASE-ASSIGNMENT-handoff.test.ts is 2 pass / 1 fail at base 4cc4af1 with Cognate 0.23.0; the identical 2/1 after this lane's changes is pre-existing, not attributable to #153.
- Local: tsc clean; new suites test/remote-checkpoints.test.ts + test/remote-events-resume.test.ts + test/ui-mobile-terminal.test.tsx 15 pass / 0 fail (checkpoint/outcome reopen over the same workbench.sqlite, injected-clock TTL expiry, sweep count, corrupt-row read, hot-ring contiguity/bound, DERP-cut resume exactly-once, corrupt and >head cursor terminals, daemon-restart resume from the persisted checkpoint without a header, expired-checkpoint terminal + clear, persisted requestId outcome replay with startRun count staying 1, phone UI EventSource close on invalid_cursor).
- Local affected suites: remote-restart/guards/pairing/webauthn + store-schema-names/store-sqlite-cutover/store-refuses-newer-schema/secrets-store green (46 pass in the remote+gate batch; 35 pass / 2 skip / 0 fail in the store+E2E batch — the E2E mobile browser leg skips without an installed Chromium); guards green: check-cognate-pins ok (35 entries), check-pe-subsystem exit 0, smoke 73 pass / 0 fail.
- Remote rb job 20261212-183415-13ba6f at 8224cd0 (fresh worker tree Cognate-Workbench-cwb153-8b8f5c; the shared tree for the GitHub origin identity had stale files and failed the digest check fail-closed): exit 0, tsc clean, cognate-pins ok, 60 pass / 1 skip / 0 fail across 10 files (287 expects); the skip is the Postgres-only resolveSchemaFor leg.
- J-CASE-ASSIGNMENT-handoff re-run after the changes: identical 2 pass / 1 fail (pre-existing baseline, see above).

**Limits:**

- NOT_RUN: real Tailscale DERP/network impairment (DERP drops are simulated with the fake service cut/abort seam only), pg0/Postgres opt-in checkpoint path (checkpoints persist in workbench.sqlite by design; the Postgres-only schema-name leg skips remotely), and the E2E mobile browser journey locally (no Chromium installed on this host; the phone terminal handling is unit-proven instead).
- The checkpoint key is per-operator (tenant + actor id), shared by that operator's phones: a second phone of the same operator resumes from the same cursor, which is correct for a tenant-wide change stream but is not a per-device cursor.
- Fresh connections with neither Last-Event-ID nor a persisted checkpoint still jump to the head by design (the phone refetches its snapshot on open); only corrupt/expired/unsatisfiable cursors terminally fail.
- A final remote job + check-current at this status revision is recorded in the lane report; if files change after it, the job is stale by definition (exit 7) and must be resubmitted.

**Next:**

- Coordinator: review and merge the lane; Horizon consumer half is the sibling lane.
- Joined live proof (real DERP impairment, pg0 store) remains a separate explicit class if the coordinator wants it.
