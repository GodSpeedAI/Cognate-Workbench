// #221 Option A bridge unit/fake-seam tests: CriterionAdmissionAuthority (now on the SDK
// client's requestDecision/decide transport, Cognate 0.21.0) against a fake SEA-Forge CEP
// socket implementing the escalation/standing/scope semantics the real server enforces
// (mint escalates owner-class typing, resolve by operator, present checks standing +
// scope + lineage, unknown/unapproved/scope-mismatch deny with the typed reason codes).
// The fake is labelled synthetic: it proves the Workbench seams (mint only after a bound
// start, operator resolution, presentation shape, fail-closed refusals, passthrough), NOT
// real SEA-Forge agreement — the live legs (J-CGE-verifier-settlement live, J-CGE-221) are
// the real-stack claim.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AdmissionBinding, GovernedOperation } from "@godspeedai/cognate-runtime-bun";
import { CriterionAdmissionAuthority } from "../src/capabilities/criterionAdmission.ts";

const WORLD = `world:workbench@sha256:${"a".repeat(64)}`;
const FUTURE = "2999-01-01T00:00:00Z";

interface Standing {
  approval_id: string;
  state: "pending" | "approved" | "used";
  requester: string;
  world_ref: string;
  operation_kind: string;
  operation_name: string;
  resource_id: string;
  subject_actor_ref: string;
  request_ref: string;
  expires_at: string;
  resolved_by: string | null;
}

interface FakeOpts {
  /** Mint requests allow outright instead of escalating (policy without the owner-class path). */
  mintAllowsOutright?: boolean;
  resolveFails?: boolean;
  /** First presentation denies scope_mismatch (approval not consumed); later ones behave. */
  denyFirstPresentScope?: boolean;
  /** Tamper the recorded mint subject so presentation scope-mismatches every time. */
  tamperMintSubject?: boolean;
}

