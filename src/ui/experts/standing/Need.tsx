// One matter that waits for a person. The first look says what is asked, what happened, what it rests on and where each choice
// leads. Who asks, why this person and the earlier work are one step away. The answer goes to the same list Horizon answers.
import { useState, type ReactNode } from "react";
import { differences, needWords, matterWords, age, day, doer, readable, sentence, STANDING, type Answers, type Duty, type Matter, type Proposed } from "./words.ts";
import { Promised } from "./Promised.tsx";

export type Act = (capability: string, input: object, done: string) => Promise<boolean>;

export function Need({ m, duty, busy, act, observe, teamName, children, level = 3 }: { readonly m: Matter; readonly duty: Duty | undefined; readonly busy: boolean; readonly act: Act; readonly observe: (trajectoryId: string) => void; readonly teamName: (id: string) => string; readonly children?: ReactNode; readonly level?: 3 | 4 }) {
  const [note, setNote] = useState(""), Title = level === 3 ? "h3" : "h4";
  const best = m.recommend ? m.choices.find((c) => c.id === m.recommend!.choice) : undefined, facts = Object.entries(m.facts).toSorted(([a], [b]) => a.localeCompare(b)), work = m.evidence.filter((e) => e.by || e.output || e.assignmentId), last = work.length - 1;
  // What a conflict rests on are facts and the ids of what they are about. The ids say nothing to a person, who has the names above.
  const rests = m.evidence.filter((e) => !work.includes(e) && !/^(mandate|inst|case|conflict)-/.test(e.step)).map((e) => e.step);
  const { name, more, about } = matterWords(m), topic = duty && level === 3 ? duty.terms.title : "";
  // Who may answer, what hangs on it and what silence leads to: said in one place, each only when it is on record.
  const bears: readonly (readonly [string, string])[] = [["Who may answer", [m.who?.holder, m.role && readable(m.role)].filter(Boolean).join(", ")], ["What hangs on it", sentence(m.stake ?? "")], ["If nobody answers", sentence(m.ifNothing ?? "")]];
  return (
    <section className="st-need" aria-label={`Needs You: ${name}`}>
      <p className="st-flag"><b>{needWords(m)}</b> · {[about, topic !== m.title ? topic : "", m.institution, m.standing && STANDING[m.standing], age(m.since ?? m.at)].filter(Boolean).join(" · ")}</p>
      <Title tabIndex={-1}>{name}</Title>
      {more && <p className="st-asks">{more}</p>}
      <p>{sentence(m.because)}</p>
      {(m.count ?? 1) > 1 && <p>{m.count! - 1} more just like it. One answer settles all {m.count}.</p>}
      {m.alike && <details className="st-more"><summary>See all {m.alike.length}</summary><ul>{m.alike.map((a) => <li key={a.id}>{a.title}</li>)}</ul></details>}
      {facts.length > 0 && <p className="st-facts">What is known: {facts.map(([k, v]) => `${readable(k).toLowerCase()} ${String(v)}`).join(", ")}</p>}
      {m.proposed && <Proposal p={m.proposed} duty={duty} teamName={teamName} />}
      {rests.length > 0 && <p className="st-facts">It rests on: {rests.join("; ")}</p>}
      {work.length > 0 && <div className="st-work"><b>{m.kind === "change" ? "What it rests on" : "What was done before this"}</b>{work.map((e, n) => (
        <details key={`${e.step}-${n}`} open={n === last && !!e.output}>
          <summary>{/^case-/.test(e.step) ? `Case ${n + 1}` : readable(e.step)}{e.by ? `: ${doer(e.by)}` : ""}{e.verdict === null ? "" : e.verdict === "holds" ? ", says it holds up" : ", says it does not hold up"}</summary>
          {e.output ? <pre tabIndex={0}>{e.output}</pre> : <p>Nothing was written down.</p>}
          {e.assignmentId && <button type="button" className="st-link" onClick={() => observe(`assignment:${e.assignmentId}`)}>See how it was done</button>}
        </details>
      ))}</div>}
      {best && <p><b>Recommended: {best.label}.</b> {sentence(m.recommend!.because)}</p>}
      <ul className="st-choices" aria-label="Your choices">{m.choices.map((c) => (
        <li key={c.id}><button type="button" className={best === c ? "is-main" : undefined} aria-describedby={`then-${m.id}-${c.id}`} disabled={busy} onClick={() => void act("institution.answer", { item: m.id, choice: c.id, expectedDigest: m.digest, ...(note.trim() ? { note: note.trim() } : {}) }, `Your answer is on record: ${c.label}. ${sentence(c.then)}`)}>{c.label}</button><span id={`then-${m.id}-${c.id}`}>{sentence(c.then)}</span></li>
      ))}</ul>
      {(m.kind === "step" || m.kind === "stopped" || m.kind === "change") && <details className="st-more"><summary>Add a note to your answer</summary><textarea rows={2} maxLength={1000} aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} /></details>}
      {bears.some(([, v]) => v) && <dl className="st-promise st-bears">{bears.map(([k, v]) => v && <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
      {children}
    </section>
  );
}

const LOOKED: readonly (readonly [string, string])[] = [["coveredBy", "Is it looked after already?"], ["teamsAble", "Which teams could do it?"], ["temporaryEnough", "Would a team for a while be enough?"], ["standingCheaper", "Is keeping it up worth it?"], ["needsAuthority", "Does it need your permission?"]];
const yes = (v: unknown): string => (v === true ? "Yes" : v === false ? "No" : "");
/** What a team asks for: the promise it would make or what would be different, and what was looked up from the records first. */
function Proposal({ p, duty, teamName }: { readonly p: Proposed; readonly duty: Duty | undefined; readonly teamName: (id: string) => string }) {
  const now = duty && p.terms ? { ...duty.terms, expiresAt: duty.expiresAt, ...p.terms, limits: { ...duty.terms.limits, ...p.terms.limits } } : undefined, other = duty && now && (p.kind === "duty.revise" || p.kind === "routine.change") ? differences(duty.terms, now, teamName) : [];
  // The other kinds change something else than a promise. A yes is only worth something when it says to what.
  const t = (p.terms ?? {}) as Readonly<Record<string, unknown>>, names = (v: unknown): string => (Array.isArray(v) ? v.map((x) => readable(String(x))).join(", ") : ""), text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");
  const held = t.binding as { readonly participant?: string; readonly substrate?: string } | undefined;
  const rest = ([
    ...(p.kind === "team.form" ? [["What it is for", text(t.purpose)], ["What it does", names(t.steps)], ["Until", t.until ? day(String(t.until)) : ""]] : []),
    ...(p.kind === "routine.change" ? [["Leaves out", names(t.without)], ["Always does", names(t.always)]] : []),
    ...(p.kind === "resource.change" ? [["Limit now", text(t.was) || "Nobody has said"], ["Limit then", text(t.amount)]] : []),
    ...(p.kind === "capability.need" ? [["Role", readable(text(t.role))], ["Who takes it", held?.participant ?? ""], ["Why them", text(t.chosen)]] : []),
  ] as [string, string][]).filter(([, v]) => v);
  return (
    <div>
      {other.length > 0 ? <Differences rows={other} /> : (p.kind === "duty.new" || p.kind === "duty.reassign") && p.terms ? <Promised terms={p.terms} teamName={teamName} /> : null}
      {rest.length > 0 && <dl className="st-promise">{rest.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
      {p.answers && <Looked answers={p.answers} />}
    </div>
  );
}
const Looked = ({ answers }: { readonly answers: Answers }) => <details className="st-more"><summary>What was looked up first</summary><dl className="st-promise">{LOOKED.flatMap(([k, asks]) => { const a = answers[k]; return a ? [<div key={k}><dt>{asks}</dt><dd>{[yes(a.value), sentence(a.because)].filter(Boolean).join(". ")}</dd></div>] : []; })}</dl></details>;
export const Differences = ({ rows }: { readonly rows: readonly { readonly what: string; readonly was: string; readonly now: string }[] }) => <dl className="st-promise">{rows.map((r) => <div key={r.what}><dt>{r.what}</dt><dd><del>{r.was}</del> <ins>{r.now}</ins></dd></div>)}</dl>;
