// How a Team's work is arranged, and which step may be given out next. This decides nothing by itself: `team.delegate`
// asks it before it admits an Assignment, so a line drawn between two Experts is a rule the service keeps. The
// Orchestrator still does the giving out. There is no second scheduler.
import type { Assignment, Team } from "./types.ts";

/**
 * `lead`      the Orchestrator chooses who does what, as often as needed.
 * `sequence`  one part after another; a part starts when the one before it has returned a result.
 * `parallel`  all parts at the same time.
 * `debate`    everyone answers, then everyone answers again having read the others, for `rounds` rounds.
 * `verify`    the last part checks what the parts before it made; when it does not hold, they go again, up to `rounds`.
 */
export const PATTERNS = ["lead", "sequence", "parallel", "debate", "verify"] as const;
export type Pattern = (typeof PATTERNS)[number];
export interface ExpertPart { readonly id: string; readonly expertId: string; readonly brief?: string }
export interface GroupPart { readonly id: string; readonly pattern: Pattern; readonly parts: readonly Part[]; readonly rounds?: number }
export type Part = ExpertPart | GroupPart;
export type Arrangement = GroupPart;
export const isGroup = (part: Part): part is GroupPart => "pattern" in part;

export const MAX_PARTS = 24, MAX_NESTING = 4, MAX_ROUNDS = 5;
const DEFAULT_ROUNDS = 2;
export const roundsOf = (group: GroupPart): number => (group.pattern === "debate" || group.pattern === "verify" ? group.rounds ?? DEFAULT_ROUNDS : 1);
export const partsIn = (part: Part): readonly ExpertPart[] => (isGroup(part) ? part.parts.flatMap(partsIn) : [part]);

/** Reads what a caller sent. Anything that could not be carried out as drawn is refused here, in words. */
export function readArrangement(raw: unknown, members: Team["members"]): Arrangement {
  const ids = new Set<string>(), specialists = new Set(members.filter((m) => m.role === "specialist").map((m) => m.expertId));
  let count = 0;
  const read = (value: unknown, depth: number): Part => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A part of the arrangement cannot be read");
    const v = value as Record<string, unknown>;
    if (++count > MAX_PARTS) throw new Error(`An arrangement has at most ${MAX_PARTS} parts`);
    if (depth > MAX_NESTING) throw new Error(`Arrangements can be put inside each other at most ${MAX_NESTING} deep`);
    if (typeof v.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v.id) || ids.has(v.id)) throw new Error("Each part of an arrangement needs its own short name");
    ids.add(v.id);
    if (v.pattern === undefined) {
      if (typeof v.expertId !== "string" || !specialists.has(v.expertId)) throw new Error("Only a Specialist of this Team can take a part");
      const brief = typeof v.brief === "string" ? v.brief.trim().slice(0, 2_000) : "";
      return { id: v.id, expertId: v.expertId, ...(brief ? { brief } : {}) };
    }
    if (!PATTERNS.includes(v.pattern as Pattern)) throw new Error("Unknown arrangement");
    if (!Array.isArray(v.parts) || v.parts.length === 0) throw new Error("An arrangement needs at least one part");
    const pattern = v.pattern as Pattern, parts = v.parts.map((part) => read(part, depth + 1));
    if ((pattern === "debate" || pattern === "verify") && parts.length < 2) throw new Error(pattern === "debate" ? "A debate needs two or more parts" : "A check needs work before it to look at");
    if (pattern === "verify") {
      const checker = parts.at(-1)!;
      if (isGroup(checker)) throw new Error("The last part of a check is one Expert, who says whether the work holds");
      if (parts.slice(0, -1).flatMap(partsIn).some((part) => part.expertId === checker.expertId)) throw new Error("An Expert cannot check their own work; choose someone else for the last part");
    }
    if (v.rounds !== undefined && (!Number.isSafeInteger(v.rounds) || (v.rounds as number) < 1 || (v.rounds as number) > MAX_ROUNDS)) throw new Error(`Rounds are a whole number from 1 to ${MAX_ROUNDS}`);
    return { id: v.id, pattern, parts, ...(v.rounds !== undefined && (pattern === "debate" || pattern === "verify") ? { rounds: v.rounds as number } : {}) };
  };
  const top = read(raw, 1);
  if (!isGroup(top)) throw new Error("An arrangement starts with how its parts work together");
  return top;
}

