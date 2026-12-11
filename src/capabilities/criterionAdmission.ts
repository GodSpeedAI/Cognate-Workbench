// Criterion-admission approval bridge (#221, Option A): a criterion-bound `run.start` carries
// an admission binding whose `approval_ref` SEA-Forge checks against a real, approved escalation
// for exactly that operation (`bind_criterion`: known approval + scope match, or
// `admission_binding_unapproved` / `admission_binding_scope_mismatch`). The Workbench-local
// approval recorded by `task.criterion.approve` (`approval:<rand8>`) is not a SEA-Forge approval,
// so this authority presents a SEA-backed one instead — minting it only AFTER the operator's
// Workbench approval exists (the binding reaching `decide` was resolved from that approved
// record; no binding, no mint):
//
//   1. Mint: a `run.start`-shaped authority request sent through the SDK client's generic
//      envelope send (`SeaForgeAuthority.requestDecision`, Cognate 0.21.0). SEA-Forge's policy
//      rules cannot tell the mint from the real start (every field they match is a
//      scope-compared field, and the execution-profile boundary is schema-valid only for
//      capabilities), so the mint asks for the owner-class escalation SEA-Forge reserves for
//      improvement operations: it stamps `operation_type: library_activate` with `scope: global`
//      on the typed request extension — neither field is scope-compared by `bind_criterion`,
//      and SEA-Forge's triage escalates owner-class improvement operations (deterministically
//      so where no verified decision-class policy classifies the type automatic). Every
//      scope-compared field on the mint envelope is truthful and identical to the real start's:
//      world, kind, operation name, resource, subject (the starter, read from the live
//      operation at start time because approve time cannot know it), no profile claim,
//      same requester. All transport goes through the SDK client — this file holds no socket
//      code of its own (boundary-sfwp guard).
//   2. Resolve: the escalation is approved `on_behalf_of` the operator actor via the SDK client's
//      `resolveApproval` (requester and approver stay distinct, as in
//      `governance.approval.resolve`). This records, in SEA-Forge, the human approval the
//      operator already gave in Workbench for this criterion revision.
//   3. Present: the bound start is decided through the SDK client's `decide` with the minted
//      approval relied on — the binding's `approval_ref` substituted in place first (so the
//      governor's echo check sees the same binding SEA-Forge records and echoes), the outer
//      approval and the escalated request in its lineage added by the SDK builder — the shape
//      SEA-Forge's own criterion-binding tests admit on. Ordinary starts allow outright exactly
//      as before.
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
//      and settlement refuses the criterion closed, never falsely. Bindings are retained per
//      run; when two bound runs overlap in one session their invocations share the session
//      correlation and the owning run cannot be distinguished from the operation, so
//      presentation fails closed to a plain decide rather than attributing one run's binding
//      to another run's operation. Single-binding sessions present exactly as before, and a
//      cached entry is presented only while the session is still bound to that Task/criterion
//      (binding-source check; detached sessions evict and decide plainly).
//   5. Epoch tagging (#222 R7/R10): cached bindings and minted approvals are tagged with the
//      workspace writer epoch current at presentation (epoch source wired at server
//      composition; absent source = untagged legacy behaviour). A cutover/pause epoch bump
//      makes every prior-epoch entry stale: capability presentation evicts and decides
//      plainly, standing-approval reuse refuses the stale mint (a fresh approval is minted
//      for a genuinely new start), and a paused writer refuses bound starts closed (R2
//      admission pause). SEA-Forge-side standing approvals from a prior epoch remain approved
//      in SEA until consumed/expired — WB eviction stops WB presenting them and SEA's own
//      scope checks still run on anything presented (R10; no SEA change).
//
// No SEA-Forge check is weakened: the approval is a real escalation, resolved by the operator
// actor, scope-matched by SEA-Forge itself. Fake/offline governance never reaches this class
// (it replaces the client only inside `externalAuthorityFromEnv`), and a mint SEA-Forge does not
// escalate (e.g. a deployment whose decision-class policy auto-classifies the mint type) fails
// the start closed as `unknown` naming the answer — never a silent fallback to the local ref.
import {
  buildAuthorityRequest,
  canonicalApprovedBinding,
  canonicalJson,
  SeaForgeAuthority,
  validateAdmissionBinding,
  type AdmissionBinding,
  type ApprovalReference,
  type ApprovedCriterionBinding,
  type AuthorityRequestEnvelope,
  type CarriedWork,
  type GovernanceDecision,
  type GovernedOperation,
  type SeaForgeActor,
  type SeaForgeAuthorityOptions,
  type SeaForgeDelegation,
} from "@godspeedai/cognate-runtime-bun";

