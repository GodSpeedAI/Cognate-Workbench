// Institutions: who holds each role, the order of the work, and the cases going through it. Everything shown is what the
// service answered, and every button is a person's own act. A case never moves by itself.
import { useCallback, useEffect, useState } from "react";
import { useCognate } from "@godspeedai/cognate-react";
import type { ExpertState } from "../../experts/types.ts";
import type { Binding, Substrate } from "../../institutions/types.ts";
import { MenuSelect } from "../shell/MenuSelect.tsx";
import { ArrangementView } from "./ArrangementView.tsx";

interface Listed { readonly institutionId: string; readonly title: string; readonly status: string; readonly cases?: number }
interface Step { readonly digest?: string | null; readonly interaction: string; readonly role: string; readonly participant: string; readonly substrate: Substrate; readonly status: string; readonly output: string; readonly verdict: string | null; readonly note: string; readonly assignmentId: string | null; readonly tokens: number | null; readonly answers: readonly string[] }
interface Case { readonly caseId: string; readonly status: "running" | "waiting" | "stopped" | "done"; readonly reason: string; readonly text: string; readonly revision: number; readonly openedAt?: string; readonly ready: boolean; readonly steps: readonly Step[] }
interface View {
  readonly institution: { readonly institutionId: string; readonly title: string; readonly status: "proposed" | "active" | "retired"; readonly revision: number; readonly digest: string; readonly revisions?: readonly { readonly revision: number; readonly bindings: readonly Binding[] }[] };
  readonly plan: {
    readonly roles: readonly { readonly role: string; readonly substrate: Substrate; readonly participant: string; readonly why: string; readonly steps: readonly string[] }[];
    readonly stages: readonly { readonly kind: "team" | "person" | "program" | "institution"; readonly interactions: readonly string[]; readonly when: string | null; readonly teamId?: string }[];
    readonly blockers: readonly string[];
  };
  readonly cases: readonly Case[];
}

const HOLDER: Readonly<Record<Substrate, string>> = { person: "A person", expert: "An Expert", program: "A program", institution: "Another team", unassigned: "Nobody yet" };
const STATUS: Readonly<Record<string, string>> = { proposed: "Not active yet", active: "Active", retired: "Retired" };

/** Orders active and proposed institutions before retired ones while keeping relative order within each group. */
export function orderInstitutions<T extends Listed>(items: readonly T[]): readonly T[] {
  const rank = (s: string) => (s === "retired" ? 1 : 0);
  return [...items].sort((a, b) => rank(a.status) - rank(b.status));
}

/** Formats status, appending a short id suffix when two or more institutions share the same title. */
export function institutionStatusLabel(item: Listed, all: readonly Listed[]): string {
  const status = STATUS[item.status] ?? item.status;
  const dup = all.filter((x) => x.title === item.title).length > 1;
  return dup ? `${status} · #${item.institutionId.slice(-6)}` : status;
}

/** Detail-panel loading state when reading the selected institution. */
export function institutionDetailState(shown: boolean, loadFailed: boolean): "ready" | "failed" | "loading" {
  return shown ? "ready" : loadFailed ? "failed" : "loading";
}
const CASE: Readonly<Record<Case["status"], string>> = { running: "Working", waiting: "Waiting for you", stopped: "Stopped", done: "Done" };
const STEP: Readonly<Record<string, string>> = { pending: "Not yet", waiting: "Waiting for you", working: "Working", done: "Done", skipped: "Skipped", failed: "Did not pass" };
const ANSWER: Readonly<Record<string, string>> = { done: "Done", refused: "Refuse", holds: "It holds", fails: "It does not hold", do: "Do this step", skip: "Skip it" };
const PROGRAM_HELP = "facts.present takes the names of facts. facts.compare takes one comparison, such as amount <= 100.";

/** Facts as typed, one per line. Text stays text: what counts as a number is for the service to say. */
const factsFrom = (typed: string) => Object.fromEntries(typed.split("\n").flatMap((line) => {
  const at = line.indexOf("=");
  if (at < 1) return [];
  const value = line.slice(at + 1).trim();
  return [[line.slice(0, at).trim(), value === "true" || value === "false" ? value === "true" : value]];
}));

