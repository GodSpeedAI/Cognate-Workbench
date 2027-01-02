// The organization as it can be looked at, by a person or by an Expert whose Team allows it. Every row says how it is known:
// `declared` stands in an approved model or in approved terms, `observed` in a record of what happened, `inferred` is what an
// Expert thinks, and `hypothetical` is what would be if. The last two are never kept or shown as either of the first.
import { bindingsOf, type Conflict } from "./conflicts.ts";
import type { Mandate, StandingWork } from "./mandates.ts";
import { settledDoubts, settlementShown, type Doubt } from "./authority.ts";
import { worked } from "./service.ts";
import { caseThread, institutionThread } from "./store.ts";
import type { Institution, InstitutionCase } from "./types.ts";

export type Standing = "declared" | "observed" | "inferred" | "hypothetical";

/** Pure deterministic permission rule for agent organization overview reads (TWIN-5). */
export function canAgentReadOrganizationOverview(input: {
  readonly hasInstitution: boolean;
  readonly hasToolGrant: boolean;
  readonly mandateAllowsOverview: boolean;
}): { readonly allowed: boolean; readonly reason?: string } {
  if (!input.hasInstitution || !input.hasToolGrant || !input.mandateAllowsOverview) {
    return { allowed: false, reason: "Your team may not look at the organization. A person has to allow it" };
  }
  return { allowed: true };
}
const PAGE = 50, CASES = 20;
/** What is said in it, without the names of its fields: those are in every team. */
const valuesIn = (x: unknown): string[] => (x === null || x === undefined ? [] : typeof x === "object" ? Object.values(x).flatMap(valuesIn) : [String(x)]);

const AT_WORK = 12, PER_TEAM = 3, SHOWN = 240;
const short = (x: string): string => (x.length > SHOWN ? `${x.slice(0, SHOWN)}…` : x);
/**
 * What a team is on right now: what set it off, and what its own Experts have found so far. Without it a team can only guess from
 * titles that another one is on the same thing. Only work under a standing responsibility is shown: what a person opened stays
 * with them, and so does work for another machine. Only a step with an Assignment was done by this team's own Experts: a role that
 * an Expert holds now may have been answered by a person or by another machine before.
 */
export function atWork(i: Pick<Institution, "institutionId" | "title" | "manifest">, cases: readonly InstitutionCase[]) {
  return cases.filter((c) => c.institutionId === i.institutionId && c.origin?.kind === "mandate" && (c.status === "running" || c.status === "waiting") && !c.closed).slice(-PER_TEAM).map((c) => ({
    case: c.caseId, team: i.institutionId, title: i.title, duty: c.origin!.id, since: c.openedAt, for: short(c.text.split("\n")[0]!), facts: Object.fromEntries(Object.entries(c.facts).slice(0, 8).map(([k, v]) => [k, typeof v === "string" ? short(v) : v])),
    found: i.manifest.interactions.flatMap((x) => { const step = c.steps[x.id]; return step?.assignmentId && step.status === "done" && step.output?.trim() ? [{ step: x.id, says: short(step.output.trim()) }] : []; }),
  }));
}

