// How a Team works, drawn once: as it is set up, and with the work now going through it. What is drawn is what the service
// keeps to, and it is checked here by the same rule the service uses. A line never stands for something nobody enforces.
import { MenuSelect } from "../shell/MenuSelect.tsx";
import { useMemo, useState } from "react";
import type { Assignment, Expert, ExpertState, Team } from "../../experts/types.ts";
import { changePart, filledBy, findPart, freshId, inWords, isGroup, movePart, partsIn, PATTERNS, progress, readArrangement, roundsOf, TEMPLATES, type Arrangement, type GroupPart, type Part, type Pattern } from "../../experts/arrangement.ts";
import { WorkActions } from "../observatory/WorkActions.tsx";

const PATTERN: Readonly<Record<Pattern, string>> = { lead: "The lead chooses", sequence: "One after another", parallel: "At the same time", debate: "Debate", verify: "Work, then check" };
const STATUS: Readonly<Record<Assignment["status"], string>> = { queued: "Next", running: "Working", waiting: "Waiting", completed: "Done", "reconciliation-required": "Returned", failed: "Failed", cancelled: "Stopped" };
const DOT: Readonly<Record<Assignment["status"], string>> = { queued: "waiting", running: "running", waiting: "running", completed: "done", "reconciliation-required": "done", failed: "failed", cancelled: "stopped" };
const CHANGES = new Set(["edit", "bash", "run_code"]);