/** A step that may be given out now. `step` is its place in the arrangement, with the round it belongs to. */
export interface OpenStep { readonly step: string; readonly expertId: string; readonly brief?: string; readonly reviews?: string; readonly after: readonly string[] }
export type Standing = "open" | "working" | "done" | "failed";
export interface Progress { readonly standing: Standing; readonly open: readonly OpenStep[]; /** Why it cannot go on. */ readonly stuck?: string }

type Done = Pick<Assignment, "id" | "stepId" | "status" | "handoff" | "verdict" | "expertId">;
const UNFINISHED = new Set<Assignment["status"]>(["queued", "running", "waiting"]);

/** Where the arrangement stands, read from the work already given out for this try of the objective. */
export function progress(arrangement: Arrangement, given: readonly Done[]): Progress {
  const at = new Map<string, Done[]>();
  for (const a of given) if (a.stepId) at.set(a.stepId, [...(at.get(a.stepId) ?? []), a]);
  const latest = (step: string): Done | undefined => at.get(step)?.at(-1);
  /** The assignments under a place, for what comes next to be told about. A group that goes round has `~round` in its steps. */
  const under = (prefix: string): string[] => [...at].filter(([step]) => step === prefix || step.startsWith(`${prefix}/`) || step.startsWith(`${prefix}~`)).flatMap(([, all]) => all.at(-1)!.id);

  const visit = (part: Part, prefix: string, after: readonly string[], reviews?: string): Progress => {
    const here = `${prefix}${part.id}`;
    if (!isGroup(part)) {
      const a = latest(here);
      if (!a) return { standing: "open", open: [{ step: here, expertId: part.expertId, after, ...(part.brief ? { brief: part.brief } : {}), ...(reviews ? { reviews } : {}) }] };
      if (UNFINISHED.has(a.status)) return { standing: "working", open: [] };
      if (a.status === "cancelled" || a.status === "failed" || a.handoff?.disposition !== "result") return { standing: "failed", open: [], stuck: `“${part.id}” did not return a result` };
      return { standing: "done", open: [] };
    }
    if (part.pattern === "lead") {
      // The Orchestrator may ask anyone here again and again, so a part is always open. It is done once something has come back.
      const mine = part.parts.map((p) => {
        if (isGroup(p)) return visit(p, `${here}/`, after);
        const step = `${here}/${p.id}`, a = latest(step);
        return { standing: a && UNFINISHED.has(a.status) ? "working" : a?.handoff?.disposition === "result" ? "done" : "open", open: [{ step, expertId: p.expertId, after, ...(p.brief ? { brief: p.brief } : {}) }] } as Progress;
      });
      const working = mine.some((m) => m.standing === "working"), done = mine.some((m) => m.standing === "done");
      return { standing: working ? "working" : done ? "done" : "open", open: mine.flatMap((m) => m.open) };
    }
    if (part.pattern === "sequence") {
      let before = after, extra: readonly OpenStep[] = [];
      for (const p of part.parts) {
        const now = visit(p, `${here}/`, before);
        if (now.standing !== "done") return { ...now, open: [...(now.standing === "open" && now.open.some((o) => latest(o.step)) ? [] : extra), ...now.open] };
        extra = now.open; before = under(`${here}/${p.id}`);
      }
      return { standing: "done", open: extra };
    }
    const together = (parts: readonly Part[], prefixNow: string, told: readonly string[]): Progress => {
      const all = parts.map((p) => visit(p, prefixNow, told)), open = all.flatMap((m) => m.open), failed = all.find((m) => m.standing === "failed");
      if (all.every((m) => m.standing === "done")) return { standing: "done", open };
      // The others may still finish: one that failed is said once nothing else can move.
      if (open.length || all.some((m) => m.standing === "working")) return { standing: all.some((m) => m.standing === "working") ? "working" : "open", open };
      return { standing: "failed", open: [], ...(failed?.stuck ? { stuck: failed.stuck } : {}) };
    };
    if (part.pattern === "parallel") return together(part.parts, `${here}/`, after);
    let told = after;
    for (let round = 1; round <= roundsOf(part); round++) {
      const inRound = `${here}~${round}/`;
      if (part.pattern === "debate") {
        const now = together(part.parts, inRound, told);
        if (now.standing !== "done") return now;
        told = part.parts.flatMap((p) => under(`${inRound}${p.id}`));
        continue;
      }
      let made: string[] = [];
      for (const p of part.parts.slice(0, -1)) {
        const now = visit(p, inRound, made.length ? made : told);
        if (now.standing !== "done") return now;
        made = under(`${inRound}${p.id}`);
      }
      const checker = part.parts.at(-1) as ExpertPart, now = visit(checker, inRound, made, made.at(-1));
      if (now.standing !== "done") return now;
      const said = latest(`${inRound}${checker.id}`)!;
      if (said.verdict === "holds") return { standing: "done", open: [] };
      if (said.verdict !== "fails") return { standing: "failed", open: [], stuck: `“${checker.id}” did not say whether the work holds` };
      told = [...made, said.id];
    }
    return part.pattern === "debate" ? { standing: "done", open: [] } : { standing: "failed", open: [], stuck: `The work did not hold after ${roundsOf(part)} rounds` };
  };
  return visit(arrangement, "", []);
}

