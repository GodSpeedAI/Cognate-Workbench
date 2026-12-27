// What working this way costs, and what of it the records show to be for nothing. Every finding is a comparison of what is on
// record, never an opinion, and each becomes one ordinary proposal (`changes.ts`) that a person decides. A check, a settlement
// or anything the model keeps for a person's judgement about risk is never proposed for removal here.
import { canonicalJson } from "../canonicalJson.ts";
import type { ChangeKind } from "./changes.ts";
import type { Mandate, Watch } from "./mandates.ts";
import type { InstitutionsService } from "./service.ts";
import { caseThread, institutionThread, mandateThread } from "./store.ts";
import type { Institution, InstitutionCase } from "./types.ts";

/** Per case, over the latest ones: how often a person was asked, how many steps were done, and what it used. */
export interface Burden { readonly cases: number; readonly asks: number; readonly steps: number; readonly tokens: number; readonly duties: number }
export const FINDINGS = ["contradictory-instructions", "redundant-policies", "excessive-approvals", "needless-steps", "duplicated-responsibilities", "low-value-routine", "wasteful-messages", "unproductive-orchestration", "repeated-escalation", "not-worth-its-cost"] as const;
export interface Finding { readonly finding: (typeof FINDINGS)[number]; readonly kind: ChangeKind; readonly target: string; readonly terms?: Record<string, unknown>; readonly reason: string; readonly evidence: readonly string[] }

const LATEST = 60, OFTEN = 10, SAME_ANSWER = 5, SAME_WORK = 3;
const holders = (i: Institution, revision = i.revision) => i.revisions.find((r) => r.revision === revision)!.bindings;
const latest = async (s: InstitutionsService, tenant: string, ids: readonly string[]): Promise<InstitutionCase[]> => (await Promise.all(ids.slice(-LATEST).map(async (id) => (await s.read<InstitutionCase>(tenant, caseThread(id))).record))).flatMap((c) => c ?? []);
const tokens = (c: InstitutionCase): number => Object.values(c.steps).reduce((n, s) => n + (s.tokens ?? 0), c.earlierTokens ?? 0);

export async function burden(s: InstitutionsService, tenant: string, i: Institution, since = ""): Promise<Burden> {
  const cases = (await latest(s, tenant, i.caseIds)).filter((c) => c.openedAt >= since && (c.status === "done" || c.status === "stopped")), per = (n: number) => (cases.length ? Math.round((n / cases.length) * 100) / 100 : 0);
  const person = (c: InstitutionCase, step: string) => holders(i, c.revision).find((b) => b.role === i.manifest.interactions.find((x) => x.id === step)?.performed_by)?.substrate === "person";
  const asked = cases.flatMap((c) => Object.entries(c.steps).filter(([id, x]) => x.forced || (x.by !== undefined && (x.status === "skipped" || person(c, id))))), done = cases.flatMap((c) => Object.values(c.steps).filter((x) => x.status === "done" || x.status === "failed"));
  return { cases: cases.length, asks: per(asked.length), steps: per(done.length), tokens: per(cases.reduce((n, c) => n + tokens(c), 0)), duties: (await s.standing.listed(tenant, `of\n${i.institutionId}`)).length };
}