/** Cannot be the name of a part, so a specialist called Lead is never taken for the lead. */
const LEAD = "@lead";
export function ArrangementView({ team, state, busy, onSave, onObserve, onCheck, onOpenExpert, fixed }: {
  /** Shown only: whoever owns this Team sets how it works. */
  readonly fixed?: boolean;
  readonly team: Team; readonly state: ExpertState; readonly busy: boolean;
  readonly onSave: (arrangement: Arrangement | null) => Promise<unknown>;
  readonly onObserve: (trajectoryId: string) => void;
  /** Puts this Team, or the work shown, to the rules and their checkers. */
  readonly onCheck: (at: string) => void;
  readonly onOpenExpert: (expertId: string) => void;
}) {
  const [draft, setDraft] = useState<Arrangement | null>(), [picked, setPicked] = useState<string>(), [watch, setWatch] = useState<string>();
  const specialists = team.members.filter((m) => m.role === "specialist").map((m) => m.expertId), lead = team.members.find((m) => m.role === "orchestrator")?.expertId;
  const objectives = useMemo(() => Object.values(state.conversations).filter((c) => c.scope === "team" && c.teamId === team.id).sort((a, b) => ((b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""))).flatMap((c) => c.assignmentIds.map((id) => state.assignments[id]!).filter((a) => a && !a.parentId).reverse()).slice(0, 30), [state, team.id]);
  // Work under way is shown without asking; otherwise the drawing is the design.
  const live = watch === "design" ? undefined : objectives.find((a) => a.id === watch) ?? objectives.find((a) => ["queued", "running", "waiting"].includes(a.status));
  const editing = draft !== undefined, saved = team.arrangement ?? null, plan = editing ? draft : live ? live.arrangement?.plan ?? null : saved;
  const free: Arrangement = { id: "work", pattern: "lead", parts: specialists.map((expertId) => ({ id: expertId, expertId })) }, shown = plan ?? free;
  const under = live && !editing ? (state.conversations[live.conversationId]?.assignmentIds ?? []).flatMap((id) => state.assignments[id] ?? []).filter((a) => a.parentId === live.id && (a.parentAttempt ?? 1) === live.attempt) : [];
  const wrong = useMemo(() => { if (!draft) return ""; try { readArrangement(draft, team.members); return ""; } catch (e) { return e instanceof Error ? e.message : String(e); } }, [draft, team.members]);
  const now = live && plan && !editing ? progress(plan, under) : undefined, open = new Set(now?.open.map((o) => o.step.split("/").at(-1)));
  const name = (id: string) => state.experts[id]?.name ?? id;
  const held = (partId: string, expertId: string) => (plan ? filledBy(partId, under) : (() => { const a = under.findLast((x) => x.expertId === expertId); return a && { a, round: 1 }; })());
  const chosen = picked ? findPart(shown, picked) : undefined, set = (next: Arrangement | null) => setDraft(next);
  const chosenWork = picked === LEAD ? live : chosen && !isGroup(chosen) ? held(chosen.id, chosen.expertId)?.a : undefined;

  const draw = (part: Part, depth: number): React.ReactNode => {
    if (!isGroup(part)) {
      const e: Expert | undefined = state.experts[part.expertId], got = held(part.id, part.expertId), a = got?.a, member = team.members.find((m) => m.expertId === part.expertId);
      const can = (e?.definition.tools ?? []).filter((x) => team.tools.includes(x) && member?.tools.includes(x));
      return (
        <button key={part.id} type="button" className={`arr-expert${picked === part.id ? " is-picked" : ""}${a ? ` is-${DOT[a.status]}` : ""}`} aria-pressed={picked === part.id} onClick={() => setPicked(picked === part.id ? undefined : part.id)}>
          <b>{name(part.expertId)}</b>
          <span>{part.brief || e?.definition.specialization || ""}</span>
          <small>{live && !editing ? (a ? <><i className={`tj-dot is-${DOT[a.status]}`} aria-hidden="true" />{a.verdict ? (a.verdict === "holds" ? "It holds" : "It does not hold") : STATUS[a.status]}{got!.round > 1 ? `, round ${got!.round}` : ""}</> : open.has(part.id) && plan ? "Can start now" : "Not yet") : can.some((x) => CHANGES.has(x)) ? "Can change files" : "Can only look"}</small>
        </button>
      );
    }
    const last = part.parts.length - 1;
    return (
      <div key={part.id} className={`arr-group p-${part.pattern}${depth === 0 ? " is-top" : ""}${picked === part.id ? " is-picked" : ""}`} role="group" aria-label={PATTERN[part.pattern]}>
        <button type="button" className="arr-name" aria-pressed={picked === part.id} disabled={!editing} onClick={() => setPicked(picked === part.id ? undefined : part.id)}>{plan ? PATTERN[part.pattern] : "The lead chooses who does what"}</button>
        <div className="arr-parts">{part.parts.map((p, n) => <div key={p.id} className="arr-part">{n > 0 && <span className="arr-join" aria-hidden="true">{part.pattern === "sequence" || part.pattern === "verify" ? <svg viewBox="0 0 28 12"><path d="M0 6h26M21 1l5 5-5 5" /></svg> : part.pattern === "debate" ? <svg viewBox="0 0 12 28"><path d="M6 1v26M1 6l5-5 5 5M1 22l5 5 5-5" /></svg> : null}</span>}{draw(p, depth + 1)}{part.pattern === "verify" && n === last && <em>{`If it does not hold, again. Up to ${roundsOf(part)} ${roundsOf(part) === 1 ? "round" : "rounds"}.`}</em>}</div>)}</div>
        {part.pattern === "debate" && <em>{`${roundsOf(part)} rounds. From the second on, everyone has read the others.`}</em>}
      </div>
    );
  };
  const turns = partsIn(shown).some((p) => (state.experts[p.expertId]?.definition.tools ?? []).some((x) => CHANGES.has(x)));

  return (
    <section className="arr" aria-label="How this Team works">
      <header>
        <h3>How this Team works</h3>
        {objectives.length > 0 && !editing && <MenuSelect variant="field" placement="down" ariaLabel="Show" value={live ? live.id : "design"} onPick={(v) => { setWatch(v); setPicked(undefined); }} options={[{ value: "design", label: "As set up" }, ...objectives.map((a) => ({ value: a.id, label: `${a.purpose.replace(/\s+/g, " ").slice(0, 60)} (${STATUS[a.status].toLowerCase()})`, group: "At work" }))]} />}
        {live && !editing && <button type="button" className="global-panel-btn" onClick={() => onObserve(`assignment:${live.id}`)}>See its trajectory</button>}
        {!fixed && !editing && specialists.length > 0 && <button type="button" className="global-panel-btn" onClick={() => onCheck(live ? `work:${live.id}` : `team:${team.id}`)}>{live ? "Check this work" : "Check it"}</button>}
        {!fixed && !editing && !live && <button type="button" className="global-panel-btn" disabled={busy || specialists.length === 0} onClick={() => { setDraft(saved); setPicked(undefined); }}>{saved ? "Change" : "Arrange"}</button>}
        {editing && <><button type="button" className="global-panel-btn" onClick={() => { setDraft(undefined); setPicked(undefined); }}>Discard</button><button type="button" className="global-panel-btn primary" disabled={busy || !!wrong || draft === saved} onClick={() => void onSave(draft).then(() => { setDraft((now) => (now === draft ? undefined : now)); setPicked(undefined); }, () => {})}>{busy ? "Saving…" : "Save"}</button></>}
      </header>
      {editing && (
        <div className="arr-templates"><button type="button" aria-pressed={draft === null} onClick={() => set(null)}><b>The lead chooses</b><span>The lead decides who does what, as it goes.</span></button>{TEMPLATES.map((t) => <button key={t.id} type="button" disabled={specialists.length < t.needs} title={specialists.length < t.needs ? `Needs ${t.needs} Specialists` : undefined} onClick={() => { set(t.make(specialists)); setPicked(undefined); }}><b>{t.name}</b><span>{specialists.length < t.needs ? `Needs ${t.needs} Specialists.` : t.why}</span></button>)}</div>
      )}
      <div className="arr-canvas">
        <button type="button" className={`arr-expert is-lead${picked === LEAD ? " is-picked" : ""}`} aria-pressed={picked === LEAD} onClick={() => setPicked(picked === LEAD ? undefined : LEAD)}><b>{lead ? name(lead) : "No lead yet"}</b><span>Takes the objective, gives out the work, answers you</span><small>{live && !editing ? <><i className={`tj-dot is-${DOT[live.status]}`} aria-hidden="true" />{live.humanDecision ? (live.humanDecision.decision === "accepted" ? "Accepted" : "Sent back") : STATUS[live.status]}</> : "Lead"}</small></button>
        <span className="arr-join" aria-hidden="true"><svg viewBox="0 0 28 12"><path d="M0 6h26M21 1l5 5-5 5" /></svg></span>
        {draw(shown, 0)}
      </div>
      {wrong && <p role="alert" className="experts-notice error">{wrong}.</p>}
      {now?.stuck && live && ["queued", "running", "waiting"].includes(live.status) && <p role="status" className="experts-notice">{now.stuck}.</p>}
      <p className="experts-muted">{plan ? `The service keeps to this: a step whose turn has not come is refused.${turns ? " Those who can change files take turns, so they never overwrite each other." : ""} At most ${team.limits.maxConcurrentRuns} work at once.` : "The lead can give work to any Specialist here, in any order. Arrange the Team to set an order or require a check."}</p>

      {editing && chosen && <PartEditor part={chosen} whole={shown} specialists={specialists} name={name} set={set} pick={setPicked} />}
      {!editing && picked && (chosen && !isGroup(chosen) || picked === LEAD) && (
        <div className="arr-picked">
          <h4>{name(picked === LEAD ? lead ?? "" : (chosen as { expertId: string }).expertId)}</h4>
          {chosenWork?.handoff && <p>{chosenWork.handoff.failures[0] ?? chosenWork.handoff.output.slice(0, 400)}</p>}
          {chosenWork && <WorkActions key={`${chosenWork.id}/${chosenWork.attempt}`} assignment={chosenWork} state={state} />}
          <div className="tj-acts">{chosenWork && live && <button type="button" onClick={() => onObserve(`assignment:${live.id}`)}>See the trajectory</button>}<button type="button" onClick={() => onOpenExpert(picked === LEAD ? lead ?? "" : (chosen as { expertId: string }).expertId)}>Open the Expert</button></div>
        </div>
      )}
      {plan && <p className="tj-sr">{inWords(plan, name)}</p>}
    </section>
  );
}

