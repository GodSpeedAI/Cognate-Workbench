// Criterion-admission approval bridge (#221, Option A): a criterion-bound `run.start` carries
// an admission binding whose `approval_ref` SEA-Forge checks against a real, approved escalation
// for exactly that operation (`bind_criterion`: known approval + scope match, or
// `admission_binding_unapproved` / `admission_binding_scope_mismatch`). The Workbench-local
// approval recorded by `task.criterion.approve` (`approval:<rand8>`) is not a SEA-Forge approval,
// so this authority presents a SEA-backed one instead — minting it only AFTER the operator's
// Workbench approval exists (the binding reaching `decide` was resolved from that approved
// record; no binding, no mint):
//
//   1. Mint: a `run.start`-shaped `authority_request` sent as the service actor over the same
//      socket presentation every other decision uses. SEA-Forge's policy rules cannot tell the
//      mint from the real start (every field they match is a scope-compared field, and the
//      execution-profile boundary is schema-valid only for capabilities), so the mint asks for
//      the owner-class escalation SEA-Forge reserves for improvement operations: it declares
//      `operation_type: library_activate` with `scope: global` — neither field is scope-compared
//      by `bind_criterion`, and SEA-Forge's triage escalates owner-class improvement operations
//      (deterministically so where no verified decision-class policy classifies the type
//      automatic). Every scope-compared field on the mint envelope is truthful and identical to
//      the real start's: world, kind, operation name, resource, subject (the starter, read from
//      the live operation at start time because approve time cannot know it), no profile claim,
//      same requester.
//   2. Resolve: the escalation is approved `on_behalf_of` the operator actor (requester and
//      approver stay distinct, as in `governance.approval.resolve`). This records, in SEA-Forge,
//      the human approval the operator already gave in Workbench for this criterion revision.
//   3. Present: the bound start is sent with the binding's `approval_ref` substituted (in place,
//      so the governor's echo check sees the same binding SEA-Forge records), the outer
//      `approval_id`, and the escalated request in its lineage — the shape SEA-Forge's own
//      criterion-binding tests admit on. Ordinary starts allow outright exactly as before.
//   4. Per-operation bindings: SEA-Forge reads the admitted binding from the settled operation's
//      own allow, and settlement presents the chain on consequential capability operations — so
//      the same bridge presents a binding on each consequential invocation of a bound run too:
//      the run.start presentation caches the frozen binding by its governing context (the
//      correlation capability invocations carry), and each consequential invocation mints and
//      presents its own scoped approval (capability scope: invoke + capability id + the agent
//      subject) before the governor decides it. Non-consequential invocations are untouched.
//      The cache is process-local presentation state; a run resumed after restart re-admits at
//      its start govern only when it re-starts, so a resumed run's later invocations bridge
//      again only if their start was presented by this process — otherwise they decide plainly
//      and settlement refuses the criterion closed, never falsely.
//
// No SEA-Forge check is weakened: the approval is a real escalation, resolved by the operator
// actor, scope-matched by SEA-Forge itself. Fake/offline governance never reaches this class
// (it replaces the client only inside `externalAuthorityFromEnv`), and a mint SEA-Forge does not
// escalate (e.g. a deployment whose decision-class policy auto-classifies the mint type) fails
// the start closed as `unknown` naming the answer — never a silent fallback to the local ref.
import {
  buildAuthorityRequest,
  interpretDecision,
  SeaForgeAuthority,
  validateAdmissionBinding,
  type AdmissionBinding,
  type ApprovalReference,
  type CarriedWork,
  type GovernanceDecision,
  type GovernedOperation,
  type SeaForgeActor,
  type SeaForgeAuthorityOptions,
  type SeaForgeDelegation,
} from "@godspeedai/cognate-runtime-bun";

/** The improvement operation type whose owner-class triage escalates the mint (see header). */
export const CRITERION_ADMISSION_MINT_OPERATION_TYPE = "library_activate" as const;

