// Puts a team, real work, a model or a pack's example to real checkers. What was made, evaluated, explored and proven are told
// apart wherever an answer is shown, and what the tool itself wrote is always one press away.
import { useEffect, useMemo, useState } from "react";
import type { ExpertState } from "../../experts/types.ts";
import type { Subject, TraceStep } from "../../assurance/types.ts";
import type { Target } from "../../assurance/verify.ts";
import type { CheckRow } from "../../assurance/standing.ts";
import type { ToolStatus } from "../../assurance/tools.ts";
import { LEVEL_WORDS, STANDING_WORDS } from "../../assurance/words.ts";
import { downloadBytes } from "../download.ts";
import { Dot, Problem } from "./Assurance.tsx";
import { when, type Ask, type Check, type Overview } from "./model.ts";

const TOOL_FOR: Readonly<Record<string, readonly string[]>> = { rego: ["domainforge", "opa"], lean: ["domainforge", "lean"], tla: ["domainforge", "java", "tlc"], alloy: ["domainforge", "java", "alloy"], cedar: ["domainforge", "cedar"], kg: ["domainforge"], none: ["domainforge"] };
const DOT: Readonly<Record<string, string>> = { holds: "holding", made: "noted", violated: "broken", failed: "broken", open: "due", unsupported: "due", unavailable: "due", "over-budget": "due", stopped: "due" };
const PLAN = ["tla", "lean", "rego"], DONE = ["rego", "lean"];
const key = (s: Subject): string => (s.kind === "file" ? `file:${s.path}` : `${s.kind}:${s.id}`);

/** What a checker said, as the canvas shows it beside the work it is about. */
export function CheckItem({ c, onOpen }: { readonly c: CheckRow; readonly onOpen: (at: string) => void }) { return <div className="obs-kept-item"><small>{c.tool?.name ?? c.target}, {LEVEL_WORDS[c.level].toLowerCase()}</small><b><Dot is={DOT[c.standing] ?? "off"} /> {c.words}</b><p>{c.subjectName}, {when(c.at)}</p><button type="button" onClick={() => onOpen(`check:${c.id}`)}>See how</button></div>; }