export async function overview(standing: StandingWork, tenant: string, input: Record<string, unknown>, own?: string) {
  const s = standing.institutions, about = typeof input.about === "string" ? [...new Set(input.about.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [])] : [], after = typeof input.after === "string" ? input.after : "";
  const work = await standing.work(tenant), openEntries = Object.entries(work.open).map(([caseId, o]) => ({ caseId, ...o }));
  const onNow = async (i: Institution) => atWork(i, (await Promise.all(openEntries.filter((o) => o.institutionId === i.institutionId && o.mandateId && o.status !== "stopped").slice(-CASES).map(async (o) => (await s.read<InstitutionCase>(tenant, caseThread(o.caseId))).record))).flatMap((c) => c ?? []));
  const ids = await s.registryIds(tenant), from = after ? ids.indexOf(after) + 1 : 0, teams: Institution[] = [];
  let more: string | null = null;
  const dutiesOf = async (id: string): Promise<Mandate[]> => { const found: Mandate[] = []; for (const m of await standing.listed(tenant, `of\n${id}`)) found.push((await standing.mandate(tenant, m)).record); return found; };
  for (const id of ids.slice(from)) {
    const i = (await s.read<Institution>(tenant, institutionThread(id))).record;
    if (!i || i.status !== "active") continue;
    // Each word, wherever it stands in what the team is, looks after and is on now.
    if (about.length) { const said = valuesIn([i.title, i.manifest.roles, i.manifest.interactions, (await dutiesOf(id)).map((m) => m.terms), await onNow(i)]).join("\n").toLowerCase(); if (!about.every((w) => said.includes(w))) continue; }
    if (teams.length === PAGE) { more = teams.at(-1)!.institutionId; break; }
    teams.push(i);
  }
  const open = Object.values(work.open), capacity = await standing.resources(tenant), duties: Mandate[] = [];
  for (const i of teams) duties.push(...await dutiesOf(i.institutionId));
  // The newest first, whichever team it is of. A team's own cases are in `cases`.
  const now = (await Promise.all(teams.filter((i) => i.institutionId !== own).map(onNow))).flat().sort((a, b) => b.since.localeCompare(a.since));
  const row = <T extends object>(how: Standing, x: T) => ({ ...x, standing: how }), titled = (id: string) => teams.find((i) => i.institutionId === id)?.title ?? "";
  const conflicts = (await Promise.all(Object.entries(work.matters ?? {}).filter(([, k]) => k === "conflict").slice(0, PAGE).map(([id]) => standing.conflicts.read(tenant, id)))).flatMap((c) => (c?.status === "open" ? [c] : []));
  const conflict = (c: Conflict) => ({
    id: c.id, class: c.class, between: c.between, subject: c.subject, because: c.because, evidence: c.evidence,
    ...(c.certainty === undefined ? {} : { certainty: c.certainty }),
    ...(c.talk.length ? { talk: c.talk } : {}),
    ...(c.talkLimit === undefined ? {} : { talkLimit: c.talkLimit }),
    ...(c.negotiation ? { negotiation: c.negotiation } : {}),
    ...(c.escalatedAt ? { escalatedAt: c.escalatedAt } : {}),
    decidedBy: c.decidedBy, standing: c.standing,
  });
  const changes = (await Promise.all(Object.entries(work.matters ?? {}).filter(([, k]) => k === "change").slice(0, PAGE).map(([id]) => standing.changes.read(tenant, id)))).flatMap((c) => (c?.status === "waiting" ? [c] : []));
  const mine = own ? teams.find((i) => i.institutionId === own) ?? (await s.institution(tenant, own)).record : undefined, cases = mine ? (await Promise.all(mine.caseIds.slice(-CASES).map(async (id) => (await s.read<InstitutionCase>(tenant, caseThread(id))).record))).flatMap((c) => c ?? []) : [];
  const allTeamCases = new Map<string, InstitutionCase[]>();
  for (const i of teams) {
    const list = (await Promise.all(i.caseIds.slice(-CASES).map(async (id) => (await s.read<InstitutionCase>(tenant, caseThread(id))).record))).flatMap((c) => c ?? []);
    allTeamCases.set(i.institutionId, list);
  }
  // One look at the ledger for all of them. What is in doubt is counted as settled nowhere.
  const doubts = await settledDoubts([...new Map([...cases, ...[...allTeamCases.values()].flat()].map((c) => [c.caseId, c])).values()], s.cells?.authority);
  const facts = await standing.casesOf(cases, doubts, mine);
  // Only the latest cases are read for each team (`CASES`), so each says how many older ones the counts leave out.
  const teamDerived = teams.map((i) => { const read = allTeamCases.get(i.institutionId) ?? []; return { ...deriveTeamObservedFacts(i, read, openEntries, doubts), notCounted: i.caseIds.length - read.length }; });
  return {
    at: standing.iso(), team: mine?.institutionId ?? null, more,
    teams: teams.map((i) => row("declared", { id: i.institutionId, title: i.title, model: i.worldRef, for_a_while: i.temporary?.until ?? null, roles: i.manifest.roles.map((r) => { const b = bindingsOf(i).find((x) => x.role === r.name); return { role: r.name, held_by: b?.substrate ?? "unassigned", holder: b?.participant ?? "" }; }), can: worked(i).interactions.map((x) => ({ step: x.id, makes: x.resource ?? null, kind: x.kind })), measures: (i.manifest.measures ?? []).map((m) => m.name), policies: i.manifest.policies.map((p) => p.name), relations: i.manifest.relations ?? [] })),
    duties: duties.map((m) => row("declared", { id: m.mandateId, team: m.institutionId, title: m.terms.title, serves: m.terms.serves, owner: m.terms.owner, watches: m.terms.watches, limits: m.terms.limits, claims: m.terms.claims, priority: m.terms.priority, effects: m.terms.effects ?? [], relies: m.terms.relies ?? [], windows: m.terms.windows ?? [], allows: m.terms.allows ?? [], until: m.expiresAt })),
    work: [...teams.map((i) => row("observed", { team: i.institutionId, title: titled(i.institutionId), open: open.filter((c) => c.institutionId === i.institutionId && c.status !== "stopped").length })), ...duties.map((m) => row("observed", { duty: m.mandateId, title: m.terms.title, status: m.status, completed: m.completed ?? 0, settled: m.settled, stopped: m.stopped, used: m.used, waiting: m.pending.length }))],
    at_work: now.slice(0, AT_WORK).map((x) => row("observed", x)), ...(now.length > AT_WORK ? { at_work_not_shown: now.length - AT_WORK } : {}),
    // TWIN-2: execution-derived observed state, commitments, attributable per-team resource use, settlements, and history.
    derived: teamDerived,
    limits: Object.entries(capacity).flatMap(([resource, c]) => [row("declared", { resource, amount: c.amount, why: c.why }), row("observed", { resource, used: open.filter((o) => o.status !== "stopped").flatMap((o) => o.claims ?? []).filter((x) => x.resource === resource).reduce((n, x) => n + x.amount, 0) })]),
    cases: facts.map((c) => row("observed", c)),
    conflicts: conflicts.map(conflict),
    // A proposal is what an Expert thinks should be. Nothing of it is in force.
    proposals: changes.map((c) => row("inferred", { id: c.id, kind: c.kind, target: c.target ?? null, reason: c.reason, by: c.by })),
    // Worked out for the question asked and kept nowhere.
    ...(input.suppose === undefined ? {} : { supposed: await suppose(standing, tenant, input.suppose, conflict, allTeamCases, doubts) }),
  };
}

