// The library: every pack and version known here, what it covers, and the changes someone suggested. A new version is shown by
// what it would have changed before it is put in force.
import { Pick } from "./Pick.tsx";
import { useRef, useState } from "react";
import type { ExpertState } from "../../experts/types.ts";
import { MODES, SCOPES, SCOPE_WORDS, type Mode, type Pack, type Rule, type ScopeKind } from "../../assurance/types.ts";
import type { PackChange } from "../../assurance/pack.ts";
import { MODE_WORDS } from "../../assurance/words.ts";
import { downloadBytes } from "../download.ts";
import { Dot, Problem } from "./Assurance.tsx";
import { COVERAGE_WORDS, OUTCOME_WORDS, when, type Ask, type LibraryPack, type Overview } from "./model.ts";

interface Impact { readonly changes: readonly PackChange[]; readonly from?: string; readonly to: string; readonly tried: number; readonly moved: readonly { readonly id: string; readonly at: string; readonly action: string; readonly from: string; readonly to: string; readonly words: string }[] }
const EXPLAIN: Readonly<Record<Mode, string>> = { audit: "Writes down what it would have said. Nothing is held up.", approval: "Asks a person before the step goes on.", enforce: "Refuses the step. Where a fact is missing, a person is asked." };
const WAYS = [["lead", "The lead chooses"], ["sequence", "One after another"], ["parallel", "All at once"], ["debate", "Debate"], ["verify", "Independent check"]] as const;

export function Packs({ o, state, ask, reload }: { readonly o: Overview; readonly state: ExpertState | undefined; readonly ask: Ask; readonly reload: () => void }) {
  const key = (p: LibraryPack) => `${p.id}@${p.version}`, [chosen, setChosen] = useState<string>(), [problem, setProblem] = useState(""), pick = useRef<HTMLInputElement>(null), p = o.library.find((x) => key(x) === chosen) ?? o.library.find((x) => x.id === "governed-agents") ?? o.library[0];
  const read = async (file: File | undefined): Promise<void> => { if (!file) return; setProblem(""); try { const pack = JSON.parse(await file.text()) as Pack; await ask("assurance.change", { change: { kind: "pack", pack } }); setChosen(`${pack.id}@${pack.version}`); reload(); } catch (e) { setProblem(e instanceof SyntaxError ? "This file is not a pack." : (e as Error).message); } };
  return (
    <div className="as-split">
      <nav className="as-list" aria-label="Library">
        {o.proposals.map((x) => <Suggestion key={x.id} p={x} ask={ask} reload={reload} />)}
        {o.library.map((x) => <button key={key(x)} type="button" aria-current={key(x) === (p && key(p)) || undefined} onClick={() => setChosen(key(x))}><b>{x.title}</b><span>{x.kind}, {x.version}{o.installed.some((i) => i.packId === x.id && i.version === x.version) ? ", in force" : ""}</span></button>)}
        <button type="button" className="as-quiet" onClick={() => pick.current?.click()}>Add a pack from a file</button><input ref={pick} type="file" accept=".json,application/json" hidden onChange={(e) => { void read(e.target.files?.[0]); e.target.value = ""; }} />
        <Problem words={problem} close={() => setProblem("")} />
      </nav>
      {p && <PackPage key={key(p)} p={p} o={o} state={state} ask={ask} reload={reload} onMade={(k) => { setChosen(k); reload(); }} />}
    </div>
  );
}
function Suggestion({ p, ask, reload }: { readonly p: Overview["proposals"][number]; readonly ask: Ask; readonly reload: () => void }) {
  const [problem, setProblem] = useState(""), [busy, setBusy] = useState(false), say = (accept: boolean) => { setBusy(true); ask("assurance.decide", { id: p.id, accept }).then(reload, (e: Error) => setProblem(e.message)).finally(() => setBusy(false)); };
  return <div className="as-suggest"><b>{p.byKind === "agent" ? `${p.by.replace(/^wb-agent:/, "")} suggests` : "Suggested"}</b><p>{p.effect}</p><p>“{p.why}”</p><Problem words={problem} /><div className="as-acts"><button type="button" className="is-main" disabled={busy} onClick={() => say(true)}>Accept</button><button type="button" disabled={busy} onClick={() => say(false)}>Refuse</button></div></div>;
}

