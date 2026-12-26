// Assurance: which rules are in force, how each stands, and what real checkers say about a way of working. Everything here is
// read from records or done through `assurance.*`; the view itself decides nothing.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import type { ExpertState } from "../../experts/types.ts";
import { MODE_WORDS } from "../../assurance/words.ts";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";
import { Chains } from "./Chain.tsx";
import { Checks } from "./Checks.tsx";
import { History } from "./History.tsx";
import { Packs } from "./Packs.tsx";
import { TryIt } from "./TryIt.tsx";
import { COVERAGE_WORDS, day, STAND_WORDS, when, type Ask, type Installed, type Overview } from "./model.ts";

const TABS = [["rules", "Rules"], ["work", "Work"], ["check", "Check"], ["try", "Try a step"], ["packs", "Packs"], ["history", "History"]] as const;
type Tab = (typeof TABS)[number][0];
export const Dot = ({ is }: { readonly is: string }) => <span className={`as-dot is-${is}`} aria-hidden="true" />;
export function Problem({ words, close }: { readonly words: string; readonly close?: () => void }) { return words ? <p className="as-problem" role="alert">{words}{close && <button type="button" onClick={close}>Dismiss</button>}</p> : null; }

export function Assurance({ at, onAt, observe, workspaceId }: { readonly at: string | undefined; readonly onAt: (at: string | undefined) => void; readonly observe: (trajectoryId: string) => void; readonly workspaceId: string | undefined }) {
  const client = useCognate(), bench = useProjection("workbench"), experts = useProjection("experts");
  const state = useMemo(() => experts?.find((r) => r.key === "current" || r.key.endsWith("/current"))?.value as ExpertState | undefined, [experts]);
  const [o, setO] = useState<Overview>(), [problem, setProblem] = useState(""), [again, setAgain] = useState(0), [tab, setTab] = useState<Tab>(at && /^(check|team|work):/.test(at) ? "check" : at?.startsWith("decision:") ? "history" : at?.startsWith("chain:") ? "work" : "rules");
  const ask: Ask = useCallback(async (name, input = {}) => { try { return (await client.invoke(name as never, input as never)) as never; } catch (e) { throw new Error(capabilityErrorMessage(e)); } }, [client]);
  // One reading at a time. What changes during it asks for one more, so a busy record never keeps the page waiting.
  const busy = useRef(false), more = useRef(false), here = useRef(true);
  // An older decision that a link names is read with the rest.
  const wanted = useRef<string>(undefined); wanted.current = at?.startsWith("decision:") ? at.slice(9) : undefined;
  const read = useCallback(async () => { if (busy.current) { more.current = true; return; } busy.current = true; do { more.current = false; try { const x = await ask<Overview>("assurance.overview", wanted.current ? { decision: wanted.current } : {}); if (here.current) { setO(x); setProblem(""); } } catch (e) { if (here.current) setProblem((e as Error).message); } } while (more.current && here.current); busy.current = false; }, [ask]);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const records = useMemo(() => [bench, experts], [bench, experts]);
  useEffect(() => { void read(); }, [read, bench, again]);
  const older = o && wanted.current && !o.decisions.some((d) => d.id === wanted.current) ? wanted.current : undefined;
  useEffect(() => { if (older) void read(); }, [read, older]);
  useEffect(() => { if (at && /^(check|team|work):/.test(at)) setTab("check"); else if (at?.startsWith("decision:")) setTab("history"); else if (at?.startsWith("chain:")) setTab("work"); }, [at]);
  const reload = useCallback(() => setAgain((n) => n + 1), []), tabs = useRef<HTMLDivElement>(null);
  const waiting = o?.proposals.length ?? 0;
  const go = (t: Tab) => { setTab(t); onAt(undefined); };
  return (
    <div className="as">
      <header className="as-head">
        <div><h2>Assurance</h2><p>{o ? standing(o) : "Reading the records…"}</p></div>
      </header>
      <div className="tj-tabs as-tabs" role="tablist" aria-label="Assurance" ref={tabs} onKeyDown={(e) => { const n = TABS.findIndex(([k]) => k === tab), to = e.key === "ArrowRight" ? n + 1 : e.key === "ArrowLeft" ? n - 1 : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -9; if (to === -9) return; e.preventDefault(); const next = (to + TABS.length) % TABS.length; go(TABS[next]![0]); (tabs.current?.children[next] as HTMLElement | undefined)?.focus(); }}>
        {TABS.map(([k, name]) => <button key={k} type="button" role="tab" id={`as-tab-${k}`} aria-selected={tab === k} aria-controls="as-panel" tabIndex={tab === k ? 0 : -1} onClick={() => go(k)}>{name}{k === "packs" && waiting > 0 && <span className="as-count" aria-label={`${waiting} waiting`}>{waiting}</span>}</button>)}
      </div>
      <div className="as-body" role="tabpanel" id="as-panel" aria-labelledby={`as-tab-${tab}`}>
        {problem && o && <p className="as-problem" role="alert">This may be out of date: {problem}<button type="button" onClick={reload}>Try again</button></p>}
        {problem && !o ? <div className="as-empty" role="alert"><b>The rules could not be read</b><p>{problem}</p><button type="button" onClick={reload}>Try again</button></div>
          : !o ? <div className="as-empty" role="status"><p>Reading the records…</p></div>
          : tab === "rules" ? <Rules o={o} ask={ask} reload={reload} observe={observe} onAt={onAt} go={go} />
          : tab === "work" ? <Chains ask={ask} at={at} onAt={onAt} moved={records} observe={observe} />
          : tab === "check" ? <Checks o={o} state={state} ask={ask} at={at} onAt={onAt} observe={observe} reload={reload} workspaceId={workspaceId} />
          : tab === "try" ? <TryIt o={o} state={state} ask={ask} />
          : tab === "packs" ? <Packs o={o} state={state} ask={ask} reload={reload} />
          : <History o={o} ask={ask} at={at} onAt={onAt} observe={observe} />}
      </div>
    </div>
  );
}
function standing(o: Overview): string {
  if (!o.installed.length) return "No rules are in force. Agents still work within Workbench's own limits.";
  const lost = o.installed.filter((i) => i.missing).length;
  const all = new Map(o.installed.flatMap((i) => i.controls.map((c) => [`${i.id}/${c.id}`, c] as const))), n = (k: string) => [...all.values()].filter((c) => c.standing === k).length, broken = n("broken"), due = n("due");
  return `${o.installed.length} ${o.installed.length === 1 ? "pack" : "packs"} in force. ${lost ? `${lost} cannot be read. ` : ""}${broken ? `${broken} ${broken === 1 ? "control is" : "controls are"} broken` : lost ? "Nothing else is known to be broken" : "Nothing is broken"}${due ? `, ${due} ${due === 1 ? "waits" : "wait"} for evidence or a person` : ""}.`;
}

