// Standing responsibilities: what the teams look after by themselves, and what waits for a person. Everything here is read from
// the same records Horizon reads, through the same capabilities, and every button is one act on them. The page decides nothing
// and keeps nothing of its own but where a person is looking.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { errorText } from "../../workbench/data.ts";
import { useInspector } from "../../shell/Inspector.tsx";
import { MenuSelect } from "../../shell/MenuSelect.tsx";
import { changeWords, DutyView, useTeam } from "./DutyView.tsx";
import { Form } from "./Form.tsx";
import { Need, type Act } from "./Need.tsx";
import { lostContact, useStanding } from "./records.ts";
import { age, listNames, matterWords, needWords, sentence, stateOf, STATES, stateWords, when, type Duty, type Matter, type State, type Terms } from "./words.ts";

const LOST = "Workbench could not be reached, so nobody can say yet whether that arrived. It is not sent again by itself. This page reads the records again and shows what is so.";
const DENIED = /permission|not permitted|not allowed|forbidden|unauthori[sz]ed|denied/i;
const has = (words: string, ...texts: readonly (string | undefined)[]): boolean => { const all = texts.join(" ").toLowerCase(); return words.toLowerCase().split(/\s+/).every((w) => all.includes(w)); };

/** `at`: a matter, a responsibility, `new`, `changes`, `change:` and `team:` with an id. Nothing means what comes first. */
export function Standing({ at, onAt, observe, openTeam, workspaceId }: { readonly at: string | undefined; readonly onAt: (at: string | undefined) => void; readonly observe: (trajectoryId: string) => void; readonly openTeam: (institutionId: string | undefined) => void; readonly workspaceId: string | undefined }) {
  const { now, ask, read } = useStanding(true), { matters, duties, teams = [], resources, changes = [] } = now;
  const [busy, setBusy] = useState(false), [said, setSaid] = useState(""), [trouble, setTrouble] = useState("");
  const [find, setFind] = useState(""), [only, setOnly] = useState<State | "all">("all");
  // What an answer led to has its own place: never above the next question, which would read as if it were about that one.
  const [answered, setAnswered] = useState("");
  useEffect(() => { if (at) setAnswered(""); }, [at]);
  // Somebody who went elsewhere while an answer was on its way is not pulled back from there.
  const moved = useRef(0);
  // Nothing on this page is ever "in focus" beside it, so that panel would only take room. It comes back on leaving.
  const beside = useRef(useInspector());
  useEffect(() => { const was = beside.current; if (!was.open || was.overlay || (was.tab ?? "context") !== "context") return; was.closeInspector(); return () => was.openInspector("context"); }, []);
  const root = useRef<HTMLDivElement>(null), acted = useRef(false), held = useRef<string>(undefined);
  const teamName = useCallback((id: string) => teams.find((t) => t.institutionId === id)?.title ?? "another team", [teams]);
  const asked = useMemo(() => { const by = new Map<string, Matter[]>(); for (const m of matters ?? []) if (m.mandateId) by.set(m.mandateId, [...(by.get(m.mandateId) ?? []), m]); return by; }, [matters]);
  const from = at?.startsWith("team:") ? at.slice(5) : undefined;
  useEffect(() => { if (from && teams.length) { setFind(teamName(from)); setOnly("all"); onAt(undefined); } }, [from, teams, teamName, onAt]);

  /** The responsibility a matter is about, when its own words do not name it. */
  const called = (m: Matter): string | undefined => { const t = duties?.find((d) => d.mandateId === m.mandateId)?.terms.title; return t === m.title ? undefined : t; };
  const state = (d: Duty): State => stateOf(d, asked.has(d.mandateId));
  const needs = (matters ?? []).filter((m) => (only === "all" || only === "waiting") && has(find, matterWords(m).name, m.title, m.institution, m.asks, needWords(m), called(m)));
  // Over everything that is open, so a name does not change with what is searched for.
  const names = listNames(matters ?? []);
  const rank = (d: Duty): number => STATES.findIndex(([k]) => k === state(d));
  // Ended ones are kept out of the way until they are asked for.
  const shown = (duties ?? []).filter((d) => (only === "all" ? d.status !== "ended" : state(d) === only) && has(find, d.terms.title, d.institution, d.terms.direction, stateWords(d, asked.has(d.mandateId)))).toSorted((a, b) => rank(a) - rank(b) || a.terms.title.localeCompare(b.terms.title, undefined, { numeric: true }));
  const picked = at && !from ? at : undefined, stays = held.current !== undefined && (needs.some((m) => m.id === held.current) || shown.some((d) => d.mandateId === held.current));
  // What comes first is chosen once. A new matter must not take the place of the one whose button is about to be pressed.
  const first = stays ? held.current : needs[0]?.id ?? shown[0]?.mandateId, here = picked ?? first;
  useEffect(() => { held.current = picked ? undefined : first; }, [picked, first]);
  const matter = matters?.find((m) => m.id === here);
  const changing = here?.startsWith("change:mandate-") ? here.slice(7) : undefined;
  const duty = duties?.find((d) => d.mandateId === (changing ?? here));
  const { team, problem: teamProblem } = useTeam(ask, duty?.institutionId, duties);
  const count = (s: State): number => (duties ?? []).filter((d) => state(d) === s).length;

  const act: Act = async (capability, input, done) => {
    setBusy(true); setSaid(""); setTrouble(""); setAnswered(""); acted.current = true;
    const was = moved.current;
    try { await ask(capability, input); await read(); if (capability !== "institution.answer") setSaid(done); else if (was === moved.current) setAnswered(done); return true; }
    catch (e) {
      const words = errorText(e);
      await read();
      setTrouble(!words || lostContact(words) ? LOST : `That was not done. ${sentence(words)} What you see now is what is on record.`);
      return false;
    } finally { setBusy(false); }
  };
  const go = (to: string | undefined): void => { setSaid(""); setTrouble(""); setAnswered(""); moved.current++; onAt(to); };
  const propose = async (terms: Terms & { readonly institutionId: string }, why: string): Promise<boolean> => {
    const was = changing ? duty : undefined;
    if (was && was.status !== "proposed") {
      const { institutionId: _, ...now } = terms, old = was.terms as unknown as Record<string, unknown>, patch = Object.fromEntries(Object.entries({ ...now, expiresAt: now.expiresAt }).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(k === "expiresAt" ? was.expiresAt : old[k])));
      const from = moved.current, ok = await act("mandate.manage", { mandateId: was.mandateId, action: "revise", terms: patch, why }, `${terms.title} was changed. The words before stay on record.`);
      // Saved either way. Someone who has gone to another one in the meantime stays there.
      if (ok && from === moved.current) onAt(was.mandateId);
      return ok;
    }
    // The answer names the new one, so that a person lands on what they are to read over.
    let made = "";
    const from = moved.current;
    setBusy(true); setSaid(""); setTrouble(""); acted.current = true;
    try {
      made = (await ask<{ mandateId: string }>("mandate.propose", terms)).mandateId;
      if (was) await ask("mandate.manage", { mandateId: was.mandateId, action: "end" });
      await read(); setSaid(was ? "Proposed with the new words. The proposal before was taken back." : "Proposed. Read it over, then start it."); if (from === moved.current) onAt(made);
      return true;
    } catch (e) {
      const words = errorText(e);
      await read();
      setTrouble(!words || lostContact(words) ? `${LOST} What you wrote is still here.` : made ? `The new proposal is on record, but the one before could not be taken back. ${sentence(words)} End it yourself.` : `It was not proposed. ${sentence(words)} What you wrote is still here.`);
      if (made && from === moved.current) onAt(made);
      return false;
    } finally { setBusy(false); }
  };

  // A button that did its work is gone with what it was about, and the keyboard would start over at the top of the page.
  useEffect(() => {
    if (busy || !acted.current) return;
    acted.current = false;
    if (document.activeElement && document.activeElement !== document.body && root.current?.contains(document.activeElement) && !(document.activeElement as HTMLButtonElement).disabled) return;
    const heading = [...(root.current?.querySelectorAll<HTMLElement>(".st-detail h3, .as-head h2") ?? [])].reverse().find((h) => h.offsetParent !== null);
    heading?.focus({ preventScroll: true });
  }, [busy, here, answered]);
  const opened = useRef(picked);
  useEffect(() => {
    if (opened.current === picked) return;
    opened.current = picked;
    // Where only one of the two fits, opening one thing goes to it, and leaving it goes back to where it stood in the list.
    const narrow = root.current?.querySelector<HTMLElement>(".st-back")?.offsetParent != null;
    if (picked === "new" || picked?.startsWith("change:mandate-") || (picked && narrow)) root.current?.querySelector<HTMLElement>(".st-detail h3")?.focus();
  }, [picked]);

  const waiting = matters?.length ?? 0;
  // While the records cannot be read nobody knows what waits, and a summary that says "nothing" would be a guess.
  const why = lostContact(now.problem) ? "Workbench could not be reached." : sentence(now.problem);
  const denied = DENIED.test(now.problem);
  const summary = now.problem ? "What waits for you cannot be told right now" : !duties || !matters ? "Reading the records…" : [waiting ? `${waiting} ${waiting === 1 ? "matter needs" : "matters need"} you` : "Nothing needs you", ...STATES.flatMap(([k, words]) => (k !== "waiting" && k !== "ended" && count(k) ? [`${count(k)} ${words.toLowerCase()}`] : []))].join(" · ");
  const rows = [...needs.map((m) => m.id), ...shown.map((d) => d.mandateId)], stop = here && rows.includes(here) ? here : rows[0];
  const move = (e: KeyboardEvent<HTMLElement>) => {
    const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-row]")], n = all.indexOf(e.target as HTMLButtonElement), to = e.key === "ArrowDown" ? n + 1 : e.key === "ArrowUp" ? n - 1 : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -1;
    if (n < 0 || to < 0 || !all[to]) return;
    e.preventDefault(); all[to]!.focus();
  };
  const none = duties?.length === 0 && waiting === 0;
  const detail = answered ? <div className="as-empty st-answered"><h3 tabIndex={-1}>Answered</h3><p role="status">{answered}</p><button type="button" onClick={() => setAnswered("")}>{waiting ? "See what still needs you" : "See what there is"}</button></div>
    : here === "new" ? <Form teams={teams} workspaceId={workspaceId} ask={ask} busy={busy} teamName={teamName} save={propose} cancel={() => go(undefined)} />
    : changing && duty ? <Form key={changing} duty={duty} teams={teams} workspaceId={workspaceId} ask={ask} busy={busy} teamName={teamName} save={propose} cancel={() => go(duty.mandateId)} />
    : here === "changes" ? <section aria-label="Proposed changes"><h3 tabIndex={-1}>What teams asked to change</h3><p className="st-quiet">A team can only ask. These are on record, newest first.</p><ul className="as-rows st-log">{changes.map((c) => <li key={c.id}><b>{c.target?.title ?? c.by.title}</b> <small>{c.by.title}, {when(c.at)}</small><p>{changeWords(c)}</p>{c.because && <p className="st-quiet">{sentence(c.because)}</p>}</li>)}</ul></section>
    : matter ? <Need key={matter.id} m={matter} duty={duties?.find((d) => d.mandateId === matter.mandateId)} busy={busy} act={async (...a) => { const was = moved.current, ok = await act(...a); if (ok && was === moved.current) onAt(undefined); return ok; }} observe={observe} teamName={teamName}>
        {matter.mandateId && duties?.some((d) => d.mandateId === matter.mandateId) ? <p><button type="button" className="st-link" onClick={() => go(matter.mandateId!)}>See the responsibility</button></p> : matter.institutionId ? <p><button type="button" className="st-link" onClick={() => openTeam(matter.institutionId)}>See the team</button></p> : null}
      </Need>
    : duty ? <DutyView key={duty.mandateId} d={duty} matters={asked.get(duty.mandateId) ?? []} team={team} teamProblem={teamProblem} resources={resources} changes={changes} busy={busy} act={(...a) => { if (!picked) onAt(duty.mandateId); return act(...a); }} observe={observe} teamName={teamName} onChange={() => go(`change:${duty.mandateId}`)} openTeam={openTeam} />
    : picked && now.problem ? <div className="as-empty"><h3 tabIndex={-1}>This cannot be read right now</h3><p>Workbench has not read the records again. It may still be waiting or at work.</p><button type="button" onClick={() => go(undefined)}>See what there is</button></div>
    : picked ? <div className="as-empty"><h3 tabIndex={-1}>This is settled or has ended</h3><p>It is not among what is waiting or at work now. Its record is kept.</p><button type="button" onClick={() => go(undefined)}>See what there is</button></div>
    : <p className="st-quiet">Nothing here has these words. <button type="button" className="st-link" onClick={() => { setFind(""); setOnly("all"); }}>Show all</button></p>;

  return (
    <div className="as st" ref={root} data-open={picked || answered ? "" : undefined} aria-busy={busy}>
      <header className="as-head st-head">
        <div><h2 tabIndex={-1}>Standing responsibilities</h2>{/* What an act led to stands where the summary was, so that nothing below it moves under the pointer. */}<p role="status" data-said={said ? "" : undefined}>{busy ? "Putting it on record…" : said || summary}</p>
          {duties?.some((d) => d.status === "active" || d.state === "working") && <small className="st-closing">Teams work only while Workbench is open. Closing it stops the work; it carries on when you start Workbench again.</small>}</div>
        {duties && !none && here !== "new" && <div className="as-acts"><button type="button" onClick={() => go("new")}>New</button></div>}
      </header>
      {trouble && <p className="as-problem" role="alert">{trouble}<button type="button" onClick={() => { setTrouble(""); void read(); }}>Look again</button></p>}
      {now.problem && duties && !trouble && <p className="as-problem" role="alert">This was read {age(new Date(now.at!).toISOString())} and may be out of date. {why} Nothing was changed. It is asked for again by itself.<button type="button" onClick={() => void read()}>Look again</button></p>}
      {!duties || !matters ? (now.problem
        ? <div className="as-empty" role="alert"><b>{denied ? "You are not permitted to see these records" : "The records could not be read"}</b><p>{why} Nothing was changed, and work goes on as it was.</p><button type="button" onClick={() => void read()}>Try again</button></div>
        : <div className="as-split" role="status" aria-label="Reading the records"><div className="as-list st-wait" aria-hidden="true">{[0, 1, 2, 3].map((n) => <i key={n} />)}</div><div className="as-main st-wait" aria-hidden="true"><i /><i /><i /></div></div>)
        : none && here !== "new" ? <div className="as-empty"><b>Nothing is looked after yet</b><p>A standing responsibility is something a team keeps an eye on for you, such as a check each morning or each time a folder changes. It opens a case when there is something to do, inside limits you set.</p>
          {teams.some((t) => t.status === "active") ? <button type="button" className="is-main" onClick={() => go("new")}>Propose one</button> : <><p>A team has to be at work first.</p><button type="button" className="is-main" onClick={() => openTeam(undefined)}>Set up a team</button></>}</div>
        : <div className="as-split st-split">
          <nav className="as-list" aria-label="Standing responsibilities" onKeyDown={move}>
            <div className="st-find"><input type="search" aria-label="Find a responsibility" placeholder="Find" value={find} onChange={(e) => { setFind(e.target.value); setAnswered(""); if (picked) onAt(undefined); }} />
              <MenuSelect variant="field" placement="down" ariaLabel="Show" value={only} options={[{ value: "all", label: "All" }, ...STATES.filter(([k]) => k === only || k === "waiting" || count(k)).map(([k, l]) => ({ value: k, label: l }))]} onPick={(k) => { setOnly(k as State | "all"); setAnswered(""); if (picked) onAt(undefined); }} /></div>
            {needs.length > 0 && <h3>Needs You <span className="as-count">{needs.length}</span></h3>}
            {needs.map((m) => <button key={m.id} type="button" data-row tabIndex={m.id === stop ? 0 : -1} aria-current={m.id === here || undefined} onClick={() => go(m.id)}><b><i className="as-dot is-due" aria-hidden="true" /><span>{names.get(m.id)}</span></b><span>{[needWords(m), matterWords(m).about, called(m) ?? m.institution].filter(Boolean).join(" · ")}</span></button>)}
            {shown.length > 0 && needs.length > 0 && <h3>Looked after</h3>}
            {shown.map((d) => <button key={d.mandateId} type="button" data-row tabIndex={d.mandateId === stop ? 0 : -1} aria-current={d.mandateId === (changing ?? here) || undefined} onClick={() => go(d.mandateId)}><b><i className={`as-dot ${DOT[state(d)]}`} aria-hidden="true" /><span>{d.terms.title}</span></b><span>{stateWords(d, asked.has(d.mandateId)).replace(" until something happens", "")} · {d.institution}</span></button>)}
            {rows.length === 0 && <p>{!find && only === "all" ? "Nothing is looked after now. Ended ones are under Show." : "Nothing here has these words."}</p>}
            {changes.length > 0 && <button type="button" className="as-quiet" aria-current={here === "changes" || undefined} onClick={() => go("changes")}>What teams asked to change</button>}
          </nav>
          <div className="as-main st-detail"><button type="button" className="st-link st-back" onClick={() => go(undefined)}>Back to the list</button>{detail}</div>
        </div>}
    </div>
  );
}
const DOT: Readonly<Record<State, string>> = { waiting: "is-due", proposed: "is-noted", held: "is-due", working: "is-holding", dormant: "is-off", paused: "is-off", ended: "is-off" };
