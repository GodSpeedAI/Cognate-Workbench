// Shared attention. The human's selection becomes a small, ephemeral FocusContext keyed by stable
// semantic refs (never CSS/DOM paths). `contextOf` derives the focused neighbourhood from
// authoritative events; `envelopeFor` is the one semantic operation behind human click, WebMCP agent
// call and internal action. Nothing here mutates durable state, and `planInvoke` only *describes*
// the Cognate capability a consequential follow-up must travel through (policy -> mediation ->
// continuation); focus never confers authority.
import { diffManifests, foldLineage, type WorldManifest } from "./world.ts";
import { CASE_EVENTS, deriveCase, type CaseContext, type CaseEvent } from "./case.ts";
import { shortHash } from "./canonical.ts";
import type { SurfaceBlock, SurfaceEnvelope } from "@godspeedai/cognate-ui-astryx";

export const REF_KINDS = ["case", "world", "candidate", "evidence", "affordance", "experiment", "tool-call", "surface", "artifact"] as const;
export type RefKind = (typeof REF_KINDS)[number];
export type SemanticRef = `${RefKind}:${string}`;

const REF = new RegExp(`^(${REF_KINDS.join("|")}):([A-Za-z0-9._-]+)$`);
export function parseRef(ref: string): { kind: RefKind; id: string } | undefined {
  const m = REF.exec(ref);
  return m ? { kind: m[1] as RefKind, id: m[2]! } : undefined;
}
export const formatRef = (kind: RefKind, id: string | number): SemanticRef => `${kind}:${id}` as SemanticRef;

export interface FocusContext {
  readonly ref: SemanticRef;
  readonly surfaceId?: string;
  readonly blockId?: string;
  readonly caseId?: string;
  readonly worldHash?: string;
  readonly candidateWorldHash?: string;
  readonly artifactRef?: SemanticRef;
  readonly evidenceRef?: SemanticRef;
  readonly affordanceRef?: SemanticRef;
  readonly selection?: string;
}

/** The origin a proposal is attributed to, derived from the authenticated caller alone (never the input). */
export type FocusActor = "operator" | "agent" | "system";

/** The focus actor the runtime authenticated: a `user` outside any run is the direct operator. */
export function authenticatedFocusActor(auth: { readonly actor: { readonly kind: string }; readonly runId?: string }): FocusActor {
  if (auth.actor.kind === "user" && !auth.runId) return "operator";
  return auth.actor.kind === "agent" ? "agent" : "system";
}

/**
 * A proposed focus from a principal that is not the direct operator. A proposal is recorded and
 * leaves the operator's focus where it was; it never becomes the focus without the operator's own act.
 */
export interface FocusProposal {
  readonly ref: SemanticRef;
  readonly caseId?: string;
  /** The runtime-authenticated origin (see `authenticatedFocusActor`); a caller cannot set this. */
  readonly actor: FocusActor;
  readonly proposedBy: string;
  readonly at: string;
  readonly status: "proposed";
}

/** Ephemeral by construction: the operator's focus is in-memory only, never an event, lost on reload.
 *  A *proposal* is a separate record (recorded by the capability); it never moves `current`. */
export function createFocusStore() {
  let current: FocusContext | undefined;
  let proposals: readonly FocusProposal[] = [];
  const listeners = new Set<(f: FocusContext | undefined) => void>();
  return {
    get: () => current,
    set(next: FocusContext | undefined) {
      if (next && !parseRef(next.ref)) throw new Error(`focus: not a semantic ref: ${next.ref}`);
      current = next;
      for (const l of listeners) l(current);
    },
    /** Record a proposal without moving focus. Every attempt is kept in order, so the record shows
     *  each one; a proposal never becomes the focus without the operator's own act. */
    propose(proposal: FocusProposal): FocusProposal {
      if (!parseRef(proposal.ref)) throw new Error(`focus: not a semantic ref: ${proposal.ref}`);
      proposals = [...proposals, proposal];
      return proposal;
    },
    /** Proposals recorded since boot, oldest first; never the focus. */
    proposals: (): readonly FocusProposal[] => proposals,
    subscribe(fn: (f: FocusContext | undefined) => void) { listeners.add(fn); return () => void listeners.delete(fn); },
  };
}

// -- dynamic tool exposure ----------------------------------------------------------------------
export interface FocusAction { readonly id: string; readonly label: string; readonly mutates: boolean }
const VIEW = (id: string, label: string): FocusAction => ({ id, label, mutates: false });

