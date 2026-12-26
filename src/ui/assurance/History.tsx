// What the rules said, newest first. One decision opened shows its facts and can be made again under the version it was made with.
import { useEffect, useState } from "react";
import type { Verdict } from "../../assurance/types.ts";
import { MODE_WORDS } from "../../assurance/words.ts";
import { Dot, Problem } from "./Assurance.tsx";
import { ACTIONS, OUTCOME_WORDS, when, type Ask, type DecisionLine, type Overview } from "./model.ts";

const DOT: Readonly<Record<string, string>> = { refused: "broken", asked: "due", noted: "noted", broken: "broken", "allowed-by-person": "holding" };
export function History({ o, ask, at, onAt, observe }: { readonly o: Overview; readonly ask: Ask; readonly at: string | undefined; readonly onAt: (at: string | undefined) => void; readonly observe: (id: string) => void }) {
  const [only, setOnly] = useState("all"), id = at?.startsWith("decision:") ? at.slice(9) : undefined, chosen = o.decisions.find((d) => d.id === id), shown = o.decisions.filter((d) => only === "all" || d.outcome === only);
  if (!o.decisions.length) return <div className="as-empty"><b>No rule has spoken yet</b><p>When an agent is refused, asked about or noted, it appears here with the facts behind it.</p></div>;
  return (
    <div className="as-split">
      <nav className="as-list" aria-label="Decisions">
        <div className="as-seg" role="group" aria-label="Show">{[["all", "All"], ["refused", "Refused"], ["asked", "Asked"], ["noted", "Noted"]].map(([k, name]) => <button key={k} type="button" aria-pressed={only === k} onClick={() => setOnly(k!)}>{name}</button>)}</div>
        {shown.map((d) => <button key={d.id} type="button" aria-current={d.id === (chosen ?? shown[0])?.id || undefined} onClick={() => onAt(`decision:${d.id}`)}><b><Dot is={DOT[d.outcome] ?? "off"} />{OUTCOME_WORDS[d.outcome] ?? d.outcome}</b><span>{ACTIONS[d.action] ?? d.action}, {when(d.at)}</span></button>)}
        {!shown.length && <p>None of these.</p>}
      </nav>
      {id && !chosen ? <div className="as-empty" role="alert"><b>This decision is not in the records</b><p>It may have been removed. The others are on the left.</p></div> : (chosen ?? shown[0]) ? <Decision key={(chosen ?? shown[0])!.id} d={(chosen ?? shown[0])!} ask={ask} observe={observe} /> : <div />}
    </div>
  );
}
function Decision({ d, ask, observe }: { readonly d: DecisionLine; readonly ask: Ask; readonly observe: (id: string) => void }) {
  const [r, setR] = useState<{ readonly same: boolean; readonly words: string; readonly now: Verdict; readonly again: Verdict }>(), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { setR(undefined); setProblem(""); }, [d.id]);
  return (
    <section className="as-main" aria-label="Decision">
      <div className="as-title"><div><h3>{OUTCOME_WORDS[d.outcome] ?? d.outcome}: {ACTIONS[d.action]?.toLowerCase() ?? d.action}</h3><p>{d.words.replace(/^Noted: /, "")}</p></div>
        <div className="as-acts">{(d.assignmentId || d.sessionId) && <button type="button" onClick={() => observe(d.assignmentId ? `assignment:${d.assignmentId}` : `session:${d.sessionId}`)}>Open the trajectory</button>}<button type="button" disabled={busy} onClick={() => { setBusy(true); ask<typeof r & object>("assurance.replay", { id: d.id }).then(setR, (e: Error) => setProblem(e.message)).finally(() => setBusy(false)); }}>{busy ? "Deciding…" : "Decide again"}</button></div></div>
      <Problem words={problem} close={() => setProblem("")} />
      {r && <div className={`as-note${r.same ? "" : " is-bad"}`} role="status"><p><Dot is={r.same ? "holding" : "broken"} />{r.words}</p>{r.now.outcome !== r.again.outcome && <p>Under the rules in force today it would be: {OUTCOME_WORDS[r.now.outcome]?.toLowerCase()}. {r.now.words}</p>}</div>}
      <h4>What spoke</h4>
      <ul className="as-rows">{d.findings.map((f) => <li key={`${f.installId}${f.rule}`}><div className="as-row is-flat"><Dot is={f.mode === "audit" ? "noted" : f.outcome === "refuse" ? "broken" : "due"} /><span><b>{f.words}</b><small>{f.rule}, in {f.pack} <code title={f.hash}>{f.hash.slice(7, 19)}</code>, set for {(f.scope.name ?? f.scope.kind).toLowerCase()}</small></span><em>{MODE_WORDS[f.mode]}</em></div></li>)}</ul>
      <h4>What was known</h4>
      <table className="as-facts"><tbody>{d.facts.map((f) => <tr key={f.path}><th scope="row"><code>{f.path}</code></th><td>{String(f.value)}</td><td>{f.source_class === "manual_approval" ? "Said by a person" : "Seen by Workbench"}</td></tr>)}</tbody></table>
      <p className="as-limit">{new Date(d.at).toLocaleString()}</p>
    </section>
  );
}
