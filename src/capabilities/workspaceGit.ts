// `workspace.git.*`: a person reviews and delivers the workspace's own changes (J-WS-git-deliver).
//
// These are the person's acts, like the operator terminal: they run in the unwrapped execution
// world registry, so a local workspace works under the `contained` posture, which governs agent
// effects. The operator guard refuses every agent and in-run caller before any process starts.
//
// A folder agents write from a sandbox has agent-controlled Git settings, so host Git never reads
// it: status, diff, commit, discard and undo run inside the sandbox (`gitSandbox.ts`), and push
// and pull request go through a host-owned copy of the branch (`gitPublish.ts`). That also holds
// after such a folder is reopened as a local one.
//
// With `taskId` of a Task bound to a checkout of this workspace, everything works on that checkout.
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import { keyedQueue } from "../serialised.ts";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { lstat, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { SandboxedRootRow } from "../projections/sandboxedRoots.ts";
import type { TaskCheckoutBindingRow } from "../projections/taskCheckoutBindings.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { checkpointFiles, RewindError, rewindFiles, rewindTo } from "../workbench/gitRewind.ts";
import { redact, runGit, worktreeExists, WORKTREE_CAPABLE_WORLD_KINDS } from "../workbench/gitOps.ts";
import { publishPullRequest, publishPush, type Publisher } from "../workbench/gitPublish.ts";
import { sandboxedGitProvider, SANDBOX_KIND, type Identity } from "../workbench/gitSandbox.ts";
import { gitCommit, gitDiff, gitDiscard, gitPullRequest, gitPush, gitRestore, gitStatus, repositoryPrograms } from "../workbench/gitReview.ts";

export const WORKSPACE_GIT_CAPABILITY_IDS = [
  "workspace.git.status",
  "workspace.git.diff",
  "workspace.git.commit",
  "workspace.git.discard",
  "workspace.git.push",
  "workspace.git.pullRequest",
] as const;
type CapabilityId = (typeof WORKSPACE_GIT_CAPABILITY_IDS)[number];

/** Git cannot be used on this folder. Status answers it as a fact; every other act refuses. */
class UnavailableError extends Error {
  /** Set when the person can make Git available by agreeing to run these programs. */
  constructor(message: string, readonly programs?: { readonly id: string; readonly commands: readonly string[] }) { super(message); }
}

interface Input {
  readonly workspaceId?: unknown;
  readonly taskId?: unknown;
  readonly path?: unknown;
  /** `[{ path, fingerprint }]`: the files, at the version the person was shown. */
  readonly files?: unknown;
  /** The commit the person was shown. */
  readonly head?: unknown;
  readonly message?: unknown;
  readonly undo?: unknown;
  /** A message's id (the files as they were then), or the point a rewind gave as its way back. */
  readonly rewind?: unknown;
  /** The person agreed to discard what was done since that way back was given. */
  readonly confirmed?: unknown;
  readonly title?: unknown;
  readonly body?: unknown;
  readonly draft?: unknown;
  readonly confirm?: unknown;
  /** The id of the repository's own programs the person agreed to run, sent only with what they
   *  start themselves: what a program does can change without its command changing. */
  readonly programs?: unknown;
}

/** More than any hand-written ignore file, and well under what one argument may carry. */
const MAX_IGNORE_BYTES = 64 * 1024;

/** A file of the person's own, whole lines up to the limit; "" when it is not there. */
async function ignoreRules(path: string): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return "";
      const buffer = Buffer.alloc(MAX_IGNORE_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const text = buffer.toString("utf8", 0, bytesRead).replaceAll("\0", "");
      return bytesRead < buffer.length ? text : text.slice(0, text.lastIndexOf("\n") + 1);
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}

/** Why a sandbox rooted at `root` cannot see a repository that the person knows is there. Looks
 *  only at whether `.git` entries exist: the host reads nothing from them. */
async function unreachable(root: string): Promise<string | undefined> {
  const entry = await lstat(join(root, ".git")).catch(() => undefined);
  if (entry) return entry.isDirectory() ? undefined : "This folder keeps its Git data outside it, where the sandbox cannot reach. Open the repository's main folder to use Changes.";
  for (let above = dirname(root); above !== dirname(above) && above !== homedir(); above = dirname(above)) {
    if (await lstat(join(above, ".git")).catch(() => undefined)) return "This folder is inside a Git repository. Open the repository's top folder to use Changes.";
  }
  return undefined;
}

/** The folders whose settings and hooks Git uses for `directory`: a linked worktree or a submodule
 *  keeps them elsewhere. Git itself is asked, as it would then look: this question runs no hook,
 *  filter or other program a repository can name. Empty where Git finds no repository; without an
 *  answer nothing else may run. */
export async function gitStorage(host: ExecutionWorldProvider, directory: string): Promise<readonly string[]> {
  const answers = await Promise.all(["--git-dir", "--git-common-dir"].map(what => runGit(host, directory, ["rev-parse", what], { env: { LC_ALL: "C" } })));
  if (answers.every(answer => !answer.ok && /not a git repository/i.test(answer.stderr))) return [];
  const failed = answers.find(answer => !answer.ok);
  if (failed) {
    const reason = failed.stderr.trim().split("\n")[0]!;
    throw new UnavailableError(`Git could not say where this repository keeps its settings: ${redact(reason) || `exit ${failed.exitCode}`}`);
  }
  return answers.map(answer => resolve(directory, answer.stdout.replace(/\n$/, "")));
}

interface Location {
  readonly provider: ExecutionWorldProvider;
  readonly directory: string;
  readonly checkout: boolean;
  /** Present when Git runs inside a sandbox rooted at `root`. */
  readonly sandbox?: { readonly root: string; readonly identity: Identity | undefined; readonly signingWanted: boolean };
}

export function workspaceGitComponent(options: {
  /** The registry WITHOUT the execution posture: see the header. */
  readonly registry: ExecutionWorldRegistry;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly protectedHome?: string;
  readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>>;
}): Component & { readonly keepFiles: (input: Record<string, unknown>, id: string) => Promise<void> } {
  const rows = async (name: string) => (await options.getService().readProjection(options.systemCaller, { name })).rows;

  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const within = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

  const hostProvider = () => options.registry.get("local");

  /** The person's name, email and signing wish, from their own global settings only. */
  const person = async (): Promise<{ readonly identity: Identity | undefined; readonly signingWanted: boolean }> => {
    const get = async (...args: string[]) => (await runGit(hostProvider(), "/", ["config", "--global", ...args], { env: { LC_ALL: "C" } })).stdout.trim();
    const [name, email, sign] = [await get("--get", "user.name"), await get("--get", "user.email"), await get("--bool", "--get", "commit.gpgsign")];
    return { identity: name && email ? { name, email } : undefined, signingWanted: sign === "true" };
  };

  /** The person's global ignore file, so that what they never commit does not show in a sandbox. */
  const globalIgnores = async (): Promise<string> => {
    const set = (await runGit(hostProvider(), "/", ["config", "--global", "--path", "--get", "core.excludesFile"], { env: { LC_ALL: "C" } })).stdout.replace(/\n$/, "");
    if (set) return isAbsolute(set) ? ignoreRules(set) : "";
    return ignoreRules(join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config"), "git", "ignore"));
  };

  const sandboxAt = async (provider: ExecutionWorldProvider, root: string, directory: string): Promise<Location> => {
    const { identity, signingWanted } = await person();
    return { provider: sandboxedGitProvider(provider, identity, await globalIgnores()), directory, checkout: false, sandbox: { root, identity, signingWanted } };
  };

  const locate = async (input: Input): Promise<Location> => {
    if (typeof input.workspaceId !== "string" || !input.workspaceId) throw new Error("a workspaceId is required");
    const workspace = (await rows("workspaces")).find(row => row.key === `record/${input.workspaceId}`)?.value as
      | { readonly root: string; readonly executionWorldId: string }
      | undefined;
    if (!workspace) throw new Error(`unknown workspace ${input.workspaceId}`);
    if (!options.registry.has(workspace.executionWorldId)) throw new UnavailableError("the workspace's execution world is not connected");
    const provider = options.registry.get(workspace.executionWorldId);
    if (provider.kind === SANDBOX_KIND) return sandboxAt(provider, workspace.root, workspace.root);
    if (!WORKTREE_CAPABLE_WORLD_KINDS.has(provider.kind)) {
      throw new UnavailableError(`Git is not available for a workspace in a '${provider.kind}' world. Open it as a local, WSL or SSH workspace.`);
    }
    const binding = typeof input.taskId === "string" && input.taskId
      ? (await rows("task-checkout-bindings")).map(row => row.value as unknown as TaskCheckoutBindingRow)
        .find(row => row.taskId === input.taskId && row.workspaceId === input.workspaceId)
      : undefined;
    if (binding && !(await worktreeExists(provider, binding.root))) {
      throw new UnavailableError(`the task's checkout folder is missing (${binding.root}): recreate it first`);
    }
    const directory = binding?.root ?? workspace.root;
    if (provider.kind === "local") {
      const [target, main] = [await real(directory), await real(workspace.root)];
      if (options.protectedHome) {
        const home = await real(options.protectedHome);
        if (within(home, target)) throw new UnavailableError("the Workbench application folder is protected");
      }
      // Was any of this repository ever writable from a sandbox? A checkout shares its settings.
      const sandboxed = (await rows("sandboxed-roots")).map(row => row.value as unknown as SandboxedRootRow)
        .filter(row => [target, main].some(path => within(row.root, path) || within(path, row.root)));
      if (sandboxed.length) {
        const world = sandboxed.find(row => within(row.root, target) && options.registry.has(row.worldId) && options.registry.get(row.worldId).kind === SANDBOX_KIND);
        if (!world) throw new UnavailableError("agents have worked here in a sandbox, so Git runs only inside one: open this folder as sandboxed again");
        return sandboxAt(options.registry.get(world.worldId), world.root, directory);
      }
      const storage = await Promise.all((await gitStorage(provider, target)).map(real));
      const shared = (await rows("sandboxed-roots")).map(row => row.value as unknown as SandboxedRootRow)
        .find(row => storage.some(path => within(row.root, path) || within(path, row.root)));
      if (shared) throw new UnavailableError(`this folder shares its Git settings with ${shared.root}, where agents have worked in a sandbox, so Git does not run here: review and commit there`);
    }
    const commands = await repositoryPrograms(provider, directory);
    if (commands.length) {
      const id = createHash("sha256").update(JSON.stringify([directory, commands])).digest("hex");
      if (input.programs !== id) throw new UnavailableError("this repository's own settings run programs when Git reads its files", { id, commands });
    }
    return { provider, directory, checkout: binding !== undefined };
  };

  const publisher = (at: Location): Publisher => {
    if (!options.protectedHome) throw new Error("publishing from a sandbox needs the application data folder");
    return {
      sandbox: at.provider,
      directory: at.directory,
      root: at.sandbox!.root,
      host: hostProvider(),
      store: join(options.protectedHome, "git-publish", createHash("sha256").update(at.directory).digest("hex").slice(0, 24)),
    };
  };

  // One act at a time per directory, so a double click cannot interleave two writes.
  const serially = keyedQueue();

  const handlers: Readonly<Record<CapabilityId, (input: Input) => Promise<unknown>>> = {
    "workspace.git.status": async (input) => {
      let at;
      try {
        at = await locate(input);
      } catch (error) {
        if (!(error instanceof UnavailableError)) throw error;
        return { repository: false, reason: `${error.message[0]!.toUpperCase()}${error.message.slice(1)}.`.replace(/\.\.$/, "."), directory: "", checkout: false, ...(error.programs ? { programs: error.programs } : {}) };
      }
      const status = await gitStatus(at.provider, at.directory);
      const why = !status.repository && at.sandbox ? await unreachable(at.sandbox.root) : undefined;
      return { ...status, ...(why ? { reason: why } : {}), directory: at.directory, checkout: at.checkout };
    },
    "workspace.git.diff": async (input) => {
      const at = await locate(input);
      return gitDiff(at.provider, at.directory, input.path);
    },
    "workspace.git.commit": async (input) => {
      const at = await locate(input);
      if (at.sandbox && !at.sandbox.identity) return { ok: false, reason: "Set user.name and user.email in your global Git settings, then commit.", output: "" };
      return serially(at.directory, () => gitCommit(at.provider, at.directory, input.files, input.message, at.sandbox));
    },
    "workspace.git.discard": async (input) => {
      const at = await locate(input);
      return serially(at.directory, async () => {
        if (input.rewind !== undefined) {
          try {
            return await rewind(at, input.workspaceId as string, input.rewind, input.confirmed === true);
          } catch (error) {
            // Answered, not thrown, so the way back reaches the person with the reason.
            if (error instanceof RewindError) return { failed: error.message, undo: error.undo };
            throw error;
          }
        }
        return input.undo !== undefined ? gitRestore(at.provider, at.directory, input.undo) : gitDiscard(at.provider, at.directory, input.files);
      });
    },
    "workspace.git.push": async (input) => {
      const at = await locate(input);
      return serially(at.directory, () => at.sandbox ? publishPush(publisher(at), input) : gitPush(at.provider, at.directory, input));
    },
    "workspace.git.pullRequest": async (input) => {
      const at = await locate(input);
      return serially(at.directory, () => at.sandbox ? publishPullRequest(publisher(at), input) : gitPullRequest(at.provider, at.directory, input));
    },
  };

  /** To a message's copy, or to the point an earlier rewind gave as its way back. */
  const rewind = async (at: Location, workspaceId: string, to: unknown, confirmed: boolean) => {
    const working = (await rows("sessions")).some(row => {
      const session = row.value as { readonly workspaceId?: string; readonly lastStatus?: string };
      return session.workspaceId === workspaceId && (session.lastStatus === "running" || session.lastStatus === "waiting");
    });
    if (working) throw new Error("A conversation in this workspace is still working: wait for it or stop it, then rewind.");
    if (typeof to === "string") return rewindFiles(at.provider, at.directory, to);
    const point = to as { readonly directory?: unknown; readonly head?: unknown; readonly ref?: unknown; readonly left?: unknown; readonly after?: unknown; readonly rules?: unknown } | null;
    if (typeof point?.directory !== "string" || typeof point.head !== "string" || (point.ref !== undefined && typeof point.ref !== "string")
      || (point.left !== undefined && !(Array.isArray(point.left) && point.left.every(path => typeof path === "string"))) || typeof point.after !== "string" || typeof point.rules !== "string") throw new Error("that is not a point to rewind to");
    return rewindTo(at.provider, at.directory, {
      directory: point.directory,
      head: point.head,
      after: point.after,
      rules: point.rules,
      ...(point.ref !== undefined ? { ref: point.ref } : {}),
      ...(point.left !== undefined ? { left: point.left as readonly string[] } : {}),
    }, confirmed);
  };

  /** Taken as a turn starts. A folder Git may not run in on its own gets none, and rewinding says so. */
  const keepFiles = async (input: Input, id: string): Promise<void> => {
    // Over SSH each Git command is a round trip, and a copy takes several: a turn there does not wait for one.
    const world = ((await rows("workspaces")).find(row => row.key === `record/${input.workspaceId}`)?.value as { readonly executionWorldId: string } | undefined)?.executionWorldId;
    if (world !== undefined && options.registry.has(world) && options.registry.get(world).kind === "ssh") return;
    const at = await locate(input);
    await serially(at.directory, () => checkpointFiles(at.provider, at.directory, id));
  };

  const contract = (id: CapabilityId) => ({ id, version: "1.0.0", semanticRef: options.semanticRefs[id] });
  return {
    id: "workspace:git",
    keepFiles,
    provides: WORKSPACE_GIT_CAPABILITY_IDS.map(contract),
    activate(fiber) {
      for (const id of WORKSPACE_GIT_CAPABILITY_IDS) {
        fiber.provide(contract(id), async (input, ctx) => {
          await operatorOnly(ctx, id);
          return handlers[id]((input ?? {}) as Input);
        });
      }
    },
  };
}
