// What a trajectory could leave behind for next time. Each candidate is read from recorded steps and names them. It is a
// suggestion: one piece of work going well shows that it went well once, and nothing here says more than that.
import type { Trajectory, Thing } from "@godspeedai/cognate-ui-astryx/trajectory";
import { outcomes, shownLinks } from "@godspeedai/cognate-ui-astryx/trajectory";
import type { ExpertState, ExpertTool } from "../experts/types.ts";
import type { CapabilityContractDef, ImplementationBinding } from "../workbench/types.ts";
import { isGroup, type Part } from "../experts/arrangement.ts";

export const CANDIDATE_KINDS = ["skill", "expert", "team", "contract", "benchmark", "context", "model", "revision"] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];
export interface Candidate {
  readonly id: string;
  readonly kind: CandidateKind;
  readonly title: string;
  readonly why: string;
  /** The thing itself, in the words it would be kept in. */
  readonly body: string;
  /** The recorded things it was read from. */
  readonly from: readonly string[];
  /** For an Expert: the least that role needed here, ready to be saved as an Expert of its own. */
  readonly expert?: { readonly expertId: string; readonly tools: readonly ExpertTool[] };
}
export interface NotOffered { readonly kind: CandidateKind; readonly why: string }

const list = (items: readonly string[]): string => items.map((x) => `- ${x}`).join("\n");
const once = <T>(items: readonly T[]): T[] => [...new Set(items)];
const toolOf = (x: Thing): string => x.facts?.find(([k]) => k === "Tool")?.[1] ?? "";