export function InstitutionsView({ state, workspaceId, onObserve, onOpenExpert, first, ofTeam, onStanding }: { /** Opens on the institution that made this Team. */ readonly ofTeam?: string; /** The one to open on. */ readonly first?: string; readonly onStanding?: (at: string) => void; readonly state: ExpertState | undefined; readonly workspaceId: string | undefined; readonly onObserve: (trajectoryId: string) => void; readonly onOpenExpert: (expertId: string) => void }) {
  const client = useCognate();
  const [list, setList] = useState<readonly Listed[]>(), [chosen, setChosen] = useState<string | undefined>(first), [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [said, setSaid] = useState(""), [tick, setTick] = useState(0), [loadFailed, setLoadFailed] = useState(false);
  const [adding, setAdding] = useState(false), [title, setTitle] = useState(""), [manifest, setManifest] = useState("");
  const invoke = useCallback(async <T,>(capability: string, input: object): Promise<T> => (await client.invoke(capability, input as never)) as unknown as T, [client]);
  const fail = (e: unknown) => setProblem(e instanceof Error ? e.message : String(e));

  useEffect(() => { let on = true; invoke<{ institutions: Listed[] }>("institution.list", {}).then((r) => { if (!on) return; setList(r.institutions); const made = ofTeam?.replace(/-team-.*$/, ""); const owners = made ? r.institutions.filter((i) => i.institutionId.startsWith(made)) : []; /* When two could be meant, the person picks. */ if (owners.length === 1) setChosen((now) => now ?? owners[0]!.institutionId); }, (e) => on && fail(e)); return () => { on = false; }; }, [invoke, tick, ofTeam, state?.revision]);
  // Asked again when work moves (the Experts records change) and after each act here.
  useEffect(() => {
    if (!chosen) return;
    let on = true;
    setLoadFailed(false);
    invoke<View>("institution.read", { institutionId: chosen }).then((r) => { if (on) { setLoadFailed(false); setView(r); } }, (e) => { if (on) { setLoadFailed(true); fail(e); } });
    return () => { on = false; };
  }, [invoke, chosen, tick, state?.revision]);

  const act = async (capability: string, input: object, done: string) => {
    setBusy(true); setProblem(""); setSaid("");
    try { const result = await invoke<{ institutionId?: string }>(capability, input); setSaid(done); return result; }
    catch (e) { fail(e); return undefined; }
    finally { setBusy(false); setTick((n) => n + 1); }
  };
  const add = async () => {
    let parsed: unknown;
    try { parsed = JSON.parse(manifest); } catch { setProblem("That is not a readable institution.json file."); return; }
    const made = await act("institution.propose", { title, manifest: parsed, bindings: [] }, "Added. Choose who holds each role.");
    if (made?.institutionId) { setChosen(made.institutionId); setAdding(false); setTitle(""); setManifest(""); }
  };
  const shown = view && view.institution.institutionId === chosen ? view : undefined;

  const ordered = list ? orderInstitutions(list) : undefined;
  const detailState = institutionDetailState(Boolean(shown), loadFailed);

  return (
    <div className="experts-layout">
      <aside className="experts-roster" aria-label="Institutions">
        <div className="experts-roster-heading"><h2>Institutions</h2><button type="button" className="global-panel-btn" aria-expanded={adding} onClick={() => setAdding(!adding)}>Add</button></div>
        {!ordered ? <p className="experts-empty">Loading institutions…</p> : ordered.length === 0 ? <p className="experts-empty">No institutions yet. Add one from a reviewed institution.json file.</p> : (
          <ul className="experts-list">{ordered.map((i) => <li key={i.institutionId}><button type="button" className={i.institutionId === chosen ? "experts-row selected" : "experts-row"} aria-pressed={i.institutionId === chosen} onClick={() => { if (i.institutionId === chosen) setTick((n) => n + 1); setChosen(i.institutionId); setLoadFailed(false); setProblem(""); setSaid(""); setAdding(false); }}><span>{i.title}</span><small>{institutionStatusLabel(i, ordered)}{typeof i.cases === "number" ? ` · ${i.cases} ${i.cases === 1 ? "case" : "cases"}` : ""}</small></button></li>)}</ul>
        )}
      </aside>
      <div className="experts-detail">
        {problem && <p role="alert" className="experts-notice error">{problem}</p>}
        {said && !problem && <p role="status" className="experts-notice">{said}</p>}
        {adding ? (
          <section className="experts-section inst-form" aria-label="Add an institution">
            <h2>Add an institution</h2>
            <p className="experts-muted">Paste a reviewed institution.json. Nothing is made until you activate it.</p>
            <label>Name<input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} /></label>
            <label>institution.json<textarea rows={10} value={manifest} onChange={(e) => setManifest(e.target.value)} /></label>
            <div className="experts-actions"><button type="button" className="global-panel-btn primary" disabled={busy || !title.trim() || !manifest.trim()} onClick={() => void add()}>{busy ? "Adding…" : "Add"}</button></div>
          </section>
        ) : !chosen ? <p className="experts-empty">Choose an institution to see who holds each role and how its work goes.</p>
          : detailState === "failed" ? <div className="experts-empty"><p>Could not load this institution.</p><button type="button" className="global-panel-btn" onClick={() => { setProblem(""); setLoadFailed(false); setTick((n) => n + 1); }}>Try again</button></div>
          : detailState === "loading" ? <p className="experts-empty">Loading this institution…</p>
          : <One {...(onStanding ? { onStanding } : {})} view={shown!} state={state} workspaceId={workspaceId} busy={busy} act={act} onObserve={onObserve} onOpenExpert={onOpenExpert} />}
      </div>
    </div>
  );
}

