// The organization as it can be looked at, by a person or by an Expert whose Team allows it. Every row says how it is known:
// `declared` stands in an approved model or in approved terms, `observed` in a record of what happened, `inferred` is what an
// Expert thinks, and `hypothetical` is what would be if. The last two are never kept or shown as either of the first.
import { bindingsOf, type Conflict } from "./conflicts.ts";
import type { Mandate, StandingWork } from "./mandates.ts";
import { worked } from "./service.ts";
import { caseThread, institutionThread, registryThread } from "./store.ts";
import type { Institution, InstitutionCase } from "./types.ts";

export type Standing = "declared" | "observed" | "inferred" | "hypothetical";
const PAGE = 50, CASES = 20;

export async function overview(standing: StandingWork, tenant: string, input: Record<string, unknown>, own?: string) {
  const s = standing.institutions, about = typeof input.about === "string" ? input.about.trim().toLowerCase() : "", after = typeof input.after === "string" ? input.after : "";
  const ids = (await s.read<{ ids: string[] }>(tenant, registryThread)).record?.ids ?? [], from = after ? ids.indexOf(after) + 1 : 0, teams: Institution[] = [];
  let more: string | null = null;
  for (const id of ids.slice(from)) {
    const i = (await s.read<Institution>(tenant, institutionThread(id))).record;
    if (!i || i.status !== "active" || (about && !JSON.stringify([i.title, i.manifest.roles, i.manifest.interactions]).toLowerCase().includes(about))) continue;
    if (teams.length === PAGE) { more = teams.at(-1)!.institutionId; break; }
    teams.push(i);
  }
  const work = await standing.work(tenant), open = Object.values(work.open), capacity = await standing.resources(tenant), duties: Mandate[] = [];
  for (const i of teams) for (const id of await standing.listed(tenant, `of\n${i.institutionId}`)) duties.push((await standing.mandate(tenant, id)).record);
  const row = <T extends object>(how: Standing, x: T) => ({ ...x, standing: how }), titled = (id: string) => teams.find((i) => i.institutionId === id)?.title ?? "";
  const conflicts = (await Promise.all(Object.entries(work.matters ?? {}).filter(([, k]) => k === "conflict").slice(0, PAGE).map(([id]) => standing.conflicts.read(tenant, id)))).flatMap((c) => (c?.status === "open" ? [c] : []));
  const conflict = (c: Conflict) => ({ id: c.id, class: c.class, between: c.between, subject: c.subject, because: c.because, evidence: c.evidence, ...(c.certainty === undefined ? {} : { certainty: c.certainty }), decidedBy: c.decidedBy, standing: c.standing });
  const changes = (await Promise.all(Object.entries(work.matters ?? {}).filter(([, k]) => k === "change").slice(0, PAGE).map(([id]) => standing.changes.read(tenant, id)))).flatMap((c) => (c?.status === "waiting" ? [c] : []));
  const mine = own ? teams.find((i) => i.institutionId === own) ?? (await s.institution(tenant, own)).record : undefined, cases = mine ? (await Promise.all(mine.caseIds.slice(-CASES).map(async (id) => (await s.read<InstitutionCase>(tenant, caseThread(id))).record))).flatMap((c) => c ?? []) : [];
  const facts = await standing.casesOf(cases);
  return {
    at: standing.iso(), team: mine?.institutionId ?? null, more,
    teams: teams.map((i) => row("declared", { id: i.institutionId, title: i.title, model: i.worldRef, for_a_while: i.temporary?.until ?? null, roles: i.manifest.roles.map((r) => { const b = bindingsOf(i).find((x) => x.role === r.name); return { role: r.name, held_by: b?.substrate ?? "unassigned", holder: b?.participant ?? "" }; }), can: worked(i).interactions.map((x) => ({ step: x.id, makes: x.resource ?? null, kind: x.kind })), measures: (i.manifest.measures ?? []).map((m) => m.name), policies: i.manifest.policies.map((p) => p.name) })),
    duties: duties.map((m) => row("declared", { id: m.mandateId, team: m.institutionId, title: m.terms.title, serves: m.terms.serves, owner: m.terms.owner, watches: m.terms.watches, limits: m.terms.limits, claims: m.terms.claims, priority: m.terms.priority, effects: m.terms.effects ?? [], relies: m.terms.relies ?? [], windows: m.terms.windows ?? [], allows: m.terms.allows ?? [], until: m.expiresAt })),
    work: [...teams.map((i) => row("observed", { team: i.institutionId, title: titled(i.institutionId), open: open.filter((c) => c.institutionId === i.institutionId && c.status !== "stopped").length })), ...duties.map((m) => row("observed", { duty: m.mandateId, title: m.terms.title, status: m.status, settled: m.settled, stopped: m.stopped, used: m.used, waiting: m.pending.length }))],
    limits: Object.entries(capacity).flatMap(([resource, c]) => [row("declared", { resource, amount: c.amount, why: c.why }), row("observed", { resource, used: open.filter((o) => o.status !== "stopped").flatMap((o) => o.claims ?? []).filter((x) => x.resource === resource).reduce((n, x) => n + x.amount, 0) })]),
    cases: facts.map((c) => row("observed", c)),
    conflicts: conflicts.map(conflict),
    // A proposal is what an Expert thinks should be. Nothing of it is in force.
    proposals: changes.map((c) => row("inferred", { id: c.id, kind: c.kind, target: c.target ?? null, reason: c.reason, by: c.by })),
    // Worked out for the question asked and kept nowhere.
    ...(input.suppose === undefined ? {} : { supposed: await suppose(standing, tenant, input.suppose, conflict) }),
  };
}
async function suppose(standing: StandingWork, tenant: string, raw: unknown, shown: (c: Conflict) => object) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Say which standing responsibility to suppose: its team and its terms");
  const { institutionId, ...terms } = raw as Record<string, unknown>, { record } = await standing.institutions.institution(tenant, institutionId), m = standing.draft(record.institutionId, standing.terms(terms, record), "nobody", "mandate-supposed");
  return { standing: "hypothetical" as const, conflicts: (await standing.wouldMeet(tenant, m, await standing.overlaps(tenant, record, m.terms), "hypothetical")).map(shown) };
}
