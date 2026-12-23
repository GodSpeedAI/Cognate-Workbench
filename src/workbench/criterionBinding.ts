// #214: the Workbench host `CriterionBindingResolver` — binds the approved criterion into the
// governed run from admitted state, never from the request.
//
// The runtime asks this resolver at `service.startRun` with runtime facts only (the authenticated
// caller, the validated case context, this start's ids). It answers from established projection
// rows alone:
//   - the `session-task-bindings` row for the session named by the correlation id (`session:<id>`),
//     established under the strict both-checks rule — a claim establishes nothing there, so nothing
//     here can be claimed into existence either; and
//   - the `workbench` task row's approved-criterion view (#211), recorded by the operator-only
//     `task.criterion.approve` capability.
// No session binding, a detached binding, or a task with no approved criterion resolves to
// `undefined`: a standalone start then proceeds unbound exactly as before, and a managed start
// (one carrying a case context) is refused by the runtime as `admission_binding_missing`.
// Expert runs (`expert:<assignmentId>:<attempt>`) resolve the same way from the admitted expert
// assignment's named Task instead of a session binding.
//
// Assigned starts (WP-23, #120) carry no session/expert correlation: the runtime generates one,
// so correlation-keyed resolution cannot answer them and every assigned managed start would be
// refused. When the request carries an `assignmentId`, the resolver keys on that instead — the
// `session-assignment-bindings` row naming the assignment (hence its session and that session's
// bound Task), or an `experts` row for that assignment (by its own id, or by the frozen case
// context it carries). It still returns the approved parts only, WITHOUT `verified_assignment`:
// the Cognate runtime synthesizes that ref from its own SEA `assignment_binding_get` verification
// at start and merges it in, refusing admission when a host-supplied ref disagrees — so this
// resolver must never claim one from admitted state or payload (R1/R2).
//
// The resolver has no side effects — it reads projections and starts nothing (starting a run from
// inside a start would deadlock the admission slot on itself). It never sets `principal` (the
// authority stamps it from its authenticated identity) or the invocation/attempt ids (the runtime
// stamps them at start); it returns the approved parts only.
//
// Deferred behind this seam, deliberately not implemented here:
//   - per-capability-operation bindings inside a run: settlement's lane, not run-start's.
import {
  validateAdmissionBinding,
  type ApprovedCriterionBinding,
  type CriterionBindingRequest,
  type CriterionBindingResolver,
} from "@godspeedai/cognate-runtime-bun";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import { CGE_DIGEST_ALGORITHM, JCS_NFC_ENCODING, jcsNfcSha256 } from "../cognitive/canonical.ts";
import {
  CRITERION_OWNER,
  INSTRUMENT_SOURCE_KIND,
  SNAPSHOT_SOURCE_KIND,
  readApprovedCriterionView,
} from "./criterion.ts";
import type { SessionTaskBindingRow } from "../projections/sessionTaskBindings.ts";
import type { SessionAssignmentBindingRow } from "../projections/sessionAssignmentBindings.ts";

export interface CriterionBindingReaders {
  readonly readProjection: (caller: Caller, name: string) => Promise<readonly { readonly key: string; readonly value: unknown }[]>;
}

/** The session a correlation id names (`session:<id>`), or undefined for every other correlation. */
export function sessionIdFromCorrelation(correlationId: string): string | undefined {
  return correlationId.startsWith("session:") ? correlationId.slice("session:".length) || undefined : undefined;
}

interface EstablishedState {
  readonly workspaceId: string;
  readonly taskId: string;
  /** The governing context identity: the session, or the expert assignment, the run answers to. */
  readonly governingContext: string;
  readonly taskRow: { readonly workspaceId?: unknown; readonly approvedCriterion?: unknown };
}

/**
 * The approved parts of the admission binding for one established session/task state, or undefined
 * when the state carries no usable approval. Digest inputs:
 *   - `criterion_digest` is the digest recorded at approval time (#211: sha256 over the full
 *     approved snapshot under `jcs-nfc-v1`, computed from the authenticated record source). The
 *     resolver carries it; it cannot recompute it, because the row holds the view, not the snapshot.
 *     Its source is the criterion ref below, matching owner/identity/revision exactly.
 *   - `instrument_digest` is sha256 over the canonical instrument record the approval pinned in
 *     admitted state (`{identity, revision}` — the row's instrument identity/revision) under the
 *     same `jcs-nfc-v1` encoding. The full instrument (executable, controlled inputs, material) is
 *     already pinned inside the criterion snapshot digest above, so an executable change arrives
 *     only with a new approval and a new criterion digest.
 * Refs follow the #211 snapshot convention: owner `cognate-workbench`, identities `task:<id>` /
 * `workspace:<id>` / the view's criterion identity (already `crit:<id>`), and the approval's
 * criterion revision as the task/workspace revision recorded for that approval.
 * `governing_context` is the identity the run answers to — the session (the established
 * session-task binding is how this Workbench chooses it) or the expert assignment — and no
 * separate governing-context digest exists in admitted state.
 */
