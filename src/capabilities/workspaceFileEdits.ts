// `workspace.file.write|create|rename|delete|restore` (J-WS-files-edit): a person changing their own
// files. Operator only - agents edit through their own tools, under the execution posture. That
// posture is about agent effects, so these act on the host filesystem directly, as the operator
// terminal does, instead of through the posture-wrapped world.
//
// - Paths follow the reading rules; `.git` is refused at any depth, also when reached by a symlink.
// - Every change goes through an open handle of the verified parent folder, so swapping a folder for
//   a symlink while a change is in flight cannot redirect it (Linux).
// - Saving names the version that was read; a newer file on disk is a conflict, never overwritten.
// - Saving replaces the file atomically and keeps its mode, BOM and line endings.
// - Deleting moves into a private trash folder in the application home, from where it can be restored.
// - SSH and WSL workspaces stay read-only.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, open, readFile, readlink, realpath, rename, rm, unlink, writeFile, type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { MAX_READ_BYTES, contentVersion } from "./workspaceFiles.ts";
import { absolute, cleanRelative, readable, scopeFor, underOrEqual, type Scope, type ScopeOptions } from "./workspaceScope.ts";

export const MAX_WRITE_BYTES = MAX_READ_BYTES;
export const FILE_EDIT_CAPABILITIES = [
  "workspace.file.write",
  "workspace.file.create",
  "workspace.file.rename",
  "workspace.file.delete",
  "workspace.file.restore",
] as const;

interface Input {
  readonly workspaceId?: unknown;
  readonly path?: unknown;
  readonly to?: unknown;
  readonly text?: unknown;
  readonly expectedVersion?: unknown;
  readonly kind?: unknown;
  readonly trashId?: unknown;
}

interface Folder {
  /** A path to the folder that keeps naming the same folder while the handle is open. */
  readonly at: (name: string) => string;
  readonly close: () => Promise<void>;
}

/** Changes to one file are serialised so two saves of the same version cannot both win. */
const queues = new Map<string, Promise<unknown>>();
function serialised<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const settled = run.then(() => undefined, () => undefined);
  queues.set(key, settled);
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return run;
}

