// One standing responsibility: what it promised, what it is doing, the cases it opened and what was changed about it.
import { useEffect, useRef, useState } from "react";
import type { Binding, Manifest } from "../../../institutions/types.ts";
import { errorText } from "../../workbench/data.ts";
import { Differences, Need, type Act } from "./Need.tsx";
import { Promised } from "./Promised.tsx";
import { age, differences, doer, readable, sentence, shareUsed, stateOf, stateWords, when, whyWords, type ChangeRecord, type Duty, type Matter, type Resource } from "./words.ts";

interface CaseStep { readonly interaction: string; readonly participant: string; readonly status: string; readonly output: string; readonly verdict: string | null; readonly note: string; readonly assignmentId: string | null }
export interface TeamRead {
  readonly institution: { readonly institutionId: string; readonly title: string; readonly status: string; readonly revision: number; readonly revisions: readonly { readonly revision: number; readonly bindings: readonly Binding[] }[] };
  readonly manifest: Manifest & { readonly measures?: readonly { readonly name: string }[] };
  readonly cases: readonly { readonly caseId: string; readonly status: string; readonly reason: string; readonly steps: readonly CaseStep[] }[];
}
export type Ask = <T>(capability: string, input?: object) => Promise<T>;
export const bindingsOf = (t: TeamRead): readonly Binding[] => t.institution.revisions.find((r) => r.revision === t.institution.revision)?.bindings ?? [];
/** The team as it is on record, read again whenever what it holds has moved. */
export function useTeam(ask: Ask, id: string | undefined, moved: unknown): { readonly team: TeamRead | undefined; readonly problem: string } {
  const [got, setGot] = useState<{ team?: TeamRead; problem: string }>({ problem: "" });
  useEffect(() => {
    if (!id) return;
    let on = true;
    ask<TeamRead>("institution.read", { institutionId: id }).then((team) => on && setGot({ team, problem: "" }), (e) => on && setGot((had) => ({ ...had, problem: errorText(e) })));
    return () => { on = false; };
  }, [ask, id, moved]);
  return { team: got.team?.institution.institutionId === id ? got.team : undefined, problem: got.problem };
}
const EPISODE = { open: "Under way", settled: "Settled", stopped: "Stopped" } as const;
const STEP: Readonly<Record<string, string>> = { pending: "Not yet", waiting: "Waiting for you", working: "Working", done: "Done", skipped: "Not needed", failed: "Did not pass" };
const KINDS: Readonly<Record<string, string>> = { proposed: "Being looked at", refused: "Not put to anybody", waiting: "Waiting for you", approved: "Approved", declined: "Declined", applied: "Done", withdrawn: "Taken back" };
export const changeWords = (c: ChangeRecord): string => `${KINDS[c.status] ?? readable(c.status)}: ${sentence(c.reason)}`;