/**
 * Pure derivation of a team's observed state, execution-derived commitments, attributable resource use,
 * settlements, and history strictly from persisted case and evidence records (TWIN-2).
 */
export function deriveTeamObservedFacts(
  team: Pick<Institution, "institutionId" | "title" | "manifest">,
  cases: readonly InstitutionCase[],
  openIndex: readonly { readonly caseId?: string; readonly institutionId: string; readonly status: string; readonly claims?: readonly { readonly resource: string; readonly amount: number }[] }[] = [],
  /** Cases whose settled record no longer holds, or cannot be checked now. They are not counted as settled. */
  doubted: ReadonlyMap<string, Doubt> = new Map(),
) {
  const isSettled = (c: InstitutionCase) => settlementShown(doubted.get(c.caseId), team.manifest, c) === "settled";
  let openCount = 0, waitingCount = 0, stoppedCount = 0, completedCount = 0, settledCount = 0, totalTokens = 0;
  const resourceTotals = new Map<string, number>();
  const countedCaseIds = new Set<string>();
  const commitments: { readonly caseId: string; readonly target: string; readonly status: "open" | "fulfilled" | "stopped"; readonly standing: "observed" }[] = [];
  const settlements: { readonly caseId: string; readonly interaction: string; readonly status: string; readonly settledAt: string | null; readonly standing: "observed" }[] = [];
  const history: { readonly caseId: string; readonly status: InstitutionCase["status"]; readonly openedAt: string; readonly tokens: number; readonly standing: "observed" }[] = [];

  for (const c of cases) {
    const caseTokens = Object.values(c.steps).reduce((sum, s) => sum + (s.tokens ?? 0), c.earlierTokens ?? 0);
    totalTokens += caseTokens;
    if (c.status === "done") {
      completedCount++;
      if (isSettled(c)) settledCount++;
    } else if (c.status === "stopped" || c.closed) stoppedCount++;
    else if (c.status === "waiting") waitingCount++;
    else openCount++;

    if (c.claims?.length) countedCaseIds.add(c.caseId);
    for (const claim of c.claims ?? []) {
      resourceTotals.set(claim.resource, (resourceTotals.get(claim.resource) ?? 0) + claim.amount);
    }
    for (const run of Object.values(c.runs)) {
      if (run.childId || run.cell || run.to) {
        commitments.push({
          caseId: c.caseId,
          target: run.cell ?? run.to ?? run.childId!,
          status: c.status === "done" ? "fulfilled" : c.status === "stopped" || c.closed ? "stopped" : "open",
          standing: "observed",
        });
      }
    }
    if (c.origin?.kind === "institution" || c.origin?.kind === "cell") {
      commitments.push({
        caseId: c.caseId,
        target: `${c.origin.kind}:${c.origin.id}`,
        status: c.status === "done" ? "fulfilled" : c.status === "stopped" || c.closed ? "stopped" : "open",
        standing: "observed",
      });
    }
    // A settlement step that ran is not a settlement: one that was refused or is still unanswered is not listed.
    for (const i of team.manifest.interactions) {
      if (i.kind !== "settlement" || c.status !== "done" || !isSettled(c)) continue;
      const step = c.steps[i.id];
      if (step && step.status === "done") {
        settlements.push({ caseId: c.caseId, interaction: i.id, status: step.status, settledAt: step.endedAt ?? null, standing: "observed" });
      }
    }
    history.push({ caseId: c.caseId, status: c.status, openedAt: c.openedAt, tokens: caseTokens, standing: "observed" });
  }

  for (const o of openIndex) {
    if (o.institutionId !== team.institutionId || o.status === "stopped") continue;
    if (o.caseId && countedCaseIds.has(o.caseId)) continue;
    for (const claim of o.claims ?? []) {
      resourceTotals.set(claim.resource, (resourceTotals.get(claim.resource) ?? 0) + claim.amount);
    }
  }

  return {
    standing: "observed" as const,
    team: team.institutionId,
    title: team.title,
    observedState: { standing: "observed" as const, open: openCount, waiting: waitingCount, stopped: stoppedCount, completed: completedCount, settled: settledCount, totalCases: cases.length },
    commitments,
    resourceUse: {
      standing: "observed" as const,
      tokens: totalTokens,
      resources: [...resourceTotals.entries()].map(([resource, amount]) => ({ resource, amount, standing: "observed" as const })),
    },
    settlements,
    history,
  };
}

