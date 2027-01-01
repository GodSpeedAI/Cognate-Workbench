// The five states a piece of work can be in, defined once (EVID-3): proposed, allowed, done,
// settled and accepted. None of them is ever inferred from another. Every view and record that
// says one of them takes it from here.
//   proposed / allowed  permission (`casePermissionState`)
//   done                completion of the work itself (`status === "done"`); says nothing below
//   settled             an outside check found it holds (`caseSettlementState`)
//   accepted            a person or a reviewing step said yes (`caseAcceptanceState`, `HumanDecision`)
import type { Slot } from "../institutions/authority.ts";
import type { Institution, InstitutionCase, Manifest } from "../institutions/types.ts";

/** What a person decided about returned work. It is acceptance, never settlement. */
export interface HumanDecision { readonly decision: "accepted" | "revision"; readonly by: string; readonly rationale: string }

/** Settlement standing of a case, kept strictly apart from work completion (`done`), acceptance, and permission. */
export type CaseSettlementState = "none" | "pending" | "settled" | "rejected";
/** Explicit review/decision acceptance standing of a case, independent of settlement. */
export type CaseAcceptanceState = "none" | "pending" | "accepted" | "rejected";
/** Authority/permission standing of a case, independent of completion, settlement, and acceptance. */
export type CasePermissionState = "proposed" | "allowed" | "held" | "refused";

/** Filter out superseded historical send permits (`send:<stage>:<oldTry>`) while preserving current run permits for status classification. */
export function currentPermitsOf(c: Pick<InstitutionCase, "permits" | "runs">): Slot[] {
  const runs = c.runs ?? {};
  const active: Slot[] = [];
  for (const [key, slot] of Object.entries(c.permits ?? {})) {
    const m = /^send:([^:#]+):(\d+)(?:#.*)?$/.exec(key);
    if (m) {
      const stageRun = runs[m[1]!];
      if (stageRun !== undefined && Number(m[2]) !== stageRun.try) continue;
    }
    active.push(slot);
  }
  return active;
}

/** Whether a case's settlement actually succeeded (never assumed merely from `c.status === "done"`). */
export function caseSettlementState(manifest: Manifest, c: Pick<InstitutionCase, "status" | "steps" | "permits"> & Partial<Pick<InstitutionCase, "runs">>): CaseSettlementState {
  const permits = currentPermitsOf({ permits: c.permits, runs: c.runs ?? {} });
  if (permits.some((slot) => slot.held?.settlement?.status === "rejected")) return "rejected";
  const acceptHeld = c.permits?.accept?.held;
  if (acceptHeld && !acceptHeld.settlement) return "pending";
  if (permits.some((slot) => (slot.held?.found !== undefined || (c.status === "done" && slot.held?.expected !== undefined)) && !slot.held.settlement)) return "pending";
  if (acceptHeld?.settlement?.status === "settled") return "settled";
  const settles = manifest.interactions.filter((i) => i.kind === "settlement");
  if (!settles.length) return "none";
  if (settles.some((i) => c.steps[i.id]?.status === "failed")) return "rejected";
  if (c.status === "done") return settles.some((i) => c.steps[i.id]?.status === "done") ? "settled" : "none";
  return "pending";
}

export const isCaseSettled = (manifest: Manifest, c: Pick<InstitutionCase, "status" | "steps" | "permits"> & Partial<Pick<InstitutionCase, "runs">>): boolean =>
  c.status === "done" && caseSettlementState(manifest, c) === "settled";

export function caseAcceptanceState(manifest: Manifest, c: Pick<InstitutionCase, "steps">): CaseAcceptanceState {
  const checks = manifest.interactions.filter((i) => i.kind === "review" || i.kind === "decision" || i.reviews !== null);
  if (!checks.length) return "none";
  if (checks.some((i) => c.steps[i.id]?.status === "failed" || c.steps[i.id]?.verdict === "fails")) return "rejected";
  if (checks.some((i) => ["pending", "working", "waiting"].includes(c.steps[i.id]?.status ?? "pending"))) return "pending";
  return checks.some((i) => c.steps[i.id]?.status === "done") ? "accepted" : "none";
}

export function casePermissionState(record: Pick<Institution, "status">, c: Pick<InstitutionCase, "held" | "permits"> & Partial<Pick<InstitutionCase, "runs">>): CasePermissionState {
  if (record.status === "proposed") return "proposed";
  const permits = currentPermitsOf({ permits: c.permits, runs: c.runs ?? {} });
  if (permits.some((slot) => Boolean(slot.refused))) return "refused";
  if (c.held) return "held";
  if (permits.some((slot) => slot.held?.ledgerEntry)) return "allowed";
  return record.status === "active" ? "allowed" : "refused";
}

/** What a step says when another team did it. Completion alone never reads as settlement. */
export const returnedNote = (settlement: CaseSettlementState | undefined): string =>
  `Done by the team that holds it${settlement === "settled" ? "; settled" : settlement === "rejected" ? "; settlement was rejected" : settlement === "pending" ? "; not yet settled" : "; not settled"}`;