type Act = (capability: string, input: object, done: string) => Promise<unknown>;

function One({ view, state, workspaceId, busy, act, onObserve, onOpenExpert, onStanding }: { readonly onStanding?: (at: string) => void; readonly onOpenExpert: (expertId: string) => void; readonly view: View; readonly state: ExpertState | undefined; readonly workspaceId: string | undefined; readonly busy: boolean; readonly act: Act; readonly onObserve: (trajectoryId: string) => void }) {
  const { institution, plan, cases } = view, institutionId = institution.institutionId;
  const [editing, setEditing] = useState<Binding>();
  const [text, setText] = useState(""), [facts, setFacts] = useState(""), [doneWhen, setDoneWhen] = useState("");
  const held = (role: string): Binding => {
    const now = institution.revisions?.find((r) => r.revision === institution.revision)?.bindings.find((b) => b.role === role);
    const shown = plan.roles.find((r) => r.role === role)!;
    return now ?? { role, substrate: shown.substrate, participant: shown.participant, instructions: "", reason: "" };
  };
  /** Another kind of holder has other instructions; going back to the present kind brings the present ones back. */
  const holderKind = (role: string, substrate: Substrate): Binding => (substrate === held(role).substrate ? held(role) : { role, substrate, participant: editing?.participant ?? "", instructions: "", reason: "" });
  const open = async () => {
    const done = doneWhen.split("\n").map((l) => l.trim()).filter(Boolean);
    if (await act("institution.open_case", { institutionId, facts: factsFrom(facts), text, ...(done.length ? { doneWhen: done } : {}), ...(workspaceId ? { workspaceId } : {}) }, "Case opened.")) { setText(""); setFacts(""); setDoneWhen(""); }
  };
  return (
    <>
      <section className="experts-section">
        <div className="experts-section-head">
          <div><p className="experts-eyebrow">{STATUS[institution.status]} · version {institution.revision}</p><h2>{institution.title}</h2></div>
          <div className="experts-actions">
            {institution.status === "proposed" && <button type="button" className="global-panel-btn primary" disabled={busy || plan.blockers.length > 0} onClick={() => void act("institution.activate", { institutionId, expectedDigest: institution.digest }, "Activated.")}>Activate</button>}
            {institution.status === "active" && onStanding && <button type="button" className="global-panel-btn" onClick={() => onStanding(`team:${institutionId}`)}>Standing responsibilities</button>}
            {institution.status !== "retired" && <button type="button" className="global-panel-btn" disabled={busy} onClick={() => void act("institution.retire", { institutionId }, "Retired.")}>Retire</button>}
          </div>
        </div>
        {plan.blockers.length > 0 && <div className="experts-blocker"><p>This cannot be activated yet:</p><ul>{plan.blockers.map((b) => <li key={b}>{b}</li>)}</ul></div>}
      </section>

      <section className="experts-section" aria-label="Who holds each role">
        <h3>Who holds each role</h3>
        <ul className="inst-rows">{plan.roles.map((r) => (
          <li key={r.role}>
            <div><b>{r.role}</b><span>{r.substrate === "unassigned" ? "Nobody holds this role yet" : `${HOLDER[r.substrate]}: ${r.participant}`}</span><small>{r.steps.join(", ")}</small></div>
            {institution.status !== "retired" && <button type="button" className="global-panel-btn" aria-expanded={editing?.role === r.role} onClick={() => setEditing(editing?.role === r.role ? undefined : held(r.role))}>Change</button>}
            {editing?.role === r.role && (
              <div className="inst-form">
                <MenuSelect variant="field" placement="down" ariaLabel={`Who holds ${r.role}`} value={editing.substrate} onPick={(v) => setEditing(holderKind(r.role, v as Substrate))} options={(Object.keys(HOLDER) as Substrate[]).map((v) => ({ value: v, label: HOLDER[v] }))} />
                {editing.substrate !== "unassigned" && <>
                  <label>{editing.substrate === "program" ? "Program name" : "Name"}<input maxLength={100} value={editing.participant} onChange={(e) => setEditing({ ...editing, participant: e.target.value })} /></label>
                  <label>{editing.substrate === "program" ? "What it checks" : "Instructions (optional)"}<textarea rows={2} maxLength={2000} value={editing.instructions} onChange={(e) => setEditing({ ...editing, instructions: e.target.value })} /></label>
                  {editing.substrate === "program" && <p className="experts-muted">{PROGRAM_HELP}</p>}
                </>}
                <div className="experts-actions"><button type="button" className="global-panel-btn primary" disabled={busy} onClick={() => void act("institution.rebind", { institutionId, role: r.role, binding: editing, expectedRevision: institution.revision }, "Changed. Cases already open keep who they started with.").then((ok) => { if (ok) setEditing(undefined); })}>Save</button>
                  {institution.status === "active" && <button type="button" className="global-panel-btn" disabled={busy} onClick={() => void act("institution.rebind", { institutionId, role: r.role, binding: editing, expectedRevision: institution.revision, openCases: "move" }, "Changed, also for the cases already open.").then((ok) => { if (ok) setEditing(undefined); })}>Save, also for open cases</button>}</div>
              </div>
            )}
          </li>
        ))}</ul>
      </section>

      <section className="experts-section" aria-label="Order of work">
        <h3>Order of work</h3>
        <p className="experts-muted">A stage starts when what it waits for is done, so several can be under way at once.</p>
        <ol className="inst-stages">{plan.stages.map((s, n) => {
          const team = s.teamId ? state?.teams[s.teamId] : undefined;
          return (
            <li key={s.interactions.join()}>
              <b>{`Stage ${n + 1}: ${s.interactions.join(", ")}`}</b>
              <small>{s.kind === "team" ? "Experts" : s.kind === "person" ? "A person" : s.kind === "institution" ? "Another team" : "A program"}{s.when ? `, only when ${s.when}` : ""}</small>
              {team && state && <ArrangementView fixed team={team} state={state} busy={busy} onObserve={onObserve} onCheck={() => {}} onSave={() => Promise.resolve()} onOpenExpert={onOpenExpert} />}
            </li>
          );
        })}</ol>
      </section>

      <section className="experts-section" aria-label="Cases">
        <h3>Cases</h3>
        {institution.status === "active" && (
          <div className="inst-form">
            <label>What is this case about?<textarea rows={2} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} /></label>
            <label>Facts, one per line as name = value<textarea rows={2} value={facts} onChange={(e) => setFacts(e.target.value)} /></label>
            <label>Done when (optional, one per line)<textarea rows={2} value={doneWhen} onChange={(e) => setDoneWhen(e.target.value)} /></label>
            <div className="experts-actions"><button type="button" className="global-panel-btn primary" disabled={busy || !text.trim()} onClick={() => void open()}>Open a case</button></div>
          </div>
        )}
        {cases.length === 0 && <p className="experts-empty">{institution.status === "active" ? "No cases yet." : "Cases can be opened once this is active."}</p>}
        {(() => {
          const latestCaseId = cases.length > 1
            ? cases.reduce((best, cur) => {
                const bt = best.openedAt ? Date.parse(best.openedAt) : Number.NEGATIVE_INFINITY;
                const ct = cur.openedAt ? Date.parse(cur.openedAt) : Number.NEGATIVE_INFINITY;
                if (Number.isFinite(ct) && Number.isFinite(bt)) return ct >= bt ? cur : best;
                if (Number.isFinite(ct)) return cur;
                return best;
              }, cases[cases.length - 1]!).caseId
            : undefined;
          return [...cases].reverse().map((c) => <CaseView key={c.caseId} c={c} latest={c.caseId === latestCaseId} institutionId={institutionId} busy={busy} act={act} onObserve={onObserve} live={institution.status === "active"} />);
        })()}
      </section>
    </>
  );
}

