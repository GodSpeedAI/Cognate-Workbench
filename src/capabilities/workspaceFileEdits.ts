// `workspace.file.write|create|rename|delete|restore` (J-WS-files-edit): a person changing their own
// files. Operator only - agents edit through their own tools, under the execution posture. That
// posture is about agent effects, so these act on the host filesystem directly, as the operator
// terminal does, instead of through the posture-wrapped world.
//
// - Paths follow the reading rules; `.git` is refused at any depth, also when reached by a symlink.
// - Every change goes through an open handle of the verified parent folder, so swapping a folder for
//   a symlink while a change is in flight cannot redirect it (Linux).
// - Saving names the version that was read; a newer file on disk is a conflict, never overwritten.
// - Saving swaps the new file in atomically, keeps its mode, BOM and line endings, and checks what came
//   out: nothing is removed until it is known to be what the person saw.
// - Deleting renames into a private trash folder in the application home, or, for files on another
//   filesystem, one at the workspace root; both can be restored from. Nothing is ever copied.
// - SSH and WSL workspaces stay read-only.
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readlink, realpath, rm, unlink, writeFile, type FileHandle, rename } from "node:fs/promises";
import * as path from "node:path";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { keepIfSeen, keptAt, moveWithin, movesFolders, removeIfEmpty, takeIntoTrash, type TrashPlace, readBounded } from "./fileMoves.ts";
import { replaceIfUnchanged } from "./fileReplace.ts";
import { newTrashEntry, isItemName, newItemName, openTrashEntry, type Folder, type TrashEntry } from "./workspaceTrash.ts";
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

  /** Write what a trash entry holds: whole or not at all, and on disk before anything is moved. */
  async function writeRecord(bin: string, value: object): Promise<void> {
    const temp = path.join(bin, `meta.json.${randomUUID()}`);
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(value));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path.join(bin, "meta.json"));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** False only when it is certainly not there. */
  const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, (e: NodeJS.ErrnoException) => e.code !== "ENOENT");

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
      const read = async (): Promise<{ bytes: Buffer; mode: number }> => {
        const stat = await lstat(file);
        if (!stat.isFile()) throw new Error(`${capability}: ${rel} is not a file`);
        const found = await readBounded(file, MAX_WRITE_BYTES);
        if (!found) throw new Error(`${capability}: ${rel} is too large to edit here`);
        return found;
      };
      const before = await read();
      if (contentVersion(before.bytes) !== input.expectedVersion) throw conflict(capability, rel);
      let old: string;
      try {
        if (before.bytes.includes(0)) throw new Error("nul");
        old = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before.bytes);
      } catch {
        throw new Error(`${capability}: ${rel} is not a UTF-8 text file and will not be overwritten`);
      }
      const bytes = Buffer.from(encodeLike(old, text), "utf8");
      if (bytes.length > MAX_WRITE_BYTES) throw new Error(`${capability}: the file would be larger than ${MAX_WRITE_BYTES / 1024} KiB`);
      const mode = before.mode;
      const replaced = await replaceIfUnchanged(file, bytes, mode, input.expectedVersion as string);
      if (replaced.kept) throw new Error(`${capability}: ${rel} could not be saved. Your text is still here. A version of the file is kept next to it as ${replaced.kept}`);
      if (!replaced.saved) throw conflict(capability, rel);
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
        await moveWithin(source, target, { from, to });
      }));
    return { path: to };
  }

  /** The version of a file of any size, so that no deletion skips the check. */
  async function versionOf(file: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  }

  /** Is this still what the person read: a link to delete, or a file with those bytes? */
  async function isSeen(item: string, version: string): Promise<boolean> {
    const stat = await lstat(item);
    if (stat.isSymbolicLink()) return true;
    return stat.isFile() && (await versionOf(item)) === version;
  }

  async function remove(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    const rel = cleanTarget(capability, input.path);
    const trashId = randomUUID();
    const bin = path.join(options.trashDir, trashId);
    const meta = path.join(bin, "meta.json");
    let where: string | false = false;
    const record = (inWorkspace: string | false, item: string, next?: string) =>
      writeRecord(bin, { workspaceId: input.workspaceId, path: rel, inWorkspace: (where = inWorkspace), item: path.basename(item), ...(next ? { next: path.basename(next) } : {}), deletedAt: new Date().toISOString() });
    const forget = async () => {
      await rm(meta, { force: true });
      await removeIfEmpty(bin);
    };
    let changed = false;
    let entry: TrashEntry | undefined;
    const root = await openFolder(capability, scope, scope.root);
    const check = (real: string) => assertInside(capability, scope, real);
    try {
    await inFolder(capability, scope, absolute(scope, rel), async (file) => {
      // A folder that could not be put back is not taken away.
      if ((await lstat(file)).isDirectory() && !(await movesFolders(path.dirname(file)))) {
        throw new Error(`${capability}: folders on this drive cannot be restored safely, so ${rel} was not deleted`);
      }
      await mkdir(bin, { recursive: true, mode: 0o700 });
      await chmod(options.trashDir, 0o700);
      const home = async (): Promise<TrashPlace> => {
        const item = path.join(bin, newItemName());
        await record(false, item);
        return { item, discard: async () => {} };
      };
      const beside = async (): Promise<TrashPlace> => {
        const made = (entry = await newTrashEntry(root, trashId, check));
        await record(made.folder, made.item);
        return { item: made.item, discard: made.discard };
      };
      let place: TrashPlace | undefined;
      try {
        place = await takeIntoTrash(file, [home, beside]);
        if (!place) throw new Error(`${capability}: ${rel} is on a drive the trash cannot take it from, so it was not deleted`);
        // Checked on what was taken, not on whatever held the name a moment earlier.
        const version = input.expectedVersion;
        if (typeof version !== "string") return;
        const { outcome, item } = await keepIfSeen(place.item, file, () => isSeen(place!.item, version), undefined, (held) => record(where, place!.item, held));
        // It could not go back and could not stay under its name: already recorded.
        place = { ...place, item: outcome === "kept" ? item : place.item };
        if (outcome === "put-back") {
          await place.discard();
          throw new Error(`${capability}: ${rel} changed on disk since you opened it, so it was not deleted`);
        }
        changed = outcome === "kept";
      } catch (error) {
        // The record stays while the trash still holds something under it.
        if (!place || !(await exists(place.item))) await forget();
        throw error;
      }
    });
    } finally {
      await entry?.close();
      await root.close();
    }
    return { path: rel, trashId, ...(changed ? { changed } : {}) };
  }

  async function restore(capability: string, input: Input) {
    const scope = await hostScope(capability, input.workspaceId);
    if (typeof input.trashId !== "string" || !/^[0-9a-f-]{36}$/.test(input.trashId)) throw new Error(`${capability}: unknown trash entry`);
    const trashId = input.trashId;
    const bin = path.join(options.trashDir, trashId);
    const meta = await readFile(path.join(bin, "meta.json"), "utf8").then(
      (raw) => JSON.parse(raw) as { workspaceId: string; path: string; inWorkspace?: string | false; item?: string; next?: string },
      () => undefined,
    );
    if (!meta || meta.workspaceId !== input.workspaceId) throw new Error(`${capability}: unknown trash entry`);
    const rel = cleanTarget(capability, meta.path);
    if (!isItemName(meta.item) || (meta.next !== undefined && !isItemName(meta.next))) throw new Error(`${capability}: unknown trash entry`);
    const name = meta.item;
    const putBack = async (recorded: string) => {
      // A move that was cut short left it under the next name; that one is only ever ours.
      const next = meta.next && path.join(path.dirname(recorded), meta.next);
      const item = next && (await exists(next)) ? next : recorded;
      const note = (held: string) => writeRecord(bin, { ...meta, item: path.basename(item), next: path.basename(held) });
      await inFolder(capability, scope, absolute(scope, rel), async (file) => {
        await moveWithin(item, file, { from: "the deleted copy", to: rel }, undefined, note).catch((error: NodeJS.ErrnoException) => {
          if (keptAt(error)) throw new Error(`${capability}: ${rel} could not be put back. It is still in the trash, and Undo can be tried again.`);
          if (error.code === "EEXIST" || error.code === "ENOTEMPTY") throw new Error(`${capability}: ${rel} exists again, so the deleted copy was not put back over it`);
          throw error;
        });
      });
    };
    if (meta.inWorkspace) {
      const root = await openFolder(capability, scope, scope.root);
      try {
        const entry = await openTrashEntry(root, meta.inWorkspace, trashId, name, (real) => assertInside(capability, scope, real));
        try {
          await putBack(entry.item);
          await entry.discard();
        } finally {
          await entry.close();
        }
      } finally {
        await root.close();
      }
    } else await putBack(path.join(bin, name));
    await rm(path.join(bin, "meta.json"), { force: true }); // Our record of what is now back.
    await removeIfEmpty(bin);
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
