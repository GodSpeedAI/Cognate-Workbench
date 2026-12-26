// How each control stands right now, from records only. "Holding" needs evidence that is still fresh. A rule that is in force
// but was never tried says exactly that, and nothing here ever adds up to a word like compliant.
import { hashOf, packKey } from "./pack.ts";
import type { Attestation, CheckResult, Control, EvidenceKind, Install, Pack, Proposition } from "./types.ts";

export interface Proof { readonly kind: EvidenceKind | "person"; readonly ref: string; readonly at: string; readonly words: string }
export type StandingWord = "holding" | "due" | "broken" | "noted" | "off";
export interface ControlStanding { readonly id: string; readonly title: string; readonly standing: StandingWord; readonly words: string; readonly proof: readonly Proof[]; readonly due?: string; readonly at?: string }
export type CheckRow = Omit<CheckResult, "files" | "output" | "model"> & { readonly runId: string };
export interface Records {
  readonly checks: readonly CheckRow[]; readonly attestations: readonly Attestation[];
  readonly decisions: readonly { readonly id: string; readonly at: string; readonly controls: readonly string[]; readonly words: string }[];
  readonly work?: { readonly ref: string; readonly at: string; readonly title: string }; readonly exported?: { readonly ref: string; readonly at: string };
}
const DAY = 86_400_000;
/** A pack does not change once it is read, so it is hashed once. */
const hashes = new WeakMap<Pack, string>();
const packHash = (p: Pack): string => hashes.get(p) ?? hashes.set(p, hashOf(p)).get(p)!;

export function standingOf(p: Pack, i: Install, c: Control, r: Records, now: number): ControlStanding {
  const about = { id: c.id, title: c.title };
  if (i.off.includes(c.id)) return { ...about, standing: "off", words: "Switched off here.", proof: [] };
  const mine = new Set([...(c.policies ?? []), ...(c.questions ?? [])].map((x) => x.id)), proof: Proof[] = [], late: string[] = [], hash = packHash(p);
  // Only checks of exactly these rules count: after an upgrade the old ones say nothing about the new version.
  // The team's plan or real work counts. A pack's own example shows the rule works, not that anyone keeps it.
  const checks = r.checks.filter((k) => (k.subject.kind === "team" || k.subject.kind === "work" || k.subject.kind === "file") && k.pack === packKey(p) && k.packHash === hash && k.propositions.some((x) => mine.has(x.id))).sort((a, b) => b.at.localeCompare(a.at));
  // One statement at a time, and only by an answer: a later check of another statement, or one that was stopped, clears nothing.
  const newest = new Map<string, { readonly k: CheckRow; readonly x: Proposition }>(); for (const k of checks) for (const x of k.propositions) { const key = JSON.stringify([k.subject, k.target, x.id]); if (mine.has(x.id) && (x.standing === "holds" || x.standing === "violated") && !newest.has(key)) newest.set(key, { k, x }); }
  const answers = [...newest.values()], broken = answers.filter(({ x }) => x.standing === "violated");
  if (broken.length) return { ...about, standing: "broken", at: broken[0]!.k.at, words: `${broken[0]!.k.subjectName}: “${broken[0]!.x.title}” ${broken[0]!.x.words.toLowerCase()}`, proof: broken.map(({ k }) => ({ kind: "verification", ref: k.id, at: k.at, words: `${k.tool?.name ?? k.target} on ${k.subjectName}` })) };
  const fresh = (at: string | undefined, days: number): boolean => at !== undefined && now - Date.parse(at) <= days * DAY;
  // One statement that holds does not show the whole control. Where the control asks questions, all of them have to be
  // answered for the same subject, and otherwise all of its statements. It is as old as the oldest of those answers.
  const whole = (): CheckRow | undefined => {
    const must = (c.questions?.length ? c.questions : c.policies ?? []).map((x) => x.id), bySubject = new Map<string, { readonly k: CheckRow; readonly x: Proposition }[]>();
    for (const a of answers) { const key = JSON.stringify(a.k.subject); bySubject.set(key, [...(bySubject.get(key) ?? []), a]); }
    return [...bySubject.values()].flatMap((all) => {
      const each = must.map((id) => all.filter((a) => a.x.id === id).map((a) => a.k).sort((a, b) => b.at.localeCompare(a.at))[0]);
      return must.length && each.every((k) => k !== undefined) ? [(each as CheckRow[]).sort((a, b) => a.at.localeCompare(b.at))[0]!] : [];
    }).sort((a, b) => b.at.localeCompare(a.at))[0];
  };
  for (const e of c.evidence ?? []) {
    const held = e.kind === "verification" ? whole() : undefined, asked = e.kind === "decision" ? r.decisions.find((d) => d.controls.includes(c.id)) : undefined;
    const found: Proof | undefined = held ? { kind: "verification", ref: held.id, at: held.at, words: `${held.tool?.name ?? held.target} on ${held.subjectName}` } : asked ? { kind: "decision", ref: asked.id, at: asked.at, words: asked.words } : e.kind === "trajectory" && r.work ? { kind: "trajectory", ref: r.work.ref, at: r.work.at, words: r.work.title } : e.kind === "export" && r.exported ? { kind: "export", ref: r.exported.ref, at: r.exported.at, words: "A trajectory was exported" } : undefined;
    if (found) proof.push(found);
    if (!found || !fresh(found.at, e.days)) late.push(found ? `Last shown ${found.at.slice(0, 10)}, which is more than ${e.days} days ago` : `Not shown yet: ${e.words.charAt(0).toLowerCase()}${e.words.slice(1)}`);
  }
  if (c.person) {
    const a = r.attestations.filter((x) => x.controlId === `${p.id}/${c.id}`).sort((x, y) => y.at.localeCompare(x.at))[0];
    if (!a) return { ...about, standing: "due", words: `Needs a person: ${c.person.ask}`, proof };
    const said: Proof = { kind: "person", ref: a.controlId, at: a.at, words: a.words };
    return Date.parse(a.until) < now ? { ...about, standing: "due", due: a.until, words: `What was said ran out on ${a.until.slice(0, 10)}. ${c.person.ask}`, proof: [...proof, said] } : late.length ? { ...about, standing: "due", at: a.at, words: `A person has answered, and more is needed. ${late.join(". ")}.`, proof: [...proof, said] } : { ...about, standing: "holding", due: a.until, at: a.at, words: `Said by a person, until ${a.until.slice(0, 10)}.`, proof: [...proof, said] };
  }
  const at = proof.map((x) => x.at).sort().at(-1), dates = { ...(at ? { at } : {}) };
  if (late.length) return { ...about, ...dates, standing: "due", words: `${late.join(". ")}.`, proof };
  if (i.mode === "audit" && c.rules?.length) return { ...about, ...dates, standing: "noted", words: "Only written down. Nothing is held up by it.", proof };
  return { ...about, ...dates, standing: "holding", words: c.rules?.length && !proof.length ? "In force. Applied each time an agent acts." : c.rules?.length ? "In force, and shown by the record." : "Shown by the record.", proof };
}