export interface CriterionAdmissionAuthorityOptions extends SeaForgeAuthorityOptions {
  /** The human approver, presented `on_behalf_of` when the minted escalation is resolved. */
  readonly operator: SeaForgeActor;
  /** The authenticated service actor id (the socket identity; also the binding principal). */
  readonly serviceActorId: string;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const unknownDecision = (reason: string): GovernanceDecision => ({ disposition: "unknown", reason });

/**
 * One NDJSON request/response exchange with SEA-Forge over its unix socket, mirroring the
 * runtime client's transport semantics (deadline, response-size bound, and retry only for
 * `server_busy` answers that carry `no_side_effect: true`, inside the same budget). The runtime
 * client's `exchange` is not re-exported from its package root, and its `decide` builds the
 * envelope this bridge must shape (mint typing, outer approval), so the bridge presents its two
 * envelopes through this equivalent transport instead.
 */
async function exchangeOnce(socketPath: string, request: unknown, timeoutMs: number, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    let settled = false;
    const finish = (error: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.end(); } catch { /* already gone */ }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`no response within ${timeoutMs} ms`)), timeoutMs);
    let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
    Bun.connect({
      unix: socketPath,
      socket: {
        open(s) { s.write(`${JSON.stringify(request)}\n`); },
        data(_s, chunk) {
          buffered += chunk.toString("utf8");
          if (buffered.length > maxBytes) return finish(new Error("response exceeds size limit"));
          const newline = buffered.indexOf("\n");
          if (newline < 0) return;
          try { finish(null, JSON.parse(buffered.slice(0, newline))); }
          catch { finish(new Error("response is not valid JSON")); }
        },
        close() { finish(new Error("connection closed before a response")); },
        error(_s, error) { finish(error); },
      },
    }).then(
      (s) => { socket = s; if (settled) s.end(); },
      (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
    );
  });
}

function exchange(socketPath: string, request: unknown, timeoutMs: number, maxBytes: number): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  const attempt = async (n: number): Promise<unknown> => {
    const remaining = deadline - Date.now();
    const response = await exchangeOnce(socketPath, request, Math.max(1, remaining), maxBytes);
    const busy = isObj(response) && response.ok !== true && response.error_class === "server_busy" && response.no_side_effect === true;
    if (!busy) return response;
    const backoff = Math.min(400, 20 * 2 ** n) * (0.5 + Math.random() / 2);
    if (deadline - Date.now() <= backoff) return response;
    await Bun.sleep(backoff);
    return attempt(n + 1);
  };
  return attempt(0);
}

/** Type a built mint envelope for the owner-class escalation (see header): the improvement
 *  operation type plus the global scope that type requires. No scope-compared field changes. */
function typeMintForEscalation(envelope: Obj): void {
  const extensions = isObj(envelope.extensions) ? envelope.extensions : undefined;
  const ext = extensions && isObj(extensions["godspeed.authority_request"]) ? extensions["godspeed.authority_request"] : undefined;
  if (!ext) throw new Error("authority request envelope carries no godspeed.authority_request extension");
  ext.operation_type = CRITERION_ADMISSION_MINT_OPERATION_TYPE;
  ext.scope = "global";
}

/** Capability operations whose settlement carries the criterion chain (mirrors the orchestrator's
 *  consequential set; only these invocations present a per-operation binding). */
export const CRITERION_CONSEQUENTIAL_CAPABILITIES: ReadonlySet<string> = new Set(["tool.edit", "tool.bash", "tool.run_code"]);

export class CriterionAdmissionAuthority extends SeaForgeAuthority {
  readonly #operator: SeaForgeActor;
  readonly #serviceActorId: string;
  readonly #socketPath: string;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  /** Approvals this process minted and has not yet presented on a granting decision (retry reuse). */
  readonly #minted = new Set<string>();
  /** Frozen bindings by governing context, cached when this process presents a bound run.start. */
  readonly #bindingByContext = new Map<string, AdmissionBinding>();

  constructor(options: CriterionAdmissionAuthorityOptions) {
    super(options);
    this.#operator = options.operator;
    this.#serviceActorId = options.serviceActorId;
    this.#socketPath = options.socketPath;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    this.#maxBytes = options.maxResponseBytes ?? 256 * 1024;
  }