function PackPage({ p, o, state, ask, reload, onMade }: { readonly p: LibraryPack; readonly o: Overview; readonly state: ExpertState | undefined; readonly ask: Ask; readonly reload: () => void; readonly onMade: (key: string) => void }) {
  const mine = o.installed.filter((i) => i.packId === p.id), had = mine[0];
  const [scope, setScope] = useState<ScopeKind>(had?.scope.kind ?? "organization"), [ref, setRef] = useState(had?.scope.ref ?? "*"), [mode, setMode] = useState<Mode>(had?.mode ?? "audit"), [mandatory, setMandatory] = useState(had?.mandatory ?? false), [profile, setProfile] = useState(had?.profile ?? p.profiles[0]!.id), [off, setOff] = useState<readonly string[]>(had?.off.filter((x) => p.controls.some((c) => c.id === x)) ?? []);
  const [busy, setBusy] = useState(""), [said, setSaid] = useState(""), [problem, setProblem] = useState(""), [impact, setImpact] = useState<Impact>(), [tests, setTests] = useState<{ readonly passed: number; readonly results: readonly { readonly name: string; readonly expected: string; readonly got: string; readonly ok: boolean }[] }>(), [editing, setEditing] = useState(false);
  const act = async (name: string, work: () => Promise<string | void>): Promise<void> => { setBusy(name); setProblem(""); setSaid(""); try { setSaid((await work()) || ""); } catch (e) { setProblem((e as Error).message); } setBusy(""); };
  /** Each place has its own settings, so choosing a place shows what is set there. */
  const at = (kind: ScopeKind, to: string): void => {
    setScope(kind); setRef(to); setImpact(undefined); setSaid("");
    const is = mine.find((i) => i.scope.kind === kind && (kind === "organization" || i.scope.ref === to)), was = mine.find((i) => i.scope.kind === scope && (scope === "organization" || i.scope.ref === ref));
    if (!is && !was) return;
    setMode(is?.mode ?? "audit"); setMandatory(is?.mandatory ?? false); setProfile(p.profiles.some((x) => x.id === is?.profile) ? is!.profile : p.profiles[0]!.id); setOff(is?.off.filter((x) => p.controls.some((c) => c.id === x)) ?? []);
  };
  const refs = scope === "team" ? Object.values(state?.teams ?? {}).map((t) => [t.id, t.name] as const) : scope === "expert" ? Object.values(state?.experts ?? {}).map((x) => [x.id, x.name] as const) : scope === "workflow" ? WAYS : undefined, change = { kind: "install", packId: p.id, version: p.version, scope: { kind: scope, ref: scope === "organization" ? "*" : ref, ...(refs ? { name: refs.find(([k]) => k === ref)?.[1] } : {}) }, mode, mandatory, off, profile }, there = mine.find((i) => i.scope.kind === scope && (scope === "organization" || i.scope.ref === ref)), upgrade = there && there.version !== p.version;
  const put = (): Promise<void> => act("put", async () => { if (upgrade && !impact) { setImpact(await ask<Impact>("assurance.impact", { packId: p.id, version: p.version, from: there.version })); return "Look at what changes, then press again."; } const r = await ask<{ effect: string }>("assurance.change", { change }); setImpact(undefined); reload(); return r.effect; });
  const save = (format: string): Promise<void> => act(format, async () => { const inForce = format === "oscal-results" ? there : undefined, r = await ask<{ name: string; text: string; hash: string }>("assurance.export", { ...(inForce ? { installId: inForce.id } : { packId: p.id, version: p.version }), format }); downloadBytes(r.name, new TextEncoder().encode(r.text), "application/json"); return `Saved as ${r.name}.`; });
  return (
    <section className="as-main" aria-label={p.title}>
      <div className="as-title"><div><h3>{p.title} <small>{p.version}</small></h3><p>{p.summary}</p></div></div>
      <dl className="as-cover">{(["supported", "partial", "human", "unmapped"] as const).map((k) => <div key={k}><dt>{COVERAGE_WORDS[k]}</dt><dd>{p.coverage[k]}</dd></div>)}</dl>
      <form className="as-put" onSubmit={(e) => { e.preventDefault(); void put(); }}>
        <Pick label="Where it counts" value={scope} onPick={(v) => { const k = v as ScopeKind; at(k, k === "team" ? Object.keys(state?.teams ?? {})[0] ?? "" : k === "expert" ? Object.keys(state?.experts ?? {})[0] ?? "" : k === "workflow" ? "verify" : k === "organization" ? "*" : ""); }} options={SCOPES.map((k) => ({ value: k, label: SCOPE_WORDS[k] }))} />
        {refs ? <Pick label="Which one" value={ref} onPick={(v) => at(scope, v)} options={refs.map(([value, label]) => ({ value, label }))} /> : scope !== "organization" && <label className="as-field">{scope === "project" ? "Folder" : "Workspace ID"}<input value={ref} onChange={(e) => at(scope, e.target.value)} required placeholder={scope === "project" ? "/home/me/projects/app" : ""} /></label>}
        {p.profiles.length > 1 && <Pick label="Who you are" value={profile} onPick={setProfile} options={p.profiles.map((x) => ({ value: x.id, label: x.title }))} />}
        <fieldset><legend>When a rule is broken</legend><div className="as-modes">{MODES.map((m) => <label key={m}><input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} /><span><b>{MODE_WORDS[m]}</b><small>{EXPLAIN[m]}</small></span></label>)}</div></fieldset>
        <label className="as-tick"><input type="checkbox" checked={mandatory} onChange={(e) => setMandatory(e.target.checked)} /><span>Mandatory<small>Nothing set for a team, an expert or anything else further in can switch it off or soften it.</small></span></label>
        <details><summary>{off.length ? `${off.length} of ${p.controls.length} controls switched off` : `All ${p.controls.length} controls`}</summary>{p.controls.map((c) => <label key={c.id} className="as-tick"><input type="checkbox" checked={!off.includes(c.id)} onChange={(e) => setOff(e.target.checked ? off.filter((x) => x !== c.id) : [...off, c.id])} /><span>{c.title}</span></label>)}</details>
        {impact && <ImpactView i={impact} />}
        <div className="as-acts"><button type="submit" className="is-main" disabled={!!busy || (scope !== "organization" && !ref)}>{busy === "put" ? "Working…" : upgrade ? (impact ? `Move to ${p.version}` : `See what ${p.version} changes`) : there ? "Save" : "Put in force"}</button>{there && !upgrade && <button type="button" disabled={!!busy} onClick={() => void act("remove", async () => { await ask("assurance.change", { change: { kind: "remove", installId: there.id } }); reload(); return "It is no longer in force. What it said stays on record."; })}>Take out of force</button>}</div>
        {said && <p role="status">{said}</p>}<Problem words={problem} close={() => setProblem("")} />
      </form>
      <div className="as-acts as-tools"><button type="button" disabled={!!busy} onClick={() => setEditing(!editing)} aria-expanded={editing}>Change a rule</button><button type="button" disabled={!!busy} onClick={() => void act("tests", async () => { setTests(await ask("assurance.test", { packId: p.id, version: p.version })); })}>{busy === "tests" ? "Running its tests…" : "Run its tests"}</button><button type="button" disabled={!!busy} onClick={() => void save("pack")}>Export the pack</button><button type="button" disabled={!!busy} onClick={() => void save("oscal")}>Export as OSCAL</button>{there && !upgrade && <button type="button" disabled={!!busy} onClick={() => void save("oscal-results")}>Export findings as OSCAL</button>}</div>
      {editing && <Edit p={p} ask={ask} onMade={(k) => { setEditing(false); onMade(k); }} />}
      {tests && <div role="status"><h4>{tests.passed} of {tests.results.length} tests pass</h4><ul className="as-rows">{[...tests.results].sort((a, b) => Number(a.ok) - Number(b.ok)).map((t) => <li key={t.name + t.expected}><div className="as-row is-flat"><Dot is={t.ok ? "holding" : "broken"} /><span><b>{t.name}</b>{!t.ok && <small>Expected {OUTCOME_WORDS[t.expected]?.toLowerCase() ?? t.expected}, got {OUTCOME_WORDS[t.got]?.toLowerCase() ?? t.got}</small>}</span><em>{OUTCOME_WORDS[t.got] ?? ({ holds: "Holds", violated: "Does not hold", "over-budget": "Not run, no time left today" }[t.got] ?? "No answer")}</em></div></li>)}</ul></div>}
      {p.limits.map((l) => <p key={l} className="as-limit">{l}</p>)}<p className="as-limit"><code>{p.hash}</code></p>
    </section>
  );
}
function ImpactView({ i }: { readonly i: Impact }) {
  return <div className="as-impact" role="status"><h4>{i.from ? `From ${i.from} to ${i.to}` : i.to}</h4>
    {i.changes.length ? <ul className="as-rows">{i.changes.map((c) => <li key={`${c.what}${c.id}`}><div className="as-row is-flat"><Dot is={c.effect === "looser" ? "broken" : c.effect === "stricter" ? "holding" : c.effect === "different" ? "due" : "off"} /><span><b>{c.what} {c.change}: {c.id}</b><small>{[c.before && `Was: ${c.before}`, c.after && `Is: ${c.after}`].filter(Boolean).join("  ")}</small></span><em>{{ looser: "Looser", stricter: "Stricter", different: "Different", none: "Wording" }[c.effect]}</em></div></li>)}</ul> : <p>Nothing changes.</p>}
    <p>{i.tried ? `Tried on the last ${i.tried} ${i.tried === 1 ? "decision" : "decisions"}: ${i.moved.length ? `${i.moved.length} would be decided differently.` : "all would be the same."}` : "There are no decisions on record to try it on."}</p>
    {i.moved.slice(0, 5).map((m) => <p key={m.id}><small>{when(m.at)}: {OUTCOME_WORDS[m.from]?.toLowerCase()} becomes {OUTCOME_WORDS[m.to]?.toLowerCase()}</small></p>)}</div>;
}
/** Changes one statement or one rule, and makes a new version of the pack from it. The version before stays as it is. */
const ruleText = (r: Rule): string => JSON.stringify({ modality: r.modality, applies_to: r.applies_to, when: r.when, description: r.description }, null, 2);
function Edit({ p, ask, onMade }: { readonly p: LibraryPack; readonly ask: Ask; readonly onMade: (key: string) => void }) {
  const [pack, setPack] = useState<Pack>(), [id, setId] = useState(""), [text, setText] = useState(""), [problem, setProblem] = useState(""), [impact, setImpact] = useState<Impact>(), [busy, setBusy] = useState(false), begun = useRef(false);
  if (!begun.current) { begun.current = true; ask<{ pack: Pack }>("assurance.pack", { id: p.id, version: p.version }).then((r) => { setPack(r.pack); const s = r.pack.controls.flatMap((c) => c.policies ?? [])[0], first = r.pack.controls.flatMap((c) => c.rules ?? [])[0]; if (s) { setId(`s:${s.id}`); setText(s.sea); } else if (first) { setId(`r:${first.policy_id}`); setText(ruleText(first)); } }, (e: Error) => setProblem(e.message)); }
  if (!pack) return problem ? <Problem words={problem} /> : <p role="status">Reading…</p>;
  const statements = pack.controls.flatMap((c) => c.policies ?? []), rules = pack.controls.flatMap((c) => c.rules ?? []);
  const next = (): Pack => { const v = pack.version.split(/[-+]/)[0]!.split(".").map(Number), rule = id.startsWith("r:") ? (JSON.parse(text) as object) : undefined; return { ...pack, version: `${v[0]}.${v[1]! + 1}.0`, changes: `Changed ${id.slice(2)}`, controls: pack.controls.map((c) => ({ ...c, ...(c.policies ? { policies: c.policies.map((s) => (`s:${s.id}` === id ? { ...s, sea: text } : s)) } : {}), ...(c.rules ? { rules: c.rules.map((r) => (rule && `r:${r.policy_id}` === id ? { ...r, ...rule } : r)) } : {}) })) }; };
  const show = (k: string) => { setId(k); setImpact(undefined); const s = statements.find((x) => `s:${x.id}` === k), r = rules.find((x) => `r:${x.policy_id}` === k); setText(s ? s.sea : r ? ruleText(r) : ""); };
  const go = async (): Promise<void> => { setBusy(true); setProblem(""); try { const made = next(); if (!impact) setImpact(await ask<Impact>("assurance.impact", { pack: made, from: pack.version })); else { await ask("assurance.change", { change: { kind: "pack", pack: made } }); onMade(`${made.id}@${made.version}`); } } catch (e) { setProblem(e instanceof SyntaxError ? "This rule is not valid JSON." : (e as Error).message); } setBusy(false); };
  if (!statements.length && !rules.length) return <p className="as-limit">This pack holds no rule that can be changed here. What it asks for is answered by people or by records.</p>;
  return <form className="as-edit" onSubmit={(e) => { e.preventDefault(); void go(); }}>
    <Pick label="Rule" value={id} onPick={show} options={[...statements.map((s) => ({ value: `s:${s.id}`, label: s.title, group: "About a way of working (.sea)" })), ...rules.map((r) => ({ value: `r:${r.policy_id}`, label: r.policy_id, group: "When an agent acts" }))]} />
    <textarea aria-label="The rule" value={text} spellCheck={false} rows={Math.min(16, text.split("\n").length + 1)} onChange={(e) => { setText(e.target.value); setImpact(undefined); }} />
    {impact && <ImpactView i={impact} />}<Problem words={problem} close={() => setProblem("")} />
    <div className="as-acts"><button type="submit" className="is-main" disabled={busy || !text.trim()}>{busy ? "Working…" : impact ? `Make version ${impact.to}` : "See what changes"}</button><small>The version before stays, and so do the decisions made under it.</small></div>
  </form>;
}
