// Asks the rules in force what they would say about a step, with the facts set by hand. Nothing is run and nothing is recorded.
import { useEffect, useMemo, useState } from "react";
import type { ExpertState } from "../../experts/types.ts";
import type { Scalar, Verdict } from "../../assurance/types.ts";
import { MODE_WORDS } from "../../assurance/words.ts";
import { Dot, Problem } from "./Assurance.tsx";
import { OUTCOME_WORDS, type Ask, type Overview } from "./model.ts";

const STEPS = [["tool.edit", "file", "Change a file"], ["tool.bash", "command", "Run a command"], ["tool.bash", "destructive-command", "Run a command that destroys something"], ["tool.run_code", "code", "Run code"], ["tool.team_delegate", "work", "Hand out work"]] as const;
/** The facts the gate gathers, as questions. */
const FACTS: Readonly<Record<string, { readonly ask: string; readonly for: readonly string[]; readonly yes: Scalar; readonly no: Scalar; readonly at: Scalar | undefined }>> = {
  "run.touchesRules": { ask: "Does it touch files that hold rules?", for: ["tool.edit", "tool.bash", "tool.run_code"], yes: true, no: false, at: false },
  "run.contained": { ask: "Does it run inside a sandbox?", for: ["tool.bash", "tool.run_code"], yes: true, no: false, at: true },
  "work.goalMissing": { ask: "Is it unclear what counts as done?", for: ["tool.edit", "tool.bash", "tool.run_code"], yes: true, no: false, at: false },
  "work.unlimited": { ask: "Is there no limit on spending?", for: ["tool.edit", "tool.bash", "tool.run_code", "tool.team_delegate"], yes: true, no: false, at: false },
  "work.depth": { ask: "Was this work already handed on once?", for: ["tool.team_delegate"], yes: 1, no: 0, at: 0 },
  "person.approved": { ask: "Did a person say yes?", for: ["tool.bash"], yes: true, no: false, at: undefined },
};
export function TryIt({ o, state, ask }: { readonly o: Overview; readonly state: ExpertState | undefined; readonly ask: Ask }) {
  const [step, setStep] = useState(2), [place, setPlace] = useState(""), [pack, setPack] = useState(() => { const p = o.installed.length ? undefined : o.library.find((x) => x.id === "governed-agents"); return p ? `${p.id}@${p.version}` : ""; }), [facts, setFacts] = useState<Record<string, Scalar | undefined>>(() => Object.fromEntries(Object.entries(FACTS).map(([k, f]) => [k, f.at]))), [v, setV] = useState<Verdict>(), [problem, setProblem] = useState("");
  const [action, resource] = STEPS[step]!, asked = Object.entries(FACTS).filter(([, f]) => f.for.includes(action));
  const said = useMemo(() => ({ action, resource, place: place ? { [place.split(":")[0]!]: place.slice(place.indexOf(":") + 1) } : {}, facts: Object.fromEntries(Object.entries(FACTS).filter(([, f]) => f.for.includes(action)).flatMap(([k]) => (facts[k] === undefined ? [] : [[k, facts[k]]]))), ...(pack ? { packId: pack.split("@")[0], version: pack.split("@")[1] } : {}) }), [action, resource, place, facts, pack]);
  useEffect(() => { let on = true; const timer = setTimeout(() => ask<{ verdict: Verdict }>("assurance.try", said).then((r) => { if (on) { setV(r.verdict); setProblem(""); } }, (e: Error) => on && setProblem(e.message)), 80); return () => { on = false; clearTimeout(timer); }; }, [ask, said, o]);
  return (
    <div className="as-try">
      <form onSubmit={(e) => e.preventDefault()}>
        <label className="as-field">An agent wants to<select value={step} onChange={(e) => setStep(Number(e.target.value))}>{STEPS.map(([, , name], n) => <option key={name} value={n}>{name}</option>)}</select></label>
        <label className="as-field">Who and where<select value={place} onChange={(e) => setPlace(e.target.value)}><option value="">Anyone, anywhere</option>{Object.values(state?.teams ?? {}).map((t) => <option key={t.id} value={`team:${t.id}`}>{t.name} (team)</option>)}{Object.values(state?.experts ?? {}).map((x) => <option key={x.id} value={`expert:${x.id}`}>{x.name}</option>)}</select></label>
        <label className="as-field">Rules<select value={pack} onChange={(e) => setPack(e.target.value)}><option value="">Those in force</option>{o.library.map((p) => <option key={`${p.id}@${p.version}`} value={`${p.id}@${p.version}`}>{p.title} {p.version}, as if refusing</option>)}</select></label>
        {asked.map(([k, f]) => <fieldset key={k}><legend>{f.ask}</legend><div className="as-seg">{([["Yes", f.yes], ["No", f.no], ["Not known", undefined]] as const).map(([name, x]) => <button key={name} type="button" aria-pressed={facts[k] === x} onClick={() => setFacts((had) => ({ ...had, [k]: x }))}>{name}</button>)}</div></fieldset>)}
      </form>
      <section aria-live="polite" aria-label="Answer">
        <Problem words={problem} />
        {v && <><div className={`as-verdict is-${v.outcome}`}><Dot is={v.outcome === "refuse" ? "broken" : v.outcome === "ask" ? "due" : !o.installed.length && !pack ? "noted" : "holding"} /><h3>{OUTCOME_WORDS[v.outcome]}</h3></div>
          <p>{!o.installed.length && !pack ? "No pack is in force, so no rule speaks. Pick a pack above to try its rules." : v.findings.length ? v.words : "No rule stands against this step. Workbench's own limits still apply to it."}</p>
          {v.findings.length > 0 && <ul className="as-rows">{v.findings.map((f) => <li key={`${f.installId}${f.rule}`}><div className="as-row is-flat"><Dot is={f.mode === "audit" ? "noted" : f.outcome === "refuse" ? "broken" : "due"} /><span><b>{f.words}</b><small>{f.rule}, in {f.pack}</small></span><em>{MODE_WORDS[f.mode]}</em></div></li>)}</ul>}
          <p className="as-limit">This is only a question. When an agent really acts, Workbench gathers the facts itself.</p></>}
      </section>
    </div>
  );
}
