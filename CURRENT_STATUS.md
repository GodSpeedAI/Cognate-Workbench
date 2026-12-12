# Current status

**Status revision:** 118

**Stage:** SEA-Forge#141 S6 Workbench slice: base-path support + MobileRemote retirement (lane cwb-141, not pushed)

**Summary:** S6 landed in lane cwb-141 (branch ticket/141-wb-ingress, local commits 78dc60f + 3f19516 over 42b89fe, not pushed/merged). Base-path (R4): COGNATE_PUBLIC_BASE_PATH / ServerOptions.publicBasePath (null forces off; parsePublicBasePath in src/server.ts fails boot on malformed values) prefixes only the URLs the browser emits — indexHtml asset refs, the Connect transport base (connectTransport(window.location.origin + basePath) in BROWSER_ENTRY_TEMPLATE), and panel websocket URLs (wsStreamUrl in the new src/ui/publicBasePath.ts, handed by the generated entry beside the boot token). WB itself keeps serving root paths on loopback (Horizon strips /workbench before forwarding) and keeps its loopback Host/Origin guards and wbs1 session ledger unchanged (R3); a packaged placeholder mirrors the boot-token substitution (scripts/package.ts). Unset, every emitted URL is byte-identical to direct loopback. MobileRemote retired: src/remote/* deleted whole (phone listener, pairing/webauthn/cbor/state/qr/shell/assets, #153 checkpoints, vendor qrcode), server.ts wiring + /remote/* control routes deleted, mobile UI deleted (src/ui/mobile/*, RemotePanel, remoteFetch, PhoneIcon, dead .remote-* CSS), packaged phone.js bundle deleted, docs/REMOTE.md deleted. The orphaned workbench.remote.* diagnostics family (sole producer was MobileRemote) is removed end to end — capability, fold cases, event types, server lists, domain anchor, RemoteControl entity + J-REMOTE-diagnostics journey in the .sea model (315 -> 313 semantic objects; historical events fold via reducer default). Dependent suites deleted with the endpoint, no stubs: remote-pairing/webauthn/guards/restart/checkpoints/events-resume, remote-dialog-focus, ui-mobile-terminal, ui-remote-diagnostics, J-HARNESS-remote, J-REMOTE-diagnostics, E2E-mobile-remote, test/support/remote-authenticator.ts; ci/test-timings.json stale entries pruned. Phone access now arrives only as ordinary WB browser/desk sessions via Horizon Lane B's operator-only /workbench proxy.

**Verified:**

- Baseline attributed before changes at 42b89fe: test/J-CASE-ASSIGNMENT-handoff.test.ts 2 pass / 1 fail; identical 2 pass / 1 fail after this lane (same H1..H7 leg, timeout waiting for reconciliation) — pre-existing, not attributable to #141. J-AUTH x4 baseline 9 pass / 0 fail at base.
- Local: tsc clean; test/J-BASE-PATH.test.ts 11 pass / 0 fail (50 expects): parse table (unset/root/trailing-slash normalize, 10 malformed shapes refuse), byte-identical unset indexHtml refs, prefixed entry/transport/panel URLs, booted journey through a fake prefix-stripping proxy (entry doc, bundle, Connect projection read, terminal ws first-message auth answered dead for an unknown session), unset boot leg.
- Local kept suites: J-AUTH-SESSION/CONNECT-HORIZON/REBIND/TENANT-ISOLATION 9 pass / 0 fail (wbs1 internal ledger untouched); combined with J-BASE-PATH 20 pass / 0 fail.
- Local affected batch: J-TERMINAL-session + J-BROWSER-session + J-BROWSER-inspect + native-select-guard + slp-binding-moving-guard + domainforge-lockstep + ui-shell + workbench-shellsafety = 180 pass / 0 fail; boot-app-cleanup + J-CASE-ASSIGNMENT-admit + J-CASE-ASSIGNMENT-handoff = 17 pass / 1 fail (the pre-existing handoff leg above).
- Guards: smoke 73 pass / 0 fail (workbench-contract/workbench-glob/skill-bundle); check-cognate-pins ok (35 entries); check-pe-subsystem exit 0. Dangling-reference sweep over src/test/scripts/domain/.sea/docs for the deleted surfaces returns only the two explanatory retirement comments.
- Final remote rb job + check-current at this status revision is recorded in the lane report (not embedded here, so the revision stays the verified tree).

**Limits:**

- NOT_RUN live proxy leg: no Horizon Lane B merged and no owner gateway/tailnet on this host. The fake strip-proxy seam proves WB-side emission + root serving + Connect/ws legs; Horizon's server-side Authorization injection (workshop key), device-session 403, and real-browser-through-proxy journey remain Horizon's legs. WB adds no X-Forwarded-* trust: the proxy-injected bearer resolves through the existing session authenticator exactly like the boot token.
- NOT_RUN packaged/sidecar boot leg: the packaged placeholder substitution is coded symmetrically (PUBLIC_BASE_PATH_PLACEHOLDER replaced at boot like the boot token) but no packaged build was booted in this lane; COGNATE_TEST_SIDECAR forwarding in test/helpers.ts boots the dev server path only.
- NOT_RUN real Chromium panel leg under the prefix: panel ws URLs are unit-pinned (wsStreamUrl) and the ws transport leg is proven with a Bun WebSocket client through the fake proxy; no browser was driven.
- Existing data homes may retain inert wb_mobile_checkpoints/wb_request_outcomes tables in workbench.sqlite from pre-#141 boots (created by the retired checkpoints store). Nothing reads or writes them now; no migration is performed.
- test/J-CASE-ASSIGNMENT-handoff 2/1 remains pre-existing at this revision (see verified).

**Next:**

- Coordinator: review and merge the lane after Horizon Lane B lands its /workbench proxy contract (strip prefix, loopback Host, drop Origin, inject workshop Authorization server-side, forward ws upgrades for /terminal/stream and /browser/stream after stripping, device sessions 403 before proxy).
- Owner: install gateway/tailnet, then run the live leg (real browser via Horizon proxy incl. terminal/browser ws panels) with COGNATE_PUBLIC_BASE_PATH=/workbench on WB.
- Follow-up debt (R3): wbs1 migration off the loopback-internal ledger remains a separate ticket; not bundled here.