  override async decide(
    operation: GovernedOperation,
    worldRef: string,
    approval?: ApprovalReference,
    carry?: CarriedWork,
    delegation?: SeaForgeDelegation,
  ): Promise<GovernanceDecision> {
    // The bridge serves two plain (unpresented, undelegated, uncarried) shapes: a bound
    // run.start, and a consequential capability invocation of a run whose bound start this
    // process presented (per-operation binding, step 4 in the header). Everything else —
    // unbound starts, other invocations, presented approvals — keeps the runtime client's
    // decision path byte-identically.
    if (delegation !== undefined || approval !== undefined || carry !== undefined) {
      return super.decide(operation, worldRef, approval, carry, delegation);
    }
    if (operation.kind === "action" && operation.action === "run.start" && operation.admissionBinding !== undefined) {
      try {
        return await this.#decideBoundStart(operation, worldRef);
      } catch (error) {
        return unknownDecision(`criterion admission approval unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (
      operation.kind === "capability"
      && operation.admissionBinding === undefined
      && CRITERION_CONSEQUENTIAL_CAPABILITIES.has(operation.request.capability.id)
    ) {
      const cached = this.#bindingForCorrelation(operation.request.correlationId);
      if (cached) {
        try {
          return await this.#decideBoundCapability(operation, worldRef, cached);
        } catch (error) {
          return unknownDecision(`criterion admission approval unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return super.decide(operation, worldRef, approval, carry, delegation);
  }

  /** The cached frozen binding for an invocation correlation: exact governing-context match, or
   *  an expert correlation (`expert:<assignment>:<attempt>`) under its governing context. */
  #bindingForCorrelation(correlationId: string): AdmissionBinding | undefined {
    const exact = this.#bindingByContext.get(correlationId);
    if (exact) return exact;
    for (const [context, binding] of this.#bindingByContext) {
      if (correlationId.startsWith(`${context}:`)) return binding;
    }
    return undefined;
  }

  async #decideBoundCapability(
    operation: Extract<GovernedOperation, { kind: "capability" }>,
    worldRef: string,
    cached: AdmissionBinding,
  ): Promise<GovernanceDecision> {
    const subject = `actor:${operation.request.tenant}/${operation.request.actor.id}`;
    const scope = { resourceType: "cognate_capability", operationName: "invoke", resourceId: operation.request.capability.id, subject };
    const approvalId = (await this.#standingApproval(worldRef, scope))
      ?? await this.#mint(worldRef, operation);
    const presented: AdmissionBinding = { ...cached, approval_ref: approvalId, principal: this.#serviceActorId };
    // Attach in place so the governor's echo check compares against what was presented.
    (operation as { admissionBinding?: AdmissionBinding }).admissionBinding = presented;
    const sent = buildAuthorityRequest(operation, worldRef, new Date(), { approvalId });
    let response: unknown;
    try {
      response = await exchange(this.#socketPath, {
        verb: "authority_request",
        envelope: sent.envelope,
        request_id: sent.operationId,
        actor: { actor_id: this.#serviceActorId, role: "service" },
      }, this.#timeoutMs, this.#maxBytes);
    } catch (error) {
      return unknownDecision(`sea-forge unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const decision = interpretDecision(response, sent, worldRef, { approvalId });
    if (decision.disposition === "allow" || decision.disposition === "boundary" || decision.disposition === "constrained_allow" || decision.disposition === "degraded") {
      this.#minted.delete(approvalId);
    }
    return decision.decisionVerified === undefined ? { ...decision, decisionVerified: false } : decision;
  }

  async #decideBoundStart(
    operation: Extract<GovernedOperation, { kind: "action" }>,
    worldRef: string,
  ): Promise<GovernanceDecision> {
    const supplied: AdmissionBinding = operation.admissionBinding!;
    const defect = validateAdmissionBinding(supplied);
    if (defect) return unknownDecision(`admission_binding_invalid: ${defect}`);
    if (supplied.principal !== undefined && supplied.principal !== this.#serviceActorId) {
      return unknownDecision(`admission_binding_principal_mismatch: binding principal ${supplied.principal} is not the authenticated caller ${this.#serviceActorId}`);
    }
    const subject = `actor:${operation.caller.tenant}/${operation.caller.actor.id}`;
    // Cache the frozen binding (pre-substitution form) for per-operation presentation (step 4).
    this.#bindingByContext.set(supplied.governing_context, { ...supplied });
    const approvalId = (await this.#standingApproval(worldRef, { resourceType: "cognate_action", operationName: "run.start", resourceId: operation.resource, subject }))
      ?? await this.#mint(worldRef, operation);
    // Substitute the SEA-backed approval in place: the governor (and the service behind it)
    // compare the echoed criterion binding against this very object, so the presented binding
    // and the recorded binding are one. The Workbench-local ref stays on the approved revision
    // record (its digest-bound identity); the SEA standing is per-start presentation state.
    (supplied as { approval_ref: string }).approval_ref = approvalId;
    const bound: GovernedOperation = {
      ...operation,
      admissionBinding: { ...supplied, principal: this.#serviceActorId },
    };
    const sent = buildAuthorityRequest(bound, worldRef, new Date(), { approvalId });
    let response: unknown;
    try {
      response = await exchange(this.#socketPath, {
        verb: "authority_request",
        envelope: sent.envelope,
        request_id: sent.operationId,
        actor: { actor_id: this.#serviceActorId, role: "service" },
      }, this.#timeoutMs, this.#maxBytes);
    } catch (error) {
      return unknownDecision(`sea-forge unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const decision = interpretDecision(response, sent, worldRef, { approvalId });
    if (decision.disposition === "allow" || decision.disposition === "boundary" || decision.disposition === "constrained_allow" || decision.disposition === "degraded") {
      this.#minted.delete(approvalId);
    }
    return decision.decisionVerified === undefined ? { ...decision, decisionVerified: false } : decision;
  }

  /** A still-approved approval this process minted for exactly this scope, if one stands. */
  async #standingApproval(
    worldRef: string,
    scope: { readonly resourceType: string; readonly operationName: string; readonly resourceId: string; readonly subject: string },
  ): Promise<string | undefined> {
    if (this.#minted.size === 0) return undefined;
    const listed = await this.listApprovals();
    if (!listed.ok) return undefined;
    const hit = listed.approvals.find((a) =>
      this.#minted.has(a.approval_id)
      && a.state === "approved"
      && a.world_ref === worldRef
      && a.operation_kind === scope.resourceType
      && a.operation_name === scope.operationName
      && a.resource_id === scope.resourceId
      && a.subject_actor_ref === scope.subject
      && a.requester === this.#serviceActorId);
    return hit?.approval_id;
  }

  /** Mint (escalate) and resolve (operator, on behalf) one admission approval for this operation. */
  async #mint(worldRef: string, operation: GovernedOperation): Promise<string> {
    const mintOperation: GovernedOperation = operation.kind === "action"
      ? { kind: "action", action: "run.start", caller: operation.caller, resource: operation.resource }
      : { kind: "capability", request: operation.request, ...(operation.claims ? { claims: operation.claims } : {}) };
    const sent = buildAuthorityRequest(mintOperation, worldRef, new Date());
    typeMintForEscalation(sent.envelope);
    let response: unknown;
    try {
      response = await exchange(this.#socketPath, {
        verb: "authority_request",
        envelope: sent.envelope,
        request_id: sent.operationId,
        actor: { actor_id: this.#serviceActorId, role: "service" },
      }, this.#timeoutMs, this.#maxBytes);
    } catch (error) {
      throw new Error(`sea-forge unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const decision = interpretDecision(response, sent, worldRef);
    const approvalId = decision.escalation?.approvalId;
    if (decision.disposition !== "escalate" || !approvalId || approvalId !== `apr-${sent.operationId}`) {
      throw new Error(
        `SEA-Forge answered ${decision.disposition} for the criterion-admission mint instead of escalating`
        + ` (owner-class triage must escalate the mint type; a decision-class policy classifying it automatic refuses bound starts closed): ${decision.reason}`,
      );
    }
    const resolved = await this.resolveApproval({ approvalId, resolution: "approved", onBehalfOf: this.#operator });
    if (!resolved.ok) {
      throw new Error(`SEA-Forge refused the criterion-admission resolution: ${resolved.error}`);
    }
    this.#minted.add(approvalId);
    return approvalId;
  }
}
