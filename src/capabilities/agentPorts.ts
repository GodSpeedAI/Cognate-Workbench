// Two things the agent needs that the framework's ports do not offer: creating a file without ever
// replacing one, and reading what access the person has chosen for a session.
import { dirname } from "node:path";
import type { ExecutionWorldRegistry, ExecutionWorldProvider, FileSystemPort } from "@godspeedai/cognate-execution";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

export class FileExistsError extends Error {
  override readonly name = "FileExistsError";
  constructor(readonly path: string) {
    super(`already exists: ${path}`);
  }
}

/** A file port that can create exclusively by itself. */
export type CreatingFileSystem = FileSystemPort & { createText?(path: string, content: string): Promise<void> };

/** One command argument may not exceed the kernel's limit, so content travels in pieces. */
const PIECE = 100_000;
// `set -C` opens with O_EXCL: a file that appears at any moment before is left as it is.
const CREATE = 'f=$1; shift; if [ -e "$f" ] || [ -L "$f" ]; then exit 73; fi; mkdir -p -- "${f%/*}" || exit 1; set -C; printf %s "$@" | base64 -d > "$f"';

/** For worlds reached only by commands. */
async function createByCommand(provider: ExecutionWorldProvider, root: string, path: string, content: string): Promise<void> {
  const fs = provider.fileSystem;
  // `mkdir -p` follows links, so every folder that already exists must be a real folder.
  let dir = fs.resolve(root, ".");
  for (const part of dirname(path).slice(dir.length).split(/[\\/]+/).filter(Boolean)) {
    const entry = (await fs.list(dir)).find((e) => e.name === part);
    if (!entry) break;
    if (entry.kind !== "directory") throw new Error(`${path} goes through a symbolic link or special file, so its folders are not created`);
    dir = `${dir}/${part}`;
  }
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const pieces: string[] = [];
  for (let i = 0; i < encoded.length; i += PIECE) pieces.push(encoded.slice(i, i + PIECE));
  const made = await provider.process.exec({ argv: ["sh", "-c", CREATE, "sh", path, ...(pieces.length ? pieces : [""])], cwd: root });
  if (made.exitCode === 0 && !made.timedOut) return;
  if (made.exitCode === 73 || (await fs.stat(path))) throw new FileExistsError(path);
  throw new Error(`could not create ${path}: ${made.stderr.trim() || `exit ${made.exitCode}`}`);
}

export async function createExclusive(provider: ExecutionWorldProvider, root: string, path: string, content: string): Promise<void> {
  const fs = provider.fileSystem as CreatingFileSystem;
  if (fs.createText) return fs.createText(path, content);
  return createByCommand(provider, root, path, content);
}

export interface AccessChoice {
  readonly mode: string;
  /** New on every choice, so a turn can tell a choice made since it started from an older one. */
  readonly id: string;
}

/** Subagent sessions are named under the session that started them. */
export const rootSessionOf = (sessionId: string): string => sessionId.split(":sub:")[0]!;

export function agentPortsComponent(options: {
  readonly registry: ExecutionWorldRegistry;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly createRef?: SemanticRef;
  readonly accessRef?: SemanticRef;
}): Component {
  const create = { id: "filesystem.createText", version: "1.0.0", semanticRef: options.createRef };
  const access = { id: "session.access.chosen", version: "1.0.0", semanticRef: options.accessRef };
  return {
    id: "agent:ports",
    provides: [create, access],
    activate(fiber) {
      fiber.provide(create, async (raw) => {
        const input = raw as { readonly worldId: string; readonly root: string; readonly path: string; readonly content: string };
        await createExclusive(options.registry.get(input.worldId), input.root, input.path, input.content);
        return { ok: true };
      });
      fiber.provide(access, async (raw, ctx) => {
        const { sessionId } = raw as { readonly sessionId: string };
        const { state } = await options.getService().readSharedState(
          { ...options.systemCaller, tenant: ctx.tenant ?? options.systemCaller.tenant },
          { threadId: `session:${rootSessionOf(sessionId)}` },
        );
        return { access: (state as { readonly access?: AccessChoice } | null)?.access ?? null };
      });
    },
  };
}
