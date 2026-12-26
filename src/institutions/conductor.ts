/**
 * The coordinator of an institution's stage. Which step comes next follows from the approved arrangement alone, so no model is
 * asked: this gives out every step that is open and says when none is left. The work still goes through `team.delegate`, which
 * refuses a step whose turn has not come, and the Experts who do and check the work are asked as before.
 */
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { progress } from "../experts/arrangement.ts";
import { stepsGiven } from "../experts/service.ts";
import type { ExpertState } from "../experts/types.ts";

/** Only the coordinator an institution made for itself. A Team somebody set up by hand keeps the lead they chose. */
export const LEAD = /^inst-[\w-]+-lead$/;

export function conduct(state: ExpertState, assignmentId: string): ModelResponse | null {
  const root = state.assignments[assignmentId];
  if (!root?.arrangement || !LEAD.test(root.expertId)) return null;
  const now = progress(root.arrangement.plan, stepsGiven(state, root));
  const answer = (content: string, toolCalls: ModelResponse["toolCalls"]): ModelResponse => ({ message: { role: "assistant", content, ...(toolCalls.length ? { toolCalls } : {}) }, toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", model: "arrangement", usage: { inputTokens: 0, outputTokens: 0 } } as ModelResponse);
  if (now.open.length) return answer("", now.open.map((o) => ({ id: `${assignmentId}:${o.step}`.slice(0, 200), name: "team_delegate", arguments: { expertId: o.expertId, purpose: root.purpose, acceptance: root.asked?.length ? [...root.asked] : ["Your own step is done, and what shows it is written down"] } })));
  return answer(now.standing === "done" ? "Every step of this stage has come back." : `The stage cannot go on: ${now.stuck ?? "a step did not pass"}.`, []);
}