export function bindingFromEstablishedState(
  state: EstablishedState,
  caseContext: CriterionBindingRequest["caseContext"],
): ApprovedCriterionBinding | undefined {
  const view = readApprovedCriterionView(state.taskRow.approvedCriterion);
  if (!view) return undefined;
  if (view.algorithm !== CGE_DIGEST_ALGORITHM || view.encoding !== JCS_NFC_ENCODING) return undefined;
  if (!view.criterionRevision || !view.instrumentId || !view.instrumentRevision || !view.approvalRef) return undefined;
  const workspaceId = state.workspaceId || (typeof state.taskRow.workspaceId === "string" ? state.taskRow.workspaceId : "");
  if (!workspaceId || !state.taskId) return undefined;

  const criterion = { owner: CRITERION_OWNER, kind: "criterion", identity: view.criterionId, revision: view.criterionRevision };
  const binding: ApprovedCriterionBinding = {
    version: "cge.admission-binding.v1",
    workspace: { owner: CRITERION_OWNER, kind: "workspace", identity: `workspace:${workspaceId}`, revision: view.criterionRevision },
    task: { owner: CRITERION_OWNER, kind: "task", identity: `task:${state.taskId}`, revision: view.criterionRevision },
    criterion,
    approval_ref: view.approvalRef,
    criterion_digest: {
      algorithm: view.algorithm,
      encoding: view.encoding,
      sha256: view.digest,
      source: { owner: criterion.owner, kind: SNAPSHOT_SOURCE_KIND, identity: criterion.identity, revision: criterion.revision },
    },
    instrument_digest: {
      algorithm: CGE_DIGEST_ALGORITHM,
      encoding: JCS_NFC_ENCODING,
      sha256: jcsNfcSha256({ identity: view.instrumentId, revision: view.instrumentRevision }),
      source: { owner: CRITERION_OWNER, kind: INSTRUMENT_SOURCE_KIND, identity: view.instrumentId, revision: view.instrumentRevision },
    },
    governing_context: state.governingContext,
    ...(caseContext?.caseId && caseContext?.planItemId ? { case_or_plan_item: `${caseContext.caseId}/${caseContext.planItemId}` } : {}),
    // No `verified_assignment` here, by design (#120 R1/R2): the runtime synthesizes it from its
    // own SEA verification of an assigned start and merges it into these parts; a host claim
    // would only risk the runtime's disagreement refusal.
  };
  // Fail closed on our own construction: never hand the runtime a binding it would refuse as
  // invalid — an unusable approval reads as "no approved binding", not as a malformed one.
  const defect = validateAdmissionBinding({ ...binding, invocation_id: "probe", attempt_id: "attempt-probe" });
  return defect ? undefined : binding;
}

/** The expert assignment a correlation id names (`expert:<assignmentId>:<attempt>`), if any. */
export function expertAssignmentIdFromCorrelation(correlationId: string): string | undefined {
  if (!correlationId.startsWith("expert:")) return undefined;
  const rest = correlationId.slice("expert:".length);
  const assignmentId = rest.replace(/:\d+$/, "");
  return assignmentId && assignmentId !== rest ? assignmentId : undefined;
}