export function Checks({ o, state, ask, at, onAt, observe, reload, workspaceId }: { readonly o: Overview; readonly state: ExpertState | undefined; readonly ask: Ask; readonly at: string | undefined; readonly onAt: (at: string | undefined) => void; readonly observe: (id: string) => void; readonly reload: () => void; readonly workspaceId: string | undefined }) {
  const teams = Object.values(state?.teams ?? {}).filter((t) => t.members.length > 1), work = Object.values(state?.assignments ?? {}).filter((a) => !a.parentId && a.teamId && a.handoff).slice(-12).reverse();
  const packs = o.library.filter((p, n, all) => all.findIndex((x) => x.id === p.id) === n), first = o.installed[0]?.packId ?? "governed-agents";
  const [subject, setSubject] = useState(at && /^(team|work):/.test(at) ? at : teams[0] ? `team:${teams[0].id}` : "pack:"), [packId, setPackId] = useState(first), [path, setPath] = useState(""), [target, setTarget] = useState(""), [busy, setBusy] = useState<string>(), [problem, setProblem] = useState(""), [offer, setOffer] = useState<{ readonly targets: readonly Target[]; readonly engine: string }>(), [opened, setOpened] = useState<Check>();
  useEffect(() => { let on = true; ask<{ targets: Target[]; engine: string }>("assurance.targets").then((x) => on && setOffer(x), () => {}); return () => { on = false; }; }, [ask, o.tools]);
  const id = at?.startsWith("check:") ? at.slice(6) : undefined;
  useEffect(() => { if (!id || opened?.id === id) return; let on = true; ask<{ check: Check }>("assurance.check", { id }).then((r) => on && setOpened(r.check), (e: Error) => on && setProblem(e.message)); return () => { on = false; }; }, [id, ask, opened?.id]);
  useEffect(() => { if (at && /^(team|work):/.test(at)) { setSubject(at); setTarget(""); setOpened(undefined); } }, [at]);
  const about = useMemo((): Subject => { const [kind, ref] = [subject.slice(0, subject.indexOf(":")), subject.slice(subject.indexOf(":") + 1)]; return kind === "file" ? { kind, workspaceId: workspaceId ?? "", path } : { kind: kind as "team", id: ref || packId }; }, [subject, packId, path, workspaceId]);
  const happened = about.kind === "work", wanted = target ? [target] : happened ? DONE : PLAN, missing = [...new Set(wanted.flatMap((t) => TOOL_FOR[offer?.targets.find((x) => x.format === t)?.check ?? t] ?? []))].map((t) => o.tools.find((x) => x.id === t)).filter((t): t is ToolStatus => !!t && (t.state === "missing" || t.state === "not-here"));
  const latest = o.checks.filter((c) => key(c.subject) === key(about.kind === "pack" || about.kind === "counter" ? { kind: about.kind, id: packId } : about)), chosen = offer?.targets.find((t) => t.format === target);
  const run = async (): Promise<void> => {
    setProblem(""); let worst: Check | undefined;
    try { for (const t of wanted) { setBusy(offer?.targets.find((x) => x.format === t)?.title ?? t); const { check } = await ask<{ check: Check }>("assurance.verify", { subject: about, target: t, packId }); if (!worst || (worst.standing !== "violated" && (check.standing === "violated" || (worst.standing === "holds" && check.standing !== "holds")))) worst = check; } } catch (e) { setProblem((e as Error).message); }
    setBusy(undefined); if (worst) { setOpened(worst); onAt(`check:${worst.id}`); } reload();
  };
  const install = async (): Promise<void> => { setProblem(""); try { for (const t of missing) { setBusy(`Installing ${t.title}`); await ask("assurance.tool", { id: t.id }); } } catch (e) { setProblem((e as Error).message); } setBusy(undefined); reload(); };
  const asked = !!at && /^(team|work):/.test(at), list = latest.length || asked ? latest : o.checks, shown = opened && (!id || opened.id === id) ? opened : undefined;
  return (
    <div className="as-check">
      <form className="as-ask" onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <label className="as-field">Look at<select value={subject} onChange={(e) => { setSubject(e.target.value); setTarget(""); }}>
          {teams.length > 0 && <optgroup label="How a team is arranged">{teams.map((t) => <option key={t.id} value={`team:${t.id}`}>{t.name}</option>)}</optgroup>}
          {work.length > 0 && <optgroup label="What really happened">{work.map((a) => <option key={a.id} value={`work:${a.id}`}>{a.purpose.replace(/\s+/g, " ").slice(0, 70)}</option>)}</optgroup>}
          <optgroup label="Examples"><option value="pack:">One that keeps the rules</option><option value="counter:">One that breaks them</option></optgroup>
          {workspaceId && <option value="file:">A .sea model in this workspace</option>}</select></label>
        {about.kind === "file" && <label className="as-field">File<input value={path} onChange={(e) => setPath(e.target.value)} placeholder="domain/model.sea" required /></label>}
        <label className="as-field">Rules from<select value={packId} onChange={(e) => setPackId(e.target.value)}>{packs.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}</select></label>
        <label className="as-field">Turned into<select value={target} onChange={(e) => setTarget(e.target.value)}><option value="">{happened ? "Rego and Lean" : "TLA+, Lean and Rego"}</option>{[...new Set(offer?.targets.map((t) => t.family))].map((f) => <optgroup key={f} label={f}>{offer!.targets.filter((t) => t.family === f).map((t) => <option key={t.format} value={t.format}>{t.title}</option>)}</optgroup>)}</select></label>
        {missing.length ? <button type="button" className="is-main" disabled={!!busy || missing.some((t) => t.state === "not-here")} onClick={() => void install()}>{busy ?? `Install ${missing.length === 1 ? missing[0]!.title : `${missing.length} checkers`} (${missing.reduce((n, t) => n + t.megabytes, 0)} MB)`}</button> : <button type="submit" className="is-main" disabled={!!busy}>{busy ? `${busy}…` : "Check it"}</button>}
      </form>
      {missing.length > 0 && !busy && <p className="as-limit">{missing.map((t) => `${t.title} ${t.version} from ${t.from ?? "its maker"}, ${t.licence}`).join(". ")}. Each is compared with a known hash before it is used, and runs without network.</p>}
      {chosen && <TargetNote t={chosen} />}
      <Problem words={problem} close={() => setProblem("")} />
      <div className="as-split">
        <nav className="as-list" aria-label="Checks">
          {list.length ? list.map((c) => <Line key={c.id} c={c} on={c.id === shown?.id} pick={() => onAt(`check:${c.id}`)} />) : <p>Nothing was checked yet.</p>}
          <p className="as-limit">{o.budget.spentToday} of {o.budget.secondsPerDay} seconds used today</p>
        </nav>
        {shown ? <Answer key={shown.id} c={shown} observe={observe} /> : <div className="as-empty">{busy ? <p role="status">{busy}…</p> : <><b>{list.length ? "Pick a check" : "Can it go wrong?"}</b><p>TLA+ tries every order in which things can be handed over. Lean proves rules or shows they fail. OPA evaluates them on what it is given.</p></>}</div>}
      </div>
    </div>
  );
}
const Line = ({ c, on, pick }: { readonly c: CheckRow; readonly on: boolean; readonly pick: () => void }) => <button type="button" aria-current={on || undefined} onClick={pick}><b><Dot is={DOT[c.standing] ?? "off"} />{c.tool?.name ?? c.target}: {STANDING_WORDS[c.standing].toLowerCase()}</b><span>{c.subjectName}, {when(c.at)}</span></button>;
const TargetNote = ({ t }: { readonly t: Target }) => <div className="as-note"><p>{t.says} {t.keeps.length > 0 && `Keeps ${t.keeps.join("; ")}.`}</p>{t.loses.length > 0 && <p>Does not carry {t.loses.join("; ")}.</p>}<p>{t.check === "none" ? "Files are made. Nothing here checks them." : `Checked by ${{ rego: "OPA", lean: "Lean", tla: "TLC", alloy: "Alloy", cedar: "Cedar", kg: "DomainForge" }[t.check]}.`}{t.status && ` DomainForge calls this form ${t.status}.`}</p></div>;

