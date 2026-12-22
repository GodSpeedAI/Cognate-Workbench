// What a person is shown about the agent that would run, and the digest that goes back with their request.
// Workbench compares it in the same write that admits the act, so nothing shown earlier has to still be true elsewhere.
import { fingerprint } from "./state.ts";
import { EXPERT_TOOLS, type Assignment, type Expert, type ExpertTool } from "./types.ts";

export interface ShownModel { readonly providerId: string; readonly baseURL: string; readonly model: string }

export interface ShownDefinition {
  readonly digest: string;
  readonly name: string;
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly model: ShownModel;
  readonly workspaceId: string;
  readonly access: string;
}

export const DEFINITION_CHANGED = "failed_precondition: the agent is not the one you were shown (its name, instructions, tools, model or folder changed). Nothing was started; look at the preview again.";

export const accessOf = (tools: readonly string[]): string =>
  tools.some((tool) => tool === "edit" || tool === "bash" || tool === "run_code") ? "Can change files and run commands" : "Can read, not change";

const shown = (name: string, instructions: string, tools: readonly string[], model: ShownModel, workspaceId: string): ShownDefinition => {
  const parts = { name, instructions, tools: [...tools].sort(), model: { providerId: model.providerId, baseURL: model.baseURL, model: model.model }, workspaceId };
  return { digest: fingerprint(parts), ...parts, access: accessOf(tools) };
};

/** The tools a conversation with one Expert gets: its own, the typed return, and no Team tools. */
export function soloTools(tools: readonly ExpertTool[]): ExpertTool[] {
  const allowed = tools.filter((tool) => (EXPERT_TOOLS as readonly string[]).includes(tool) && tool !== "team_delegate" && tool !== "team_message");
  return allowed.includes("expert_return") ? allowed : [...allowed, "expert_return"];
}

export const instructionsOf = (e: Expert): string => `${e.definition.specialization}\n${e.definition.instructions}`;

/** What a new hand-off to this Expert would run now. */
export const currentDefinition = (e: Expert, model: ShownModel, workspaceId: string): ShownDefinition =>
  shown(e.name, instructionsOf(e), soloTools(e.definition.tools), model, workspaceId);

/** What this Assignment runs: the definition frozen when it was admitted. A retry runs this again. */
export const frozenDefinition = (a: Assignment): ShownDefinition =>
  shown(a.execution.definition?.name ?? "", a.execution.definition?.instructions ?? a.execution.instructions, a.execution.tools, a.execution.route, a.workspaceId);

/** A delegate is the person's own agent: what Workbench decides for it is the model and the folder. */
export const delegateDefinition = (model: ShownModel, workspaceId: string): ShownDefinition => shown("", "", [], model, workspaceId);
