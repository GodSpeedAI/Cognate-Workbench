// Producers for the two facts the affordance resolver could not ground: the read-only SEA-Forge
// authority preview (#111) and the assignment budget. Both are ADVISORY. A preview is never an
// authorization: invoking a move still goes through the governed `decide` path. Every failure,
// timeout or unrecognised answer is `indeterminate`, which blocks the move (fail closed).
import { buildAuthorityRequest, type AuthorityRequestEnvelope, type GovernedOperation } from "@godspeedai/cognate-runtime-bun";
import type { Principal } from "@godspeedai/cognate-kernel-api";
import { deriveCase, type CaseContext, type CaseEvent, type CaseProjection } from "./case.ts";
import type { AuthorityPreviewFact, PossibleOperation } from "./affordance.ts";

/** Structural port: `SeaForgeAuthority.previewAuthority` (Cognate 0.25.0) satisfies it. No `decide` here by design. */
export interface AuthorityPreviewPort {
  previewAuthority(envelope: AuthorityRequestEnvelope): Promise<{ readonly outcome: string; readonly reasons?: readonly string[] }>;
}
export interface BudgetRemaining { readonly unit: string; readonly amount: number }

export const DEFAULT_PREVIEW_TIMEOUT_MS = 3000;
/** Upper bound on preview calls for one field evaluation (the catalogue is itself bounded). */
export const MAX_PREVIEWS_PER_EVALUATION = 8;

const OUTCOMES = new Set(["would_allow", "would_deny", "requires_approval", "indeterminate"]);
const indeterminate = (reason: string): AuthorityPreviewFact => ({ outcome: "indeterminate", reasons: [reason] });

export interface PreviewOptions {
  readonly port: AuthorityPreviewPort;
  readonly worldRef: string;
  readonly actor: Principal;
  readonly tenant: string;
  readonly timeoutMs?: number;
  readonly maxCalls?: number;
  readonly now?: () => Date;
}

/** The governed operation the invocation path would send for this move (same builder as `decide`). */
function operationFor(op: PossibleOperation, caseId: string, o: PreviewOptions): GovernedOperation {
  return {
    kind: "capability",
    request: {
      operation: "invoke", actor: o.actor, tenant: o.tenant, scopeId: caseId,
      capability: { id: op.capability ?? `workbench.case.${op.id}`, version: "1.0.0" },
      providerId: "workbench-cognitive", correlationId: `preview:${caseId}:${op.id}`,
    },
  } as GovernedOperation;
}

async function previewOne(op: PossibleOperation, caseId: string, o: PreviewOptions): Promise<AuthorityPreviewFact> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { envelope } = buildAuthorityRequest(operationFor(op, caseId, o), o.worldRef, (o.now ?? (() => new Date()))());
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("preview_timeout")), o.timeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS); });
    const r = await Promise.race([o.port.previewAuthority(envelope), timeout]);
    if (!r || typeof r.outcome !== "string" || !OUTCOMES.has(r.outcome)) return indeterminate("malformed_preview");
    const reasons = Array.isArray(r.reasons) ? r.reasons.filter((x): x is string => typeof x === "string") : [];
    return { outcome: r.outcome as AuthorityPreviewFact["outcome"], reasons };
  } catch (error) {
    return indeterminate(error instanceof Error && error.message === "preview_timeout" ? "preview_timeout" : "preview_error");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Preview each governed move at most once; moves past the cap are left out (the resolver fails them closed). */
export async function previewMoves(ops: readonly PossibleOperation[], caseId: string, o: PreviewOptions): Promise<Map<string, AuthorityPreviewFact>> {
  const seen = new Set<string>();
  const batch = ops.filter((op) => op.governed && !seen.has(op.id) && seen.add(op.id)).slice(0, o.maxCalls ?? MAX_PREVIEWS_PER_EVALUATION);
  const results = await Promise.all(batch.map(async (op) => [op.id, await previewOne(op, caseId, o)] as const));
  return new Map(results);
}

/** Budget fact from an injected reader (e.g. `assignmentBudgetRemaining(view, currency)`); a failure is unknown, never zero. */
export async function budgetFact(read: (() => BudgetRemaining | null | Promise<BudgetRemaining | null>) | undefined): Promise<BudgetRemaining | undefined> {
  if (!read) return undefined;
  try { return (await read()) ?? undefined; } catch { return undefined; }
}

export interface GroundedOptions {
  readonly preview?: PreviewOptions;
  readonly budget?: () => BudgetRemaining | null | Promise<BudgetRemaining | null>;
}

/**
 * Combined candidate projection. Pass 1 resolves the field without authority facts, so only moves
 * otherwise reachable become preview candidates; pass 2 re-resolves with the preview and budget facts.
 */
export async function deriveGroundedCase(caseId: string, events: readonly CaseEvent[], ctx: CaseContext, grounding: GroundedOptions): Promise<CaseProjection> {
  const budgetRemaining = ctx.operations.some((op) => op.payment) ? await budgetFact(grounding.budget) : undefined;
  const facts = { ...ctx.facts, ...(budgetRemaining ? { budgetRemaining } : {}) };
  if (!grounding.preview) return deriveCase(caseId, events, { ...ctx, facts });
  const first = deriveCase(caseId, events, { ...ctx, facts });
  const candidates = new Set(first.field.current.map((a) => a.id));
  const authorityPreview = await previewMoves(ctx.operations.filter((op) => candidates.has(op.id)), caseId, grounding.preview);
  return deriveCase(caseId, events, { ...ctx, facts: { ...facts, authorityPreview } });
}
