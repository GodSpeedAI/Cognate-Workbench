// Putting the files back as they were when a message was sent. One snapshot is taken for a turn's
// copy, for the state before a rewind and for the state before an undo: HEAD, and for each path
// that differs from it the index entry and the exact bytes on disk. Ignored files and files
// removed from the index ("left") are listed by name and never read, copied or written.
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { mustGit, runGit, type GitOutput } from "./gitOps.ts";
import { writeExact } from "./gitReview.ts";

/** A saved state: the copy of a message, or the way back a rewind gave. */
export interface FilesPoint {
  readonly directory: string;
  readonly ref: string;
  /** On a way back: the state as the rewind left it, to tell whether work was done since. */
  readonly after?: string;
}

/** Done, with the way back; or nothing changed, because going there would discard later work. */
export type Rewound = { readonly undo: FilesPoint; readonly confirm?: undefined } | { readonly confirm: true; readonly undo?: undefined };

/** A rewind that failed after it began to change files, with the way back to how they were. */
export class RewindError extends Error {
  constructor(message: string, readonly undo: FilesPoint) { super(message); }
}

const CHECKPOINTS = "refs/workbench/checkpoints/";
const BEFORE = "refs/workbench/discarded/";
const IDENTITY = ["-c", "user.name=Workbench", "-c", "user.email=workbench@localhost", "-c", "commit.gpgsign=false"];
/** What one snapshot may hold. Over any of these there is no snapshot, so no partial one. */
const MAX_PATHS = 2_000;
const MAX_NAMES = 20_000;
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;

const name = (id: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error("that is not a message");
  return `${CHECKPOINTS}${id}`;
};

/** "mode sha" of the exact bytes of a file or link, "-" when nothing is there (or only beneath a
 *  link, which is never followed), "dir" or "other". $1 is "-w" to keep the bytes. */
const STATE = `set -o pipefail
state() {
  local a=$1 s m=100644
  while [[ $a == */* ]]; do a=\${a%/*}; [ -L "$a" ] && { echo -; return; }; done
  if [ -L "$1" ]; then s=$(readlink -n -- "$1" | git hash-object $W --no-filters --stdin) || return 1; echo "120000 $s"
  elif [ -f "$1" ]; then s=$(git hash-object $W --no-filters --stdin < "$1") || return 1; [ -x "$1" ] && m=100755; echo "$m $s"
  elif [ -d "$1" ]; then echo dir
  elif [ -e "$1" ]; then echo other
  else echo -
  fi
}
`;
const STATES = `${STATE}W=$1; shift; for p; do state "$p" || exit 1; done`;
const SIZES = 'n=0; for p; do if [ ! -L "$p" ] && [ -f "$p" ]; then s=$(wc -c < "$p") || exit 1; n=$((n + s)); fi; done; echo $n';
/** The bytes Git would check out for a committed file, kept so they can be written as they are. */
const CHECKOUT = 'set -o pipefail; git cat-file --filters --path="$1" "$2" | git hash-object -w --no-filters --stdin';
const BLOB_SIZES = 'n=0; for b; do s=$(git cat-file -s "$b") || exit 1; n=$((n + s)); done; echo $n';
/** Remove $2 only while it is still $3, and the folders that empties. */
const REMOVE = `${STATE}W=; [ "$(state "$1")" = "$2" ] || exit 3
rm -f -- "$1" || exit 4
a=$1; while [[ $a == */* ]]; do a=\${a%/*}; rmdir -- "$a" 2>/dev/null || break; done; exit 0`;
/** Make way for a file or link at $1: nothing through a linked folder, only empty folders go. */
const CLEAR = `a=$1; while [[ $a == */* ]]; do a=\${a%/*}; [ -L "$a" ] && exit 4; done
[ -d "$1" ] && [ ! -L "$1" ] && find "$1" -depth -type d -empty -delete
exit 0`;
const LINK = `${CLEAR.replace(/exit 0$/, "")}mkdir -p -- "$(dirname -- "$1")" || exit 4
{ [ ! -e "$1" ] && [ ! -L "$1" ]; } || exit 3
t=$(git cat-file blob "$2" && echo x) || exit 4
ln -s -- "\${t%x}" "$1"`;
/** Whether folder $1 holds anything but folders and the files named after it. */
const ONLY = 'd=$1; shift; find "$d" ! -type d -print0 | while IFS= read -r -d "" f; do ok=; for k; do [ "$f" = "$k" ] && ok=1; done; [ -n "$ok" ] || exit 1; done';

