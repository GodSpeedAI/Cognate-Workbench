// SEA-Forge#142 T6 (S7) — OWNER GATEWAY LEG, NOT_RUN.
//
// The end-to-end journey the ticket really wants — Horizon's desk hands off Actor/CaseContext/
// traceparent to the Workbench, SEA records (trace_id, case_id, assignment_id, world_ref), and
// one trace_id is read back off the sxr observation — needs the owner's installed Horizon
// gateway (the sudo-installed restaged cell, 0600 delegate/operator keys). It is NOT_RUN in this
// lane: no executor for that journey exists here yet.
//
// The gate follows the #221 live-leg rule (test/support/bwrapGate.ts): the leg skips only while
// nothing is provisioned; once a required run is requested (COGNATE_REQUIRE_OWNER_GATEWAY=1) or
// the SEA stack itself is a required run (COGNATE_REQUIRE_SEA_STACK=1), a missing or unusable
// gateway is a FAILURE, never a silent skip. When the gateway IS provisioned the body fails with
// an explicit "no executor" error, so it can never pass without the journey actually running.
import { gatedTest } from "./support/bwrapGate.ts";

const ownerGatewayTest = gatedTest({ attestation: true, binaries: ["sea-forge", "realitytrace"], ownerGateway: true });

ownerGatewayTest("#142 S7 (owner gateway, NOT_RUN): Horizon desk hands off one trace to the acquired observation", async () => {
  throw new Error("NOT_RUN: no executor for the owner-installed Horizon gateway journey in this lane; COGNATE_OWNER_GATEWAY_BIN names the gateway and a required run treats its absence or unusability as a failure, never a silent skip");
});
