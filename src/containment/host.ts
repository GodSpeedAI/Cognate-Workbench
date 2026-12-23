// This server's containment policy. It is loaded at boot, or goes from absent to present once when a person attests;
// after that it never changes (a change needs a restart).
import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateContainmentConfig, type ContainmentConfig } from "../capabilities/containedWorkspace.ts";
import { openProgram } from "./program.ts";

export const CONTAINMENT_FILE = "containment.json";
export const CONTAINMENT_ENV = "COGNATE_LINUX_CONTAINMENT_CONFIG";

export interface ContainmentHost {
  current(): ContainmentConfig | undefined;
  /** Whether the sandbox is in force now: the one fact every surface reports. */
  ready(): Promise<boolean>;
  /** Why a configured sandbox is not in force, in plain words. */
  problem(): Promise<string | undefined>;
  /** Set by the environment: the data home file is then not used, and nothing can be attested over it. */
  readonly fromEnvironment: boolean;
  /** The files that decide the policy; no contained folder may overlap them. */
  readonly configPaths: readonly string[];
  activate(config: ContainmentConfig): void;
}

const changed = (path: string) => `The sandbox program at ${path} changed since you trusted it. Agents cannot run or edit anything until you restart Workbench and trust it again.`;

/** The same checks a measurement makes, on the same open file: missing, not runnable, oversized or other bytes. */
async function mismatch(config: ContainmentConfig): Promise<string | undefined> {
  const path = config.executablePath;
  const program = await openProgram(path);
  if (program === "missing" || program === "not-a-file") return `The sandbox program at ${path} is missing.`;
  if (program === "not-executable") return `The sandbox program at ${path} is not executable.`;
  if (program === "too-large") return changed(path);
  await program.close();
  return program.sha256 === config.provenance.binarySha256 ? undefined : changed(path);
}

export async function loadContainmentHost(options: { readonly home: string; readonly environmentPath?: string; readonly injected?: ContainmentConfig }): Promise<ContainmentHost> {
  const file = join(options.home, CONTAINMENT_FILE);
  const environmentPath = options.environmentPath;
  let config: ContainmentConfig | undefined;
  let loadProblem: string | undefined;
  if (options.injected) {
    config = validateContainmentConfig(structuredClone(options.injected));
  } else {
    const path = environmentPath ?? file;
    let text: string | undefined;
    try { text = await readFile(path, "utf8"); }
    catch (error) {
      if (environmentPath || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (text !== undefined) {
      try {
        const parsed = validateContainmentConfig(JSON.parse(text));
        loadProblem = await mismatch(parsed);
        if (!loadProblem) config = parsed;
      } catch (error) {
        // An operator's own file that cannot be read stops the start; ours disables the sandbox and says why.
        if (environmentPath) throw new Error(error instanceof SyntaxError ? "Invalid host Linux containment configuration JSON" : (error as Error).message);
        loadProblem = `The saved sandbox settings in ${path} cannot be used.`;
      }
    }
  }
  return {
    current: () => config,
    ready: async () => process.platform === "linux" && config !== undefined && (await mismatch(config)) === undefined,
    problem: async () => (config ? mismatch(config) : loadProblem),
    fromEnvironment: environmentPath !== undefined,
    configPaths: environmentPath ? [file, environmentPath] : [file],
    activate(next) {
      if (config) throw new Error("The sandbox is already set up. Restart Workbench to change it.");
      config = validateContainmentConfig(structuredClone(next));
      loadProblem = undefined;
    },
  };
}

/** Writes the trusted settings so that a reader sees either the old file or the whole new one, owner-only. */
export async function writeContainmentConfig(home: string, config: ContainmentConfig): Promise<void> {
  const file = join(home, CONTAINMENT_FILE);
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(validateContainmentConfig(config), null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
