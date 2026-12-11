# Current status

**Status revision:** 107

**Stage:** SEA-Forge#221: Cognate 0.21.0 pin bump + bridge transport onto SDK requestDecision — boundary-sfwp green, PR #72 unblocked

**Summary:** Cognate SDK unblocker landed upstream (PR #131 merged 57f6ffc7, release 0.21.0 d5521421 published; coordinator-verified on npm). PIN: all 35 unique @godspeedai/cognate-* names verified individually via npm view at 0.21.0 (none held); deps+overrides 0.20.0->0.21.0 (59 entries), bun.lock regenerated, EXPECTED_PIN raised with re-verification note; check-cognate-pins ok (35 entries), version gate 5 pass. TRANSPORT REFACTOR (src/capabilities/criterionAdmission.ts, boundary-sfwp now green with zero guard edits): hand-rolled socket exchange (Bun.connect/unix:/verb literals) deleted. Mint: buildAuthorityRequest(mintOperation, worldRef).envelope (typed AuthorityRequestEnvelope in 0.21.0, no cast) + stamp operation_type=library_activate/scope=global on the typed godspeed.authority_request extension -> this.requestDecision(envelope) (SDK generic envelope send: snapshot, verb+actor stamped internally, interpretDecision+verified inside) -> escalation.approvalId -> existing resolveApproval({resolution:approved, onBehalfOf:operator}). Present (run.start + per-operation capability): super.decide(bound, worldRef, {approvalId}) — SDK stamps principal, adds approval_id+lineage, interprets echo, verifies proof. Semantics preserved exactly: mint only after WB operator approval record (binding resolved), fail-closed typed unknowns (mint-not-escalated/resolve-refused/principal/defect), passthrough byte-identical for all non-bridge shapes, retry reuse via minted-set + listApprovals scope match, in-place apr substitution for governor echo check. Injection seam unchanged: CriterionAdmissionAuthority subclass constructed in externalAuthorityFromEnv (governance.ts) as the one client for admission+launch; options now only operator/serviceActorId beyond SDK options (socket/timeout/maxBytes fields dropped — SDK owns transport). Bridge unit suite (fake SEA CEP socket behind the real SDK transport) unchanged in structure, +scope=global mint assertion: 8 pass. Live re-proof under full stack env required and green (probe+S1+B2+LaneC 33 pass) before this revision.

**Verified:**

- Pin: npm view per name (35/35 at 0.21.0, listed in session log); bun install regen; check-cognate-pins ok (35 entries); cognate-version-gate 5 pass / 68 expects. Typecheck clean on 0.21.0.

- Guards (red-first at rev106 both red): boundary-sfwp + native-select-guard + bridge unit now green together (11 pass locally pre-commit; bridge suite re-run in 38-pass local bundle). Zero socket code / zero verb: authority_ literals in src/capabilities/criterionAdmission.ts (grep-verified).

- Local live (full stack env as rev102-104; binaries from lane .tmp/cge221 builds + sea-rs debug, same measured shas): J-CGE-verifier-settlement + J-CGE-221-live-journey + J-CGE-221-missing-showing-scope + E2E-cge221-journeys = 33 pass / 0 fail / 394 expects [143.94s] — probe accepted, S1 accepted+manifests written, B2 AC2/AC3, Lane C browser both journeys + reload. Screenshots regenerated (MenuSelect+SDK pixels) in 323f608.

**Limits:**

- PR #72 should now go green on both guards (test shard 4/4 was the only red); coordinator merges after CI. SW02 live still NOT_RUN locally (no swe-seed binary offline; CI builds it).

- Bridge mint still depends on owner-class triage escalating the mint type (unchanged semantics, transport only); deployment decision-class auto-classification still fails bound starts closed (documented rev102).

- Commits local until push in this session; not merged.

**Next:**

- Push same branch; coordinator merges PR #72 after CI green (authority-settlement job now also runs #221 suites + uploads manifests).

- Post-merge tail (unchanged): none for #221 AC1-AC7 as scoped.