const batches = <T>(items: readonly T[], size = 200): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

/** Git and the scripts for one folder. No hook, fsmonitor or filter of the repository runs, except
 *  the filters a checkout of a committed file needs. */
async function open(provider: ExecutionWorldProvider, directory: string) {
  const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "--no-optional-locks", "--literal-pathspecs"];
  const configured = await runGit(provider, directory, [...quiet, "config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"]);
  const off = configured.stdout.split("\n").filter(Boolean).flatMap(key => ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`]);
  const whole = (output: GitOutput, what: string): string => {
    mustGit(output, what);
    if (output.truncated) throw new Error(`${what}: there is too much to read`);
    return output.stdout;
  };
  const git = async (args: readonly string[], env?: Readonly<Record<string, string>>) =>
    whole(await runGit(provider, directory, [...quiet, ...off, ...args], { limitBytes: MAX_OUTPUT, timeoutMs: 300_000, ...(env ? { env } : {}) }), "reading the files");
  const sh = async (script: string, args: readonly string[]) => {
    const result = await provider.process.exec({ argv: ["bash", "-c", script, "bash", ...args], cwd: directory, timeoutMs: 300_000 });
    return { code: result.timedOut ? -1 : result.exitCode, stdout: result.stdout, stderr: result.stderr };
  };
  const read = async (script: string, args: readonly string[]) => {
    const result = await sh(script, args);
    if (result.code !== 0) throw new Error(`reading the files: ${result.stderr.trim().split("\n")[0] || `exit ${result.code}`}`);
    return result.stdout.trim();
  };
  const states = async (paths: readonly string[], keep: boolean): Promise<string[]> => {
    const found: string[] = [];
    for (const batch of batches(paths)) found.push(...(await read(STATES, [keep ? "-w" : "", ...batch])).split("\n"));
    if (found.length !== paths.length) throw new Error("reading the files: they changed meanwhile");
    return found;
  };
  /** path -> "mode sha" from `ls-files -s` or `ls-tree -r`, for exactly these paths. */
  const versions = async (command: readonly ["ls-files", "-s"] | readonly ["ls-tree", "-r"], paths: readonly string[]) => {
    const wanted = new Set(paths);
    const found = new Map<string, string>();
    for (const batch of batches(paths)) {
      for (const record of (await git([...command, "-z", ...(command[0] === "ls-tree" ? ["HEAD"] : []), "--", ...batch])).split("\0")) {
        const tab = record.indexOf("\t");
        const path = record.slice(tab + 1);
        if (tab < 0 || !wanted.has(path)) continue;
        const [mode, second, third] = record.slice(0, tab).split(" ");
        if (command[0] === "ls-files" && third !== "0") throw new Error("there is a conflict: resolve it first");
        if (mode === "160000") throw new Error(`'${path}' holds its own repository`);
        found.set(path, `${mode} ${command[0] === "ls-files" ? second : third}`);
      }
    }
    return found;
  };
  return { provider, directory, git, sh, read, states, versions };
}
type Folder = Awaited<ReturnType<typeof open>>;

interface Version { readonly work: string | null; readonly index: string | null }
interface State {
  readonly head: string;
  /** The paths saved, each with what was on disk and in the index. */
  readonly files: ReadonlyMap<string, Version>;
  /** The paths that differed from HEAD. */
  readonly listed: readonly string[];
  /** Removed from the index and still there. */
  readonly removed: readonly string[];
  /** Ignored, folders collapsed to "name/". */
  readonly ignored: readonly string[];
}

const covered = (list: readonly string[], path: string): boolean =>
  list.some(entry => entry === path || (entry.endsWith("/") && path.startsWith(entry)) || entry.startsWith(`${path}/`));

/** The state now. `extra` paths are saved whether Git calls them changed or not; changed paths
 *  covered by `skip` are left alone. With `only`, nothing but `extra` is read. Changes nothing
 *  but the object store, and throws rather than give a partial snapshot. */
async function take(folder: Folder, { extra = [], skip = [], only = false }: { readonly extra?: readonly string[]; readonly skip?: readonly string[]; readonly only?: boolean } = {}): Promise<State> {
  const head = (await folder.git(["rev-parse", "--verify", "HEAD"])).trim();
  const prefix = (await folder.git(["rev-parse", "--show-prefix"])).replace(/\n$/, "");
  const status = (await folder.git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", "--", "."]))
    .split("\0").filter(Boolean).map(record => ({ xy: record.slice(0, 2), path: record.slice(3 + prefix.length) }));
  for (const { xy, path } of status) {
    if (xy.includes("U") || xy === "AA" || xy === "DD") throw new Error(`'${path}' has an unresolved conflict: resolve it first`);
    if (xy === " A") throw new Error(`'${path}' is only marked to be added: add or unmark it first`);
    if (path.endsWith("/")) throw new Error(`'${path}' holds its own repository`);
  }
  const staged = status.filter(entry => entry.xy.startsWith("D")).map(entry => entry.path);
  const there = await folder.states(staged, false);
  const removed = staged.filter((_, at) => there[at] !== "-" && there[at] !== "dir").sort();
  const alone = new Set(removed);
  const listed = [...new Set(status.map(entry => entry.path))].filter(path => !alone.has(path)).sort();
  const ignored = (await folder.git(["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"])).split("\0").filter(Boolean);
  const skipped = only ? [] : listed.filter(path => covered(skip, path));
  const paths = [...new Set([...(only ? [] : listed.filter(path => !covered(skip, path))), ...extra])].filter(path => !alone.has(path)).sort();
  ignored.push(...skipped);
  if (paths.length > MAX_PATHS || listed.length > MAX_NAMES || ignored.length + removed.length > MAX_NAMES) throw new Error("there are too many files to keep a copy");
  let bytes = 0;
  for (const batch of batches(paths)) bytes += Number(await folder.read(SIZES, batch));
  if (bytes > MAX_BYTES) throw new Error("the changed files are too large to keep a copy");
  const work = await folder.states(paths, true);
  const odd = paths.find((_, at) => work[at] === "other");
  if (odd !== undefined) throw new Error(`'${odd}' is not a file or a link`);
  const index = await folder.versions(["ls-files", "-s"], paths);
  const files = new Map(paths.map((path, at) => [path, { work: work[at] === "-" || work[at] === "dir" ? null : work[at]!, index: index.get(path) ?? null }]));
  return { head, files, listed, removed, ignored: ignored.sort() };
}

/** Keep a state under `ref`: one flat tree, each entry's name saying what it holds. */
async function save(folder: Folder, ref: string, state: State): Promise<void> {
  const empty = (await folder.git(["hash-object", "-w", "--no-filters", "--", "/dev/null"])).trim();
  const entry = (kind: string, path: string, version = `100644 ${empty}`) => ["--cacheinfo", `${version.replace(" ", ",")},${kind}.${encodeURIComponent(path)}`];
  const entries = [
    ...[...state.files].flatMap(([path, { work, index }]) => [entry("f", path), ...(work ? [entry("w", path, work)] : []), ...(index ? [entry("i", path, index)] : [])]),
    ...state.listed.map(path => entry("l", path)),
    ...state.removed.map(path => entry("r", path)),
    ...state.ignored.map(path => entry("g", path)),
  ];
  const scratch = `${(await folder.git(["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "")}/workbench-index-${Math.random().toString(36).slice(2, 10)}`;
  const env = { GIT_INDEX_FILE: scratch };
  try {
    await folder.git(["read-tree", "--empty"], env);
    for (const batch of batches(entries)) await folder.git(["update-index", "--add", ...batch.flat()], env);
    const tree = (await folder.git(["write-tree"], env)).trim();
    const commit = (await folder.git([...IDENTITY, "commit-tree", tree, "-p", state.head, "-m", JSON.stringify({ directory: folder.directory, head: state.head })])).trim();
    await folder.git(["update-ref", ref, commit, ""]);
  } finally {
    await folder.sh('rm -f -- "$1"', [scratch]);
  }
}

async function load(folder: Folder, ref: string): Promise<State & { readonly directory: string }> {
  const { directory, head } = JSON.parse(await folder.git(["log", "-1", "--no-show-signature", "--format=%B", ref, "--"])) as { directory: string; head: string };
  const found: Record<string, Map<string, string>> = { f: new Map(), w: new Map(), i: new Map(), l: new Map(), r: new Map(), g: new Map() };
  for (const record of (await folder.git(["ls-tree", "-z", "--full-tree", ref])).split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , sha] = record.slice(0, tab).split(" ");
    const saved = record.slice(tab + 1);
    const path = decodeURIComponent(saved.slice(2));
    if (path.startsWith("/") || path.split("/").some(part => part === ".." || part.toLowerCase() === ".git")) throw new Error("that copy cannot be read");
    found[saved[0]!]!.set(path, `${mode} ${sha}`);
  }
  const files = new Map([...found.f!.keys()].map(path => [path, { work: found.w!.get(path) ?? null, index: found.i!.get(path) ?? null }]));
  return { directory, head, files, listed: [...found.l!.keys()].sort(), removed: [...found.r!.keys()].sort(), ignored: [...found.g!.keys()].sort() };
}

/** Keep a copy for the message `id`. The first copy stands: a run that starts again does not replace it. */
export async function checkpointFiles(provider: ExecutionWorldProvider, directory: string, id: string): Promise<void> {
  const ref = name(id);
  const folder = await open(provider, directory);
  if ((await runGit(provider, directory, ["rev-parse", "--verify", "--quiet", ref])).ok) return;
  await save(folder, ref, await take(folder));
}

/** Put the files back as they were when message `id` was sent. */
export async function rewindFiles(provider: ExecutionWorldProvider, directory: string, id: string): Promise<{ readonly undo: FilesPoint }> {
  // A message's copy is not a way back, so it never asks: the person confirmed the rewind itself.
  return await rewindTo(provider, directory, { directory, ref: name(id) }) as { readonly undo: FilesPoint };
}

const same = (a: Version, b: Version) => a.work === b.work && a.index === b.index;
const parents = (path: string): string[] => path.split("/").slice(1).map((_, at) => path.split("/").slice(0, at + 1).join("/"));

/** Go to `point`, and say how to get back. Everything that could stop it is checked before the
 *  first write, and each check refuses with nothing changed. From the first write on, success or
 *  error, the way back is returned. A way back asks first (`confirmed`) when what the rewind
 *  wrote, the index or the set of changed paths differs from how the rewind left it. */
export async function rewindTo(provider: ExecutionWorldProvider, directory: string, point: FilesPoint, confirmed = false): Promise<Rewound> {
  const refuse = (why: string) => new Error(`${why} Nothing was changed.`);
  const back = point.ref.startsWith(BEFORE);
  const ours = (ref: string) => ref.startsWith(BEFORE) && /^[A-Za-z0-9-]+$/.test(ref.slice(BEFORE.length));
  if (!(back ? ours(point.ref) : point.ref.startsWith(CHECKPOINTS)) || (point.after !== undefined && !ours(point.after))) throw refuse("That is not a point to rewind to.");
  if (point.directory !== directory) throw refuse("That copy is of another folder.");
  if (!(await runGit(provider, directory, ["rev-parse", "--verify", "--quiet", `${point.ref}^{commit}`])).ok) throw refuse("No copy of the files was kept for that moment.");
  const folder = await open(provider, directory);
  const target = await load(folder, point.ref);
  if (target.directory !== directory) throw refuse("That copy is of another folder.");
  const head = (await folder.git(["rev-parse", "--verify", "HEAD"])).trim();
  if (head !== target.head) throw refuse("A commit was made or the branch changed since then.");
  const after = point.after !== undefined ? await load(folder, point.after) : undefined;

  // The state now, holding every path that may be written: this is the way back. On a way back,
  // files that were ignored when it was taken stay as they are.
  const now = await take(folder, { extra: [...new Set([...target.files.keys(), ...(after?.files.keys() ?? [])])], skip: back ? target.ignored.filter(entry => !target.files.has(entry)) : [] })
    .catch((error: Error) => { throw refuse(`What is there now cannot be saved first: ${error.message}.`); });
  const changedRemoval = [...now.removed.filter(path => !target.removed.includes(path)), ...target.removed.filter(path => !now.removed.includes(path))];
  if (changedRemoval.length) throw refuse(`${changedRemoval.join(", ")}: removed from Git's index or put back since then.`);

  // What each path is to become, as exact bytes.
  const paths = [...now.files.keys()];
  const prefix = (await folder.git(["rev-parse", "--show-prefix"])).replace(/\n$/, "");
  const committed = await folder.versions(["ls-tree", "-r"], paths.filter(path => !target.files.has(path)));
  const wanted = new Map<string, Version>();
  for (const path of paths) {
    const saved = target.files.get(path);
    if (saved) { wanted.set(path, saved); continue; }
    const index = committed.get(path) ?? null;
    let work = index;
    if (index?.startsWith("100")) {
      const [mode, sha] = index.split(" ");
      // Runs the filters a checkout would.
      work = `${mode} ${await folder.read(CHECKOUT, [`${prefix}${path}`, sha!])}`;
    }
    wanted.set(path, { work, index });
  }
  // Where Git does not keep the executable bit, neither does a comparison of it.
  const filemode = (await runGit(provider, directory, ["config", "--bool", "--get", "core.filemode"])).stdout.trim() !== "false";
  const bits = (work: string | null) => work && !filemode ? work.replace(/^100755/, "100644") : work;
  const changes = paths.filter(path => bits(now.files.get(path)!.work) !== bits(wanted.get(path)!.work));
  const restaged = paths.filter(path => now.files.get(path)!.index !== wanted.get(path)!.index);
  const going = new Set(changes.filter(path => now.files.get(path)!.work !== null));

  const listed = new Set(now.listed);
  const disk = await folder.states(changes, false);
  const above = [...new Set(changes.flatMap(parents))];
  const kind = new Map((await folder.states(above, false)).map((state, at) => [above[at]!, state]));
  for (const [at, path] of changes.entries()) {
    const current = now.files.get(path)!;
    // What a rewind itself wrote, and nobody has touched since, may be written again.
    const written = back && after?.files.get(path)?.work === current.work && after?.files.has(path);
    if (!written && (covered(target.ignored, path) && !(back && target.files.has(path)) || covered(now.ignored, path))) throw refuse(`'${path}' is ignored now or was then.`);
    if (!written && current.work !== null && current.index === null && !listed.has(path)) throw refuse(`'${path}' is in the way: Git leaves it alone.`);
    const blocked = parents(path).find(parent => !["-", "dir"].includes(kind.get(parent)!) && !going.has(parent));
    if (blocked !== undefined) throw refuse(`'${blocked}' is in the way of '${path}'.`);
    if (disk[at] === "dir" && (await folder.sh(ONLY, [path, ...going])).code !== 0) throw refuse(`'${path}' is now a folder holding other files.`);
  }
  let bytes = 0;
  for (const batch of batches([...wanted.values()].flatMap(({ work }) => work ? [work.split(" ")[1]!] : []))) bytes += Number(await folder.read(BLOB_SIZES, batch));
  if (bytes > MAX_BYTES) throw refuse("The files would be too large to undo.");

  if (back && !confirmed) {
    const moved = !after || after.listed.join("\0") !== now.listed.join("\0") || [...after.files].some(([path, then]) => !now.files.has(path) || !same(then, now.files.get(path)!));
    if (moved) return { confirm: true };
  }

  const stamp = `${new Date().toISOString().replace(/[-:.]/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
  const ref = `${BEFORE}${stamp}`;
  await save(folder, ref, now);
  const verify = async () => take(folder, { extra: paths, only: true });
  /** Saves how things were left, so that the way back knows what was written. */
  const way = async (state: State | undefined): Promise<FilesPoint> => {
    const left = `${ref}-after`;
    const saved = state && await save(folder, left, state).then(() => true, () => false);
    return { directory, ref, ...(saved ? { after: left } : {}) };
  };
  try {
    const done = (result: { readonly code: number }, path: string) => {
      if (result.code === 3) throw new Error(`'${path}' was written again meanwhile and was left as it is.`);
      if (result.code !== 0) throw new Error(`'${path}' could not be written: check it.`);
    };
    for (const path of changes) {
      const current = now.files.get(path)!.work;
      if (current !== null) done(await folder.sh(REMOVE, [path, current]), path);
    }
    for (const path of changes) {
      const work = wanted.get(path)!.work;
      if (work === null) continue;
      const [mode, sha] = work.split(" ");
      if (mode === "120000") { done(await folder.sh(LINK, [path, sha!]), path); continue; }
      done(await folder.sh(CLEAR, [path]), path);
      const notes = await writeExact(provider, directory, path, work);
      if (notes.length && filemode) throw new Error(notes.join(" "));
    }
    const remove = restaged.filter(path => wanted.get(path)!.index === null);
    const add = restaged.flatMap(path => wanted.get(path)!.index === null ? [] : ["--cacheinfo", `${wanted.get(path)!.index!.replace(" ", ",")},${prefix}${path}`]);
    // One command, so the index changes under Git's lock all at once.
    if (restaged.length) await folder.git(["update-index", "--add", "--replace", ...add, "--force-remove", "--", ...remove]);
    const state = await verify();
    const wrong = paths.filter(path => {
      const got = state.files.get(path)!, want = wanted.get(path)!;
      return bits(got.work) !== bits(want.work) || got.index !== want.index;
    });
    if (wrong.length) throw new Error(`${wrong.join(", ")}: not as the copy has ${wrong.length === 1 ? "it" : "them"}.`);
    return { undo: await way(state) };
  } catch (error) {
    throw new RewindError(`The rewind is incomplete: ${(error as Error).message} What was there before is saved as ${ref}.`, await way(await verify().catch(() => undefined)));
  }
}