/** The improvement operation type whose owner-class triage escalates the mint (see header). */
export const CRITERION_ADMISSION_MINT_OPERATION_TYPE = "library_activate" as const;

/** Capability operations whose settlement carries the criterion chain (mirrors the orchestrator's
 *  consequential set; only these invocations present a per-operation binding). */
export const CRITERION_CONSEQUENTIAL_CAPABILITIES: ReadonlySet<string> = new Set(["tool.edit", "tool.bash", "tool.run_code"]);

export interface CriterionAdmissionAuthorityOptions extends SeaForgeAuthorityOptions {
  /** The human approver, presented `on_behalf_of` when the minted escalation is resolved. */
  readonly operator: SeaForgeActor;
  /** The authenticated service actor id (the socket identity; also the binding principal). */
  readonly serviceActorId: string;
}

const unknownDecision = (reason: string): GovernanceDecision => ({ disposition: "unknown", reason });

const GRANTING = new Set(["allow", "boundary", "constrained_allow", "degraded"]);

export class CriterionAdmissionAuthority extends SeaForgeAuthority {
  readonly #operator: SeaForgeActor;
  readonly #serviceActorId: string;
  /** Approvals this process minted and has not yet presented on a granting decision (retry reuse),
   *  tagged with the workspace epoch + workspace at mint time (#222 step 5 in the header). */
  readonly #minted = new Map<string, { readonly epoch?: number; readonly workspaceId?: string }>();
  /** Frozen bindings by governing context then invocation (run), cached when this process
   *  presents a bound run.start, each tagged with the workspace epoch at presentation. Per-run
   *  retention matters when two bound runs overlap in one session: capability invocations carry
   *  the session correlation, not a run id, so with more than one candidate binding the owning
   *  run cannot be told apart — presentation then fails closed to a plain decide (settlement
   *  later refuses the criterion) instead of presenting the latest start's binding on another
   *  run's operation. Single-binding sessions (the norm) present exactly as before. */
  readonly #bindingByContext = new Map<string, Map<string, { readonly binding: AdmissionBinding; readonly epoch?: number }>>();
  /** Current-binding check for cached entries (set at server composition): resolves the approved
   *  criterion binding parts currently admitted for a correlation, or undefined when the session
   *  is no longer bound to that Task (detached). A cached entry is presented only while this
   *  still agrees with it; otherwise it is evicted and the invocation decides plainly — an
   *  operator-resolved approval is never presented from a stale cache entry. */
  #bindingSource: ((correlationId: string) => Promise<ApprovedCriterionBinding | undefined>) | undefined;
  /** Current workspace writer epoch by workspace id (#222; set at server composition). */
  #epochSource: ((workspaceId: string) => Promise<number> | number) | undefined;
  /** Current workspace settlement-writer mode by workspace id (#222; `paused` refuses bound starts). */
  #writerModeSource: ((workspaceId: string) => Promise<string> | string) | undefined;
  /** Cutover admission fence (#73 T9): while a workspace's drain fence is held (final
   *  inventory → boundary commit), bridge-served starts refuse closed. Called with the
   *  binding's workspace for bound starts, undefined (= any workspace) for plain starts. */
  #fenceSource: ((workspaceId?: string) => boolean) | undefined;

  setBindingSource(source: (correlationId: string) => Promise<ApprovedCriterionBinding | undefined>): void {
    this.#bindingSource = source;
  }

  setEpochSource(source: (workspaceId: string) => Promise<number> | number): void {
    this.#epochSource = source;
  }

  setWriterModeSource(source: (workspaceId: string) => Promise<string> | string): void {
    this.#writerModeSource = source;
  }

  setFenceSource(source: (workspaceId?: string) => boolean): void {
    this.#fenceSource = source;
  }

