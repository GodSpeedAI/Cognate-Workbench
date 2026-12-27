/**
 * The coordinator of an institution's stage. Which step comes next follows from the approved arrangement alone, so no model is
 * asked: this gives out every step that is open and says when none is left. The work still goes through `team.delegate`, which
 * refuses a step whose turn has not come, and the Experts who do and check the work are asked as before.
 */
import type { ModelRequest, ModelResponse } from "@godspeedai/cognate-capabilities";
import { progress } from "../experts/arrangement.ts";
import { stepsGiven } from "../experts/service.ts";
import type { ExpertState } from "../experts/types.ts";

/** Only the coordinator an institution made for itself, in the Team it made with it. A Team somebody set up by hand keeps the lead they chose. */
const own = (expertId: string, teamId: string | null | undefined): boolean => { const tag = /^inst-([0-9a-f]{8})-lead$/.exec(expertId)?.[1]; return tag !== undefined && new RegExp(`^inst-${tag}-team-[0-9a-f]{12}$`).test(teamId ?? ""); };

/** A hand-over that was refused is tried once more, and then the stage ends saying why. */
const MAX_REFUSED = 2;

export function conduct(state: ExpertState, assignmentId: string, said: ModelRequest["messages"]): ModelResponse | null {
  const root = state.assignments[assignmentId];
  if (!root?.arrangement || !own(root.expertId, root.teamId)) return null;
  const now = progress(root.arrangement.plan, stepsGiven(state, root));
  const answer = (content: string, toolCalls: ModelResponse["toolCalls"] = []): ModelResponse => ({ message: { role: "assistant", content, ...(toolCalls.length ? { toolCalls } : {}) }, toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", model: "arrangement", usage: { inputTokens: 0, outputTokens: 0 } } as ModelResponse);
  const refused = (step: string) => said.flatMap((m) => (m.role === "tool" && m.toolCallId?.startsWith(`${step}#`) && String(m.content).startsWith("Error:") ? [String(m.content)] : []));
  const open = now.open.filter((o) => refused(o.step).length < MAX_REFUSED);
  // Each call has a name of its own: the loop takes a name it has seen before for the same call.
  if (open.length) return answer("", open.map((o) => ({ id: `${o.step}#${said.length}`, name: "team_delegate", arguments: { expertId: o.expertId, purpose: root.purpose, acceptance: root.asked?.length ? [...root.asked] : ["Your own step is done, and what shows it is written down"] } })));
  if (now.open.length) return answer(`The stage is not finished. ${now.open.map((o) => `${o.step} could not be given out: ${refused(o.step).at(-1)}`).join(" ")}`);
  if (now.standing === "done") return answer("Every step of this stage has come back.");
  return answer(now.standing === "working" ? "The stage is not finished. Some steps are still being worked on." : `The stage is not finished: ${now.stuck ?? "a step did not pass"}.`);
}