function fakeSea(opts: FakeOpts = {}) {
  const standings = new Map<string, Standing>();
  const seen: { verb: string; ext?: Record<string, unknown>; envelopeId?: string; actor?: unknown; onBehalfOf?: unknown }[] = [];
  let escalations = 0;
  let denyPresentLeft = opts.denyFirstPresentScope ? 1 : 0;

  const decisionEnvelope = (sent: Record<string, any>, ext: Record<string, unknown>) => ({
    ok: true,
    envelope: {
      envelope_kind: "authority_decision",
      envelope_id: `env-authority_decision-${ext.operation_id}`,
      scope: { world_ref: WORLD },
      lineage_refs: [sent.envelope_id],
      extensions: {
        "cep.profile": { profile_id: "godspeed.authority_decision", profile_version: "1.0.0" },
        "godspeed.authority_decision": { decision_id: "auth_01", ledger_entry: "01FAKELEDGERENTRY000000", ...ext },
      },
    },
  });

  const scopeOf = (sent: Record<string, any>) => {
    const p = sent.extensions["godspeed.authority_request"] as Record<string, unknown>;
    return {
      world_ref: String((sent.scope as Record<string, unknown>).world_ref),
      operation_kind: p.operation_kind === "capability" ? "cognate_capability" : "cognate_action",
      operation_name: String(p.operation_name),
      resource_id: String(p.resource_id),
      subject_actor_ref: String(((sent.authority as Record<string, unknown>[])[0] ?? {}).subject_actor_ref ?? ""),
    };
  };

  const handle = (req: Record<string, any>): unknown => {
    seen.push({ verb: String(req.verb), ext: req.envelope?.extensions?.["godspeed.authority_request"], envelopeId: req.envelope?.envelope_id, actor: req.actor, onBehalfOf: req.on_behalf_of });
    if (req.verb === "authority_approval") {
      if (opts.resolveFails) return { ok: false, error_class: "cep_approval_refused", error: "resolution refused (fake)" };
      const st = standings.get(String(req.approval_id));
      if (!st || st.state !== "pending") return { ok: false, error_class: "cep_approval_refused", error: `${req.approval_id} is not pending (fake)` };
      st.state = req.resolution === "approved" ? "approved" : "used";
      st.resolved_by = String(req.on_behalf_of?.actor_id ?? "operator");
      return { ok: true, approval_id: req.approval_id, resolution: req.resolution };
    }
    if (req.verb === "authority_approvals") {
      return { ok: true, approvals: [...standings.values()] };
    }
    if (req.verb !== "authority_request") return { ok: false, error_class: "unknown_verb", error: String(req.verb) };
    const sent = req.envelope as Record<string, any>;
    const p = sent.extensions["godspeed.authority_request"] as Record<string, any>;
    const scope = scopeOf(sent);
    const requester = String(req.actor?.actor_id ?? "cognate-service");
    const binding = p.admission_binding as Record<string, any> | undefined;
    const presentedApproval = typeof p.approval_id === "string" ? p.approval_id : undefined;

    const bindDeny = (code: string, approvalRef: string): unknown =>
      decisionEnvelope(sent, {
        decision: "deny", operation_id: p.operation_id, request_ref: sent.envelope_id,
        reason_codes: [code], reason: `${code}: ${approvalRef} (fake)`,
      });

    // Presentation of a previously minted approval (outer approval_id).
    if (presentedApproval) {
      const st = standings.get(presentedApproval);
      if (!st || st.state !== "approved") return bindDeny("admission_binding_unapproved", presentedApproval);
      const same = st.world_ref === scope.world_ref && st.operation_kind === scope.operation_kind
        && st.operation_name === scope.operation_name && st.resource_id === scope.resource_id
        && st.subject_actor_ref === scope.subject_actor_ref && st.requester === requester;
      const lineage = (sent.lineage_refs as string[] | undefined) ?? [];
      if (!same || !lineage.includes(st.request_ref)) return bindDeny("admission_binding_scope_mismatch", presentedApproval);
      if (denyPresentLeft > 0) { denyPresentLeft--; return bindDeny("admission_binding_scope_mismatch", presentedApproval); }
      if (!binding?.approval_ref || binding.approval_ref !== presentedApproval) return bindDeny("admission_binding_unapproved", presentedApproval);
      st.state = "used";
      return decisionEnvelope(sent, {
        decision: "allow", operation_id: p.operation_id, request_ref: sent.envelope_id,
        approval_id: presentedApproval, approval_used: true, criterion_binding: binding,
      });
    }

    // Binding presented without outer approval: standing/scope judged from the binding itself.
    if (binding && typeof binding.approval_ref === "string") {
      const st = standings.get(binding.approval_ref);
      if (!st || st.state !== "approved") return bindDeny("admission_binding_unapproved", binding.approval_ref);
      const same = st.world_ref === scope.world_ref && st.operation_kind === scope.operation_kind
        && st.operation_name === scope.operation_name && st.resource_id === scope.resource_id
        && st.subject_actor_ref === scope.subject_actor_ref && st.requester === requester;
      if (!same) return bindDeny("admission_binding_scope_mismatch", binding.approval_ref);
      return decisionEnvelope(sent, {
        decision: "allow", operation_id: p.operation_id, request_ref: sent.envelope_id, criterion_binding: binding,
      });
    }

    // Mint typing escalates (owner-class triage), as does an unapproved consequential capability.
    const isMint = p.operation_type === "library_activate";
    const consequential = p.operation_kind === "capability" && p.resource_id === "tool.edit";
    if ((isMint && !opts.mintAllowsOutright) || consequential) {
      escalations++;
      const approvalId = `apr-${p.operation_id}`;
      standings.set(approvalId, {
        approval_id: approvalId, state: "pending", requester,
        ...scope,
        subject_actor_ref: opts.tamperMintSubject ? "actor:local/someone-else" : scope.subject_actor_ref,
        request_ref: String(sent.envelope_id), expires_at: FUTURE, resolved_by: null,
      });
      return decisionEnvelope(sent, {
        decision: "escalate", operation_id: p.operation_id, request_ref: sent.envelope_id,
        approval_id: approvalId, approval_expires_at: FUTURE,
      });
    }
    return decisionEnvelope(sent, { decision: "allow", operation_id: p.operation_id, request_ref: sent.envelope_id, ...(binding ? { criterion_binding: binding } : {}) });
  };

  return { handle, seen, standings, escalations: () => escalations };
}

async function bootFake(opts: FakeOpts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cge221-bridge-"));
  const socketPath = join(dir, "sea.sock");
  const fake = fakeSea(opts);
  const buffers = new Map<unknown, string>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(s) { buffers.set(s, ""); },
      data(s, chunk) {
        const buf = (buffers.get(s) ?? "") + chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) { buffers.set(s, buf); return; }
        buffers.set(s, buf.slice(nl + 1));
        s.write(JSON.stringify(fake.handle(JSON.parse(buf.slice(0, nl)))) + "\n");
      },
      close(s) { buffers.delete(s); },
    },
  });
  const authority = new CriterionAdmissionAuthority({
    socketPath,
    requestIdPrefix: "workbench",
    actor: { actor_id: "cognate-service", role: "service" },
    operator: { actor_id: "operator", role: "operator" },
    serviceActorId: "cognate-service",
    timeoutMs: 5_000,
  });
  return { dir, socketPath, fake, authority, close: async () => { server.stop(true); await rm(dir, { recursive: true, force: true }); } };
}