function CaseView({ c, latest, institutionId, busy, act, onObserve, live }: { readonly c: Case; readonly latest?: boolean; readonly institutionId: string; readonly busy: boolean; readonly act: Act; readonly onObserve: (trajectoryId: string) => void; readonly live: boolean }) {
  const [note, setNote] = useState(""), [more, setMore] = useState("");
  const at = { institutionId, caseId: c.caseId };
  const stamp = c.openedAt ? ` · ${c.openedAt.slice(0, 16).replace("T", " ")} UTC` : "";
  return (
    <article className="inst-case" data-latest={latest ? "true" : undefined}>
      <header><b>{c.text.slice(0, 120)}</b><small>{latest ? "Latest · " : ""}{CASE[c.status]} · version {c.revision}{stamp}</small></header>
      {c.reason && <p role="status">{c.reason}</p>}
      {live && c.status === "stopped" && (
        <div className="inst-form">
          <label>Facts to add, one per line as name = value (optional)<textarea rows={2} value={more} onChange={(e) => setMore(e.target.value)} /></label>
          <div className="experts-actions"><button type="button" className="global-panel-btn" disabled={busy} onClick={() => void act("institution.advance", { ...at, ...(more.trim() ? { facts: factsFrom(more) } : {}) }, "Trying again.").then((ok) => { if (ok) setMore(""); })}>Try again</button></div>
        </div>
      )}
      {live && (c.status === "running" || (c.status === "waiting" && (c.ready || c.steps.some((s) => s.status === "working")))) && <p>{c.ready ? "The Team has finished." : "The Team is working."} <button type="button" className="global-panel-btn" disabled={busy} onClick={() => void act("institution.advance", at, "Up to date.")}>{c.ready ? "Continue" : "Check for results"}</button></p>}
      <ul className="inst-rows">{c.steps.map((s) => (
        <li key={s.interaction}>
          <div><b>{s.interaction}</b><span>{s.substrate === "unassigned" ? "Nobody holds this role yet" : s.participant}</span><small>{STEP[s.status]}{s.verdict ? (s.verdict === "holds" ? ", it holds" : ", it does not hold") : ""}{s.tokens ? `, ${s.tokens} tokens` : ""}</small></div>
          {(s.output || s.note) && <p>{s.output || s.note}</p>}
          {s.assignmentId && <button type="button" className="global-panel-btn" onClick={() => onObserve(`assignment:${s.assignmentId}`)}>See how it was done</button>}
          {live && s.answers.length > 0 && c.status !== "stopped" && (
            <div className="inst-form">
              <label>Note<input maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} /></label>
              <div className="experts-actions">{s.answers.map((a) => <button key={a} type="button" className="global-panel-btn" disabled={busy} onClick={() => void act("institution.decide", { ...at, interaction: s.interaction, decision: a, note, ...(s.digest ? { expectedDigest: s.digest } : {}) }, "Recorded.").then((ok) => { if (ok) setNote(""); })}>{ANSWER[a]}</button>)}</div>
            </div>
          )}
        </li>
      ))}</ul>
    </article>
  );
}