function Rules({ o, ask, reload, observe, onAt, go }: { readonly o: Overview; readonly ask: Ask; readonly reload: () => void; readonly observe: (id: string) => void; readonly onAt: (at: string) => void; readonly go: (t: Tab) => void }) {
  const [chosen, setChosen] = useState<string>(), [problem, setProblem] = useState(""), [busy, setBusy] = useState("");
  const i = o.installed.find((x) => x.id === chosen) ?? o.installed.find((x) => x.controls.some((c) => c.standing === "broken")) ?? o.installed[0];
  if (!i) return (
    <div className="as-start">
      <h3>Put rules in force</h3><p>A pack says what agents may do, who checks, and what evidence is needed. At first it only notes what it would have said. Nothing is held up until you say so.</p>
      <Problem words={problem} close={() => setProblem("")} />
      <ul>{[...o.library].sort((a, b) => Number(b.id === "governed-agents") - Number(a.id === "governed-agents")).filter((p, n, all) => all.findIndex((x) => x.id === p.id) === n).map((p) => (
        <li key={p.id}><div><b>{p.title}</b><span>{p.summary}</span></div><button type="button" className={p.id === "governed-agents" ? "is-main" : ""} disabled={!!busy} onClick={() => { setBusy(p.id); ask("assurance.change", { change: { kind: "install", packId: p.id, version: p.version, scope: { kind: "organization", ref: "*" }, mode: "audit", mandatory: false, off: [], profile: p.profiles[0]!.id } }).then(reload, (e: Error) => setProblem(e.message)).finally(() => setBusy("")); }}>{busy === p.id ? "Turning on…" : "Turn on"}</button></li>))}
      </ul>
    </div>
  );
  return (
    <div className="as-split">
      <nav className="as-list" aria-label="Packs in force">
        {o.installed.map((x) => (
          <button key={x.id} type="button" aria-current={x.id === i.id || undefined} onClick={() => setChosen(x.id)}>
            <b>{x.title}</b><span>{x.scope.name ?? x.scope.kind}, {MODE_WORDS[x.mode].toLowerCase()}{x.mandatory ? ", mandatory" : ""}</span><Bar all={x.controls.map((c) => c.standing)} />
          </button>
        ))}
        {o.clashes.length > 0 && <div className="as-clash"><b>Where packs differ</b>{o.clashes.slice(0, 4).map((c) => <p key={c.words}>{c.words}</p>)}{o.clashes.length > 4 && <p>And {o.clashes.length - 4} more.</p>}</div>}
        <button type="button" className="as-quiet" onClick={() => go("packs")}>Add or change a pack</button>
      </nav>
      <PackStanding key={i.id} i={i} o={o} ask={ask} reload={reload} observe={observe} onAt={onAt} go={go} />
    </div>
  );
}
/** One mark for each control, so the shape of a pack can be read without counting. */
function Bar({ all }: { readonly all: readonly string[] }) { const order = ["broken", "due", "noted", "holding", "off"], n = (k: string) => all.filter((x) => x === k).length; return <span className="as-bar" role="img" aria-label={order.filter(n).map((k) => `${n(k)} ${STAND_WORDS[k as "due"].toLowerCase()}`).join(", ")}>{[...all].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((k, x) => <i key={x} className={`is-${k}`} />)}</span>; }