export function workspaceFileEditsComponent(options: ScopeOptions & {
  readonly trashDir: string;
  readonly semanticRefs?: Readonly<Record<string, SemanticRef | undefined>>;
  /** Called after any change, so cached file lists are rebuilt. */
  readonly onChange?: (workspaceId: string) => void;
}): Component {
  const contracts = FILE_EDIT_CAPABILITIES.map((id) => ({ id, version: "1.0.0", semanticRef: options.semanticRefs?.[id] }));

  async function hostScope(capability: string, workspaceId: unknown): Promise<Scope> {
    const scope = await scopeFor(options, capability, workspaceId);
    if (!scope.host) throw new Error(`${capability}: files in this workspace can be read but not changed from here yet - use its terminal`);
    return scope;
  }

  function cleanTarget(capability: string, raw: unknown): string {
    const rel = cleanRelative(capability, raw, false);
    if (rel.split("/").some((part) => part.toLowerCase() === ".git")) throw new Error(`${capability}: files inside a .git folder cannot be changed here`);
    return rel;
  }

  async function assertInside(capability: string, scope: Scope, real: string): Promise<void> {
    const realRoot = await realpath(scope.root);
    if (!underOrEqual(path, real, realRoot)) throw new Error(`${capability}: the path resolves outside the workspace root (symbolic link) and is refused`);
    if (path.relative(realRoot, real).split(path.sep).some((part) => part.toLowerCase() === ".git")) {
      throw new Error(`${capability}: files inside a .git folder cannot be changed here`);
    }
    if (options.protectedHome && underOrEqual(path, real, await realpath(options.protectedHome).catch(() => options.protectedHome!))) {
      throw new Error(`${capability}: the Workbench's own application folder is protected`);
    }
  }

  async function openFolder(capability: string, scope: Scope, abs: string): Promise<Folder> {
    let handle: FileHandle | undefined;
    try {
      const real = await realpath(abs);
      await assertInside(capability, scope, real);
      if (process.platform !== "linux") return { at: (name) => path.join(real, name), close: async () => {} };
      handle = await open(real, constants.O_RDONLY | constants.O_DIRECTORY);
      const through = `/proc/self/fd/${handle.fd}`;
      await assertInside(capability, scope, await readlink(through));
      const held = handle;
      return { at: (name) => `${through}/${name}`, close: () => held.close() };
    } catch (error) {
      await handle?.close();
      throw error;
    }
  }

  async function inFolder<T>(capability: string, scope: Scope, abs: string, work: (file: string) => Promise<T>): Promise<T> {
    const folder = await openFolder(capability, scope, path.dirname(abs));
    try {
      return await work(folder.at(path.basename(abs)));
    } finally {
      await folder.close();
    }
  }

  const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, (e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return false;
    throw e;
  });

  function textInput(capability: string, raw: unknown): string {
    if (typeof raw !== "string") throw new Error(`${capability}: text is required`);
    if (raw.includes("\0")) throw new Error(`${capability}: binary content cannot be saved`);
    if (Buffer.byteLength(raw) > MAX_WRITE_BYTES) throw new Error(`${capability}: the file would be larger than ${MAX_WRITE_BYTES / 1024} KiB`);
    return raw;
  }

  const conflict = (capability: string, rel: string): Error =>
    new Error(`${capability}: ${rel} changed on disk since you opened it, so nothing was written. Your text is still here - copy it, choose Revert, then Refresh to see the new version.`);

  /** The bytes to store: the new text in the old file's BOM and line-ending style. */
  function encodeLike(old: string, next: string): string {
    const crlf = old.split("\r\n").length - 1;
    const lf = old.split("\n").length - 1;
    let out = next.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    if (crlf > lf - crlf) out = out.replace(/\n/g, "\r\n");
    return old.startsWith("\uFEFF") ? `\uFEFF${out}` : out;
  }

  async function write(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    const rel = cleanTarget(capability, input.path);
    const text = textInput(capability, input.text);
    if (typeof input.expectedVersion !== "string" || input.expectedVersion === "") throw new Error(`${capability}: the version you read is required`);
    // A symlink inside the workspace is written through, so the link itself survives.
    const real = await realpath(absolute(scope, rel)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") throw conflict(capability, rel);
      throw e;
    });
    await assertInside(capability, scope, real);
    return serialised(real, () => inFolder(capability, scope, real, async (file) => {
      const read = async (): Promise<Buffer> => {
        const stat = await lstat(file);
        if (!stat.isFile()) throw new Error(`${capability}: ${rel} is not a file`);
        if (stat.size > MAX_WRITE_BYTES) throw new Error(`${capability}: ${rel} is too large to edit here`);
        return readFile(file);
      };
      const before = await read();
      if (contentVersion(before) !== input.expectedVersion) throw conflict(capability, rel);
      let old: string;
      try {
        if (before.includes(0)) throw new Error("nul");
        old = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before);
      } catch {
        throw new Error(`${capability}: ${rel} is not a UTF-8 text file and will not be overwritten`);
      }
      const bytes = Buffer.from(encodeLike(old, text), "utf8");
      if (bytes.length > MAX_WRITE_BYTES) throw new Error(`${capability}: the file would be larger than ${MAX_WRITE_BYTES / 1024} KiB`);
      const mode = (await lstat(file)).mode & 0o7777;
      const temp = path.join(path.dirname(file), `.wb-save-${randomUUID()}`);
      try {
        const handle = await open(temp, "wx", 0o600);
        try {
          await handle.writeFile(bytes);
          await handle.chmod(mode);
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (contentVersion(await read()) !== input.expectedVersion) throw conflict(capability, rel);
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
      return { version: contentVersion(bytes), size: bytes.length };
    }));
  }

  async function create(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    const rel = cleanTarget(capability, input.path);
    const folder = input.kind === "directory";
    const text = folder ? "" : textInput(capability, input.text ?? "");
    await inFolder(capability, scope, absolute(scope, rel), async (file) => {
      if (folder) await mkdir(file);
      else await writeFile(file, text, { flag: "wx" });
    });
    return { path: rel };
  }

  async function move(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    const from = cleanTarget(capability, input.path);
    const to = cleanTarget(capability, input.to);
    await inFolder(capability, scope, absolute(scope, from), (source) =>
      inFolder(capability, scope, absolute(scope, to), async (target) => {
        if (!(await exists(source))) throw new Error(`${capability}: no such file or folder in the workspace`);
        if (await exists(target)) throw new Error(`${capability}: ${to} already exists`);
        await rename(source, target);
      }));
    return { path: to };
  }

  /** Rename, or copy and remove when the trash folder is on another filesystem. */
  async function relocate(source: string, target: string): Promise<void> {
    try {
      await rename(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await cp(source, target, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      await rm(source, { recursive: true, force: true });
    }
  }

  async function remove(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    const rel = cleanTarget(capability, input.path);
    const trashId = randomUUID();
    const bin = path.join(options.trashDir, trashId);
    await inFolder(capability, scope, absolute(scope, rel), async (file) => {
      const stat = await lstat(file);
      if (stat.isFile() && typeof input.expectedVersion === "string" && stat.size <= MAX_WRITE_BYTES
        && contentVersion(await readFile(file)) !== input.expectedVersion) {
        throw new Error(`${capability}: ${rel} changed on disk since you opened it, so it was not deleted`);
      }
      await mkdir(bin, { recursive: true, mode: 0o700 });
      await chmod(options.trashDir, 0o700);
      await writeFile(path.join(bin, "meta.json"), JSON.stringify({ workspaceId: input.workspaceId, path: rel, deletedAt: new Date().toISOString() }), { mode: 0o600 });
      try {
        await relocate(file, path.join(bin, "item"));
      } catch (error) {
        await unlink(path.join(bin, "meta.json"));
        throw error;
      }
    });
    return { path: rel, trashId };
  }

  async function restore(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    if (typeof input.trashId !== "string" || !/^[0-9a-f-]{36}$/.test(input.trashId)) throw new Error(`${capability}: unknown trash entry`);
    const bin = path.join(options.trashDir, input.trashId);
    const meta = await readFile(path.join(bin, "meta.json"), "utf8").then(
      (raw) => JSON.parse(raw) as { workspaceId: string; path: string },
      () => undefined,
    );
    if (!meta || meta.workspaceId !== input.workspaceId) throw new Error(`${capability}: unknown trash entry`);
    const rel = cleanTarget(capability, meta.path);
    await inFolder(capability, scope, absolute(scope, rel), async (file) => {
      if (await exists(file)) throw new Error(`${capability}: ${rel} exists again, so the deleted copy was not put back over it`);
      await relocate(path.join(bin, "item"), file);
    });
    await rm(bin, { recursive: true, force: true });
    return { path: rel };
  }

  const handlers = {
    "workspace.file.write": write,
    "workspace.file.create": create,
    "workspace.file.rename": move,
    "workspace.file.delete": remove,
    "workspace.file.restore": restore,
  } as const;

  return {
    id: "workspace:file-edits",
    provides: contracts,
    activate(fiber) {
      for (const contract of contracts) {
        fiber.provide(contract, async (rawInput, ctx) => {
          await operatorOnly(ctx, contract.id);
          const input = (rawInput ?? {}) as Input;
          try {
            const result = await handlers[contract.id](contract.id, input);
            options.onChange?.(input.workspaceId as string);
            return result;
          } catch (error) {
            if (error instanceof Error && error.message.startsWith(contract.id)) throw error;
            throw readable(contract.id, error);
          }
        });
      }
    },
  };
}
