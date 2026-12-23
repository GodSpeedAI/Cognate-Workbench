// Two things the agent needs that the framework's ports do not offer: creating a file without ever
// replacing one, and reading what access the person has chosen for a session.
import { createHash } from "node:crypto";
import { assertMayAct } from "../effectGate.ts";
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

const pieces = (content: string): string[] => {
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const out: string[] = [];
  for (let i = 0; i < encoded.length; i += PIECE) out.push(encoded.slice(i, i + PIECE));
  return out.length ? out : [""];
};

/** For worlds reached only by commands. */
async function createByCommand(provider: ExecutionWorldProvider, root: string, path: string, content: string): Promise<void> {
  const fs = provider.fileSystem;
  const top = fs.resolve(root, ".");
  const parts = path.slice(top.length).split(/[\\/]+/).filter(Boolean);
  const name = parts.pop()!;
  const made = await provider.process.exec({ argv: ["sh", "-c", CREATE, "sh", top, String(parts.length), ...parts, name, ...pieces(content)], cwd: root });
  if (made.timedOut || made.exitCode === -1) throw new Error(`creating ${path} was stopped before it finished, so whether it was created is not known. Look before trying again.`);
  if (made.exitCode === 0) return;
  if (made.exitCode === 74) throw new Error(`${path} goes through a symbolic link or special file, so nothing is created there`);
  if (made.exitCode === 73 || (await fs.stat(path))) throw new FileExistsError(path);
  throw new Error(`could not create ${path}: ${made.stderr.trim() || `exit ${made.exitCode}`}`);
}

// Replacing where the file lives. Arguments: the root, the file's folder, its name, the SHA-256 of what was
// read, then the new content in pieces. As on this machine, the old file is taken out of reach of its name
// before it is checked for the last time, and the new one is put there only if the name is still free (`ln`
// never replaces). Signals are ignored from then on, so that nothing is left under another name.
const REPLACE = `cd -P -- "$1" || exit 1; top=$(pwd -P); top=\${top%/}; dir=$2; name=$3; want=$4; shift 4
cd -P -- "$dir" || exit 74
case "$(pwd -P)/" in "$top"/*) ;; *) exit 74 ;; esac
[ -L "./$name" ] && exit 74
[ -f "./$name" ] || exit 72
[ -w "./$name" ] || exit 76
command -v sha256sum >/dev/null 2>&1 && command -v mktemp >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || exit 75
holds() { [ "$(sha256sum < "$1" | cut -d ' ' -f 1)" = "$want" ]; }
new=$(mktemp ./.wb-save-XXXXXX) && old=$(mktemp ./.wb-save-XXXXXX) || exit 1
drop() { rm -f -- "$new" "$old" "$new.link"; }
ln "$new" "$new.link" 2>/dev/null || { drop; exit 75; }
rm -f -- "$new.link"
cp -p -- "./$name" "$new" && printf %s "$@" | base64 -d > "$new" || { drop; exit 1; }
holds "./$name" || { drop; exit 73; }
trap '' HUP INT TERM
mv -f -- "./$name" "$old" || { drop; exit 1; }
if holds "$old" && ln "$new" "./$name" 2>/dev/null; then drop; exit 0; fi
if ln "$old" "./$name" 2>/dev/null; then drop; exit 73; fi
rm -f -- "$new"; printf %s "\${old#./}"; exit 77`;

/** For worlds reached only by commands. Never an unconditional write: where this cannot be done, it is refused. */
async function replaceByCommand(provider: ExecutionWorldProvider, root: string, path: string, content: string, read: string): Promise<void> {
  const top = provider.fileSystem.resolve(root, ".");
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const want = createHash("sha256").update(read, "utf8").digest("hex");
  const done = await provider.process.exec({ argv: ["sh", "-c", REPLACE, "sh", top, path.slice(0, cut) || "/", path.slice(cut + 1), want, ...pieces(content)], cwd: root });
  if (done.timedOut || done.exitCode === -1) throw new Error(`replacing ${path} was stopped before it finished, so whether it changed is not known. Read it again.`);
  if (done.exitCode === 0) return;
  const why: Readonly<Record<number, string>> = {
    72: "it is no longer there as a file",
    73: "it changed after it was read. Read it again",
    74: "it goes through a symbolic link, which is not edited in this execution environment",
    75: "this execution environment cannot replace a file safely (it needs sha256sum, mktemp, base64 and hard links)",
    76: "it is not writable",
    77: `it changed while being replaced, and what was taken out is kept beside it as ${done.stdout.trim()}`,
  };
  throw new Error(`${path} was not edited: ${why[done.exitCode] ?? (done.stderr.trim() || `exit ${done.exitCode}`)}`);
}

export async function replaceUnchanged(provider: ExecutionWorldProvider, root: string, path: string, content: string, read: string): Promise<void> {
  const fs = provider.fileSystem as CreatingFileSystem;
  if (fs.replaceText) return fs.replaceText(path, content, read);
  return replaceByCommand(provider, root, path, content, read);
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
        const input = raw as { readonly worldId: string; readonly root: string; readonly path: string; readonly content: string; readonly read: string };
        await assertMayAct("file");
        await replaceUnchanged(options.registry.get(input.worldId), input.root, input.path, input.content, input.read);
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
