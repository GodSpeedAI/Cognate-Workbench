// What the coding agent reads from the host at the start of a turn. The agent calls each of these inside a
// recorded step, so a replay sees the answer the first run saw.
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { ModelConfig } from "../components/providerRegistry.ts";
import { FileTooLargeError, readFileBounded } from "../boundedRead.ts";
import { MAX_READ_FILE_BYTES } from "../capabilities/tools.ts";
import { readTextUpTo } from "../capabilities/agentPorts.ts";
import type { CodingEnvironment } from "./codingPrompt.ts";
import { SANDBOX_KIND, SANDBOX_ROOT } from "../workbench/gitSandbox.ts";
import { folderInstructions, instructionFile, nestedInstructions, type InstructionFile, type ReadInside } from "./projectInstructions.ts";

export interface CodingWorkspace {
  readonly root: string;
  readonly executionWorldId: string;
}

export interface CodingModel {
  readonly model: string;
  readonly protocol?: string;
  /** Context window in tokens. */
  readonly window: number;
}

export interface CodingHost {
  /** Under Read Only no command is run, not even to read status: the world refuses to start it. */
  environment(workspace: CodingWorkspace): Promise<CodingEnvironment>;
  instructions(workspace: CodingWorkspace): Promise<readonly InstructionFile[]>;
  nested(workspace: CodingWorkspace, touched: string, loaded: readonly string[]): Promise<readonly InstructionFile[]>;
  /** The mounted model, or the one this turn was given. */
  model(route?: ModelConfig): Promise<CodingModel>;
  maxToolSteps(): Promise<number>;
  /** The access the person saved, for a turn that was started without one. */
  defaultAccess(): Promise<string>;
}

const MAX_STATUS_LINES = 30;
const TOO_LARGE = `[not loaded: this file is over ${MAX_READ_FILE_BYTES / 1024 / 1024} MB]`;

/** Reads files under the workspace root; a symbolic link that leaves the root is not followed. */
function readerFor(provider: ExecutionWorldProvider, root: string): ReadInside {
  const fs = provider.fileSystem;
  return async (relative) => {
    try {
      const path = fs.resolve(root, relative);
      if (provider.kind === "local") {
        const [realRoot, real] = await Promise.all([realpath(root), realpath(path)]);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) return undefined;
      } else {
        // Without realpath, refuse every link: each part must be listed as a plain folder or file.
        let dir = fs.resolve(root, ".");
        const parts = relative.split("/");
        for (let i = 0; i < parts.length; i++) {
          const entry = (await fs.list(dir)).find((e) => e.name === parts[i]);
          if (entry?.kind !== (i === parts.length - 1 ? "file" : "directory")) return undefined;
          dir = `${dir}/${parts[i]}`;
        }
      }
      // Another machine's file cannot be read in pieces through this port, so there its size is asked first.
      if (provider.kind !== "local" && ((await fs.stat(path))?.size ?? 0) > MAX_READ_FILE_BYTES) return TOO_LARGE;
      const text = await readTextUpTo(fs, path, MAX_READ_FILE_BYTES);
      return Buffer.byteLength(text) > MAX_READ_FILE_BYTES ? TOO_LARGE : text;
    } catch (error) {
      return (error as Error).name === "FileTooLargeError" ? TOO_LARGE : undefined;
    }
  };
}

export function createCodingHost(options: {
  readonly registry: ExecutionWorldRegistry;
  /** The Workbench data home; its AGENTS.md is the person's own instructions. */
  readonly home: string;
  readonly model: (route?: ModelConfig) => Promise<CodingModel>;
  readonly maxToolSteps: () => Promise<number>;
  readonly defaultAccess: () => Promise<string>;
}): CodingHost {
  const world = (workspace: CodingWorkspace) => options.registry.get(workspace.executionWorldId);
  return {
    model: options.model,
    maxToolSteps: options.maxToolSteps,
    defaultAccess: options.defaultAccess,
    async environment(workspace) {
      const date = new Date().toISOString().slice(0, 10);
      let provider: ExecutionWorldProvider;
      try {
        provider = world(workspace);
      } catch {
        return { platform: "unknown", date, effectsRefused: false };
      }
      const effectsRefused = provider.metadata?.effects === "refused";
      const platform = provider.kind === "local" ? process.platform : `${provider.kind} workspace`;
      const head = await readerFor(provider, workspace.root)(".git/HEAD");
      let branch = head?.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length).trim() : undefined;
      let status: string | undefined;
      // A contained command spends the person's execution quota, so status is read only where it is free.
      if (!effectsRefused && (provider.kind === "local" || provider.kind === "ssh" || provider.kind === "wsl")) {
        try {
          // A repository's own configuration must not get to run a program just because a turn started.
          const out = await provider.process.exec({ argv: ["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "status", "--short", "--branch"], cwd: workspace.root, timeoutMs: 5_000 });
          if (out.exitCode === 0 && !out.timedOut) {
            const lines = out.stdout.split("\n").filter(Boolean);
            if (lines[0]?.startsWith("## ")) branch = lines.shift()!.slice(3).split("...")[0];
            status = [...lines.slice(0, MAX_STATUS_LINES), ...(lines.length > MAX_STATUS_LINES ? [`(${lines.length - MAX_STATUS_LINES} more)`] : [])].join("\n");
          }
        } catch {
          // No git, or no commands here: the prompt simply says nothing about status.
        }
      }
      return { platform, date, ...(branch ? { branch } : {}), ...(status === undefined ? {} : { status }), effectsRefused, ...(provider.kind === SANDBOX_KIND ? { mountedAt: SANDBOX_ROOT } : {}) };
    },
    async instructions(workspace) {
      const files: InstructionFile[] = [];
      try {
        const own = await readFileBounded(join(options.home, "AGENTS.md"), MAX_READ_FILE_BYTES).catch((error) => {
          if (error instanceof FileTooLargeError) return TOO_LARGE;
          throw error;
        });
        files.push(instructionFile("(yours) AGENTS.md", own));
      } catch {
        // The person has none.
      }
      try {
        files.push(...(await folderInstructions(readerFor(world(workspace), workspace.root), "", new Set())));
      } catch {
        // The world is not connected; its tools will say so.
      }
      return files;
    },
    async nested(workspace, touched, loaded) {
      try {
        const root = workspace.root.replace(/[\\/]+$/, "");
        const relative = touched.startsWith(`${root}/`) ? touched.slice(root.length + 1) : touched;
        return await nestedInstructions(readerFor(world(workspace), workspace.root), relative, new Set(loaded));
      } catch {
        return [];
      }
    },
  };
}
