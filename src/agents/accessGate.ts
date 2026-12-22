// The one place that decides what Read Only allows. The agent loop asks here before anything with an
// effect runs, so the answer does not depend on what the model was offered or told.
import type { AccessChoice } from "../capabilities/agentPorts.ts";
import { isPermissionMode, PERMISSION_MODES, type PermissionMode } from "../settings.ts";

/** Tools that change nothing outside the session's own record. Anything not listed counts as an effect,
 *  so a new tool is withheld under Read Only until someone decides otherwise. A subagent is here because
 *  it is started under the same access as its parent. */
const EFFECT_FREE = new Set(["read", "grep", "glob", "todo_write", "exit_plan_mode", "subagent", "skill_load", "ui_context", "ui_timeline", "ui_compare", "ui_inspect"]);

/** A mode this build does not know is treated as Read Only. */
const known = (mode: unknown): PermissionMode => (isPermissionMode(mode) ? mode : "read-only");

/**
 * The one answer to "what may this run do now": the access it was submitted with, tightened by what
 * the person has chosen for the session since. `known` is the id of the choice the client had seen
 * when it submitted; without one, whatever is recorded applies. A run never gets more than it was
 * submitted with. The submitted value is held here so nothing can act on it alone.
 */
export function sessionAccess(options: {
  readonly submitted: unknown;
  readonly known: string | null | undefined;
  readonly chosen: () => Promise<AccessChoice | null>;
}): () => Promise<PermissionMode> {
  const turn = known(options.submitted);
  return async () => {
    const choice = await options.chosen();
    if (!choice || choice.id === options.known) return turn;
    return PERMISSION_MODES[Math.min(PERMISSION_MODES.indexOf(turn), PERMISSION_MODES.indexOf(known(choice.mode)))]!;
  };
}

export const allowedUnder = (mode: PermissionMode, tool: string): boolean => mode !== "read-only" || EFFECT_FREE.has(tool);

export const refusedByAccess = (tool: string): string =>
  `Error: "${tool}" is not available: the person chose Read Only, so nothing that changes files or runs commands may happen. Do not look for another way. Say what you would have done and that nothing was changed.`;