function PartEditor({ part, whole, specialists, name, set, pick }: { readonly part: Part; readonly whole: Arrangement; readonly specialists: readonly string[]; readonly name: (id: string) => string; readonly set: (next: Arrangement) => void; readonly pick: (id: string | undefined) => void }) {
  const top = part.id === whole.id, add = (to: GroupPart) => { const expertId = specialists.find((s) => !partsIn(to).some((p) => p.expertId === s)) ?? specialists[0]!, id = freshId(whole, name(expertId)); set(changePart(whole, to.id, (g) => ({ ...(g as GroupPart), parts: [...(g as GroupPart).parts, { id, expertId }] }))); pick(id); };
  return (
    <div className="arr-picked" role="group" aria-label="Selected part">
      {isGroup(part) ? (
        <>
          <div className="arr-pick"><span aria-hidden="true">These parts work</span><MenuSelect variant="field" placement="down" ariaLabel="These parts work" value={part.pattern} onPick={(v) => set(changePart(whole, part.id, (g) => { const { rounds: _rounds, ...rest } = g as GroupPart; return { ...rest, pattern: v }; }))} options={PATTERNS.map((p) => ({ value: p, label: PATTERN[p] }))} /></div>
          {(part.pattern === "debate" || part.pattern === "verify") && <label>Rounds at most<input type="number" min={1} max={5} value={roundsOf(part)} onChange={(e) => { const rounds = Number(e.target.value); set(changePart(whole, part.id, (g) => ({ ...(g as GroupPart), rounds }))); }} /></label>}
          <div className="tj-acts"><button type="button" onClick={() => add(part)}>Add a part</button>{!top && <button type="button" onClick={() => { set(changePart(whole, part.id, () => undefined)); pick(undefined); }}>Take out</button>}</div>
        </>
      ) : (
        <>
          <div className="arr-pick"><span aria-hidden="true">Expert</span><MenuSelect variant="field" placement="down" ariaLabel="Expert" value={part.expertId} onPick={(v) => set(changePart(whole, part.id, (p) => ({ ...p, expertId: v }) as Part))} options={specialists.map((s) => ({ value: s, label: name(s) }))} /></div>
          <label className="is-wide">What they do here<input maxLength={2000} value={part.brief ?? ""} placeholder="Leave empty to let the lead say it" onChange={(e) => set(changePart(whole, part.id, (p) => ({ ...p, brief: e.target.value }) as Part))} /></label>
          <div className="tj-acts">
            <button type="button" onClick={() => set(movePart(whole, part.id, -1))}>Earlier</button><button type="button" onClick={() => set(movePart(whole, part.id, 1))}>Later</button>
            <button type="button" onClick={() => { const id = freshId(whole, "group"); set(changePart(whole, part.id, (p) => ({ id, pattern: "sequence", parts: [p] }))); pick(id); }}>Put in a group</button>
            <button type="button" onClick={() => { set(changePart(whole, part.id, () => undefined)); pick(undefined); }}>Take out</button>
          </div>
        </>
      )}
    </div>
  );
}

