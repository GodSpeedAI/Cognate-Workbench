// Proposes a standing responsibility, or new terms for one. What a person has to think about comes first; the limits have
// starting values, are said in one line, and open when somebody wants others.
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useProjection } from "@godspeedai/cognate-react";
import { MenuSelect } from "../../shell/MenuSelect.tsx";
import { bindingsOf, useTeam, type Ask } from "./DutyView.tsx";
import type { Team } from "./records.ts";
import { DAYS, day, readable, sentence, spoken, watchWords, type Duty, type Terms, type Watch } from "./words.ts";

/** The calendar day where the person is, which is what the date field says. */
const localDay = (at: Date | string | number): string => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const inDays = (days: number): string => localDay(Date.now() + days * 86_400_000);
const NAME = "[A-Za-z0-9][A-Za-z0-9_.:\\/\\-]*";
interface Draft { team: string; title: string; direction: string; serves: string; owner: string; trigger: string; time: string; weekday: string; minutes: string; source: string; event: string; other: string; outcome: string; done: string; open: string; perDay: string; tokens: string; payment: string; intervene: string; endWhen: string; evidence: string; ends: string; resource: string; amount: string; priority: string; workspace: string; now: boolean; why: string; /** The person has written the name, so it no longer follows what it looks after. */ named?: boolean }
/** The first thing said about what it looks after, cut at a word, as a name to start from. */
const nameFrom = (direction: string): string => { const first = direction.trim().split(/[.!?;](?=\s|$)|\n/)[0]!.trim(); return first.length <= 60 ? first : first.slice(0, 61).replace(/\s+\S*$/, "").slice(0, 60); };
/** Words not sent yet outlive the page, so that looking something up elsewhere loses nothing. */
const drafts = new Map<string, Draft>();
const blank = (team: string, workspace: string): Draft => ({ team, title: "", direction: "", serves: "", owner: "", trigger: "daily", time: "09:00", weekday: "1", minutes: "60", source: "", event: "", other: "", outcome: "settled", done: "", open: "1", perDay: "5", tokens: "200000", payment: "0", intervene: "risk = high", endWhen: "settled >= 1000", evidence: "evidence_recorded = true", ends: inDays(90), resource: "", amount: "1", priority: "0", workspace, now: false, why: "" });
function draftOf(d: Duty): Draft {
  const t = d.terms, w = t.watches[0], base = { ...blank(d.institutionId, t.workspaceId), title: t.title, direction: t.direction, serves: `${t.serves.kind}:${t.serves.name}`, owner: t.owner, done: t.doneWhen.join("\n"), open: String(t.limits.open), perDay: String(t.limits.perDay), tokens: String(t.limits.tokens), payment: t.limits.payment === undefined ? "" : String(t.limits.payment), intervene: t.intervene ?? "", endWhen: t.endWhen ?? "", evidence: t.evidence ?? "", ends: localDay(d.expiresAt), resource: t.claims[0]?.resource ?? "", amount: String(t.claims[0]?.amount ?? 1), priority: String(t.priority), now: t.startNow, named: true };
  if (t.watches.length !== 1 || !w) return { ...base, trigger: "same" };
  if (w.kind === "repository") return { ...base, trigger: "folder", minutes: String(w.everyMinutes) };
  if (w.kind === "calendar") return w.recurrence.kind === "daily" ? { ...base, trigger: "daily", time: w.recurrence.time } : w.recurrence.kind === "weekly" && w.recurrence.weekdays.length === 1 ? { ...base, trigger: "weekly", time: w.recurrence.time, weekday: String(w.recurrence.weekdays[0]) } : { ...base, trigger: "same" };
  return w.when ? { ...base, trigger: "same" } : w.source.startsWith("institution:") ? { ...base, trigger: "team", other: w.source.slice("institution:".length), outcome: w.type } : { ...base, trigger: "event", source: w.source, event: w.type };
}