const DIGEST = "a".repeat(64);
function binding(approvalRef = "approval:local1"): AdmissionBinding {
  return {
    version: "cge.admission-binding.v1",
    workspace: { owner: "cognate-workbench", kind: "workspace", identity: "workspace:ws-1", revision: "rev-1" },
    task: { owner: "cognate-workbench", kind: "task", identity: "task:t-1", revision: "rev-1" },
    criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
    approval_ref: approvalRef,
    criterion_digest: {
      algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: DIGEST,
      source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:ac-1", revision: "rev-1" },
    },
    instrument_digest: {
      algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "b".repeat(64),
      source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:marker-check", revision: "rev-1" },
    },
    invocation_id: "run-1",
    attempt_id: "attempt-run-1",
    governing_context: "session:s-1",
  } as AdmissionBinding;
}

const startOp = (b: AdmissionBinding): GovernedOperation => ({
  kind: "action",
  action: "run.start",
  caller: { actor: { id: "operator", kind: "user" }, tenant: "local" } as never,
  resource: "agent.coding",
  admissionBinding: b,
});

const toolEditOp = (): GovernedOperation => ({
  kind: "capability",
  request: {
    operation: "invoke",
    actor: { id: "wb-agent", kind: "agent" } as never,
    tenant: "local",
    scopeId: "run-1",
    capability: { id: "tool.edit", version: "1.0.0" },
    providerId: "test",
    correlationId: "session:s-1",
  },
});

