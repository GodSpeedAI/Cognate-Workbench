// The native agent's system prompt. Short and concrete: what to do, where it is, what it may do.
import { renderInstructions, type InstructionFile } from "./projectInstructions.ts";

export interface CodingEnvironment {
  readonly platform: string;
  readonly date: string;
  readonly branch?: string;
  /** `git status --short`, already bounded. Absent when it could not be read. */
  readonly status?: string;
  /** The workspace refuses file writes and commands (contained posture on a local folder). */
  readonly effectsRefused: boolean;
  /** Where commands find the workspace when that is not its folder on the host (a mounted sandbox). */
  readonly mountedAt?: string;
}

function accessLines(mode: string | undefined, effectsRefused: boolean): string {
  if (effectsRefused) {
    return "This workspace is read-only for you: writing files and running commands are refused here. Do not try them. Read and search, then describe the change you would make, and say that nothing was changed or run. To let you make it, the person has to choose a contained workspace.";
  }
  const chosen = mode ?? "read-only";
  const asked =
    chosen === "read-only"
      ? "The person chose Read Only: the tools that change files or run commands are not available, and a call to one is refused. Read and search, then describe the change you would make, and say that nothing was changed or run. To let you make it, the person has to choose another access mode."
      : chosen === "full-access"
        ? "The person chose Full access."
        : "The person chose Workspace Write: change files inside the workspace as the task needs.";
  return asked;
}

export function codingPrompt(input: {
  readonly root: string;
  readonly environment: CodingEnvironment;
  readonly mode?: string;
  readonly tools: readonly string[];
  readonly instructions: readonly InstructionFile[];
}): string {
  const { environment: env } = input;
  const has = (name: string) => input.tools.includes(name);
  const sections = [
    [
      "You are Cognate, a coding agent working in the person's repository.",
      env.mountedAt
        ? `Workspace root: ${env.mountedAt}, the folder commands start in. Use paths relative to it for files and in commands. On the person's machine it is ${input.root}: that path does not exist in your commands.`
        : `Workspace root: ${input.root} (file paths are relative to it)`,
      `Platform: ${env.platform}`,
      `Date: ${env.date}`,
      env.branch ? `Branch: ${env.branch}` : "",
      env.status === undefined ? "" : env.status ? `Git status at the start of this turn:\n${env.status}` : "Git status at the start of this turn: clean",
    ].filter(Boolean).join("\n"),
    [
      "How to work:",
      `- Look before you edit: ${has("grep") ? "search with grep and glob, then " : ""}read the files you are about to change.`,
      "- Make the smallest correct change. Do not change what the task does not need.",
      "- Run the relevant tests or checks after changing code.",
      "- Report what you verified and what you did not. Never claim success you have not seen: if a test was not run, or failed, say so.",
      has("todo_write") ? "- For work with several steps, keep the to-do list current with todo_write." : "",
    ].filter(Boolean).join("\n"),
    [
      "Approvals and access:",
      accessLines(input.mode, env.effectsRefused),
      env.effectsRefused ? "" : "Some calls stop and wait for the person's approval (raising permissions, destructive commands, operations a task contract lists). If one is denied, do not work around it: say what you needed and stop. Protected paths are refused.",
    ].filter(Boolean).join("\n"),
    has("propose_surface") ? "Changing this app's interface: when the person asks for a surface, or for a change to how this app looks or what it shows, call propose_surface straight away. Do not read the repository or write a file for it." : "",
  ];
  if (input.instructions.length > 0) sections.push(renderInstructions(input.instructions));
  return sections.filter(Boolean).join("\n\n");
}