/** Only the actions meaningful to what is focused — not a permanent catalog. */
export function actionsFor(kind: RefKind, state?: { readonly blocked?: boolean; readonly primary?: boolean }): readonly FocusAction[] {
  switch (kind) {
    case "evidence": return [VIEW("inspect", "Inspect"), VIEW("show_timeline", "Show timeline"), VIEW("compare_to_previous", "Compare to previous"), { id: "retry_verification", label: "Retry verification", mutates: true }];
    case "candidate": return [VIEW("inspect_candidate", "Inspect candidate"), VIEW("compare_to_parent", "Compare to parent"), VIEW("show_lineage", "Show lineage")];
    case "world": return [VIEW("inspect", "Inspect"), VIEW("show_lineage", "Show lineage")];
    case "affordance": return state?.blocked ? [VIEW("explain_block", "Why blocked"), VIEW("show_requirements", "Show requirements")] : [VIEW("inspect", "Inspect"), ...(state?.primary ? [{ id: "invoke_next_affordable_move", label: "Do this", mutates: true } as FocusAction] : [])];
    case "experiment": return [VIEW("inspect", "Inspect"), VIEW("compare_to_best", "Compare to best")];
    case "case": return [VIEW("inspect", "Inspect"), VIEW("show_timeline", "Show timeline")];
    default: return [VIEW("inspect", "Inspect")];
  }
}

// -- neighbourhood ------------------------------------------------------------------------------
export interface Neighborhood {
  readonly focused: SemanticRef;
  readonly case?: SemanticRef;
  readonly meaning: string;
  readonly world?: string;
  readonly related: readonly SemanticRef[];
  readonly actions: readonly FocusAction[];
  /** Recorded detail the agent can quote (never UI text). */
  readonly recorded?: Readonly<Record<string, string | number | boolean>>;
}

export interface FocusEnv { readonly events: readonly CaseEvent[]; readonly caseContext: CaseContext }

export function contextOf(focus: FocusContext | undefined, env: FocusEnv): Neighborhood | undefined {
  if (!focus) return undefined;
  const parsed = parseRef(focus.ref);
  if (!parsed) return undefined;
  const caseId = focus.caseId;
  const projection = caseId ? deriveCase(caseId, env.events, env.caseContext) : undefined;
  const related: SemanticRef[] = [];
  const caseRef = caseId ? formatRef("case", caseId) : undefined;
  let meaning = `${parsed.kind} ${parsed.id}`;
  let recorded: Record<string, string | number | boolean> | undefined;
  let state: { blocked?: boolean; primary?: boolean } | undefined;

  if (parsed.kind === "evidence") {
    const e = env.events.find((x) => String(x.position) === parsed.id && x.eventType === CASE_EVENTS.verification);
    if (!e) meaning = `evidence ${parsed.id}: no such recorded observation`;
    else {
      const p = e.payload as Record<string, any>;
      meaning = `${p.checkId} ${p.passed ? "passed" : "failed"}`;
      recorded = { checkId: String(p.checkId), passed: p.passed === true, exitCode: Number(p.exitCode ?? -1), tail: String(p.tail ?? ""), criterionHash: String(p.criterionHash) };
      if (p.candidateHash) related.push(formatRef("candidate", String(p.candidateHash)));
    }
  } else if (parsed.kind === "candidate" || parsed.kind === "world") {
    const w = foldLineage(env.events).worlds.get(parsed.id);
    meaning = w ? `${w.status} world ${shortHash(w.worldHash)}` : `unknown world ${shortHash(parsed.id)}`;
    if (w?.parentWorldHash) related.push(formatRef("world", w.parentWorldHash));
  } else if (parsed.kind === "affordance" && projection) {
    const b = projection.field.blocked.find((x) => x.id === parsed.id);
    const c = projection.field.current.find((x) => x.id === parsed.id);
    state = { blocked: !!b, primary: projection.field.primary === parsed.id };
    meaning = b ? `${b.label} is blocked: ${b.blockedBy.join(", ")}` : c ? `${c.label}: ${c.whyNow}` : `affordance ${parsed.id}`;
    if (b?.reachableNow) related.push(formatRef("affordance", b.reachableNow));
  } else if (parsed.kind === "case" && projection) {
    meaning = projection.materialDeviation ?? (projection.settlementReachable ? "settlement reachable" : "no material deviation recorded");
  }
  if (projection?.candidateWorldHash && parsed.kind !== "candidate") related.push(formatRef("candidate", projection.candidateWorldHash));
  return {
    focused: focus.ref,
    ...(caseRef ? { case: caseRef } : {}),
    meaning,
    ...(projection?.candidateWorldHash ? { world: `candidate ${shortHash(projection.candidateWorldHash)}` } : projection?.baseWorldHash ? { world: `settled ${shortHash(projection.baseWorldHash)}` } : {}),
    related: [...new Set(related)],
    actions: actionsFor(parsed.kind, state),
    ...(recorded ? { recorded } : {}),
  };
}

// -- one semantic operation for click, WebMCP and internal callers ----------------------------------
export type SemanticOp =
  | { readonly op: "inspect"; readonly ref: SemanticRef }
  | { readonly op: "compare"; readonly left: SemanticRef; readonly right: SemanticRef }
  | { readonly op: "timeline"; readonly ref: SemanticRef };