describe("#221 bridge: bound run.start mints and presents a SEA-backed approval", () => {
  test("happy path: mint escalates, operator resolves, presentation allows with apr- binding", async () => {
    const rig = await bootFake();
    try {
      const op = startOp(binding());
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("allow");
      expect(decision.criterionBinding?.approval_ref).toMatch(/^apr-op-/);
      // Governor-visible binding mutated in place to the presented form.
      expect((op as { admissionBinding: AdmissionBinding }).admissionBinding.approval_ref).toBe(decision.criterionBinding!.approval_ref);
      const verbs = rig.fake.seen.map((s) => s.verb);
      expect(verbs).toEqual(["authority_request", "authority_approval", "authority_request"]);
      const mintExt = rig.fake.seen[0]!.ext!;
      expect(mintExt.operation_type).toBe("library_activate");
      expect(mintExt.scope).toBe("global");
      expect(mintExt.operation_name).toBe("run.start");
      expect(rig.fake.seen[1]!.onBehalfOf).toMatchObject({ actor_id: "operator", role: "operator" });
      const presentExt = rig.fake.seen[2]!.ext!;
      expect(presentExt.approval_id).toBe(decision.criterionBinding!.approval_ref);
      expect((presentExt.admission_binding as { approval_ref: string }).approval_ref).toBe(String(presentExt.approval_id));
    } finally { await rig.close(); }
  }, 30_000);

  test("mint not escalated (policy allows outright) refuses closed, no resolve, no mutation", async () => {
    const rig = await bootFake({ mintAllowsOutright: true });
    try {
      const op = startOp(binding());
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("unknown");
      expect(decision.reason).toContain("instead of escalating");
      expect(rig.fake.seen.map((s) => s.verb)).toEqual(["authority_request"]);
      expect((op as { admissionBinding: AdmissionBinding }).admissionBinding.approval_ref).toBe("approval:local1");
    } finally { await rig.close(); }
  }, 30_000);

  test("resolution refused fails closed before presentation", async () => {
    const rig = await bootFake({ resolveFails: true });
    try {
      const op = startOp(binding());
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("unknown");
      expect(decision.reason).toContain("refused the criterion-admission resolution");
      expect(rig.fake.seen.map((s) => s.verb)).toEqual(["authority_request", "authority_approval"]);
    } finally { await rig.close(); }
  }, 30_000);

  test("scope mismatch at presentation still refuses (deny surfaced, never converted)", async () => {
    const rig = await bootFake({ tamperMintSubject: true });
    try {
      const op = startOp(binding());
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("deny");
      expect(decision.reason).toContain("sea-forge decided deny");
    } finally { await rig.close(); }
  }, 30_000);

  test("unbound run.start passes through with no mint", async () => {
    const rig = await bootFake();
    try {
      const op: GovernedOperation = {
        kind: "action", action: "run.start",
        caller: { actor: { id: "operator", kind: "user" }, tenant: "local" } as never,
        resource: "agent.coding",
      };
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("allow");
      expect(rig.fake.escalations()).toBe(0);
      expect(rig.fake.seen.map((s) => s.verb)).toEqual(["authority_request"]);
      expect(rig.fake.seen[0]!.ext?.operation_type).toBeUndefined();
    } finally { await rig.close(); }
  }, 30_000);

  test("consequential capability without a presented bound start mints nothing", async () => {
    const rig = await bootFake();
    try {
      // No cached binding (no operator approval record presented): passthrough escalates in the
      // fake policy and surfaces as escalate — the bridge never auto-mints here.
      const decision = await rig.authority.decide(toolEditOp(), WORLD);
      expect(decision.disposition).toBe("escalate");
      expect(rig.fake.seen.map((s) => s.verb)).toEqual(["authority_request"]);
      expect(rig.fake.seen[0]!.ext?.operation_type).toBeUndefined();
    } finally { await rig.close(); }
  }, 30_000);

  test("bound run: consequential capability presents its own scoped approval", async () => {
    const rig = await bootFake();
    try {
      const startDecision = await rig.authority.decide(startOp(binding()), WORLD);
      expect(startDecision.disposition).toBe("allow");
      const op = toolEditOp();
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("allow");
      expect(decision.criterionBinding?.approval_ref).toMatch(/^apr-op-/);
      expect((op as { admissionBinding?: AdmissionBinding }).admissionBinding?.approval_ref).toBe(decision.criterionBinding!.approval_ref);
      const mints = rig.fake.seen.filter((s) => s.ext?.operation_type === "library_activate");
      expect(mints).toHaveLength(2);
      expect(mints[1]!.ext).toMatchObject({ operation_kind: "capability", operation_name: "invoke", resource_id: "tool.edit" });
    } finally { await rig.close(); }
  }, 30_000);

  test("overlapping same-session starts: capability presentation fails closed (no cross-run attribution)", async () => {
    const rig = await bootFake();
    try {
      const first = await rig.authority.decide(startOp(binding()), WORLD);
      expect(first.disposition).toBe("allow");
      const secondBinding = { ...binding("approval:local2"), invocation_id: "run-2", attempt_id: "attempt-run-2" } as AdmissionBinding;
      const second = await rig.authority.decide(startOp(secondBinding), WORLD);
      expect(second.disposition).toBe("allow");
      // Both runs' bindings are cached under the same session correlation; a consequential
      // invocation carries no run id, so the bridge cannot tell the owning run apart and must
      // decide plainly (fake consequential policy escalates) instead of presenting either
      // run's binding — and in particular never run B's binding on run A's operation.
      const op = toolEditOp();
      const decision = await rig.authority.decide(op, WORLD);
      expect(decision.disposition).toBe("escalate");
      expect((op as { admissionBinding?: unknown }).admissionBinding).toBeUndefined();
      const capabilityMints = rig.fake.seen.filter((s) => s.ext?.operation_type === "library_activate" && s.ext?.operation_name === "invoke");
      expect(capabilityMints).toHaveLength(0);
    } finally { await rig.close(); }
  }, 30_000);

  test("detached session: cached binding is not presented once the current binding is gone", async () => {
    const rig = await bootFake();
    try {
      const startDecision = await rig.authority.decide(startOp(binding()), WORLD);
      expect(startDecision.disposition).toBe("allow");
      // Session detached from the Task: no current binding resolves any more.
      rig.authority.setBindingSource(async () => undefined);
      const op = toolEditOp();
      const decision = await rig.authority.decide(op, WORLD);
      // Passthrough: the fake consequential policy escalates plainly; the bridge mints nothing
      // and attaches no binding, so no operator resolution happens without a live WB approval.
      expect(decision.disposition).toBe("escalate");
      expect((op as { admissionBinding?: unknown }).admissionBinding).toBeUndefined();
      const mints = rig.fake.seen.filter((s) => s.ext?.operation_type === "library_activate");
      expect(mints).toHaveLength(1);
      expect(mints[0]!.ext).toMatchObject({ operation_name: "run.start" });
    } finally { await rig.close(); }
  }, 30_000);

  test("retry before presentation reuses the standing minted approval (no duplicate mint)", async () => {
    const rig = await bootFake({ denyFirstPresentScope: true });
    try {
      const first = await rig.authority.decide(startOp(binding()), WORLD);
      expect(first.disposition).toBe("deny");
      const escalationsAfterFirst = rig.fake.escalations();
      const second = await rig.authority.decide(startOp(binding()), WORLD);
      expect(second.disposition).toBe("allow");
      expect(rig.fake.escalations()).toBe(escalationsAfterFirst);
    } finally { await rig.close(); }
  }, 30_000);
});
