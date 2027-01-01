// How standing responsibilities are said. Horizon shows the same records, so the names, the order and the meaning are the same
// there (its organization/Terms.tsx, needs.ts and words.ts). A word changed here is changed there too.
import type { Claim, Mandate, Terms, Watch } from "../../../institutions/mandates.ts";
import type { AttentionItem } from "../../../institutions/mandates.ts";

export type { Claim, Terms, Watch };
/** One answer in `mandate.list`. What a later version adds is optional, and nothing is shown for it while it is not there. */
export interface Duty {
  readonly mandateId: string; readonly institutionId: string; readonly institution: string; readonly worldRef: string; readonly terms: Terms; readonly by: string; readonly at: string;
  readonly status: Mandate["status"]; readonly state: "proposed" | "working" | "held" | "dormant" | "paused" | "ended"; readonly paused: { readonly why: string; readonly words: string; readonly at: string } | null;
  readonly wait: { readonly kind: string; readonly resource: string; readonly amount: number } | null; readonly next: string | null; readonly expiresAt: string;
  readonly used: number; readonly allowed: number; readonly settled: number; readonly stopped: number; readonly waiting: number;
  readonly episodes: readonly { readonly caseId: string; readonly why: string; readonly at: string; readonly status: "open" | "settled" | "stopped"; readonly endedAt?: string; readonly tokens: number }[];
  readonly overlaps: readonly { readonly mandateId: string; readonly title: string; readonly institution: string; readonly same: string }[]; readonly digest: string | null;
  readonly revision?: number; readonly history?: readonly { readonly revision: number; readonly terms: Terms; readonly until: string; readonly by: string; readonly why: string }[];
  readonly conflicts?: readonly { readonly id: string; readonly class?: string; readonly because: string }[]; readonly paid?: number; readonly over?: string;
}
export interface Resource { readonly resource: string; readonly amount: number; readonly why: string; readonly used: number }
export interface Proposed { readonly kind: string; readonly target: { readonly id: string; readonly title: string } | null; readonly to: { readonly id: string; readonly title: string } | null; readonly terms: Partial<Terms> | null; readonly answers: Answers | null }
export type Answers = Readonly<Record<string, { readonly value: unknown; readonly because: string } | undefined>>;
/** One matter in `institution.attention`, with the fields that some kinds and later versions add. */
export type Matter = Omit<AttentionItem, "kind"> & {
  readonly kind: AttentionItem["kind"] | "change" | "conflict" | "authority" | "ended"; readonly since?: string; readonly who?: { readonly institution: string; readonly holder: string };
  readonly stake?: string; readonly ifNothing?: string; readonly standing?: string; readonly count?: number; readonly proposed?: Proposed;
};
export interface ChangeRecord { readonly id: string; readonly kind: string; readonly status: string; readonly at: string; readonly reason: string; readonly because?: string; readonly by: { readonly title: string; readonly holder: string }; readonly target?: { readonly id: string; readonly title: string }; readonly terms?: Partial<Terms>; readonly settled?: { readonly by: string; readonly at: string; readonly note: string } }

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const DAY = 86_400_000;
export const readable = (name: string): string => { const t = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/[-_]+/g, " ").trim(); return t ? t[0]!.toUpperCase() + t.slice(1) : ""; };
export const spoken = (name: string): string => name.replace(/[._/:-]+/g, " ").trim();
export const sentence = (words: string): string => { const t = words.trim(); return t ? `${t[0]!.toUpperCase()}${t.slice(1)}${/[.?!…]$/.test(t) ? "" : "."}` : ""; };
export const day = (iso: string): string => { const at = new Date(iso); return Number.isNaN(+at) ? iso : at.toLocaleDateString(undefined, { dateStyle: "medium" }); };
/** A moment the way a person says it: today, yesterday and tomorrow by name, the rest by date. */
export function when(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(+at)) return iso;
  const midnight = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), days = Math.round((midnight(at) - midnight(now)) / DAY), time = at.toLocaleTimeString(undefined, { timeStyle: "short" });
  return days === 0 ? `today at ${time}` : days === 1 ? `tomorrow at ${time}` : days === -1 ? `yesterday at ${time}` : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
