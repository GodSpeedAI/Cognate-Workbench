// One effect, one question.
//
// An Expert's edit or command goes through `expert.tool.invoke`, which keeps the durable record of the effect and then calls
// the tool itself. The runtime governs both calls, and only the first can wait for a person. So an authority that wants an
// approval for `tool.edit` was asked twice, and the second question could never be answered: the work always failed.
//
// Here the authority is asked once, at the call that can wait, by the name of the tool that will really run. The call inside
// uses that same decision, once, for that same step. Both stores live only in this process and in the async context of the
// step, so nothing a model, a caller or another step says can reach them. A call without them is asked about as it was.
import { AsyncLocalStorage } from "node:async_hooks";
import type { GovernanceAuthority, GovernanceDecision } from "@godspeedai/cognate-runtime-bun";

export const EXPERT_EFFECT_CAPABILITY = "expert.tool.invoke";
export interface NamedEffect { readonly tool: string; decision?: GovernanceDecision }
const named = new AsyncLocalStorage<NamedEffect>(), inside = new AsyncLocalStorage<{ readonly capability: string; decision?: GovernanceDecision }>();

/** Runs one Expert effect whose authority question is about `tool`. */
export const askedAs = <T>(tool: string, work: () => Promise<T>): Promise<T> => named.run({ tool }, work);
/** The effect the current step was named as, to be kept beside its durable record. */
export const effectNow = (): NamedEffect | undefined => named.getStore();
/** Runs the tool inside the effect it was asked about. The decision is used up by the first call. */
export function withinEffect<T>(effect: NamedEffect | undefined, tool: string, work: () => Promise<T>): Promise<T> {
  if (!effect) return work();
  if (effect.tool !== tool) throw new Error("This step was asked about as another tool.");
  const decision = effect.decision; delete effect.decision;
  return inside.run({ capability: `tool.${tool}`, ...(decision ? { decision } : {}) }, work);
}

export function oneQuestionPerEffect(authority: GovernanceAuthority): GovernanceAuthority {
  return {
    async decide(operation, worldRef, approval) {
      if (operation.kind !== "capability") return authority.decide(operation, worldRef, approval);
      const id = operation.request.capability.id, within = inside.getStore(), effect = named.getStore();
      if (within?.decision && within.capability === id) { const { decision } = within; delete within.decision; return decision; }
      if (!effect || within || id !== EXPERT_EFFECT_CAPABILITY) return authority.decide(operation, worldRef, approval);
      delete effect.decision;
      const decision = await authority.decide({ ...operation, request: { ...operation.request, capability: { ...operation.request.capability, id: `tool.${effect.tool}` } } }, worldRef, approval);
      if (decision.disposition === "allow" || decision.disposition === "constrained_allow") effect.decision = decision;
      return decision;
    },
    ...(authority.approvalState ? { approvalState: (id: string) => authority.approvalState!(id) } : {}),
  };
}
