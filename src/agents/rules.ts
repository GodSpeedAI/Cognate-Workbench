// Puts one step of an agent to the governance packs in force. Workbench's own agents and the outside agents it runs go
// through here, so that the same rules hold for both and leave the same record.
import type { Json } from "@godspeedai/cognate-events";
import type { RunContext } from "@godspeedai/cognate-runtime-api";
import type { Verdict } from "../assurance/types.ts";

/** The steps that change something, run something or hand work on. Reading is not held up. */
export const RULED: ReadonlySet<string> = new Set(["edit", "bash", "run_code", "team_delegate"]);
export interface RuledStep {
  readonly call: { readonly id: string; readonly name: string };
  readonly args: Record<string, unknown>;
  readonly workspaceId: string;
  readonly worldId?: string;
  readonly root?: string;
  readonly sessionId: string;
  readonly destructive?: boolean | undefined;
  readonly assignmentId?: string | undefined;
  readonly approved?: boolean;
  /** Set for an agent that works on a copy in a sandbox. */
  readonly contained?: boolean;
}
/** `seen`: the step had already happened when it was put to the rules, because the agent did not ask first. `tried`: it had
 *  been tried in the same way and came to nothing. */
export type RuledWhen = "asked" | "answered" | "ahead" | "seen" | "tried";
export interface Ruled { readonly outcome: Verdict["outcome"]; readonly words: string; readonly rule: string }

/** Agents may use a name for a step again, in another run or in the same one. Each asking has its own record, and a run that is replayed gives the same names. */
const times = new WeakMap<RunContext, Map<string, number>>();
const askedAs = (ctx: RunContext, id: string, when: RuledWhen): string => {
  const had = times.get(ctx) ?? times.set(ctx, new Map()).get(ctx)!, name = `${ctx.runId}:${id}:rules:${when}`, n = (had.get(name) ?? 0) + 1;
  had.set(name, n);
  return n === 1 ? name : `${name}:${n}`;
};

const recordedAs = (verdict: Verdict, when: RuledWhen, approved: boolean | undefined): string => {
  if (when === "seen" || when === "tried") return when === "seen" && verdict.outcome !== "allow" ? "broken" : verdict.findings.length ? "noted" : "allowed";
  if (verdict.outcome === "refuse") return "refused";
  if (approved === true) return "allowed-by-person";
  return verdict.outcome === "ask" ? "asked" : verdict.findings.length ? "noted" : "allowed";
};

/** Asks the packs in force and records what they said. No pack in force: nothing is asked and nothing recorded. */
export async function rule(ctx: RunContext, when: RuledWhen, s: RuledStep): Promise<Ruled> {
  const { call, sessionId, assignmentId, destructive, approved, ...place } = s;
  let verdict: Verdict | null;
  try {
    verdict = ((await ctx.invoke("assurance.gate", { ...place, sessionId, tool: call.name, ...(destructive === undefined ? {} : { destructive }), ...(approved === undefined ? {} : { approved }), ...(assignmentId ? { assignmentId } : {}) } as unknown as Json)) as unknown as { verdict: Verdict | null }).verdict;
  } catch (error) {
    // Rules that cannot be read have not said yes.
    return { outcome: "ask", rule: "unreadable", words: `The rules in force could not be read (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}), so a person has to decide.` };
  }
  if (!verdict) return { outcome: "allow", rule: "", words: "" };
  const found = verdict.findings.find((f) => f.words === verdict!.words)?.rule ?? verdict.findings[0]?.rule ?? "";
  await ctx.emit("authority.decision.recorded", {
    decisionId: askedAs(ctx, call.id, when), point: "assurance", actorId: ctx.actor.id, actorKind: ctx.actor.kind, capability: `tool.${call.name}`, reasonCode: found || "no-rule-against", reason: verdict.words,
    outcome: recordedAs(verdict, when, approved),
    assurance: { verdict, sessionId, toolCallId: call.id, ...(assignmentId ? { assignmentId } : {}) },
  } as unknown as Json);
  return { outcome: verdict.outcome, words: verdict.words, rule: found };
}
