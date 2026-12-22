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
 * The one answer to "what may this run do now". The session's choices are kept in the order they were
 * made. A turn that names one (`choice`) was submitted with that record's mode, and nothing the client
 * says beside it counts. A turn that names none was submitted with `mode`, and the choice standing when
 * it starts applies. Either way a run is never above that record, nor above any choice made after it.
 */
export function sessionAccess(options: {
  readonly choice: string | undefined;
  readonly mode: unknown;
  readonly chosen: () => Promise<readonly AccessChoice[]>;
}): { readonly submitted: () => Promise<PermissionMode>; readonly now: () => Promise<PermissionMode> } {
  const { choice } = options;
  const lowest = (modes: readonly PermissionMode[]): PermissionMode => PERMISSION_MODES[Math.min(...modes.map((m) => PERMISSION_MODES.indexOf(m)))]!;
  /** Where the choices that bind this run start. */
  let from: number | undefined;
  const now = async (): Promise<PermissionMode> => {
    const choices = await options.chosen();
    if (choice !== undefined) {
      const at = choices.findIndex((c) => c.id === choice);
      // A record that is not there says nothing about what was allowed.
      return at < 0 ? "read-only" : lowest(choices.slice(at).map((c) => known(c.mode)));
    }
    from ??= Math.max(0, choices.length - 1);
    return lowest([known(options.mode), ...choices.slice(from).map((c) => known(c.mode))]);
  };
  return {
    now,
    async submitted() {
      if (choice === undefined) return known(options.mode);
      return known((await options.chosen()).find((c) => c.id === choice)?.mode);
    },
  };
}

export const allowedUnder = (mode: PermissionMode, tool: string): boolean => mode !== "read-only" || EFFECT_FREE.has(tool);

export const refusedByAccess = (tool: string): string =>
  `Error: "${tool}" is not available: the person chose Read Only, so nothing that changes files or runs commands may happen. Do not look for another way. Say what you would have done and that nothing was changed.`;
