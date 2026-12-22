// The only way the governed lane touches a file in the workspace or in the sandbox's copy. A directory is
// held open and its children are named through that descriptor, one component at a time, never following a
// link (O_NOFOLLOW): a path whose parent is, or has become, a link does not exist here. So nothing is read,
// written or removed outside the tree, whatever changes underneath.
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, chmodSync, type BigIntStats } from "node:fs";

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
/** "There is no such directory here", including "that name is a link or a file". */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/** The name as text, or undefined when decoding and encoding it again would name something else. */
export const textOf = (raw: Uint8Array): string | undefined => {
  const text = Buffer.from(raw).toString("utf8");
  return Buffer.from(text, "utf8").equals(raw) ? text : undefined;
};

export const segments = (path: string): string[] => path.split("/");

export class Dir {
  private constructor(private fd: number) {}

  /** `path` must already be a real directory (no link in the final name). */
  static root(path: string): Dir {
    const dir = new Dir(openSync(path, DIRECTORY));
    if (readlinkSync(`/proc/self/fd/${dir.fd}`) !== path) {
      dir.close();
      throw new Error(`${path} is not a plain directory path`);
    }
    return dir;
  }

  /** A handle of one's own on a directory someone else holds open. */
  static reopen(descriptor: number): Dir { return new Dir(openSync(`/proc/self/fd/${descriptor}`, constants.O_RDONLY | constants.O_DIRECTORY)); }

  close(): void {
    if (this.fd >= 0) closeSync(this.fd);
    this.fd = -1;
  }

  /** A name under this directory, for one operation that does not follow it. */
  at(name: string): string {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw new Error(`not a file name: ${JSON.stringify(name)}`);
    return `/proc/self/fd/${this.fd}/${name}`;
  }

  /** The held directory itself (for a child process or a mount, which must not look the path up again). */
  get descriptor(): number { return this.fd; }
  stat(): BigIntStats { return fstatSync(this.fd, { bigint: true }); }

  /** The names here. One that is not valid text cannot be addressed as a string, so it comes as bytes in
   *  `odd` and the caller has to decide what that means. */
  entries(): { names: string[]; odd: Buffer[] } {
    const names: string[] = [];
    const odd: Buffer[] = [];
    for (const raw of readdirSync(`/proc/self/fd/${this.fd}`, { encoding: "buffer" })) {
      const name = textOf(raw);
      if (name === undefined) odd.push(raw);
      else names.push(name);
    }
    return { names, odd };
  }

  /** Remove a name given as bytes, with everything under it. For the private copy only. */
  removeRaw(raw: Buffer): void {
    const at = Buffer.concat([Buffer.from(`/proc/self/fd/${this.fd}/`), raw]);
    const info = lstatSync(at);
    if (!info.isDirectory()) return unlinkSync(at);
    if ((info.mode & 0o700) !== 0o700) chmodSync(at, (info.mode & 0o777) | 0o700);
    const inner = new Dir(openSync(at, DIRECTORY));
    try { for (const child of readdirSync(`/proc/self/fd/${inner.fd}`, { encoding: "buffer" })) inner.removeRaw(child); }
    finally { inner.close(); }
    rmdirSync(at);
  }

  lstat(name: string): BigIntStats | null {
    try { return lstatSync(this.at(name), { bigint: true }); }
    catch (error) { if (ABSENT.has(code(error) ?? "")) return null; throw error; }
  }

  /** `repair` is for the private copy only: a directory the sandbox made unreadable is made readable again. */
  dir(name: string, repair = false): Dir | undefined {
    if (repair) {
      const info = this.lstat(name);
      if (info?.isDirectory() && (info.mode & 0o700n) !== 0o700n) chmodSync(this.at(name), Number(info.mode & 0o777n) | 0o700);
    }
    try { return new Dir(openSync(this.at(name), DIRECTORY)); }
    catch (error) { if (ABSENT.has(code(error) ?? "")) return undefined; throw error; }
  }

  /** A new handle on the directory `parts` below this one (on this one for none); the caller closes it. */
  down(parts: readonly string[], create = false): Dir | undefined {
    let at = new Dir(openSync(`/proc/self/fd/${this.fd}`, constants.O_RDONLY | constants.O_DIRECTORY));
    for (const part of parts) {
      let next: Dir | undefined;
      try {
        if (create) { try { mkdirSync(at.at(part)); } catch (error) { if (code(error) !== "EEXIST") throw error; } }
        next = at.dir(part);
      } finally { at.close(); }
      if (!next) return undefined;
      at = next;
    }
    return at;
  }