function PackStanding({ i, o, ask, reload, observe, onAt, go }: { readonly i: Installed; readonly o: Overview; readonly ask: Ask; readonly reload: () => void; readonly observe: (id: string) => void; readonly onAt: (at: string) => void; readonly go: (t: Tab) => void }) {
  const [by, setBy] = useState<"controls" | "requirements">("controls"), [open, setOpen] = useState<string>();
  const others = (id: string) => o.installed.flatMap((x) => (x.missing ? [] : x.requirements.filter((r) => r.controls.includes(id) && r.coverage !== "inapplicable").map((r) => ({ pack: x, r }))));
  if (i.missing) return <div className="as-empty" role="alert"><b>This pack's content is missing</b><p>It is in force and cannot be read, so agents ask a person before every step it could speak to.</p></div>;
  const order = ["broken", "due", "noted", "holding", "off"];
  return (
    <section className="as-main" aria-label={i.title}>
      <div className="as-title"><div><h3>{i.title}</h3><p>{i.summary}</p></div>
        <div role="group" aria-label="Show by" className="as-seg">{(["controls", "requirements"] as const).map((k) => <button key={k} type="button" aria-pressed={by === k} onClick={() => setBy(k)}>{k === "controls" ? "What we do" : "What is asked"}</button>)}</div></div>
      {by === "controls" ? (
        <ul className="as-rows">{[...i.controls].sort((a, b) => order.indexOf(a.standing) - order.indexOf(b.standing)).map((c) => (
          <li key={c.id}>
            <button type="button" className="as-row" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? undefined : c.id)}><Dot is={c.standing} /><span><b>{c.title}</b><small>{c.words}</small></span><em>{STAND_WORDS[c.standing]}</em></button>
            {open === c.id && <Control i={i} id={c.id} ask={ask} reload={reload} observe={observe} onAt={onAt} go={go} asked={others(c.id)} />}
          </li>))}
        </ul>
      ) : (
        <ul className="as-rows">{[...i.requirements].map((r) => { const c = r.controls.map((x) => i.controls.find((y) => y.id === x)).filter((x) => !!x); return (
          <li key={r.id}>
            <button type="button" className="as-row" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? undefined : r.id)}><Dot is={r.coverage === "unmapped" || r.coverage === "inapplicable" ? "off" : c.some((x) => x.standing === "broken") ? "broken" : c.some((x) => x.standing === "due") ? "due" : c.some((x) => x.standing === "noted") ? "noted" : "holding"} /><span><b>{r.id}</b><small className="is-text">{r.title}</small></span><em>{COVERAGE_WORDS[r.coverage]}</em></button>
            {open === r.id && <div className="as-more"><p>{r.why}</p>{r.from && <p>Applies from {day(r.from)}. {r.until}</p>}
              {c.length > 0 && <ol className="as-trace" aria-label="What stands for it">{c.map((x) => <li key={x.id}><Dot is={x.standing} /><button type="button" onClick={() => { setBy("controls"); setOpen(x.id); }}>{x.title}</button><small>{x.words}</small></li>)}</ol>}
              {r.url && <a href={r.url} target="_blank" rel="noreferrer">Read it at the source</a>}</div>}
          </li>); })}
        </ul>
      )}
      <footer className="as-foot"><details><summary>Based on {i.sources.map((s) => s.title.split(",")[0]).join(" and ")}</summary>{i.sources.map((s) => <p key={s.id}><b>{s.title}</b> {s.publisher}, {s.version}, {s.date}. {s.licence}. {s.note} {s.url && <a href={s.url} target="_blank" rel="noreferrer">Source</a>}</p>)}</details>{i.limits.map((l) => <p key={l}>{l}</p>)}</footer>
    </section>
  );
}

