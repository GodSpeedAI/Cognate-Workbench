// One piece of work followed from its goal to what was kept. The service works the chain out of the records; this shows it.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Chain, ChainLink, ChainPart, ChainState } from "../../trajectory/chain.ts";
import { Dot } from "./Assurance.tsx";
import { when, type Ask } from "./model.ts";

const NAME: Readonly<Record<ChainPart, string>> = { goal: "Goal", rules: "Rules", work: "Work", evidence: "Evidence", kept: "Kept" };
const DOT: Readonly<Record<ChainState, string>> = { holds: "holding", broken: "broken", open: "due" };
const SAYS: Readonly<Record<ChainState, string>> = { holds: "holds", broken: "does not hold", open: "is still open" };
const HOW: Readonly<Record<Chain["by"][number]["how"], string>> = { agent: "an agent here", "outside agent": "an outside agent", person: "typed by hand", Gauntlet: "in the Gauntlet", checker: "a checker" };
const standing = (c: Chain): string => (c.state === "holds" ? "Holds from end to end" : `${c.state === "broken" ? "Breaks at" : "Open at"} ${NAME[c.stops!].toLowerCase()}`);

function Part({ l }: { readonly l: ChainLink }): ReactNode {
  return <><p>{l.words}</p>{l.missing.filter((m) => m !== l.words).length > 0 && <ul>{l.missing.filter((m) => m !== l.words).map((m, n) => <li key={n}>{m}</li>)}</ul>}</>;
}
const By = ({ c }: { readonly c: Chain }): ReactNode => (c.by.length ? <p className="chain-by">{c.by.map((b) => `${b.name}, ${HOW[b.how]}: ${b.steps} ${b.steps === 1 ? "step" : "steps"}`).join(" · ")}</p> : null);

/** The five parts in one line, for the top of a trajectory. One of them opened says what it rests on. */
export function ChainStrip({ chain }: { readonly chain: Chain }): ReactNode {
  const [open, setOpen] = useState<ChainPart>(), l = chain.links.find((x) => x.part === open);
  useEffect(() => setOpen(undefined), [chain.id]);
  return (
    <section className="chain" aria-label="From goal to what was kept">
      <div className="chain-line">
        <ol>{chain.links.map((x) => <li key={x.part}><button type="button" aria-expanded={open === x.part} aria-controls="chain-part" aria-label={`${NAME[x.part]} ${SAYS[x.state]}`} title={x.words} onClick={() => setOpen(open === x.part ? undefined : x.part)}><Dot is={DOT[x.state]} />{NAME[x.part]}</button></li>)}</ol>
        <p>{chain.words}</p>
      </div>
      <div id="chain-part" hidden={!l}>{l && <><Part l={l} />{l.part === "work" && <By c={chain} />}<small>Fingerprint of the record up to here <code title={l.digest}>{l.digest.slice(0, 12)}</code></small></>}</div>
    </section>
  );
}

/** Every recent piece of work, with where its chain stops. */
export function Chains({ ask, at, moved, observe, onAt }: { readonly at: string | undefined; readonly onAt: (at: string | undefined) => void; readonly ask: Ask; readonly moved: unknown; readonly observe: (id: string) => void }): ReactNode {
  const [a, setA] = useState<{ readonly chains: readonly Chain[]; readonly more: number; readonly unread: number; readonly asOf: string }>(), [problem, setProblem] = useState(""), chosen = at?.startsWith("chain:") ? at.slice(6) : undefined, [again, setAgain] = useState(0);
  // One reading at a time, at most every second and a half. What changes meanwhile is read right after, so a busy stretch is
  // followed and not waited out. What was read before stays on screen.
  const reading = useRef({ on: false, busy: false, again: false, last: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined });
  const follow = useCallback(() => {
    const r = reading.current;
    if (r.busy || r.timer) { r.again = r.busy; return; }
    r.timer = setTimeout(() => {
      r.timer = undefined; r.busy = true; r.last = Date.now();
      ask<NonNullable<typeof a>>("trajectory.chains").then((x) => { if (r.on) { setA(x); setProblem(""); } }, (e: Error) => { if (r.on) setProblem(e.message); }).finally(() => { r.busy = false; if (r.again && r.on) { r.again = false; follow(); } });
    }, Math.max(0, r.last + 1_500 - Date.now()));
  }, [ask]);
  useEffect(() => { const r = reading.current; r.on = true; return () => { r.on = false; clearTimeout(r.timer); r.timer = undefined; }; }, []);
  useEffect(follow, [follow, moved, again]);
  const retry = <button type="button" onClick={() => setAgain((n) => n + 1)}>Try again</button>;
  if (!a) return problem ? <div className="as-empty" role="alert"><b>The work could not be followed</b><p>{problem}</p>{retry}</div> : <div className="as-empty" role="status"><p>Following each piece of work…</p></div>;
  const trouble = problem ? <p role="alert" className="as-problem">This may be out of date. {problem}{retry}</p> : null;
  if (!a.chains.length && a.unread) return <div className="as-empty" role="alert"><b>The work could not be followed</b><p>{a.unread === 1 ? "The records of one piece of work" : `The records of ${a.unread} pieces of work`} could not be read.</p>{retry}</div>;
  if (!a.chains.length) return <div className="as-empty">{trouble}<b>Nothing to follow yet</b><p>Once an agent, an outside agent or you in a terminal has done something, it can be followed here from its goal to what was kept.</p></div>;
  if (chosen && !a.chains.some((x) => x.id === chosen)) return <div className="as-empty">{trouble}<b>This is not among the recent work</b><p>Its trajectory shows the same chain.</p><button type="button" onClick={() => observe(chosen)}>Open the trajectory</button></div>;
  const c = a.chains.find((x) => x.id === chosen) ?? a.chains.find((x) => x.state === "broken") ?? a.chains[0]!;
  return (
    <div className="as-split">
      <nav className="as-list" aria-label="Recent work">
        {a.chains.map((x) => <button key={x.id} type="button" aria-current={x.id === c.id || undefined} onClick={() => onAt(`chain:${x.id}`)}><b>{x.title}</b><span>{standing(x)}</span><span className="as-bar" aria-hidden="true">{x.links.map((l) => <i key={l.part} className={`is-${DOT[l.state]}`} />)}</span></button>)}
        {a.more > 0 && <p>{a.more} older. Open them from Trajectories.</p>}
        {a.unread > 0 && <p role="status">{a.unread} could not be read.</p>}
      </nav>
      <section className="as-main" aria-label="The chain">
        <div className="as-title"><div><h3>{c.title}</h3><p>{c.words}</p></div><div className="as-acts"><button type="button" onClick={() => observe(c.id)}>Open the trajectory</button></div></div>
        {problem && <p className="as-problem" role="alert">This is from {when(a.asOf)}. {problem}{retry}</p>}
        <ol className="chain-parts">{c.links.map((l) => <li key={l.part}><Dot is={DOT[l.state]} /><div><h4>{NAME[l.part]} <span>{SAYS[l.state]}</span></h4><Part l={l} />{l.part === "work" && <By c={c} />}</div><code title={`Fingerprint of the record up to here: ${l.digest}`}>{l.digest.slice(0, 8)}</code></li>)}</ol>
        <p className="as-limit">Worked out from the records at {new Date(a.asOf).toLocaleTimeString()}. Each fingerprint covers its own part and every part above it, so a later change to the record shows.</p>
      </section>
    </div>
  );
}