  /** Run `use` in the directory that holds `path`; `missing` when there is no such real directory. */
  within<T>(path: string, use: (parent: Dir, name: string) => T, missing: T, create = false): T {
    const parts = segments(path);
    const name = parts.pop()!;
    const parent = this.down(parts, create);
    if (!parent) return missing;
    try { return use(parent, name); }
    finally { parent.close(); }
  }

  info(path: string): BigIntStats | null { return this.within(path, (p, n) => p.lstat(n), null); }

  /** A regular file, open for reading; the caller closes it. */
  openFile(name: string): number {
    const fd = openSync(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile()) return fd;
    closeSync(fd);
    throw new Error(`${name} is not a regular file`);
  }
  /** Exclusive: refuses whatever is already at the name, a link included. */
  createFile(name: string, mode: number): number {
    return openSync(this.at(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  }
  readlink(name: string): string { return readlinkSync(this.at(name)); }
  symlink(target: string, name: string): void { symlinkSync(target, this.at(name)); }
  mkdir(name: string, mode?: number): void { mkdirSync(this.at(name), mode); }
  unlink(name: string): void { unlinkSync(this.at(name)); }
  rmdir(name: string): void { rmdirSync(this.at(name)); }
  rename(name: string, to: Dir, as: string): void { renameSync(this.at(name), to.at(as)); }
  /** Give a file a second name; fails when the name is taken, so it never replaces anything. */
  link(name: string, to: Dir, as: string): void { linkSync(this.at(name), to.at(as)); }
}

/** The last directory looked up under one root, kept open: the files of a folder come one after another,
 *  so walking down to it again for each of them is mostly repeated opens. */
export class Parents {
  private path: string | undefined;
  private dir: Dir | undefined;
  constructor(private readonly root: Dir, private readonly create = false) {}
  /** The caller does not close what it gets. */
  at(parts: readonly string[]): Dir | undefined {
    const path = parts.join("/");
    if (path !== this.path) {
      this.close();
      this.dir = this.root.down(parts, this.create);
      this.path = path;
    }
    return this.dir;
  }
  info(path: string): BigIntStats | null {
    const parts = segments(path);
    const name = parts.pop()!;
    return this.at(parts)?.lstat(name) ?? null;
  }
  close(): void {
    this.dir?.close();
    this.dir = this.path = undefined;
  }
}

/** Keeps a long file operation from holding the server: it yields every few milliseconds and stops when cancelled. */
export class Slice {
  private since = performance.now();
  constructor(private readonly signal?: AbortSignal | undefined) {}
  async pause(): Promise<void> {
    this.signal?.throwIfAborted();
    if (performance.now() - this.since < 8) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.since = performance.now();
    this.signal?.throwIfAborted();
  }
}

export interface Visit { readonly path: string; readonly name: string; readonly info: BigIntStats; readonly parent: Dir }

/** Depth-first over everything below `dir`, never through a link. `enter` decides which directories are
 *  opened; `left` sees each one after its contents. */
export async function walk(dir: Dir, slice: Slice, visitor: {
  readonly file?: (entry: Visit) => void | Promise<void>;
  readonly enter?: (entry: Visit) => boolean;
  readonly left?: (entry: Visit) => void;
  /** A name that is not valid text; `path` is only for showing it. Never entered. */
  readonly odd: (path: string, parent: Dir, raw: Buffer) => void;
  readonly repair?: boolean;
}, prefix = ""): Promise<void> {
  const { names, odd } = dir.entries();
  for (const raw of odd) {
    await slice.pause();
    visitor.odd(prefix ? `${prefix}/${raw.toString("utf8")}` : raw.toString("utf8"), dir, raw);
  }
  for (const name of names) {
    await slice.pause();
    const info = dir.lstat(name);
    if (!info) continue;
    const entry = { path: prefix ? `${prefix}/${name}` : name, name, info, parent: dir };
    if (!info.isDirectory()) { await visitor.file?.(entry); continue; }
    if (visitor.enter && !visitor.enter(entry)) continue;
    const child = dir.dir(name, visitor.repair);
    if (!child) continue;
    try { await walk(child, slice, visitor, entry.path); }
    finally { child.close(); }
    visitor.left?.(entry);
  }
}