export function DutyView({ d, matters, team, teamProblem, resources, changes, busy, act, observe, teamName, onChange, openTeam, showTeam = true }: {
  readonly d: Duty; readonly matters: readonly Matter[]; readonly team: TeamRead | undefined; readonly teamProblem: string; readonly resources: readonly Resource[]; readonly changes: readonly ChangeRecord[]; readonly busy: boolean; readonly act: Act;
  readonly observe: (trajectoryId: string) => void; readonly teamName: (id: string) => string; readonly onChange: () => void; readonly openTeam: (id: string) => void; readonly showTeam?: boolean;
}) {
  const [alongside, setAlongside] = useState(false), [ending, setEnding] = useState(false), keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { setAlongside(false); setEnding(false); }, [d.mandateId, d.digest]);
  useEffect(() => { if (ending) keep.current?.focus(); }, [ending]);
  const t = d.terms, id = d.mandateId, owner = team && bindingsOf(team).find((b) => b.role === t.owner)?.participant, decided = team?.manifest.interactions.filter((i) => i.requires_person).map((i) => readable(i.id)) ?? [];
  const manage = (action: "pause" | "resume" | "end", done: string) => act("mandate.manage", { mandateId: id, action }, done);
  // Terms are changed where the service can: what is only proposed is proposed again, what is at work needs a service that keeps the old words.
  const changeable = d.status === "proposed" || (d.status !== "ended" && d.revision !== undefined), history = d.history ?? [];
  const clashes = (d.conflicts ?? []).filter((c) => c.class !== "duplicate-work"), mine = changes.filter((c) => c.target?.id === id);
  return (
    <article className="st-duty">
      <div className="as-title"><div><h3 tabIndex={-1}>{t.title}</h3>
        <p><b data-state={stateOf(d, matters.length > 0)}>{stateWords(d, matters.length > 0)}</b> · {showTeam ? <button type="button" className="st-link" onClick={() => openTeam(d.institutionId)}>{d.institution}</button> : d.institution}</p></div></div>
      {matters.map((m) => <Need key={m.id} m={m} duty={d} busy={busy} act={act} observe={observe} teamName={teamName} level={4} />)}
      {d.status === "proposed" && <p>Nothing runs until you start it. Read it over first.</p>}
      {d.overlaps.length > 0 && <div className="st-overlap"><ul>{d.overlaps.map((o) => <li key={o.mandateId}>{o.institution} already looks after this ({o.title}). {sentence(o.same)}</li>)}</ul><label className="st-check"><input type="checkbox" checked={alongside} onChange={(e) => setAlongside(e.target.checked)} /> Both should look after it</label></div>}
      {/* What it would clash with is said before it starts. The same work twice is asked about above. */}
      {clashes.length > 0 && <div className="st-overlap"><p><b>If you start it, this will need you</b></p><ul>{clashes.map((c) => <li key={c.id}>{sentence(c.because)}</li>)}</ul></div>}
      {d.status !== "ended" && (ending ? (
        <div className="st-end" role="group" aria-label={`End ${t.title}`} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEnding(false); } }}>
          <p>{d.status === "proposed" ? "Take this proposal back? It never starts." : "End this for good? Nobody looks after it any more, and it cannot be started again."}</p>
          <div className="as-acts"><button type="button" ref={keep} disabled={busy} onClick={() => setEnding(false)}>Keep it</button><button type="button" className="is-danger" disabled={busy} onClick={() => void manage("end", `${t.title} has ended. It starts nothing any more.`)}>End it</button></div>
        </div>
      ) : (
        <div className="as-acts st-acts">
          {d.status === "proposed" && <button type="button" className="is-main" disabled={busy || !d.digest || (d.overlaps.length > 0 && !alongside)} onClick={() => void act("mandate.activate", { mandateId: id, expectedDigest: d.digest, ...(alongside ? { alongside } : {}) }, `${t.title} has started. It opens cases by itself, inside its limits.`)}>Start it</button>}
          {d.status === "active" && <button type="button" disabled={busy} onClick={() => void manage("pause", `${t.title} is paused. It starts nothing until you say so.`)}>Pause</button>}
          {d.status === "paused" && matters.length === 0 && <button type="button" disabled={busy} onClick={() => void manage("resume", `${t.title} goes on under the same limits.`)}>Resume</button>}
          {changeable && <button type="button" disabled={busy} onClick={onChange}>Change it</button>}
          <button type="button" disabled={busy} onClick={() => setEnding(true)}>End it</button>
          {d.status === "proposed" && d.overlaps.length > 0 && !alongside && <small>Start it once you have said that both should look after it.</small>}
        </div>
      ))}
      <Promised terms={{ ...t, expiresAt: d.expiresAt }} owner={owner} teamName={teamName} resources={resources} more={[
        ["AI allowance", `${shareUsed(d.used, d.allowed)} (${d.used.toLocaleString()} of ${d.allowed.toLocaleString()} tokens)`],
        ...(t.limits.payment ? [["Paid so far", `${(d.paid ?? 0).toLocaleString()} of ${t.limits.payment.toLocaleString()}`] as const] : []),
        ...(decided.length ? [["A person decides", decided.join(", ")] as const] : []),
      ]} />
      {d.status !== "proposed" && <Cases d={d} team={team} problem={teamProblem} observe={observe} />}
      <h4>What changed</h4>
      <ol className="st-log">
        {d.status === "ended" && d.over && <li>{sentence(d.over)}</li>}
        {d.paused && <li><b>Paused</b> {when(d.paused.at)}. {sentence(d.paused.words)}</li>}
        {mine.map((c) => <li key={c.id}><b>{c.by.title} asked for a change</b> {when(c.at)}. {changeWords(c)}</li>)}
        {history.map((h, n) => { const after = n === 0 ? t : history[n - 1]!.terms, rows = differences(h.terms, after, teamName); return <li key={h.revision}><details className="st-more"><summary><b>Changed</b> {when(h.until)}. {sentence(h.why)}</summary><Differences rows={rows} /></details></li>; })}
        <li><b>Proposed</b> {when(d.at)}</li>
      </ol>
      <details className="st-more"><summary>For developers</summary><dl className="st-promise st-raw">
        {([["Id", id], ["Team", d.institutionId], ["Model", d.worldRef], ["Proposed by", d.by], ["Triggers", t.watches.map((w) => JSON.stringify(w)).join("\n")], ["Priority", String(t.priority)], ["Facts given to each case", JSON.stringify(t.facts)]] as const).map(([k, v]) => <div key={k}><dt>{k}</dt><dd><code>{v}</code></dd></div>)}
      </dl></details>
    </article>
  );
}