export async function review(s: InstitutionsService, tenant: string, i: Institution): Promise<Finding[]> {
  const out: Finding[] = [], over = (await latest(s, tenant, i.caseIds)).filter((c) => c.status === "done"), steps = i.manifest.interactions, now = i.revisions.find((r) => r.revision === i.revision)!, gone = new Set(now.without ?? []);
  const mandate = async (id: string) => (await s.read<Mandate>(tenant, mandateThread(id))).record;
  const mine = (await Promise.all((await s.standing.listed(tenant, `of\n${i.institutionId}`)).map(mandate))).flatMap((m) => (m && m.status !== "ended" ? [m] : []));
  const cited = (...all: Mandate[]) => all.flatMap((m) => m.episodes.slice(-20).map((e) => e.caseId)), less = (a: Mandate, b: Mandate) => (a.settled < b.settled || (a.settled === b.settled && a.at > b.at) ? a : b), retire = (finding: Finding["finding"], m: Mandate, reason: string, evidence: readonly string[]) => out.push({ finding, kind: "duty.retire", target: m.mandateId, reason, evidence });

  for (const [n, a] of mine.entries()) for (const b of mine.slice(n + 1)) {
    const drop = less(a, b), keep = drop === a ? b : a;
    const against = (a.terms.effects ?? []).flatMap((x) => (b.terms.effects ?? []).flatMap((y) => (x.subject.toLowerCase() === y.subject.toLowerCase() && ((x.change === "raise" && y.change === "lower") || (x.change === "lower" && y.change === "raise") || (x.change === "keep") !== (y.change === "keep") || (x.change === "set" && y.change === "set" && String(x.value) !== String(y.value))) ? [x.subject] : [])))[0];
    if (against) retire("contradictory-instructions", drop, `${a.terms.title} and ${b.terms.title} tell this team opposite things about ${against}. ${keep.terms.title} settled ${keep.settled}, ${drop.terms.title} ${drop.settled}`, cited(a, b));
    const rule = (m: Mandate) => (m.terms.serves.kind === "policy" ? i.manifest.policies.find((p) => p.name === m.terms.serves.name) : undefined), [p, q] = [rule(a), rule(b)], text = (v?: string) => v?.toLowerCase().replace(/\W+/g, " ").trim();
    if (p && q && p.name !== q.name && p.modality === q.modality && ((p.separates?.length === 2 && canonicalJson([...p.separates].sort()) === canonicalJson([...(q.separates ?? [])].sort())) || (!p.separates?.length && !q.separates?.length && text(p.rationale) && text(p.rationale) === text(q.rationale))))
      retire("redundant-policies", drop, `${p.name} and ${q.name} are the same rule under two names, and a duty is kept for each`, cited(a, b));
  }
  // Another duty, here or in another team, that did the very same work.
  for (const m of mine) for (const o of await s.standing.overlaps(tenant, i, m.terms)) {
    const other = o.mandateId === m.mandateId ? undefined : await mandate(o.mandateId);
    if (!other || less(m, other) !== m) continue;
    const [a, b] = await Promise.all([m, other].map((x) => latest(s, tenant, x.episodes.map((e) => e.caseId)))), seen = new Set(b!.map((c) => canonicalJson(c.facts))), both = a!.filter((c) => Object.keys(c.facts).length && seen.has(canonicalJson(c.facts)));
    if (both.length >= SAME_WORK) retire("duplicated-responsibilities", m, `${other.terms.title} (${o.institution}) did the same work in ${both.length} cases. ${o.same}`, both.map((c) => c.caseId));
  }
  for (const m of mine) {
    const ended = m.episodes.filter((e) => e.status !== "open");
    if (m.settled === 0 && m.stopped >= SAME_ANSWER) { retire("not-worth-its-cost", m, `${m.terms.title} opened ${m.stopped} cases, settled none of them and used ${m.used} tokens`, ended.map((e) => e.caseId)); continue; }
    const cases = (await latest(s, tenant, ended.slice(-OFTEN * 2).map((e) => e.caseId))).filter((c) => c.status === "done");
    if (cases.length >= OFTEN && m.terms.watches.every((w) => w.kind !== "event") && new Set(cases.map((c) => canonicalJson(Object.values(c.steps).map((x) => [x.status, x.output ?? ""])))).size === 1) {
      const watches = m.terms.watches.map(rarer);
      if (canonicalJson(watches) !== canonicalJson(m.terms.watches)) out.push({ finding: "low-value-routine", kind: "routine.change", target: m.mandateId, terms: { watches }, reason: `The last ${cases.length} times ${m.terms.title} was done, it found the same`, evidence: cases.map((c) => c.caseId) });
    }
    for (const w of m.terms.watches) {
      if (w.kind !== "event") continue;
      const why = ended.filter((e) => e.why.startsWith(`${w.type} from `)).map((e) => e.caseId), woken = cases.filter((c) => why.includes(c.caseId)), idle = woken.filter((c) => steps.filter((x) => x.kind === "work").every((x) => c.steps[x.id]!.status === "skipped"));
      if (idle.length < OFTEN || idle.length !== woken.length) continue;
      const watches = m.terms.watches.filter((x) => x !== w), reason = `${w.type} from ${w.source} woke ${m.terms.title} ${idle.length} times, and there was never anything to do`;
      if (watches.length) out.push({ finding: "wasteful-messages", kind: "routine.change", target: m.mandateId, terms: { watches }, reason, evidence: idle.map((c) => c.caseId) }); else retire("wasteful-messages", m, reason, idle.map((c) => c.caseId));
    }
  }
  const all = over.slice(-OFTEN * 2), ids = all.map((c) => c.caseId), by = (role: string) => holders(i).find((b) => b.role === role), leaveOut = (finding: Finding["finding"], step: string, reason: string, evidence = ids) => out.push({ finding, kind: "routine.change", target: i.institutionId, terms: { without: [...gone, step], always: now.always ?? [] }, reason, evidence });
  const approvals = steps.filter((x) => x.kind === "decision" && x.when === null && !gone.has(x.id) && by(x.performed_by)?.substrate === "person"), people = steps.filter((x) => !gone.has(x.id) && by(x.performed_by)?.substrate === "person");
  // Refusals count wherever they are: one is enough to show that the question is a real one.
  const refused = (await latest(s, tenant, i.caseIds)).flatMap((c) => Object.entries(c.steps).filter(([, x]) => x.note === "refused").map(([id]) => id));
  if (all.length >= OFTEN && people.length > 1) for (const x of approvals.slice(0, 1)) if (!refused.includes(x.id) && all.every((c) => c.steps[x.id]!.status === "done")) leaveOut("excessive-approvals", x.id, `${x.id} was approved every time in the last ${all.length} cases, and ${people.length - 1} more ${people.length > 2 ? "steps ask" : "step asks"} a person`);
  for (const x of steps) {
    if (x.when === null || gone.has(x.id)) continue;
    const guard = x.reviews !== null || x.kind !== "work" || x.requires_person, asked = over.filter((c) => c.steps[x.id]!.forced || (c.steps[x.id]!.status === "skipped" && c.steps[x.id]!.by !== undefined)), done = asked.filter((c) => c.steps[x.id]!.forced).length;
    if (!guard && !asked.length && all.length >= OFTEN && all.every((c) => c.steps[x.id]!.status === "skipped")) leaveOut("needless-steps", x.id, `${x.id} was not needed once in the last ${all.length} cases`);
    if (asked.length >= SAME_ANSWER && done === 0 && !guard) leaveOut("repeated-escalation", x.id, `A person was asked ${asked.length} times whether ${x.id} applies, and always said no`, asked.map((c) => c.caseId));
    if (asked.length >= SAME_ANSWER && done === asked.length && !(now.always ?? []).includes(x.id)) out.push({ finding: "repeated-escalation", kind: "routine.change", target: i.institutionId, terms: { without: [...gone], always: [...(now.always ?? []), x.id] }, reason: `A person was asked ${asked.length} times whether ${x.id} applies, and always said yes`, evidence: asked.map((c) => c.caseId) });
  }
  for (const b of holders(i)) {
    if (b.substrate !== "institution") continue;
    const middle = (await s.read<Institution>(tenant, institutionThread(b.participant))).record, passed = steps.filter((x) => x.performed_by === b.role).flatMap((x) => over.filter((c) => c.steps[x.id]!.status === "done").map((c) => c.caseId));
    if (!middle || passed.length < SAME_WORK) continue;
    const work = middle.manifest.interactions.filter((x) => x.kind !== "settlement"), held = work.map((x) => holders(middle).find((y) => y.role === x.performed_by)!), end = held[0];
    if (end?.substrate === "institution" && work.length === 1) out.push({ finding: "unproductive-orchestration", kind: "capability.need", target: i.institutionId, terms: { role: b.role, binding: { role: b.role, substrate: "institution", participant: end.participant, instructions: "", reason: `${middle.title} only passed the work on` } }, reason: `${middle.title} did nothing itself in ${passed.length} cases: it passed the work on`, evidence: passed });
  }
  if (i.temporary && over.length === i.caseIds.length && over.length) out.push({ finding: "not-worth-its-cost", kind: "team.dissolve", target: i.institutionId, reason: `${i.title} was made for one piece of work, and that is done`, evidence: over.map((c) => c.caseId) });
  return out;
}
/** Half as often, or once a week instead of every day. */
function rarer(w: Watch): Watch {
  if (w.kind === "repository") return { ...w, everyMinutes: Math.min(10_080, w.everyMinutes * 2) };
  return w.kind === "calendar" && w.recurrence.kind === "daily" ? { ...w, recurrence: { kind: "weekly", weekdays: [1], time: w.recurrence.time, timezone: w.recurrence.timezone } } : w;
}
