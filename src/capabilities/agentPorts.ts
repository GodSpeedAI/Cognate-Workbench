// Two things the agent needs that the framework's ports do not offer: creating a file without ever
// replacing one, and reading what access the person has chosen for a session.
import type { ExecutionWorldRegistry, ExecutionWorldProvider, FileSystemPort } from "@godspeedai/cognate-execution";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { recordedChoices, type AccessChoice } from "../accessRecords.ts";

export class FileExistsError extends Error {
  override readonly name = "FileExistsError";
  constructor(readonly path: string) {
    super(`already exists: ${path}`);
  }
}

/** A file port that can create exclusively by itself, and stop a read at the caller's limit. */
export type CreatingFileSystem = FileSystemPort & {
  createText?(path: string, content: string): Promise<void>;
  /** Writes only over the content that was read; anything else at the name is left there. */
  replaceText?(path: string, content: string, read: string): Promise<void>;
  readTextUpTo?(path: string, limit: number): Promise<string>;
};

/** One command argument may not exceed the kernel's limit, so content travels in pieces. */
const PIECE = 100_000;
// Arguments: the root, the number of folders, their names, the file's name, then the content in pieces.
// Each folder is entered and checked against the root's real place before the next, and after that
// only names relative to the folder held are used, so a path swapped under it changes nothing.
// `set -C` opens with O_EXCL: a file that appears at any moment before is left as it is.
const CREATE = `cd -P -- "$1" || exit 1; top=$(pwd -P); top=\${top%/}; folders=$2; shift 2
while [ "$folders" -gt 0 ]; do
  [ -L "./$1" ] && exit 74
  mkdir -- "./$1" 2>/dev/null
  cd -P -- "./$1" || exit 74
  case "$(pwd -P)/" in "$top"/*) ;; *) exit 74 ;; esac
  folders=$((folders - 1)); shift
done
name=$1; shift
if [ -e "./$name" ] || [ -L "./$name" ]; then exit 73; fi
set -C; printf %s "$@" | base64 -d > "./$name"`;

/** For worlds reached only by commands. */
async function createByCommand(provider: ExecutionWorldProvider, root: string, path: string, content: string): Promise<void> {
  const fs = provider.fileSystem;
  const top = fs.resolve(root, ".");
  const parts = path.slice(top.length).split(/[\\/]+/).filter(Boolean);
  const name = parts.pop()!;
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const pieces: string[] = [];
  for (let i = 0; i < encoded.length; i += PIECE) pieces.push(encoded.slice(i, i + PIECE));
  const made = await provider.process.exec({ argv: ["sh", "-c", CREATE, "sh", top, String(parts.length), ...parts, name, ...(pieces.length ? pieces : [""])], cwd: root });
  if (made.exitCode === 0 && !made.timedOut) return;
  if (made.exitCode === 74) throw new Error(`${path} goes through a symbolic link or special file, so nothing is created there`);
  if (made.exitCode === 73 || (await fs.stat(path))) throw new FileExistsError(path);
  throw new Error(`could not create ${path}: ${made.stderr.trim() || `exit ${made.exitCode}`}`);
}

export async function createExclusive(provider: ExecutionWorldProvider, root: string, path: string, content: string): Promise<void> {
  const fs = provider.fileSystem as CreatingFileSystem;
  if (fs.createText) return fs.createText(path, content);
  return createByCommand(provider, root, path, content);
}

/** Subagent sessions are named under the session that started them. */
export const rootSessionOf = (sessionId: string): string => sessionId.split(":sub:")[0]!;

/** A port that can stop at the caller's limit does; another machine's cannot, and its caller asks the size first. */
export function readTextUpTo(fileSystem: FileSystemPort, path: string, limit: number): Promise<string> {
  const bounded = fileSystem as Partial<CreatingFileSystem>;
  return bounded.readTextUpTo ? bounded.readTextUpTo(path, limit) : fileSystem.readText(path);
}

export async function readAccessChoices(service: RuntimeService, systemCaller: Caller, tenant: string, sessionId: string): Promise<readonly AccessChoice[]> {
  const { state } = await service.readSharedState({ ...systemCaller, tenant }, { threadId: `session:${rootSessionOf(sessionId)}` });
  return recordedChoices(state);
}

export function agentPortsComponent(options: {
  readonly registry: ExecutionWorldRegistry;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly createRef?: SemanticRef;
  readonly accessRef?: SemanticRef;
}): Component {
  const create = { id: "filesystem.createText", version: "1.0.0", semanticRef: options.createRef };
  const access = { id: "session.access.chosen", version: "1.0.0", semanticRef: options.accessRef };
  const replace = { id: "filesystem.replaceText", version: "1.0.0", semanticRef: options.createRef };
  const read = { id: "filesystem.readTextUpTo", version: "1.0.0", semanticRef: options.createRef };
  return {
    id: "agent:ports",
    provides: [create, replace, access, read],
    activate(fiber) {
      fiber.provide(create, async (raw) => {
        const input = raw as { readonly worldId: string; readonly root: string; readonly path: string; readonly content: string };
        await createExclusive(options.registry.get(input.worldId), input.root, input.path, input.content);
        return { ok: true };
      });
      fiber.provide(replace, async (raw) => {
        const input = raw as { readonly worldId: string; readonly path: string; readonly content: string; readonly read: string };
        const fileSystem = options.registry.get(input.worldId).fileSystem as CreatingFileSystem;
        if (fileSystem.replaceText) await fileSystem.replaceText(input.path, input.content, input.read);
        else await fileSystem.writeText(input.path, input.content);
        return { ok: true };
      });
      fiber.provide(read, async (raw) => {
        const input = raw as { readonly worldId: string; readonly path: string; readonly limit: number };
        return { content: await readTextUpTo(options.registry.get(input.worldId).fileSystem, input.path, input.limit) };
      });
      fiber.provide(access, async (raw, ctx) => {
        const { sessionId } = raw as { readonly sessionId: string };
        return { choices: await readAccessChoices(options.getService(), options.systemCaller, ctx.tenant ?? options.systemCaller.tenant, sessionId) };
      });
    },
  };
}