export function createCriterionBindingResolver(readers: CriterionBindingReaders): CriterionBindingResolver {
  const taskBindingFor = async (request: CriterionBindingRequest, state: Omit<EstablishedState, "taskRow">): Promise<ApprovedCriterionBinding | undefined> => {
    const taskRows = await readers.readProjection(request.caller, "workbench");
    const taskRow = taskRows.find((r) => r.key === `task/${state.taskId}`)?.value as EstablishedState["taskRow"] | undefined;
    return taskRow ? bindingFromEstablishedState({ ...state, taskRow }, request.caseContext) : undefined;
  };
  const sessionStateFor = async (request: CriterionBindingRequest, sessionId: string): Promise<Omit<EstablishedState, "taskRow"> | undefined> => {
    const bindingRows = await readers.readProjection(request.caller, "session-task-bindings");
    const bindingRow = bindingRows
      .map((r) => r.value as SessionTaskBindingRow)
      .find((r) => r?.sessionId === sessionId);
    if (!bindingRow?.taskId) return undefined;
    return {
      workspaceId: bindingRow.workspaceId,
      taskId: bindingRow.taskId,
      governingContext: `session:${sessionId}`,
    };
  };
  interface ExpertAssignmentRow {
    readonly id?: string;
    readonly taskId?: string | null;
    readonly workspaceId?: string;
    readonly execution?: {
      readonly taskId?: string;
      readonly caseContext?: { readonly assignmentId?: string };
    };
  }
  const expertAssignmentFor = async (request: CriterionBindingRequest, assignmentId: string): Promise<{ readonly assignment: ExpertAssignmentRow; readonly governingId: string } | undefined> => {
    let rows: readonly { readonly key: string; readonly value: unknown }[];
    try {
      rows = await readers.readProjection(request.caller, "experts");
    } catch {
      return undefined; // no experts projection in this host: no expert admission to bind from
    }
    const assignmentsOf = (value: unknown): Record<string, ExpertAssignmentRow> | undefined =>
      (value as { assignments?: Record<string, ExpertAssignmentRow> } | null | undefined)?.assignments;
    // By its own id first (the expert-correlation path's key).
    for (const row of rows) {
      const direct = assignmentsOf(row.value)?.[assignmentId];
      if (direct) return { assignment: direct, governingId: assignmentId };
    }
    // Then by the Case Assignment its frozen case context names (the assignmentId the runtime
    // passes for a managed assigned start). Several rows naming one assignment must agree on
    // the Task, or the binding is ambiguous and resolves to nothing.
    const matches: ExpertAssignmentRow[] = [];
    for (const row of rows) {
      for (const candidate of Object.values(assignmentsOf(row.value) ?? {})) {
        if (candidate?.execution?.caseContext?.assignmentId === assignmentId) matches.push(candidate);
      }
    }
    if (matches.length === 0) return undefined;
    const taskIds = new Set(matches.map((m) => m.taskId ?? m.execution?.taskId));
    if (taskIds.size !== 1) return undefined;
    const [assignment] = matches;
    return { assignment: assignment!, governingId: assignment!.id ?? assignmentId };
  };
  const expertBindingFor = async (request: CriterionBindingRequest, assignmentId: string): Promise<ApprovedCriterionBinding | undefined> => {
    const found = await expertAssignmentFor(request, assignmentId);
    const taskId = found?.assignment.taskId ?? found?.assignment.execution?.taskId;
    if (!found || !taskId) return undefined;
    return taskBindingFor(request, {
      workspaceId: found.assignment.workspaceId ?? "",
      taskId,
      governingContext: `expert:${found.governingId}`,
    });
  };
  const attempt = async (request: CriterionBindingRequest): Promise<ApprovedCriterionBinding | undefined> => {
    const sessionId = sessionIdFromCorrelation(request.correlationId);
    if (sessionId) {
      const state = await sessionStateFor(request, sessionId);
      return state ? taskBindingFor(request, state) : undefined;
    }
    // Expert runs (`expert:<assignmentId>:<attempt>`) are managed starts under an admitted expert
    // assignment, not a session: the assignment's named Task is the admitted state to resolve
    // from. Without this path the supplied resolver would refuse every Horizon case delegation
    // (managed start, no binding) even when its Task's criterion is approved. Still admitted
    // state only — the assignment row the experts projection folded, never the request payload.
    const expertAssignmentId = expertAssignmentIdFromCorrelation(request.correlationId);
    if (expertAssignmentId) return expertBindingFor(request, expertAssignmentId);
    // Assigned starts (#120): no session/expert correlation to key on, but the runtime passes the
    // validated assignment id. Resolve from the session-assignment-bindings row naming it (its
    // session's bound Task), falling back to the experts rows for that assignment. Approved
    // parts only — never `verified_assignment` (see the header: the runtime synthesizes it).
    if (!request.assignmentId) return undefined;
    try {
      const assignmentRows = await readers.readProjection(request.caller, "session-assignment-bindings");
      const assignmentRow = assignmentRows
        .map((r) => r.value as SessionAssignmentBindingRow)
        .find((r) => r?.assignmentId === request.assignmentId);
      if (assignmentRow?.sessionId) {
        const now = await sessionStateFor(request, assignmentRow.sessionId);
        // The run works on the task frozen at admission, so that task's approval governs it, whatever the session holds now.
        const state = now && assignmentRow.taskId ? { ...now, taskId: assignmentRow.taskId } : now;
        const bound = state ? await taskBindingFor(request, state) : undefined;
        if (bound) return bound;
      }
    } catch {
      // No session-assignment-bindings projection in this host: fall through to experts rows.
    }
    return expertBindingFor(request, request.assignmentId);
  };
  return async (request) => {
    const resolved = await attempt(request);
    if (resolved || !request.caseContext) return resolved;
    // Only correlations/assignments this resolver can ever bind poll; anything else is a plain undefined.
    if (!sessionIdFromCorrelation(request.correlationId) && !expertAssignmentIdFromCorrelation(request.correlationId) && !request.assignmentId) return undefined;
    // Managed start: the runtime will refuse this start outright if we return undefined, but the
    // rows we read are projection folds — a bind/approve/assignment committed moments ago (the
    // operator's capability call, the experts bridge's assignment write) may not have folded yet
    // (observed on the Postgres-backed CI shard: the fold lagged the expert bridge's start).
    // Poll briefly for the fold to land before answering "no approved binding"; a genuinely
    // unapproved managed start pays this one bounded wait and then refuses as designed.
    // Standalone starts never poll: their answer is one read, so interactive turns stay fast.
    const deadline = Date.now() + 3_000;
    for (;;) {
      const again = await attempt(request);
      if (again) return again;
      if (Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
}