function Answer({ c, observe }: { readonly c: Check; readonly observe: (id: string) => void }) {
  const views = [["answer", "Answer"], ["model", "Model"], ...(c.files.length ? [["files", `Files (${c.files.length})`]] : []), ...(c.output ? [["output", "What the tool wrote"]] : [])] as [string, string][];
  const [view, setView] = useState("answer"), [file, setFile] = useState(c.files.find((f) => /Question|Policies\.lean|policies\.rego|\.cedar$|\.als$/.test(f.path))?.path ?? c.files[0]?.path), at = c.files.find((f) => f.path === file);
  return (
    <section className="as-main" aria-label="Answer">
      <div className="as-title"><div><h3><Dot is={DOT[c.standing] ?? "off"} />{c.words}</h3><p>{c.subjectName}. <b>{LEVEL_WORDS[c.level]}</b>{c.tool ? `, ${c.tool.name} ${c.tool.version}` : ""}, {(c.ms / 1000).toFixed(1)} seconds, {when(c.at)}</p></div><div className="as-acts"><button type="button" onClick={() => observe(`check:${c.id}`)}>Open the trajectory</button></div></div>
      <div className="as-seg" role="group" aria-label="Show">{views.map(([k, name]) => <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)}>{name}</button>)}</div>
      {view === "answer" ? <>
        {c.steps && <Steps steps={c.steps} />}
        {c.propositions.length > 0 && <ul className="as-rows">{c.propositions.map((p) => <li key={p.id}><div className="as-row is-flat"><Dot is={DOT[p.standing] ?? "off"} /><span><b>{p.title}</b><small>{p.words}</small></span><em>{STANDING_WORDS[p.standing]}</em></div></li>)}</ul>}
        {c.limits.map((l) => <p key={l} className="as-limit">{l}</p>)}
      </> : view === "model" ? <><pre>{c.model}</pre><p className="as-limit">{c.modelHash}</p></>
        : view === "files" ? <><label className="as-field">File<select value={file} onChange={(e) => setFile(e.target.value)}>{c.files.map((f) => <option key={f.path}>{f.path}</option>)}</select></label>{at?.text !== undefined ? <pre>{at.text}</pre> : <p>This file is too large to keep in the record. Its hash is kept.</p>}{at && <p className="as-limit">{at.bytes.toLocaleString()} bytes, {at.hash} {at.text !== undefined && <button type="button" onClick={() => downloadBytes(at.path.split("/").at(-1)!, new TextEncoder().encode(at.text), "text/plain")}>Save</button>}</p>}</>
        : <><pre>{c.output}</pre><p className="as-limit">{c.outputBytes.toLocaleString()} bytes, unchanged up to what is kept. {c.outputHash}</p></>}
    </section>
  );
}

/** The way it goes wrong, one handover at a time. */
function Steps({ steps }: { readonly steps: readonly TraceStep[] }) {
  const [n, setN] = useState(steps.length - 1), s = steps[n]!, what = steps.findLast((x) => x.moved)?.moved?.what ?? "", who = [...new Set(steps.map((x) => x.held[what]).filter((x) => x !== undefined))];
  return (
    <figure className="as-steps" aria-label="How it goes wrong">
      <ol style={{ gridTemplateColumns: `repeat(${who.length}, minmax(0, 1fr))` }}>{who.map((name) => { const at = steps.findIndex((x) => x.held[what] === name); return <li key={name} className={s.held[what] === name ? "is-here" : at <= n ? "is-past" : ""}><button type="button" onClick={() => setN(at)} aria-label={`Step ${at + 1}: ${steps[at]!.words}`} aria-current={s.held[what] === name ? "step" : undefined}><i aria-hidden="true">{s.held[what] === name ? what : ""}</i><b>{name}</b></button></li>; })}</ol>
      <figcaption><button type="button" disabled={n === 0} onClick={() => setN(n - 1)}>Back</button><span aria-live="polite">Step {n + 1} of {steps.length}. {s.words}</span><button type="button" disabled={n === steps.length - 1} onClick={() => setN(n + 1)}>Next</button></figcaption>
    </figure>
  );
}