const manifestOf = (events: readonly CaseEvent[], hash: string): WorldManifest | undefined => foldLineage(events).worlds.get(hash)?.manifest;
const bare = (ref: SemanticRef) => parseRef(ref)?.id ?? "";

/** Read-only: builds a shared-contract envelope from recorded facts. It never writes, so
 *  inspecting changes no truth. (The legacy local grammar was retired in #219; this builder
 *  emits `cognate.surface/2` envelopes directly.) */
export function envelopeFor(op: SemanticOp, env: FocusEnv, caseId?: string): SurfaceEnvelope {
  const events = env.events;
  const surfaceId = `ui:${op.op}:${op.op === "compare" ? `${op.left}|${op.right}` : op.ref}`;
  const base = { schemaVersion: "cognate.surface/2", surfaceId, owner: "workbench", references: [] as const, operations: [] as const };
  if (op.op === "compare") {
    const a = manifestOf(events, bare(op.left));
    const b = manifestOf(events, bare(op.right));
    const diff = a && b ? diffManifests(a, b) : [];
    const entries = [
      { key: "A label", value: `A ${bare(op.left)}` },
      ...diff.map((d) => ({ key: `A ${d.key}`, value: d.before ?? "\u2014" })),
      { key: "B label", value: `B ${bare(op.right)}` },
      ...diff.map((d) => ({ key: `B ${d.key}`, value: d.after ?? "\u2014" })),
    ];
    const blocks: SurfaceBlock[] = [{ kind: "keyValues", entries }];
    return { ...base, blocks };
  }
  if (op.op === "timeline") {
    const consequential = new Set(["case.opened", "world.baseline.frozen", "world.candidate.frozen", "world.candidate.rejected", "world.settled", "tool.approval.requested", "tool.approval.decided", "sentinel.finding", CASE_EVENTS.verification, "criterion.frozen"]);
    const lines = [...events].filter((e) => consequential.has(e.eventType) && (!caseId || (e.payload as any).caseId === undefined || (e.payload as any).caseId === caseId)).sort((x, y) => x.position - y.position).map((e) => {
      const pl = e.payload as Record<string, any>;
      const label = e.eventType === CASE_EVENTS.verification ? `${pl.checkId} ${pl.passed ? "passed" : "FAILED"}` : e.eventType;
      const hash = pl.candidateWorldHash ?? pl.candidateHash ?? pl.worldHash;
      return `#${e.position} ${label}${hash ? ` ${shortHash(String(hash))}` : ""}`;
    });
    const blocks: SurfaceBlock[] = [{ kind: "text", text: lines.join("\n") }];
    return { ...base, blocks };
  }
  const n = contextOf({ ref: op.ref, ...(caseId ? { caseId } : {}) }, env);
  const blocks: SurfaceBlock[] = [
    { kind: "text", text: `Inspect ${op.ref}` },
    { kind: "keyValues", entries: [{ key: "meaning", value: n?.meaning ?? "unknown" }, ...Object.entries(n?.recorded ?? {}).map(([k, v]) => ({ key: k, value: String(v) }))] },
  ];
  return { ...base, blocks };
}

// -- authority boundary ---------------------------------------------------------------------------
export interface CapabilityRequest { readonly capability: string; readonly input: Record<string, unknown>; readonly via: "cognate" }
export type InvokePlan =
  | { readonly kind: "view"; readonly op: SemanticOp }
  | { readonly kind: "capability"; readonly request: CapabilityRequest }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Maps a focused action to what must happen next. A mutating action is never executed here: it is
 * described as a request to a Cognate capability, which applies policy/lease, mediation (Sentinel)
 * and a human continuation where authority is required. Unknown or not-currently-offered actions are refused.
 */
export function planInvoke(focus: FocusContext, actionId: string, env: FocusEnv): InvokePlan {
  const n = contextOf(focus, env);
  const action = n?.actions.find((a) => a.id === actionId);
  if (!n || !action) return { kind: "refused", reason: `action ${actionId} is not offered for ${focus.ref}` };
  const parsed = parseRef(focus.ref)!;
  if (!action.mutates) {
    if (actionId === "show_timeline" || actionId === "show_lineage") return { kind: "view", op: { op: "timeline", ref: focus.ref } };
    if (actionId === "compare_to_parent") {
      const parent = n.related.find((r) => r.startsWith("world:"));
      return parent ? { kind: "view", op: { op: "compare", left: parent, right: focus.ref } } : { kind: "refused", reason: "no parent world recorded" };
    }
    return { kind: "view", op: { op: "inspect", ref: focus.ref } };
  }
  if (actionId === "retry_verification" && parsed.kind === "evidence") {
    return { kind: "capability", request: { via: "cognate", capability: "verification.run", input: { caseId: focus.caseId, candidateHash: focus.candidateWorldHash } } };
  }
  return { kind: "capability", request: { via: "cognate", capability: `affordance.${actionId}`, input: { ref: focus.ref, caseId: focus.caseId } } };
}