function Cases({ d, team, problem, observe }: { readonly d: Duty; readonly team: TeamRead | undefined; readonly problem: string; readonly observe: (trajectoryId: string) => void }) {
  const [all, setAll] = useState(false), shown = all ? d.episodes : d.episodes.slice(0, 5);
  return (
    <>
      <h4>Cases</h4>
      <p className="st-quiet">{d.settled + d.stopped + shown.length === 0 ? `None yet${d.waiting ? `. ${d.waiting} waiting to start` : ""}.` : `${d.settled} settled, ${d.stopped} stopped${d.waiting ? `, ${d.waiting} waiting to start` : ""}.`}</p>
      {problem && !team && <p className="st-quiet" role="status">The steps could not be read: {sentence(problem)} The list is asked for again by itself.</p>}
      {shown.length > 0 && <ul className="as-rows">{shown.map((e) => {
        const c = team?.cases.find((x) => x.caseId === e.caseId), steps = c?.steps.filter((s) => s.status !== "pending") ?? [];
        return <li key={e.caseId}><details className="st-case"><summary><b>{EPISODE[e.status]}</b> {whyWords(e.why)} <small>{age(e.at)}</small></summary>
          {c?.reason && <p>{sentence(c.reason)}</p>}
          {!team ? <p className="st-quiet">Reading its steps…</p> : !c ? <p className="st-quiet">This case has left the team's list. Its record is kept under {e.caseId}.</p> : steps.length === 0 ? <p className="st-quiet">No step has begun.</p> : (
            <ul className="st-steps">{steps.map((s) => <li key={s.interaction}><b>{readable(s.interaction)}</b> {doer(s.participant) || "nobody yet"}, {STEP[s.status]?.toLowerCase()}{s.verdict ? (s.verdict === "holds" ? ", says it holds up" : ", says it does not hold up") : ""}{(s.output || s.note) && <pre tabIndex={0}>{s.output || s.note}</pre>}{s.assignmentId && <button type="button" className="st-link" onClick={() => observe(`assignment:${s.assignmentId}`)}>See how it was done</button>}</li>)}</ul>
          )}
        </details></li>;
      })}</ul>}
      {d.episodes.length > 5 && !all && <button type="button" className="st-link" onClick={() => setAll(true)}>Show {d.episodes.length - 5} more</button>}
    </>
  );
}