/** What an Expert has done, and what others found when they looked. Counts of records, not a grade. */
export function ExpertRecord({ expert, state, onObserve }: { readonly expert: Expert; readonly state: ExpertState; readonly onObserve: (trajectoryId: string) => void }) {
  const mine = Object.values(state.assignments).filter((a) => a.expertId === expert.id), root = (a: Assignment): Assignment => { let x = a; for (let n = 0; x.parentId && state.assignments[x.parentId] && n < 6; n++) x = state.assignments[x.parentId]!; return x; };
  const looks = Object.values(state.assignments).filter((a) => a.verdict && a.reviews && state.assignments[a.reviews]?.expertId === expert.id), held = looks.filter((a) => a.verdict === "holds").length;
  const work = [...new Map(mine.map((a) => [root(a).id, root(a)])).values()].reverse(), accepted = work.filter((a) => a.humanDecision?.decision === "accepted").length, failed = mine.filter((a) => a.status === "failed" || a.handoff?.disposition === "failed").length;
  return (
    <section className="arr-record" aria-label="Work so far">
      <h3>Work so far</h3>
      {mine.length === 0 ? <p className="experts-empty">No work yet, so nothing is known about how well this Expert does.</p> : <>
        <p>{[`${mine.length} ${mine.length === 1 ? "assignment" : "assignments"}`, `${accepted} ${accepted === 1 ? "objective" : "objectives"} accepted by you`, failed ? `${failed} failed` : "", looks.length ? `Checked by others ${looks.length} ${looks.length === 1 ? "time" : "times"}: held ${held}, did not hold ${looks.length - held}` : "Never checked by another Expert"].filter(Boolean).join(". ")}.</p>
        <ul>{work.slice(0, 8).map((a) => <li key={a.id}><button type="button" onClick={() => onObserve(`assignment:${a.id}`)}><i className={`tj-dot is-${DOT[a.status]}`} aria-hidden="true" /><span>{a.purpose.replace(/\s+/g, " ").slice(0, 110)}</span><small>{a.humanDecision?.decision === "accepted" ? "Accepted" : STATUS[a.status]}</small></button></li>)}</ul>
      </>}
    </section>
  );
}