/** `duty`: the one whose terms are changed. Without it a new one is proposed. */
export function Form({ duty, teams, workspaceId, ask, busy, teamName, save, cancel, first }: { readonly duty?: Duty | undefined; readonly first?: string | undefined; readonly teams: readonly Team[]; readonly workspaceId: string | undefined; readonly ask: Ask; readonly busy: boolean; readonly teamName: (id: string) => string; readonly save: (terms: Terms & { readonly institutionId: string }, why: string) => Promise<boolean>; readonly cancel: () => void }) {
  const working = teams.filter((t) => t.status === "active"), key = duty?.mandateId ?? "new", folders = (useProjection("workspaces") ?? []).filter((r) => r.key.startsWith("record/")).map((r) => r.value as unknown as { readonly id: string; readonly title?: string });
  const [v, setV] = useState<Draft>(() => drafts.get(key) ?? (duty ? draftOf(duty) : blank(working.find((t) => t.institutionId === first)?.institutionId ?? working[0]?.institutionId ?? "", workspaceId ?? "")));
  useEffect(() => { drafts.set(key, v); }, [key, v]);
  const [again, setAgain] = useState(0), { team, problem } = useTeam(ask, v.team || undefined, again), people = team ? bindingsOf(team).filter((b) => b.substrate === "person") : [], others = teams.filter((t) => t.institutionId !== v.team && t.status !== "retired");
  const serves = team ? [...team.manifest.policies.map((p) => ["policy", p.name] as const), ...(team.manifest.measures ?? []).map((m) => ["measure", m.name] as const), ...team.manifest.interactions.map((i) => ["step", i.id] as const)] : [];
  // What was picked for another team is no choice here.
  const servesNow = serves.some(([k, n]) => `${k}:${n}` === v.serves) ? v.serves : serves[0] ? `${serves[0][0]}:${serves[0][1]}` : "", ownerNow = people.some((p) => p.role === v.owner) ? v.owner : people[0]?.role ?? "", otherNow = others.some((t) => t.institutionId === v.other) ? v.other : others[0]?.institutionId ?? "", folderNow = folders.some((f) => f.id === v.workspace) ? v.workspace : folders[0]?.id ?? "";
  const set = (name: keyof Draft, value: string | boolean) => setV((was) => ({ ...was, [name]: value, ...(name === "title" ? { named: value !== "" } : name === "direction" && !was.named ? { title: nameFrom(value as string) } : {}) }));
  const text = (label: string, name: keyof Draft, more: { readonly type?: string; readonly min?: string | number; readonly max?: string | number; readonly length?: number; readonly pattern?: string; readonly hint?: string; readonly need?: boolean } = {}): ReactNode => <label className="as-field">{label}<input type={more.type ?? "text"} required={more.need !== false} min={more.min} max={more.max} maxLength={more.length} pattern={more.pattern} title={more.pattern ? "One word, with no spaces" : undefined} placeholder={more.hint} value={v[name] as string} onChange={(e) => set(name, e.target.value)} /></label>;
  const area = (label: string, name: keyof Draft, rows: number, hint?: string): ReactNode => <label className="as-field">{label}<textarea required rows={rows} maxLength={2000} placeholder={hint} value={v[name] as string} onChange={(e) => set(name, e.target.value)} /></label>;
  const pick = (label: string, value: string, options: readonly (readonly [string, string])[], onPick: (v: string) => void): ReactNode => <div className="as-field"><span aria-hidden="true">{label}</span><MenuSelect variant="field" placement="down" ariaLabel={label} value={value} options={options.map(([k, l]) => ({ value: k, label: l }))} onPick={onPick} /></div>;
  if (!duty && working.length === 0) return <p>A team has to be at work before it can look after anything. Set one up under Experts &amp; Teams, Institutions.</p>;
  // A time already set counts where it was set; editing something else does not move it.
  const set0 = duty?.terms.watches[0], zone = set0?.kind === "calendar" && set0.recurrence.kind !== "once" ? set0.recurrence.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const watch = (): readonly Watch[] => v.trigger === "same" ? duty!.terms.watches : [v.trigger === "daily" ? { kind: "calendar", recurrence: { kind: "daily", time: v.time, timezone: zone } }
    : v.trigger === "weekly" ? { kind: "calendar", recurrence: { kind: "weekly", time: v.time, timezone: zone, weekdays: [Number(v.weekday)] } }
    : v.trigger === "folder" ? { kind: "repository", everyMinutes: Number(v.minutes) }
    : v.trigger === "event" ? { kind: "event", source: v.source.trim(), type: v.event.trim(), when: null }
    : { kind: "event", source: `institution:${otherNow}`, type: v.outcome, when: null }] as Watch[];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const [kind, ...name] = servesNow.split(":"), claims = [...(v.resource.trim() ? [{ resource: v.resource.trim(), amount: Number(v.amount) }] : []), ...(duty?.terms.claims.slice(1) ?? [])];
    // The last day counts whole, unless the end was not touched: then the moment on record stays.
    const expiresAt = duty && v.ends === localDay(duty.expiresAt) ? duty.expiresAt : new Date(`${v.ends}T23:59:00`).toISOString();
    void save({ ...(duty?.terms ?? { facts: {}, failuresBeforePause: 2 }), institutionId: v.team, title: v.title.trim(), direction: v.direction.trim(), serves: { kind: kind as Terms["serves"]["kind"], name: name.join(":") }, owner: ownerNow, watches: watch(), doneWhen: v.done.split("\n").map((l) => l.trim()).filter(Boolean), limits: { ...duty?.terms.limits, open: Number(v.open), perDay: Number(v.perDay), tokens: Number(v.tokens), payment: Number(v.payment) }, intervene: v.intervene.trim(), endWhen: v.endWhen.trim(), evidence: v.evidence.trim(), claims, priority: Number(v.priority), expiresAt, workspaceId: folderNow, startNow: v.now }, v.why.trim()).then((ok) => { if (ok) drafts.delete(key); });
  };
  const running = duty && duty.status !== "proposed";
  return (
    <form className="st-form" aria-label={duty ? `Change ${duty.terms.title}` : "New standing responsibility"} onSubmit={submit} onInvalidCapture={(e) => (e.target as HTMLElement).closest("details")?.setAttribute("open", "")}>
      <h3 tabIndex={-1}>{duty ? `Change ${duty.terms.title}` : "New standing responsibility"}</h3>
      <p className="st-quiet">{running ? "The new words count from the next step on. The old ones stay on record." : "This proposes it. Nothing runs until you have read it over and started it."}</p>
      {!duty && working.length > 1 && pick("Which team looks after it", v.team, working.map((t) => [t.institutionId, t.title]), (x) => set("team", x))}
      {problem && !team ? <p className="as-problem" role="alert">This team could not be read: {sentence(problem)} Nothing you wrote is lost.<button type="button" onClick={() => setAgain((n) => n + 1)}>Try again</button></p> : !team ? <p role="status">Reading the team…</p>
        : people.length === 0 ? <p>Someone has to answer for it: give a person one of the roles of {team.institution.title} first.</p>
        : folderNow === "" ? <p>Open a folder in Workbench first. The cases are worked in it.</p> : <>
      {text("Short name", "title", { length: 100 })}
      {area("What it looks after", "direction", 3)}
      {pick("What sets it off", v.trigger, [...(v.trigger === "same" || (duty && draftOf(duty).trigger === "same") ? [["same", `As it is: ${duty!.terms.watches.map((w) => watchWords(w, teamName)).join("; ")}`] as const] : []), ["daily", "A time each day"], ["weekly", "A time each week"], ["folder", "Something new saved in the folder"], ["event", "An event reported by name"], ...(others.length ? [["team", "Another team's case ends"] as const] : [])], (x) => set("trigger", x))}
      {v.trigger !== "same" && <div className="st-pair">
        {v.trigger === "weekly" && pick("Day", v.weekday, DAYS.map((d, n) => [String(n), d]), (x) => set("weekday", x))}
        {(v.trigger === "daily" || v.trigger === "weekly") && text("Time", "time", { type: "time" })}
        {v.trigger === "folder" && text("Look every (minutes)", "minutes", { type: "number", min: 1, max: 10_080 })}
        {v.trigger === "event" && <>{text("Reported by", "source", { length: 120, pattern: NAME })}{text("Event name", "event", { length: 120, pattern: NAME })}</>}
        {v.trigger === "team" && <>{pick("Team", otherNow, others.map((t) => [t.institutionId, t.title]), (x) => set("other", x))}{pick("When its case is", v.outcome, [["settled", "settled"], ["stopped", "stopped"]], (x) => set("outcome", x))}</>}
      </div>}
      {area("A case went well when", "done", 2, "One on each line")}
      {running && text("Why you change it", "why", { length: 1000 })}
      <details className="st-more st-limits"><summary>Limits and who answers: {v.open === "1" ? "one case" : `${v.open} cases`} at a time, {v.perDay} a day, {Number(v.tokens).toLocaleString()} tokens in all, until {day(`${v.ends}T12:00:00`)}. {people.find((p) => p.role === ownerNow)?.participant} answers for it</summary>
        {pick("Who answers for it", ownerNow, people.map((b) => [b.role, `${b.participant} (${readable(b.role)})`]), (x) => set("owner", x))}
        {pick("Which approved rule, measure or step it serves", servesNow, serves.map(([k, n]) => [`${k}:${n}`, `${k === "policy" ? "Rule" : k === "measure" ? "Measure" : "Step"}: ${readable(n)}`]), (x) => set("serves", x))}
        {folders.length > 1 && pick("Folder", folderNow, folders.map((f) => [f.id, f.title || f.id]), (x) => set("workspace", x))}
        <div className="st-pair">{text("Cases open at once", "open", { type: "number", min: 1, max: 5 })}{text("Cases a day", "perDay", { type: "number", min: 1, max: 200 })}{text("Tokens in all", "tokens", { type: "number", min: 1000, max: 1_000_000_000 })}{text("May pay in all", "payment", { type: "number", min: 0, max: 1_000_000_000 })}{text("Ends on", "ends", { type: "date", min: duty && v.ends === localDay(duty.expiresAt) ? v.ends : inDays(1), max: inDays(365) })}</div>
        <div className="st-pair">{text("Ask a person first when", "intervene", { length: 200 })}{text("Ends when", "endWhen", { length: 200 })}{text("Evidence rule", "evidence", { length: 200 })}</div>
        <div className="st-pair">{text("Shared resource it needs, if any", "resource", { length: 120, pattern: NAME, need: false })}{v.resource.trim() !== "" && text(`How much ${spoken(v.resource)}`, "amount", { type: "number", min: 1, max: 1_000_000 })}{text("Priority (9 goes first)", "priority", { type: "number", min: 0, max: 9 })}</div>
        {!running && <label className="st-check"><input type="checkbox" checked={v.now} onChange={(e) => set("now", e.target.checked)} /> Open a first case as soon as it starts</label>}
      </details>
      <div className="as-acts"><button type="submit" className="is-main" disabled={busy}>{running ? "Change it" : "Propose it"}</button><button type="button" onClick={() => { drafts.delete(key); cancel(); }}>Cancel</button></div></>}
      {(!team || people.length === 0 || folderNow === "") && <div className="as-acts"><button type="button" onClick={cancel}>Cancel</button></div>}
    </form>
  );
}