export function age(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  return Number.isNaN(m) ? "" : m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1_440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1_440)} ${Math.round(m / 1_440) === 1 ? "day" : "days"} ago`;
}
export function watchWords(w: Watch, teamName: (id: string) => string): string {
  if (w.kind === "repository") return `The folder changes (looked at every ${w.everyMinutes} minutes)`;
  if (w.kind === "calendar") {
    const r = w.recurrence;
    // The time counts where it was set. Said when that is not here, or it would read as another hour.
    return r.kind === "once" ? `Once, ${when(r.at)}` : `Every ${r.kind === "daily" ? "day" : r.weekdays.map((d) => DAYS[d]).join(", ")} at ${r.time}${r.timezone === Intl.DateTimeFormat().resolvedOptions().timeZone ? "" : ` (${r.timezone.replace(/_/g, " ")})`}`;
  }
  if (w.source.startsWith("institution:")) return `A case of ${teamName(w.source.slice("institution:".length))} is ${w.type}${w.when ? `, when ${w.when}` : ""}`;
  return `“${spoken(w.type)}” is reported by ${spoken(w.source)}${w.when ? `, when ${w.when}` : ""}`;
}
/** Why a case was opened, for somebody who never saw how a report is named. What another team was told comes in quotes, and the closing one is left over here. */
export const whyWords = (why: string): string => {
  const plain = why.replace(/^New commit /, "The folder changed: ").trim(), event = /^([\w.:/-]+) from ([\w.:/-]+)["”]?(.*)$/s.exec(plain);
  return event ? `${readable(spoken(event[1]!))}, reported by ${spoken(event[2]!)}${event[3]!.replace(/_/g, " ")}` : plain;
};
export const shareUsed = (used: number, allowed: number): string => { const part = allowed > 0 ? (used / allowed) * 100 : 0; return used === 0 ? "None used yet" : part < 1 ? "Less than 1% used" : `${Math.round(part)}% used`; };
export const limitWords = (t: Pick<Terms, "limits">): string => `${t.limits.open === 1 ? "One case" : `${t.limits.open} cases`} at a time, at most ${t.limits.perDay} a day${t.limits.payment ? `, paying at most ${t.limits.payment.toLocaleString()} in all` : ""}`;

export type State = "proposed" | "waiting" | "held" | "working" | "dormant" | "paused" | "ended";
/** The order they stand in: what a person can move comes first. */
export const STATES: readonly (readonly [State, string])[] = [["waiting", "Waiting for you"], ["proposed", "Proposed"], ["held", "Held back"], ["working", "Working"], ["dormant", "Asleep"], ["paused", "Paused"], ["ended", "Ended"]];
/** An open question about it comes before what it is doing: while it stands, a person is what it waits for. */
export const stateOf = (d: Duty, asked: boolean): State => (d.status === "ended" ? "ended" : asked ? "waiting" : d.state);
export function stateWords(d: Duty, asked: boolean): string {
  const s = stateOf(d, asked);
  if (s === "paused") { const why = d.paused?.words ?? ""; return !why ? "Paused" : /^paused\b/i.test(why) ? why : `Paused: ${lower(why)}`; }
  if (s === "held") {
    const w = d.wait;
    return !w ? "Held back: today's limit or the cases already open" : w.kind === "unset" ? `Held back: nobody has said how much ${spoken(w.resource)} there is` : w.kind === "too-little" ? `Held back: it needs ${w.amount} of ${spoken(w.resource)}, more than there is` : `Held back: waiting its turn for ${spoken(w.resource)}`;
  }
  if (s === "dormant") return d.next ? `Asleep until ${when(d.next)}` : "Asleep until something happens";
  return STATES.find(([k]) => k === s)![1];
}
const lower = (t: string): string => (/^[A-Z][a-z]/.test(t) ? t[0]!.toLowerCase() + t.slice(1) : t);

/** What is asked, told apart the same way on Horizon's Needs You. */
export function needWords(m: Matter): string {
  switch (m.kind) {
    case "step": return "Your judgment";
    case "stopped": return "Work that stopped";
    case "paused": return m.choices.some((c) => c.id === "more" || c.id === "renew") ? "Your permission" : "Out of the ordinary";
    case "resource": return m.choices.some((c) => c.id === "first") ? "Work that clashes" : "Your permission";
    case "conflict": return "Work that clashes";
    case "authority": return "Your permission";
    case "ended": return "A risk";
    case "change": return m.proposed?.kind === "capability.need" ? "Something found" : "A proposed change";
    default: return "Needs You";
  }
}
/** What something rests on when nobody saw it. Said in words, never by colour alone. */
export const STANDING: Readonly<Record<string, string>> = { declared: "Said by a team, not seen", inferred: "Worked out, not seen", hypothetical: "Not real: this is what would happen" };
/** The question in words. A step with nothing to judge is asked for by its bare name, which is no question to anybody. */
export function asksWords(m: Matter): string {
  const name = m.step ? `“${readable(m.step).toLowerCase()}”` : "";
  const limit = /^How much (.+) is there\?$/.exec(m.asks);
  if (limit) return `What is the limit on ${spoken(limit[1]!)}?`;
  if (!m.step) return /[.?]$/.test(m.asks) ? m.asks : `${m.asks}.`;
  if (m.asks === m.step || m.asks.startsWith(`${m.step}. `)) return `Is the ${name} step finished?${m.asks.slice(m.step.length + 1)}`;
  return m.asks.replace(` (${m.step})`, "").replace(m.step, name);
}
/** A matter is named by what it asks: many cases carry the same words, so those only say what it is about. A change says it in
 * its own title, and a clash is named by who clashes over what, where the choices and the question say so. */
export function matterWords(m: Matter): { readonly name: string; readonly more: string; readonly about: string } {
  const asks = asksWords(m);
  if (m.kind === "change") return { name: m.title, more: asks, about: "" };
  if (m.kind === "conflict") {
    const [a, b] = m.choices, subject = spoken(/^(?:Who goes first on|What about) (.+)\?$/.exec(m.asks)?.[1] ?? "");
    const pair = a?.id === "first" && b?.id === "after" ? `${a.label.replace(/ first$/, "")} and ${b.label.replace(/ first$/, "")} clash` : "";
    return { name: !subject ? pair || m.title : pair ? `${pair} over ${subject}` : `${m.title}: ${subject}`, more: asks, about: "" };
  }
  const [, name = asks, more = ""] = /^([^?]*\?)\s*(.*)$/s.exec(asks) ?? [];
  return { name, more, about: m.title };
}
/** The name of each matter as it stands in the list. Where two would read the same, each also says the first thing that is its
 * own among them: the work it is about, what is known about it, its team, and when all of that is alike, its place by age. */
export function listNames(matters: readonly Matter[]): ReadonlyMap<string, string> {
  const named = new Map<string, Matter[]>();
  for (const m of matters) { const { name } = matterWords(m); (named.get(name) ?? named.set(name, []).get(name)!).push(m); }
  const out = new Map<string, string>();
  for (const [name, all] of named) {
    if (all.length === 1) { out.set(all[0]!.id, name); continue; }
    // A fact every one of them shares tells nobody anything.
    const differ = [...new Set(all.flatMap((m) => Object.keys(m.facts ?? {})))].toSorted().filter((k) => new Set(all.map((m) => String(m.facts?.[k] ?? ""))).size > 1);
    const ways: ((m: Matter) => string)[] = [
      (m) => (matterWords(m).about === name ? "" : matterWords(m).about),
      (m) => differ.flatMap((k) => (m.facts?.[k] === undefined ? [] : [`${readable(k).toLowerCase()} ${String(m.facts[k])}`])).join(", "),
      (m) => m.institution,
    ];
    const way = ways.find((f) => { const said = all.map(f); return said.every(Boolean) && new Set(said).size === all.length; });
    const oldest = all.toSorted((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    for (const m of all) out.set(m.id, `${name} (${way ? way(m) : `${oldest.indexOf(m) + 1} of ${all.length}`})`);
  }
  return out;
}

/** Whoever did it. A program is not a name anybody knows. */
export const doer = (by: string): string => (/^(facts|model)\.\w+$/.test(by) ? "a fixed check" : by);

/** What is different between two versions of the same promise, in the words both are shown in. */
export function differences(was: Terms, now: Terms, teamName: (id: string) => string): readonly { readonly what: string; readonly was: string; readonly now: string }[] {
  const each = (t: Terms): Readonly<Record<string, string>> => ({ Name: t.title, "Looks after": t.direction, "Starts a case when": t.watches.map((w) => watchWords(w, teamName)).join("; "), "Went well when": t.doneWhen.join("; "), "Answers for it": readable(t.owner), "At a time": String(t.limits.open), "A day": String(t.limits.perDay), "AI allowance": t.limits.tokens.toLocaleString(), Ends: day(t.expiresAt), Serves: readable(t.serves.name), Needs: t.claims.map((c) => `${c.amount} of ${spoken(c.resource)}`).join(", ") || "Nothing shared", Priority: String(t.priority) });
  const a = each(was), b = each(now);
  const rows = Object.keys(a).filter((k) => a[k] !== b[k]).map((what) => ({ what, was: a[what]!, now: b[what]! }));
  // Every other term somebody would be agreeing to. A yes is never asked for something that is not shown.
  const said = (v: unknown): string => (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) ? "Nothing" : typeof v === "object" ? JSON.stringify(v) : String(v));
  const more = (t: Terms): Readonly<Record<string, unknown>> => ({ ...(t as unknown as Record<string, unknown>), "May pay in all": t.limits.payment ?? 0 });
  const x = more(was), y = more(now);
  for (const [k, what] of [["May pay in all", "May pay in all"], ["allows", "May do without asking"], ["failuresBeforePause", "Pauses after failures"], ["facts", "Facts of each case"], ["workspaceId", "Folder"], ["startNow", "Opens a case at once"], ["effects", "What it changes"], ["relies", "What it counts on"], ["windows", "When it holds back"], ["intervene", "When it steps in"], ["endWhen", "Ends when"], ["evidence", "Evidence rule"]] as const)
    if (said(x[k]) !== said(y[k])) rows.push({ what, was: said(x[k]), now: said(y[k]) });
  return rows;
}