type WholePack = { readonly pack: { readonly controls: readonly { readonly id: string; readonly words: string; readonly limits?: readonly string[]; readonly rules?: readonly { readonly policy_id: string; readonly description: string }[]; readonly policies?: readonly { readonly id: string; readonly title: string; readonly engines: readonly string[] }[]; readonly questions?: readonly { readonly id: string; readonly title: string }[]; readonly person?: { readonly ask: string; readonly days: number } }[] }; readonly hash: string };
/** One control followed the whole way: what asks for it, what carries it out, and what shows it. */
function Control({ i, id, ask, reload, observe, onAt, go, asked }: { readonly i: Installed; readonly id: string; readonly ask: Ask; readonly reload: () => void; readonly observe: (id: string) => void; readonly onAt: (at: string) => void; readonly go: (t: Tab) => void; readonly asked: readonly { readonly pack: Installed; readonly r: Installed["requirements"][number] }[] }) {
  const [p, setP] = useState<WholePack>(), [words, setWords] = useState(""), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { let on = true; ask<WholePack>("assurance.pack", { id: i.packId, version: i.version }).then((x) => on && setP(x), (e: Error) => on && setProblem(e.message)); return () => { on = false; }; }, [ask, i.packId, i.version]);
  const c = p?.pack.controls.find((x) => x.id === id), s = i.controls.find((x) => x.id === id)!;
  if (!c) return <div className="as-more"><Problem words={problem} />{!problem && <p role="status">Reading…</p>}</div>;
  const Part = ({ name, children }: { readonly name: string; readonly children: ReactNode }) => <div className="as-part"><h4>{name}</h4><div>{children}</div></div>;
  return (
    <div className="as-more">
      <p>{c.words}</p>
      <Part name="Asked by">{asked.length ? <ul className="as-tags">{asked.map(({ pack, r }) => <li key={`${pack.id}/${r.id}`} title={r.title}>{pack.packId === i.packId ? "" : `${pack.title.replace(/ Risk Management Framework| \(.*\)/, "")} `}{r.id}</li>)}</ul> : <p>Nothing in force asks for it.</p>}</Part>
      {(c.rules?.length || c.policies?.length || c.questions?.length) ? <Part name="Carried out by">
        {c.rules?.length ? <p>{[...new Set(c.rules.map((r) => r.description))].join(" ")} <small>{MODE_WORDS[i.mode]} when an agent acts. {c.rules.map((r) => r.policy_id).join(", ")}</small></p> : null}
        {c.policies?.map((x) => <p key={x.id}>{x.title} <small>{x.engines.map((e) => ({ rego: "OPA", lean: "Lean" })[e] ?? e).join(" and ")}</small></p>)}
        {c.questions?.map((x) => <p key={x.id}>{x.title} <small>TLA+</small></p>)}
        <p><small>Pack {i.packId} {i.version}, <code title={i.hash}>{i.hash.slice(7, 19)}</code></small></p>
      </Part> : null}
      <Part name="Shown by">
        {s.proof.length ? <ul className="as-proof">{s.proof.map((x) => <li key={`${x.kind}${x.ref}`}>{x.kind === "person" ? <span>“{x.words}”</span> : <button type="button" onClick={() => { if (x.kind === "verification") onAt(`check:${x.ref}`); else if (x.kind === "decision") onAt(`decision:${x.ref}`); else if (x.kind === "trajectory") observe(x.ref); }} disabled={x.kind === "export"}>{x.words}</button>}<time dateTime={x.at}>{when(x.at)}</time></li>)}</ul> : <p>{s.standing === "holding" ? "It is applied. It has not had to say anything yet." : "Nothing yet."}</p>}
        {c.questions?.length || c.policies?.length ? <button type="button" className="as-small" onClick={() => go("check")}>Check a team</button> : null}
      </Part>
      {c.person && <form className="as-say" onSubmit={(e) => { e.preventDefault(); setBusy(true); setProblem(""); ask("assurance.attest", { installId: i.id, controlId: id, words }).then(() => { setWords(""); reload(); }, (x: Error) => setProblem(x.message)).finally(() => setBusy(false)); }}>
        <label>{c.person.ask}<textarea value={words} onChange={(e) => setWords(e.target.value)} rows={2} required placeholder="Say what is true, and where it can be seen" /></label><div><button type="submit" className="is-main" disabled={busy || !words.trim()}>{busy ? "Keeping it…" : "Keep my answer"}</button><small>Your name and today's date go with it. It counts for {c.person.days} days.</small></div></form>}
      <Problem words={problem} close={() => setProblem("")} />
      {c.limits?.map((l) => <p key={l} className="as-limit">{l}</p>)}
    </div>
  );
}