  /** The workspace id a binding names (`workspace:<id>`), or undefined when it names none. */
  static workspaceIdOf(binding: AdmissionBinding): string | undefined {
    const identity = binding.workspace?.identity;
    return typeof identity === "string" && identity.startsWith("workspace:") ? identity.slice("workspace:".length) || undefined : undefined;
  }

  /** Current epoch for a binding's workspace. When an epoch source is CONFIGURED and cannot
   *  answer, this throws (#73 T3): a lookup failure is never a usable epoch value — bound
   *  starts refuse closed before caching/minting, capability presentation evicts. With no
   *  source configured the legacy untagged behaviour is preserved (undefined). */
  async #epochFor(binding: AdmissionBinding): Promise<number | undefined> {
    if (!this.#epochSource) return undefined;
    const workspaceId = CriterionAdmissionAuthority.workspaceIdOf(binding);
    if (!workspaceId) throw new Error(`epoch source unavailable: binding names no workspace`);
    try {
      return await this.#epochSource(workspaceId);
    } catch (error) {
      throw new Error(`epoch source unavailable for workspace ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Current writer mode for a binding's workspace; a source failure reads as paused (fail closed). */
  async #modeFor(binding: AdmissionBinding): Promise<string | undefined> {
    if (!this.#writerModeSource) return undefined;
    const workspaceId = CriterionAdmissionAuthority.workspaceIdOf(binding);
    if (!workspaceId) return "paused";
    try {
      return await this.#writerModeSource(workspaceId);
    } catch {
      return "paused";
    }
  }

  /** Explicitly evict every cached binding / unpresented minted approval for a workspace at
   *  epochs before `epoch` (the cutover capability calls this synchronously after recording
   *  the boundary; the epoch-tag check at presentation is the backstop). */
  invalidateWorkspace(workspaceId: string, epoch?: number): void {
    const stale = (entryEpoch: number | undefined) => entryEpoch === undefined || epoch === undefined || entryEpoch < epoch;
    for (const [context, runs] of this.#bindingByContext) {
      for (const [invocation, entry] of runs) {
        if (CriterionAdmissionAuthority.workspaceIdOf(entry.binding) === workspaceId && stale(entry.epoch)) runs.delete(invocation);
      }
      if (runs.size === 0) this.#bindingByContext.delete(context);
    }
    for (const [approvalId, entry] of this.#minted) {
      if (entry.workspaceId === workspaceId && stale(entry.epoch)) this.#minted.delete(approvalId);
    }
  }

  /** Preflight snapshot (#222): cached bindings + unpresented minted approvals, epoch-tagged. */
  cutoverSnapshot(): {
    readonly cachedBindings: readonly { readonly workspaceId?: string; readonly governingContext: string; readonly invocationId: string; readonly epoch: number }[];
    readonly minted: readonly { readonly workspaceId?: string; readonly approvalId: string; readonly epoch: number }[];
  } {
    const cachedBindings: { workspaceId?: string; governingContext: string; invocationId: string; epoch: number }[] = [];
    for (const [context, runs] of this.#bindingByContext) {
      for (const [invocation, entry] of runs) {
        cachedBindings.push({ ...(CriterionAdmissionAuthority.workspaceIdOf(entry.binding) ? { workspaceId: CriterionAdmissionAuthority.workspaceIdOf(entry.binding) } : {}), governingContext: context, invocationId: invocation, epoch: entry.epoch ?? 0 });
      }
    }
    const minted = [...this.#minted.entries()].map(([approvalId, entry]) => ({ ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}), approvalId, epoch: entry.epoch ?? 0 }));
    return { cachedBindings, minted };
  }

  constructor(options: CriterionAdmissionAuthorityOptions) {
    super(options);
    this.#operator = options.operator;
    this.#serviceActorId = options.serviceActorId;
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
    // #73 T9 admission fence: while a cutover drain fence is held, bridge-served starts refuse
    // closed — bound starts by their workspace, plain agent.coding starts while any fence is
    // held. The fence lifts when the boundary commits; dispatch retries after it.
    if (this.#fenceSource && operation.kind === "action" && operation.action === "run.start") {
      const boundWorkspace = operation.admissionBinding ? CriterionAdmissionAuthority.workspaceIdOf(operation.admissionBinding) : undefined;
      const fenced = operation.admissionBinding
        ? this.#fenceSource(boundWorkspace)
        : operation.resource === "agent.coding" && this.#fenceSource(undefined);
      if (fenced) {
        return unknownDecision(`criterion admission refused: cutover fence held for workspace ${boundWorkspace ?? "(any)"} — drain in progress, retry after the boundary commits (#73 T9)`);
      }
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
      const hit = this.#bindingForCorrelation(operation.request.correlationId);
      if (hit) {
        // Detached-session guard: a cached binding is presented only while the session is still
        // bound to that Task/criterion. With a binding source wired (production composition),
        // a missing or changed current binding evicts the cache entry and the invocation
        // decides plainly — never an operator-resolved approval from a stale entry.
        let current: ApprovedCriterionBinding | undefined | null = null;
        if (this.#bindingSource) {
          try {
            current = await this.#bindingSource(operation.request.correlationId);
          } catch {
            current = undefined;
          }
        }
        const stillBound = !this.#bindingSource
          || (current !== undefined && current !== null
            && canonicalJson(canonicalApprovedBinding(current)) === canonicalJson(canonicalApprovedBinding(hit.binding)));
        // #222 epoch/pause gate: a cached binding presents only while its presentation epoch
        // is still the workspace's current writer epoch and the writer is not paused. A stale
        // or paused entry evicts and the invocation decides plainly — the pre-cutover apr-
        // approval can neither start nor ride a later operation (AC2).
        let epochCurrent = true;
        let paused = false;
        if (this.#epochSource) {
          try {
            epochCurrent = (await this.#epochFor(hit.binding)) === hit.epoch;
          } catch {
            epochCurrent = false; // #73 T3: failed lookup evicts, never presents
          }
        }
        if (this.#writerModeSource) paused = (await this.#modeFor(hit.binding)) === "paused";
        if (stillBound && epochCurrent && !paused) {
          try {
            return await this.#decideBoundCapability(operation, worldRef, hit.binding, hit.epoch);
          } catch (error) {
            return unknownDecision(`criterion admission approval unavailable: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const runsForContext = this.#bindingByContext.get(hit.key);
        runsForContext?.delete(hit.binding.invocation_id);
        if (runsForContext && runsForContext.size === 0) this.#bindingByContext.delete(hit.key);
      }
    }
    return super.decide(operation, worldRef, approval, carry, delegation);
  }

  /** The cached frozen binding for an invocation correlation: exact governing-context match, or
   *  an expert correlation (`expert:<assignment>:<attempt>`) under its governing context.
   *  Returns undefined when no binding is cached — or when several runs' bindings match the
   *  correlation and the owning run cannot be distinguished from the operation (fail-closed:
   *  the caller decides plainly rather than presenting another run's binding). */
  #bindingForCorrelation(correlationId: string): { readonly key: string; readonly binding: AdmissionBinding; readonly epoch?: number } | undefined {
    const contexts: string[] = [];
    if (this.#bindingByContext.has(correlationId)) contexts.push(correlationId);
    for (const context of this.#bindingByContext.keys()) {
      if (context !== correlationId && correlationId.startsWith(`${context}:`)) contexts.push(context);
    }
    const candidates: { readonly key: string; readonly binding: AdmissionBinding; readonly epoch?: number }[] = [];
    for (const key of contexts) {
      for (const entry of this.#bindingByContext.get(key)!.values()) candidates.push({ key, binding: entry.binding, epoch: entry.epoch });
    }
    const distinct = new Map(candidates.map((c) => [c.binding.invocation_id, c]));
    return distinct.size === 1 ? [...distinct.values()][0] : undefined;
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
    // #222 admission pause (R2): a paused writer refuses a bound start closed — no mint, no
    // cache entry, no presentation. Review dispositions are untouched (they are not admission).
    if (this.#writerModeSource && (await this.#modeFor(supplied)) === "paused") {
      return unknownDecision(`criterion admission refused: settlement writer paused for workspace ${CriterionAdmissionAuthority.workspaceIdOf(supplied) ?? "?"} — bound starts are refused while paused (#222 R2)`);
    }
    // #73 T3: a configured-but-failing epoch source throws here, before any cache/mint —
    // the caller (decide) surfaces it as a closed unknown. Never cached, never minted on.
    const epoch = await this.#epochFor(supplied);
    const subject = `actor:${operation.caller.tenant}/${operation.caller.actor.id}`;
    // Cache the frozen binding (pre-substitution form) for per-operation presentation (step 4),
    // retained per run so overlapping same-session starts never overwrite each other, tagged
    // with the workspace writer epoch at presentation (step 5).
    const runsForContext = this.#bindingByContext.get(supplied.governing_context) ?? new Map<string, { readonly binding: AdmissionBinding; readonly epoch?: number }>();
    runsForContext.set(supplied.invocation_id, { binding: { ...supplied }, epoch });
    this.#bindingByContext.set(supplied.governing_context, runsForContext);
    const approvalId = (await this.#standingApproval(worldRef, { resourceType: "cognate_action", operationName: "run.start", resourceId: operation.resource, subject }, epoch, CriterionAdmissionAuthority.workspaceIdOf(supplied)))
      ?? await this.#mint(worldRef, operation, epoch, CriterionAdmissionAuthority.workspaceIdOf(supplied));
    // #73 T4 recheck after the approval wait: a pause or epoch bump landing while SEA resolved
    // the mint must stop THIS in-flight start — evict the just-cached entry and refuse before
    // mutating approval_ref or presenting anything.
    if (this.#writerModeSource || this.#epochSource) {
      let staleReason: string | undefined;
      if (this.#writerModeSource && (await this.#modeFor(supplied)) === "paused") staleReason = "settlement writer paused during admission";
      if (!staleReason && this.#epochSource) {
        let nowEpoch: number | undefined;
        try {
          nowEpoch = await this.#epochFor(supplied);
        } catch {
          staleReason = "epoch source unavailable during admission recheck";
        }
        if (!staleReason && nowEpoch !== epoch) staleReason = `writer epoch changed during admission (expected ${epoch}, now ${nowEpoch})`;
      }
      if (staleReason) {
        runsForContext.delete(supplied.invocation_id);
        if (runsForContext.size === 0) this.#bindingByContext.delete(supplied.governing_context);
        return unknownDecision(`criterion admission refused: ${staleReason} for workspace ${CriterionAdmissionAuthority.workspaceIdOf(supplied) ?? "?"} — bound start not presented (#73 T4)`);
      }
    }
    // Substitute the SEA-backed approval in place: the governor (and the service behind it)
    // compare the echoed criterion binding against this very object, so the presented binding
    // and the recorded binding are one. The Workbench-local ref stays on the approved revision
    // record (its digest-bound identity); the SEA standing is per-start presentation state.
    (supplied as { approval_ref: string }).approval_ref = approvalId;
    const bound: GovernedOperation = {
      ...operation,
      admissionBinding: { ...supplied, principal: this.#serviceActorId },
    };
    const decision = await super.decide(bound, worldRef, { approvalId });
    if (GRANTING.has(decision.disposition)) this.#minted.delete(approvalId);
    return decision;
  }

  async #decideBoundCapability(
    operation: Extract<GovernedOperation, { kind: "capability" }>,
    worldRef: string,
    cached: AdmissionBinding,
    cachedEpoch?: number,
  ): Promise<GovernanceDecision> {
    const subject = `actor:${operation.request.tenant}/${operation.request.actor.id}`;
    const scope = { resourceType: "cognate_capability", operationName: "invoke", resourceId: operation.request.capability.id, subject };
    // #73 T5: the expected epoch is the CACHED presentation epoch (verified by the caller),
    // never a fresh read that could silently re-tag an old-epoch binding with a new epoch.
    const epoch = cachedEpoch;
    const approvalId = (await this.#standingApproval(worldRef, scope, epoch, CriterionAdmissionAuthority.workspaceIdOf(cached)))
      ?? await this.#mint(worldRef, operation, epoch, CriterionAdmissionAuthority.workspaceIdOf(cached));
    // #73 T5 recheck after the approval wait: pause/epoch movement during standing lookup or
    // mint refuses presentation — fall through to a plain decide with nothing attached.
    if (this.#epochSource || this.#writerModeSource) {
      let current = true;
      if (this.#epochSource) {
        try {
          current = (await this.#epochFor(cached)) === cachedEpoch;
        } catch {
          current = false;
        }
      }
      if (current && this.#writerModeSource) current = (await this.#modeFor(cached)) !== "paused";
      if (!current) return super.decide(operation, worldRef);
    }
    const presented: AdmissionBinding = { ...cached, approval_ref: approvalId, principal: this.#serviceActorId };
    // Attach in place so the governor's echo check compares against what was presented.
    (operation as { admissionBinding?: AdmissionBinding }).admissionBinding = presented;
    const decision = await super.decide(operation, worldRef, { approvalId });
    if (GRANTING.has(decision.disposition)) this.#minted.delete(approvalId);
    return decision;
  }

  /** A still-approved approval this process minted for exactly this scope, if one stands.
   *  With an epoch source wired, only a mint from the CURRENT writer epoch is reusable (#222
   *  R10): a prior-epoch standing approval is never presented again by this bridge. */
  async #standingApproval(
    worldRef: string,
    scope: { readonly resourceType: string; readonly operationName: string; readonly resourceId: string; readonly subject: string },
    epoch?: number,
    workspaceId?: string,
  ): Promise<string | undefined> {
    if (this.#minted.size === 0) return undefined;
    const listed = await this.listApprovals();
    if (!listed.ok) return undefined;
    const hit = listed.approvals.find((a) => {
      const minted = this.#minted.get(a.approval_id);
      if (!minted) return false;
      // #73 T6: epochs are workspace-local — match (workspace, epoch), never epoch alone.
      // A mint with no recorded workspace is reusable only in the untagged legacy posture.
      if (workspaceId !== undefined && minted.workspaceId !== undefined && minted.workspaceId !== workspaceId) return false;
      if (this.#epochSource && (minted.epoch !== epoch || minted.workspaceId !== workspaceId)) return false;
      return a.state === "approved"
        && a.world_ref === worldRef
        && a.operation_kind === scope.resourceType
        && a.operation_name === scope.operationName
        && a.resource_id === scope.resourceId
        && a.subject_actor_ref === scope.subject
        && a.requester === this.#serviceActorId;
    });
    return hit?.approval_id;
  }

  /** Mint (escalate) and resolve (operator, on behalf) one admission approval for this operation. */
  async #mint(worldRef: string, operation: GovernedOperation, epoch?: number, workspaceId?: string): Promise<string> {
    const mintOperation: GovernedOperation = operation.kind === "action"
      ? { kind: "action", action: "run.start", caller: operation.caller, resource: operation.resource }
      : { kind: "capability", request: operation.request, ...(operation.claims ? { claims: operation.claims } : {}) };
    const built = buildAuthorityRequest(mintOperation, worldRef, new Date());
    // Type the mint for the owner-class escalation (see header): the improvement operation type
    // plus the global scope that type requires. No scope-compared field changes. The typed
    // extension fields travel verbatim through the SDK client's generic envelope send.
    const envelope: AuthorityRequestEnvelope = {
      ...built.envelope,
      extensions: {
        ...built.envelope.extensions,
        "godspeed.authority_request": {
          ...built.envelope.extensions["godspeed.authority_request"],
          operation_type: CRITERION_ADMISSION_MINT_OPERATION_TYPE,
          scope: "global",
        },
      },
    };
    const decision = await this.requestDecision(envelope);
    const approvalId = decision.escalation?.approvalId;
    if (decision.disposition !== "escalate" || !approvalId || approvalId !== `apr-${built.operationId}`) {
      throw new Error(
        `SEA-Forge answered ${decision.disposition} for the criterion-admission mint instead of escalating`
        + ` (owner-class triage must escalate the mint type; a decision-class policy classifying it automatic refuses bound starts closed): ${decision.reason}`,
      );
    }
    const resolved = await this.resolveApproval({ approvalId, resolution: "approved", onBehalfOf: this.#operator });
    if (!resolved.ok) {
      throw new Error(`SEA-Forge refused the criterion-admission resolution: ${resolved.error}`);
    }
    const binding = operation.kind === "action" ? operation.admissionBinding : (operation as { admissionBinding?: AdmissionBinding }).admissionBinding;
    const taggedWorkspace = workspaceId ?? (binding ? CriterionAdmissionAuthority.workspaceIdOf(binding) : undefined);
    this.#minted.set(approvalId, { epoch, ...(taggedWorkspace ? { workspaceId: taggedWorkspace } : {}) });
    return approvalId;
  }
}
