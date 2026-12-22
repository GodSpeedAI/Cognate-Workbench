// The one place that decides what Read Only allows. The agent loop asks here before anything with an
// effect runs, so the answer does not depend on what the model was offered or told.
import { isPermissionMode, PERMISSION_MODES, type PermissionMode } from "../settings.ts";

/** Tools that change nothing outside the session's own record. Anything not listed counts as an effect,
 *  so a new tool is withheld under Read Only until someone decides otherwise. A subagent is here because
 *  it is started under the same access as its parent. */
const EFFECT_FREE = new Set(["read", "grep", "glob", "todo_write", "exit_plan_mode", "subagent", "skill_load", "ui_context", "ui_timeline", "ui_compare", "ui_inspect"]);

/** A mode this build does not know is treated as Read Only. */
const known = (mode: unknown): PermissionMode => (isPermissionMode(mode) ? mode : "read-only");

/** The tighter of the access a turn started with and what the person has chosen since. */
export function stricterAccess(turn: unknown, since: unknown): PermissionMode {
  if (since === undefined) return known(turn);
  return PERMISSION_MODES[Math.min(PERMISSION_MODES.indexOf(known(turn)), PERMISSION_MODES.indexOf(known(since)))]!;
}

export const allowedUnder = (mode: PermissionMode, tool: string): boolean => mode !== "read-only" || EFFECT_FREE.has(tool);

export const refusedByAccess = (tool: string): string =>
  `Error: "${tool}" is not available: the person chose Read Only, so nothing that changes files or runs commands may happen. Do not look for another way. Say what you would have done and that nothing was changed.`;