export function candidatesOf(t: Trajectory, state?: ExpertState): { readonly offered: readonly Candidate[]; readonly not: readonly NotOffered[] } {
  const offered: Candidate[] = [], not: NotOffered[] = [];
  const steps = t.things.filter((x) => x.kind === "tool" || x.kind === "check"), good = steps.filter((x) => x.state === "done");
  const checks = t.things.filter((x) => x.kind === "check"), passed = checks.filter((x) => x.state === "done");
  const seen = outcomes(t), met = seen.filter((o) => o.verdict === "met"), live = shownLinks(t);
  const files = (kind: "read" | "changed") => once(live.filter((l) => l.kind === kind).map((l) => l.to)).flatMap((id) => t.things.find((x) => x.id === id) ?? []);
  const changed = files("changed"), objective = t.terms.objective;
  const put = (kind: CandidateKind, title: string, why: string, body: string, from: readonly string[], key = "", more: Pick<Candidate, "expert"> = {}) => offered.push({ ...more, id: `${t.id}/${kind}${key ? `/${key}` : ""}`, kind, title, why, body, from: once(from) });

  const ended = t.state === "done", did = good.filter((x) => x.kind === "tool");
  if (ended && did.length >= 2 && (met.length || passed.length)) {
    const said = good.filter((x, n) => good.findIndex((y) => y.title === x.title) === n).slice(0, 20);
    put("skill", `How to: ${t.title}`, `${said.length} steps that worked${passed.length ? `, and ${passed.length === 1 ? "a check" : `${passed.length} checks`} that passed` : ""}.`,
      `# ${t.title}\n\nUse this when the aim is: ${objective}\n\n## Steps that worked\n\n${said.map((x, n) => `${n + 1}. ${toolOf(x)}: ${x.title}`).join("\n")}\n${passed.length ? `\n## Show that it holds\n\n${list(once(passed.map((x) => x.title)))}\n` : ""}`, said.map((x) => x.id));
  } else not.push({ kind: "skill", why: !ended ? "The work did not come to a good end, so its steps do not show a way that works." : did.length < 2 ? "Too few steps were recorded to describe a way of working." : "Nothing recorded shows that these steps led to the result." });

  if (t.terms.acceptance.length && checks.length) {
    put("contract", `What “done” means: ${t.title}`, ((n, m) => `${n} stated ${n === 1 ? "requirement" : "requirements"} and ${m} ${m === 1 ? "way" : "ways"} they were looked at.`)(t.terms.acceptance.length, once(checks.map((x) => x.title)).length),
      `# Verification contract\n\nObjective: ${objective}\n\n## Requirements\n\n${list(t.terms.acceptance)}\n\n## Checks, and how they ended here\n\n${list(once(checks.map((x) => `${x.title}: ${x.state === "done" ? "passed" : x.state === "failed" ? "failed" : "not known"}`)))}\n`, checks.map((x) => x.id));
  } else not.push({ kind: "contract", why: t.terms.acceptance.length ? "No check was recorded." : "No requirements were stated." });

  if (t.terms.acceptance.length && t.things.some((x) => x.kind === "run" && x.end)) {
    put("benchmark", `Try again under the same terms: ${t.title}`, "The objective, the requirements and the access are on record, so another team can be given exactly the same.",
      `# Benchmark\n\nObjective:\n${objective}\n\nRequirements:\n${list(t.terms.acceptance)}\n\nWorkspace: ${t.terms.workspace ?? "not recorded"}\nAccess: ${t.terms.mode ?? "not recorded"}\nFirst done with: ${t.terms.models.join(", ") || "not recorded"}${t.terms.team ? ` by ${t.terms.team}` : ""}\n\nThe files as they were at the start are not kept here. Note the commit before using this to compare.\n`, ["purpose"]);
  } else not.push({ kind: "benchmark", why: "Without stated requirements there is no yardstick to compare against." });

  const read = files("read");
  if (read.length >= 2) {
    put("context", `What to read first: ${t.title}`, `${read.length} files were read to do this work.`, `# Context for: ${t.title}\n\n${list(read.map((x) => x.note ?? x.title))}\n`, read.map((x) => x.id));
  } else not.push({ kind: "context", why: "Fewer than two files were read." });

  for (const f of changed.filter((x) => x.title.endsWith(".sea"))) put("model", `Domain model: ${f.title}`, "This work changed a DomainForge model.", `The model is in the workspace at ${f.note}. Open it there to check and register it.`, [f.id], f.title);

  // The least a role needs, read from what it used. A definition usually allows more.
  // What someone was then is what counts: a definition or a team may have been changed since.
  const given = t.things.flatMap((x) => (x.kind === "assignment" ? state?.assignments[x.id.slice("assignment:".length)] ?? [] : []));
  for (const actor of t.actors.filter((a) => a.kind === "expert")) {
    const e = state?.experts[actor.id.slice("expert:".length)], ran = given.findLast((a) => a.expertId === e?.id)?.execution, mine = good.filter((x) => x.actor === actor.id), used = once(mine.map(toolOf)).filter(Boolean);
    if (!e || !ran || !mine.length) { not.push({ kind: "expert", why: `${actor.name} has no recorded step that worked.` }); continue; }
    const spare = ran.tools.filter((x) => !used.includes(x) && x !== "expert_return");
    put("expert", `${actor.name}, as used here`, spare.length ? `Used ${used.length} tools and never needed ${spare.length} others it may use.` : `Used every tool it may use.`,
      `# ${ran.definition?.name ?? e.name}\n\nSpecialization: ${e.definition.specialization}\nModel: ${actor.model ?? "the workspace's own"}\nTools it used: ${used.join(", ")}\n${spare.length ? `Tools it was allowed and did not use: ${spare.join(", ")}\n` : ""}\n## Instructions\n\n${ran.definition?.instructions ?? ran.instructions}\n`, mine.map((x) => x.id), e.id, { expert: { expertId: e.id, tools: ran.tools.filter((x) => used.includes(x) || x === "expert_return") as typeof e.definition.tools } });
  }
  const team = Object.values(state?.teams ?? {}).find((x) => t.things.some((y) => y.id === `team:${x.id}`));
  const plan = given.find((a) => a.arrangement)?.arrangement?.plan;
  if (team && t.terms.arrangement) {
    const draw = (p: Part, depth = 0): string => `${"  ".repeat(depth)}- ${isGroup(p) ? p.pattern : (state!.experts[p.expertId]?.name ?? p.expertId)}${!isGroup(p) && p.brief ? `: ${p.brief}` : ""}${isGroup(p) ? `\n${p.parts.map((q) => draw(q, depth + 1)).join("\n")}` : ""}`;
    put("team", `${team.name}, as arranged here`, t.terms.arrangement, `# ${team.name}\n\n${plan ? draw(plan) : t.terms.arrangement}\n`, t.things.filter((x) => x.kind === "assignment").map((x) => x.id));
  } else not.push({ kind: "team", why: team ? "This team had no set arrangement: its lead chose each step." : "No team did this work." });

  const failed = steps.filter((x) => x.state === "failed"), byTool = new Map<string, Thing[]>(), refused = t.things.filter((x) => x.kind === "decision" && x.title.startsWith("Refused"));
  for (const x of failed) byTool.set(toolOf(x), [...(byTool.get(toolOf(x)) ?? []), x]);
  const often = [...byTool].filter(([, all]) => all.length >= 2);
  if (often.length || refused.length || seen.some((o) => o.verdict === "contradicted")) {
    const says = [
      ...often.map(([tool, all]) => `${tool || "A tool"} failed ${all.length} times. The first said: ${all[0]!.note ?? "nothing"}`),
      ...once(refused.map((x) => `${x.title}. ${x.note ?? ""}`.trim())),
      ...seen.filter((o) => o.verdict === "contradicted").map((o) => `“${o.expected}” was not met: ${o.observed}`),
    ];
    put("revision", "What to change before the next try", `${says.length === 1 ? "One thing" : `${says.length} things`} got in the way.`, `# Proposed changes\n\nSeen in this work:\n\n${list(says)}\n\nA person decides what to change.\n`, [...failed, ...refused].map((x) => x.id).concat(seen.filter((o) => o.verdict === "contradicted").map((o) => o.id)));
  }
  return { offered, not };
}

/** Who said that the whole of the work is good. Settling a part of it is not that. */
export type Acceptance = "person" | "gauntlet";
export function acceptedBy(t: Trajectory): Acceptance | undefined {
  const person = new Set(t.actors.filter((a) => a.kind === "person").map((a) => a.id));
  if (t.things.some((x) => x.kind === "settlement" && x.state === "done" && x.actor !== undefined && person.has(x.actor) && t.links.some((l) => l.kind === "settled" && l.from === x.id && l.to === t.id))) return "person";
  if (t.things.some((x) => x.kind === "decision" && x.id.startsWith("decision:acceptance:") && x.title === "Accepted" && x.state === "done" && x.actor !== undefined && person.has(x.actor) && t.links.some((l) => l.kind === "decided" && l.from === x.id && l.to === t.id))) return "person";
  return t.terms.mode === "gauntlet" && t.state === "done" && t.things.some((x) => x.kind === "settlement") ? "gauntlet" : undefined;
}

export type Standing = { readonly level: "suggested" | "seen once" | "seen again" | "checked"; readonly words: string };
/** What the kept evidence supports. Being promoted to a capability in use is a separate step that a person takes. */
export function standingOf(from: readonly { readonly accepted?: Acceptance; readonly checked: boolean }[]): Standing {
  const good = from.filter((x) => x.accepted), checked = from.filter((x) => x.accepted && x.checked).length;
  if (good.length >= 2 && checked >= 2) return { level: "checked", words: `Accepted ${good.length} times, ${checked} of them with an independent check.` };
  if (from.length >= 2) return { level: "seen again", words: `Seen in ${from.length} pieces of work, ${good.length} of them accepted. More accepted work with an independent check would be needed to rely on it.` };
  if (good[0]) return { level: "seen once", words: `It worked once, and ${good[0].accepted === "person" ? "a person accepted the result" : "the Gauntlet settled every requirement"}. That does not show it will work again.` };
  return { level: "suggested", words: "Taken from work nobody has accepted yet." };
}

/** A kept way of working as the first, inert stage of the ordinary capability lifecycle: specified, and not yet usable. */
export function capabilityOf(c: Pick<Candidate, "id" | "title" | "why">, trajectoryId: string): { readonly def: CapabilityContractDef; readonly binding: ImplementationBinding } {
  const slug = c.title.replace(/^How to: /, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "work", mark = [...c.id].reduce((n, ch) => (Math.imul(n, 31) + ch.charCodeAt(0)) >>> 0, 7).toString(36), id = `capability.learned.${slug}-${mark}`;
  return {
    def: { id, category: "learned", purpose: `${c.title}. ${c.why}`.slice(0, 400), consumes: [], produces: [], authority: ["advise"], conflicts: [], complements: [], acceptance: [], owns: [] },
    binding: { capabilityId: id, implementationId: `${id}.first`, provider: "trajectory", executorKind: "llm", setup: { trajectory: trajectoryId, candidate: c.id } },
  };
}

/** An independent check: someone other than the one who did the work looked, and said it holds. */
export function wasChecked(t: Trajectory): boolean {
  const live = shownLinks(t), backs = new Set(live.filter((l) => l.kind === "supports" && l.basis === "observed").map((l) => l.from)), instruments = new Set(t.things.filter((x) => x.kind === "check" && t.actors.some((a) => a.id === x.actor && a.kind === "system")).map((x) => x.id));
  // Either someone else checked it and came back with support, or an instrument did, as in a Gauntlet run.
  return [...backs].some((id) => instruments.has(id)) || live.some((l) => l.kind === "verifies" && live.some((r) => r.kind === "returned" && r.from === l.from && backs.has(r.to)));
}
