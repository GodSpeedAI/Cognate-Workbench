// What a person is shown about the agent that would run, and the digest that goes back with their request.
// Workbench compares it in the same write that admits the act, so nothing shown earlier has to still be true elsewhere.
import { fingerprint } from "./state.ts";
import type { ExpertModelBudget } from "./economics.ts";
import { EXPERT_TOOLS, type Assignment, type Expert, type ExpertTool } from "./types.ts";

export interface ShownModel { readonly providerId: string; readonly baseURL: string; readonly model: string }

/** The most model and tool rounds one run takes, whoever's it is. */
export const MAX_TOOL_STEPS = 20;

export interface ShownDefinition {
  readonly digest: string;
  readonly name: string;
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly model: ShownModel;
  readonly workspaceId: string;
  readonly access: string;
  readonly maxSteps: number;
  readonly budget?: ExpertModelBudget;
}

export const DEFINITION_CHANGED = "failed_precondition: the agent is not the one you were shown (its name, instructions, tools, limits, model, folder or task changed). Nothing was started; look at the preview again.";
export const DEFINITION_REQUIRED = "failed_precondition: a hand-over from another product must say which agent definition the person was shown. Nothing was started.";

export const accessOf = (tools: readonly string[]): string =>
  tools.some((tool) => tool === "edit" || tool === "bash" || tool === "run_code") ? "Can change files and run commands" : "Can read, not change";

interface Parts {
  readonly name: string; readonly instructions: string; readonly tools: readonly string[]; readonly model: ShownModel & { readonly protocol?: unknown; readonly auth?: unknown; readonly apiVersion?: unknown };
  readonly workspaceId: string; readonly maxSteps: number; readonly budget?: ExpertModelBudget | undefined;
}

/** `also` is what the digest covers beyond what is returned here to be shown. */
const shown = ({ budget, ...given }: Parts, also: Record<string, unknown> = {}): ShownDefinition => {
  const parts = {
    name: given.name, instructions: given.instructions, tools: [...given.tools].sort(),
    model: { providerId: given.model.providerId, baseURL: given.model.baseURL, model: given.model.model },
    workspaceId: given.workspaceId, maxSteps: given.maxSteps, ...(budget ? { budget } : {}),
  };
  // How the provider is signed in to is confirmed as well: a keyless route is not the same as one that sends a key.
  const { protocol, auth, apiVersion } = given.model;
  return { digest: fingerprint({ ...parts, signIn: { protocol: protocol ?? null, auth: auth ?? null, apiVersion: apiVersion ?? null }, ...also }), ...parts, access: accessOf(parts.tools) };
};

/** The tools a conversation with one Expert gets: its own, the typed return, and no Team tools. */
export function soloTools(tools: readonly ExpertTool[]): ExpertTool[] {
  const allowed = tools.filter((tool) => (EXPERT_TOOLS as readonly string[]).includes(tool) && tool !== "team_delegate" && tool !== "team_message");
  return allowed.includes("expert_return") ? allowed : [...allowed, "expert_return"];
}

export const instructionsOf = (e: Expert): string => `${e.definition.specialization}\n${e.definition.instructions}`;

/** What a new hand-off to this Expert would run now. */
export const currentDefinition = (e: Expert, model: ShownModel, workspaceId: string): ShownDefinition =>
  shown({ name: e.name, instructions: instructionsOf(e), tools: soloTools(e.definition.tools), model, workspaceId, maxSteps: e.definition.maxSteps, budget: e.definition.budget });

/** What this Assignment runs: the definition frozen when it was admitted. A retry runs this again. */
export const frozenDefinition = (a: Assignment): ShownDefinition => shown({
  name: a.execution.definition?.name ?? "", instructions: a.execution.definition?.instructions ?? a.execution.instructions,
  tools: a.execution.tools, model: a.execution.route, workspaceId: a.workspaceId, maxSteps: a.execution.maxSteps, budget: a.execution.budget,
});

/** A delegate is the person's own agent: what Workbench freezes for it is who, where, on which model and for which task. */
export const delegateDefinition = (d: { readonly delegateId: string; readonly sessionId: string; readonly workspaceId: string; readonly model: ShownModel; readonly taskId?: string | undefined }): ShownDefinition =>
  shown({ name: "", instructions: "", tools: [], model: d.model, workspaceId: d.workspaceId, maxSteps: MAX_TOOL_STEPS }, { delegateId: d.delegateId, sessionId: d.sessionId, taskId: d.taskId ?? null });