const NAMES: Readonly<Record<Pattern, string>> = { lead: "the lead chooses", sequence: "one after another", parallel: "at the same time", debate: "a debate", verify: "work, then an independent check" };
/** The arrangement in one line, for the Orchestrator and for a person. */
export function inWords(part: Part, name: (expertId: string) => string): string {
  if (!isGroup(part)) return name(part.expertId);
  const rounds = part.pattern === "debate" || part.pattern === "verify" ? `, up to ${roundsOf(part)} rounds` : "";
  const join = part.pattern === "sequence" || part.pattern === "verify" ? " → " : part.pattern === "debate" ? " ⇄ " : " + ";
  return `${NAMES[part.pattern]}${rounds} (${part.parts.map((p) => inWords(p, name)).join(join)})`;
}

/** True for a step of an earlier round of a check that went round again: what it found was answered by the later round. */
export function superseded(step: string | undefined, all: readonly (string | undefined)[]): boolean {
  for (const m of (step ?? "").matchAll(/~(\d+)\//g)) {
    const loop = step!.slice(0, m.index), round = Number(m[1]);
    if (all.some((other) => other?.startsWith(`${loop}~`) && Number(/^~(\d+)\//.exec(other.slice(loop.length))?.[1]) > round)) return true;
  }
  return false;
}

// Changing an arrangement by hand. Each of these returns a new one and leaves the old one alone; `readArrangement` has the
// last word on whether the result can be carried out.
const each = (part: Part, change: (part: Part) => Part | readonly Part[] | undefined): readonly Part[] => {
  const next = isGroup(part) ? { ...part, parts: part.parts.flatMap((p) => each(p, change)) } : part, got = change(next);
  return got === undefined ? [] : Array.isArray(got) ? (got as readonly Part[]) : [got as Part];
};
/** Replaces one part, or takes it out. A group left without parts goes too, unless it is the whole arrangement. */
export function changePart(arrangement: Arrangement, id: string, change: (part: Part) => Part | undefined): Arrangement {
  const [top] = each(arrangement, (part) => {
    const next = part.id === id ? change(part) : part;
    return next && isGroup(next) && next.parts.length === 0 && next.id !== arrangement.id ? undefined : next;
  });
  return top && isGroup(top) ? top : arrangement;
}
export function findPart(part: Part, id: string): Part | undefined {
  if (part.id === id) return part;
  for (const p of isGroup(part) ? part.parts : []) { const found = findPart(p, id); if (found) return found; }
  return undefined;
}
export function movePart(arrangement: Arrangement, id: string, by: 1 | -1): Arrangement {
  const [top] = each(arrangement, (part) => {
    if (!isGroup(part)) return part;
    const at = part.parts.findIndex((p) => p.id === id), to = at + by;
    if (at < 0 || to < 0 || to >= part.parts.length) return part;
    const parts = [...part.parts];
    [parts[at], parts[to]] = [parts[to]!, parts[at]!];
    return { ...part, parts };
  });
  return top as Arrangement;
}
/** A short name nobody in the arrangement has yet. */
export function freshId(arrangement: Arrangement | undefined, stem: string): string {
  const base = stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "part";
  if (!arrangement || !findPart(arrangement, base)) return base;
  for (let n = 2; ; n++) if (!findPart(arrangement, `${base}-${n}`)) return `${base}-${n}`;
}

export interface Template { readonly id: string; readonly name: string; readonly why: string; readonly needs: number; readonly make: (experts: readonly string[]) => Arrangement }
const part = (id: string, expertId: string, brief: string): ExpertPart => ({ id, expertId, brief });
/** Ready-made ways to work, filled with the Team's own Specialists in the order they are listed. */
export const TEMPLATES: readonly Template[] = [
  { id: "check", name: "Work, then an independent check", why: "Someone else looks before it comes back to you. When it does not hold, it goes round again.", needs: 2, make: ([a, b]) => ({ id: "work", pattern: "verify", rounds: 2, parts: [part("make", a!, "Do the work and say how to see that it is right."), part("check", b!, "Look for yourself whether it is right.")] }) },
  { id: "line", name: "One after another", why: "Each builds on what the one before returned.", needs: 2, make: (all) => ({ id: "work", pattern: "sequence", parts: all.slice(0, 4).map((e, n) => part(`step-${n + 1}`, e, "")) }) },
  { id: "together", name: "At the same time", why: "Separate questions, answered side by side.", needs: 2, make: (all) => ({ id: "work", pattern: "parallel", parts: all.slice(0, 4).map((e, n) => part(`part-${n + 1}`, e, "")) }) },
  { id: "debate", name: "A debate", why: "Everyone answers, reads the others, and answers again. For questions without a test.", needs: 2, make: ([a, b]) => ({ id: "work", pattern: "debate", rounds: 2, parts: [part("one", a!, "Make the strongest case you can defend."), part("other", b!, "Look for what is wrong with it.")] }) },
  { id: "explore", name: "Look from several sides, then make and check", why: "Two views first, then one piece of work, then an independent check.", needs: 4, make: ([a, b, c, d]) => ({ id: "work", pattern: "sequence", parts: [{ id: "views", pattern: "parallel", parts: [part("view-1", b!, "Say what matters and what could go wrong."), part("view-2", c!, "Say what matters and what could go wrong.")] }, { id: "make-and-check", pattern: "verify", rounds: 2, parts: [part("make", a!, "Do the work with those views in mind."), part("check", d!, "Look for yourself whether it is right.")] }] }) },
];
/** The assignment that last filled a part, and in which round. Part names are unique, so the last piece of a step says it. */
export function filledBy<T extends { readonly stepId?: string }>(partId: string, given: readonly T[]): { readonly a: T; readonly round: number } | undefined {
  const a = given.findLast((x) => x.stepId?.split("/").at(-1) === partId);
  return a ? { a, round: Math.max(1, ...[...a.stepId!.matchAll(/~(\d+)\//g)].map((m) => Number(m[1]))) } : undefined;
}
