// The only way the governed lane touches a file in the workspace or in the sandbox's copy. A directory is
// held open and its children are named through that descriptor, one component at a time, never following a
// link (O_NOFOLLOW): a path whose parent is, or has become, a link does not exist here. So nothing is read,
// written or removed outside the tree, whatever changes underneath.
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync, chmodSync, type BigIntStats } from "node:fs";
import { dlopen, FFIType, read, toArrayBuffer } from "bun:ffi";

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
/** "There is no such directory here", including "that name is a link or a file". */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

export class TooMany extends Error {}

/** Linux's own directory reading: the runtime's reads the whole list before it gives the first name. */
const openLibc = () => dlopen("libc.so.6", {
  fdopendir: { args: [FFIType.i32], returns: FFIType.ptr },
  readdir64: { args: [FFIType.ptr], returns: FFIType.ptr },
  closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
  __errno_location: { args: [], returns: FFIType.ptr },
}).symbols;
let libc: ReturnType<typeof openLibc> | undefined;

function* rawNames(directory: number): Generator<Buffer> {
  libc ??= openLibc();
  // A handle of its own, so that every read starts at the beginning.
  const fd = openSync(`/proc/self/fd/${directory}`, constants.O_RDONLY | constants.O_DIRECTORY);
  const stream = libc.fdopendir(fd);
  if (!stream) { closeSync(fd); throw new Error("a directory could not be read"); }
  try {
    // A failed read and the end look alike but for this.
    const errno = new Int32Array(toArrayBuffer(libc.__errno_location()!, 0, 4));
    for (;;) {
      errno[0] = 0;
      const entry = libc.readdir64(stream);
      if (!entry) {
        if (errno[0]) throw new Error(`a directory could not be read (errno ${errno[0]})`);
        return;
      }
      // struct dirent64: the record's length at 16, the name from 19.
      const bytes = Buffer.from(toArrayBuffer(entry, 19, read.u16(entry, 16) - 19));
      const name = Buffer.from(bytes.subarray(0, bytes.indexOf(0)));
      if (name.toString("latin1") !== "." && name.toString("latin1") !== "..") yield name;
    }
  } finally { libc.closedir(stream); }
}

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

  /** The names here, read one at a time: `budget` is what is left of the caller's limit, so that a
   *  directory of any size is given up on without its list being built. One that is not valid text cannot be addressed as a string, so it comes as bytes in
   *  `odd` and the caller has to decide what that means. */
  async entries(slice: Slice, budget: { left: number }): Promise<{ names: string[]; odd: Buffer[] }> {
    const names: string[] = [];
    const odd: Buffer[] = [];
    for (const raw of rawNames(this.fd)) {
      if (--budget.left < 0) throw new TooMany("too many files and folders");
      await slice.pause();
      const name = textOf(raw);
      if (name === undefined) odd.push(raw);
      else names.push(name);
    }
    return { names, odd };
  }

  /** Remove a name given as bytes, with everything under it. For the private copy only. */
  async removeRaw(raw: Buffer, slice: Slice): Promise<void> {
    const at = Buffer.concat([Buffer.from(`/proc/self/fd/${this.fd}/`), raw]);
    const info = lstatSync(at);
    if (!info.isDirectory()) return unlinkSync(at);
    if ((info.mode & 0o700) !== 0o700) chmodSync(at, (info.mode & 0o777) | 0o700);
    const inner = new Dir(openSync(at, DIRECTORY));
    try { await inner.empty(slice); }
    finally { inner.close(); }
    rmdirSync(at);
  }

  /** Remove everything here, a batch of names at a time. For the private copy only. */
  async empty(slice: Slice): Promise<void> {
    for (;;) {
      const batch: Buffer[] = [];
      for (const raw of rawNames(this.fd)) if (batch.push(raw) === 1_000) break;
      if (!batch.length) return;
      for (const raw of batch) {
        await slice.pause();
        await this.removeRaw(raw, slice);
      }
    }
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

  /** `down`, creating, for folders that hold the person's earlier files: each is made for them alone, and
   *  one that exists is closed to others, or `refuse` says it cannot be. */
  private(parts: readonly string[], refuse: (part: string) => Error): Dir | undefined {
    let at = this.down([])!;
    for (const part of parts) {
      let next: Dir | undefined;
      try {
        try { mkdirSync(at.at(part), 0o700); } catch (error) { if (code(error) !== "EEXIST") throw error; }
        next = at.dir(part, false);
      } finally { at.close(); }
      if (!next) return undefined;
      let info = next.stat();
      // Also after making it: the umask may have taken the owner's bits, a setgid parent adds its own.
      if (info.uid === BigInt(process.getuid!()) && (info.mode & 0o777n) !== 0o700n) {
        try { fchmodSync(next.descriptor, 0o700); } catch { /* checked below */ }
        info = next.stat();
      }
      if (info.uid !== BigInt(process.getuid!()) || (info.mode & 0o077n) !== 0n) { next.close(); throw refuse(part); }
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
  /** A link's target exactly, in base64: two that read the same as text need not be the same. */
  linkBytes(name: string): string { return readlinkSync(this.at(name), { encoding: "buffer" }).toString("base64"); }
  symlink(target: string | Buffer, name: string): void { symlinkSync(target, this.at(name)); }
  mkdir(name: string, mode?: number): void { mkdirSync(this.at(name), mode); }
  unlink(name: string): void { unlinkSync(this.at(name)); }
  rmdir(name: string): void { rmdirSync(this.at(name)); }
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
  readonly odd: (path: string, parent: Dir, raw: Buffer) => void | Promise<void>;
  readonly repair?: boolean;
  /** Names in the whole tree before it is given up on. */
  readonly limit: number;
}, prefix = "", budget = { left: visitor.limit }): Promise<void> {
  const { names, odd } = await dir.entries(slice, budget);
  for (const raw of odd) {
    await slice.pause();
    await visitor.odd(prefix ? `${prefix}/${raw.toString("utf8")}` : raw.toString("utf8"), dir, raw);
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
    try { await walk(child, slice, visitor, entry.path, budget); }
    finally { child.close(); }
    visitor.left?.(entry);
  }
}