async function suppose(
  standing: StandingWork,
  tenant: string,
  raw: unknown,
  shown: (c: Conflict) => object,
  teamCases?: ReadonlyMap<string, InstitutionCase[]>,
  looked?: ReadonlyMap<string, Doubt>,
) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Say which standing responsibility to suppose: its team and its terms");
  const { institutionId, ...terms } = raw as Record<string, unknown>, { record } = await standing.institutions.institution(tenant, institutionId), m = standing.draft(record.institutionId, standing.terms(terms, record), "nobody", "mandate-supposed");
  const overlaps = await standing.overlaps(tenant, record, m.terms);
  const conflicts = (await standing.wouldMeet(tenant, m, overlaps, "hypothetical")).map(shown);
  // TWIN-4: derive hypothetical consequences from BOTH the current model and observed execution history without mutating live state.
  const cases = teamCases?.get(record.institutionId)
    ?? (await Promise.all(record.caseIds.slice(-CASES).map(async (id) => (await standing.institutions.read<InstitutionCase>(tenant, caseThread(id))).record))).flatMap((c) => c ?? []);
  // A team that was not among those looked at is looked at here.
  const doubted = looked && teamCases?.has(record.institutionId) ? looked : await settledDoubts(cases, standing.institutions.cells?.authority);
  const completedCases = cases.filter((c) => c.status === "done").length;
  const settledCases = cases.filter((c) => c.status === "done" && settlementShown(doubted.get(c.caseId), record.manifest, c) === "settled").length;
  const stoppedCases = cases.filter((c) => c.status === "stopped" || c.closed).length;
  const observedTokens = cases.reduce((sum, c) => sum + Object.values(c.steps).reduce((s, x) => s + (x.tokens ?? 0), c.earlierTokens ?? 0), 0);
  const avgTokensPerCase = cases.length ? Math.round(observedTokens / cases.length) : 0;
  const projectedDailyTokens = avgTokensPerCase * m.terms.limits.perDay;
  const failureRate = cases.length ? Number((stoppedCases / cases.length).toFixed(3)) : 0;
  return {
    standing: "hypothetical" as const,
    conflicts,
    overlaps: overlaps.map((o) => ({ ...o, standing: "hypothetical" as const })),
    observedContext: {
      standing: "observed" as const,
      totalCases: cases.length,
      completedCases,
      settledCases,
      stoppedCases,
      observedTokens,
      avgTokensPerCase,
      failureRate,
    },
    consequences: {
      standing: "hypothetical" as const,
      conflictCount: conflicts.length,
      overlapCount: overlaps.length,
      projectedDailyTokens,
      exceedsTokenBudgetInOneDay: projectedDailyTokens > m.terms.limits.tokens,
      elevatedStopRisk: stoppedCases > 0 && failureRate >= 0.5,
    },
  };
}
