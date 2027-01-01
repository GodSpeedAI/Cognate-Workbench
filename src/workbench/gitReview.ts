// Git reads and acts behind the Changes tab (`capabilities/workspaceGit.ts`), built on gitOps'
// single spawner. Every path the caller names is checked against what `git status` reports inside
// the directory, so a path cannot leave it (through `..`, a symlinked folder or an option).
// Every act names what the person was shown (a file's fingerprint, the branch's commit) and is
// refused when that is no longer what is there.
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { SANDBOX_KIND } from "./gitSandbox.ts";
import { mustGit, redact, runGit, type GitOutput } from "./gitOps.ts";

export { redact };

export type ChangeState = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";

export interface ChangedFile {
  /** Relative to the directory, "/"-separated. */
  readonly path: string;
  /** The previous path of a rename. */
  readonly orig?: string;
  readonly state: ChangeState;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  /** Changes when the committed or the working content does: what "Reviewed" and every act on
   *  the file are tied to. */
  readonly fingerprint: string;
  /** A folder holding its own repository (or a submodule): shown, never discarded. */
  readonly folder?: boolean;
}

export type GitStatus =
  | { readonly repository: false; readonly reason: string }
  | {
      readonly repository: true;
      readonly branch: string;
      /** The commit of the branch, "" before the first one: what Push sends. */
      readonly head: string;
      readonly upstream?: string;
      readonly ahead: number;
      readonly behind: number;
      readonly lastSubject: string;
      readonly files: readonly ChangedFile[];
      readonly truncated: boolean;
    };

const MAX_FILES = 1000;
const MAX_PATCH_BYTES = 256 * 1024;
const MAX_STATUS_BYTES = 4 * 1024 * 1024;

const BASE_ENV: Readonly<Record<string, string>> = { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" };
/** Reads run by themselves (opening a tab), so they must not start programs a repository names. */
const READ_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=false", "--no-optional-locks", "--literal-pathspecs"];
/** The programs this repository's own settings (not the person's global ones) name for reading and
 *  writing files. Reading a version needs them, so they run only once the person has agreed. */
export async function repositoryPrograms(provider: ExecutionWorldProvider, directory: string): Promise<readonly string[]> {
  const output = await gitIn(provider, directory)([...READ_CONFIG, "config", "--show-scope", "--includes", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"]);
  // Exit 1: there are none.
  if (output.exitCode !== 1) complete(output, "reading the repository's settings");
  const fields = output.stdout.split("\0");
  const programs: string[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [name = "", ...value] = fields[at + 1]!.split("\n");
    if (["local", "worktree"].includes(fields[at]!) && value.join("\n").trim()) programs.push(`${name} = ${value.join("\n")}`);
  }
  return programs;
}
// A submodule has settings of its own, so nothing is read inside one: only its commit counts.
const DIFF_FLAGS = ["--ignore-submodules=dirty", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

interface RunOptions { readonly limitBytes?: number; readonly timeoutMs?: number; readonly env?: Readonly<Record<string, string>> }
type Git = (args: readonly string[], options?: RunOptions) => Promise<GitOutput>;

const gitIn = (provider: ExecutionWorldProvider, cwd: string): Git => (args, options = {}) =>
  runGit(provider, cwd, args, { ...options, env: { ...BASE_ENV, ...options.env } });

const firstLine = (output: GitOutput): string => output.stderr.trim().split("\n")[0] || output.stdout.trim().split("\n")[0] || `git exited ${output.exitCode}`;

const said = (output: GitOutput): string => redact([output.stdout, output.stderr].map(part => part.trim()).filter(Boolean).join("\n"));

interface Repository {
  readonly git: Git;
  /** The directory relative to the repository's top, "" or ending in "/". */
  readonly prefix: string;
  /** HEAD, or the empty tree before the first commit. */
  readonly base: string;
  readonly born: boolean;
  readonly gitDir: string;
}

async function openRepository(provider: ExecutionWorldProvider, directory: string): Promise<Repository | { readonly reason: string }> {
  const git = gitIn(provider, directory);
  // One question each: a folder's name may contain a line break.
  const [inside, prefixed, absolute] = await Promise.all((["--is-inside-work-tree", "--show-prefix", "--absolute-git-dir"] as const).map(what => git(["rev-parse", what], { limitBytes: 16 * 1024 }))) as [GitOutput, GitOutput, GitOutput];
  const [prefix, gitDir] = [prefixed, absolute].map(answer => answer.stdout.replace(/\n$/, "")) as [string, string];
  if (!inside.ok || !prefixed.ok || !absolute.ok || inside.stdout.trim() !== "true") {
    const detail = inside.stderr.trim();
    return { reason: !detail || /not a git repository/i.test(detail) ? "This folder is not a Git repository." : redact(detail.split("\n")[0]!) };
  }
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], { limitBytes: 4096 });
  const base = head.ok ? "HEAD" : mustGit(await git(["hash-object", "-t", "tree", "/dev/null"]), "reading the repository").stdout.trim();
  return { git, prefix, base, born: head.ok, gitDir };
}

/** A command whose whole output is needed: a failed or cut one stops the act. */
function complete(output: GitOutput, what: string): GitOutput {
  mustGit(output, what);
  if (output.truncated) throw new Error(`${what}: there is too much to read at once; choose fewer files`);
  return output;
}

const batches = <T>(items: readonly T[], size = 200): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

async function repository(provider: ExecutionWorldProvider, directory: string): Promise<Repository> {
  const opened = await openRepository(provider, directory);
  if ("reason" in opened) throw new Error(opened.reason);
  return opened;
}

interface Entry { readonly path: string; readonly orig?: string; readonly state: ChangeState; readonly folder: boolean; readonly xy: string }
interface Scan { readonly entries: readonly Entry[]; readonly headers: ReadonlyMap<string, string> }

function stateOf(xy: string): ChangeState {
  if (xy.includes("D")) return "deleted";
  if (xy.includes("A")) return "added";
  return "modified";
}

/** Porcelain v2 with -z: NUL-terminated records, a rename's old path in the record after it. */
export function parseStatus(text: string, prefix: string): Scan {
  const headers = new Map<string, string>();
  const entries: Entry[] = [];
  const records = text.split("\0");
  const local = (path: string): string | undefined => path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
  const after = (record: string, fields: number): string => record.split(" ").slice(fields).join(" ");
  const push = (full: string, state: ChangeState, xy: string, sub: string, from?: string) => {
    const path = local(full);
    if (path === undefined || path === "") return;
    const orig = from === undefined ? undefined : local(from);
    entries.push({ path, state, xy, folder: path.endsWith("/") || sub.startsWith("S"), ...(orig ? { orig } : {}) });
  };
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (!record) continue;
    const [kind, xy = "", sub = ""] = record.split(" ");
    if (kind === "#") headers.set(xy, record.split(" ").slice(2).join(" "));
    else if (kind === "1") push(after(record, 8), stateOf(xy), xy, sub);
    else if (kind === "2") push(after(record, 9), "renamed", xy, sub, records[++index]);
    else if (kind === "u") push(after(record, 10), "conflicted", xy, sub);
    else if (kind === "?") push(record.slice(2), "untracked", "??", "");
  }
  return { entries, headers };
}

async function scan(repo: Repository): Promise<Scan & { readonly truncated: boolean }> {
  const output = mustGit(await repo.git([
    ...READ_CONFIG, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignore-submodules=dirty", "--renames", "--", ".",
  ], { limitBytes: MAX_STATUS_BYTES }), "reading the status");
  // A cut list ends in half a record.
  const text = output.truncated ? output.stdout.slice(0, output.stdout.lastIndexOf("\0") + 1) : output.stdout;
  return { ...parseStatus(text, repo.prefix), truncated: output.truncated };
}

/** +/- per tracked path against HEAD. */
async function numstat(repo: Repository): Promise<Map<string, { additions: number; deletions: number; binary: boolean }>> {
  const output = await repo.git([...READ_CONFIG, "diff", ...DIFF_FLAGS, "--numstat", "-z", "-M", "--relative", repo.base, "--", "."], { limitBytes: MAX_STATUS_BYTES });
  return parseNumstat(output.stdout);
}

function parseNumstat(text: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  const records = text.split("\0");
  for (let index = 0; index < records.length; index++) {
    const [added, removed, ...rest] = records[index]!.split("\t");
    if (removed === undefined) continue;
    let path = rest.join("\t");
    if (path === "") { index += 2; path = records[index] ?? ""; }
    counts.set(path, { additions: Number(added) || 0, deletions: Number(removed) || 0, binary: added === "-" });
  }
  return counts;
}

type Stat = { readonly kind: "file" | "directory" | "other"; readonly size: number };

/** Kind and size of each path, links not followed where the world can say so. In a sandbox every
 *  call is a launch, so all paths are read by one. */
async function statMany(provider: ExecutionWorldProvider, directory: string, paths: readonly string[]): Promise<readonly (Stat | undefined)[]> {
  if (provider.kind !== SANDBOX_KIND) {
    const found: (Stat | undefined)[] = [];
    for (let start = 0; start < paths.length; start += 32) {
      found.push(...await Promise.all(paths.slice(start, start + 32).map(async path => {
        const stat = await provider.fileSystem.stat(posix.join(directory, path)).catch(() => undefined);
        return stat ? { kind: stat.kind === "file" || stat.kind === "directory" ? stat.kind : "other" as const, size: stat.size } : undefined;
      })));
    }
    return found;
  }
  const byName = new Map<string, Stat>();
  for (let start = 0; start < paths.length; start += 200) {
    // Exits non-zero when some are absent; the ones that exist are still listed.
    const output = await provider.process.exec({ argv: ["stat", "--printf=%F\\t%s\\t%n\\0", "--", ...paths.slice(start, start + 200)], cwd: directory, timeoutMs: 30_000 });
    for (const record of output.stdout.split("\0")) {
      const [type, size, ...name] = record.split("\t");
      if (size === undefined) continue;
      byName.set(name.join("\t"), { kind: type!.startsWith("regular") ? "file" : type === "directory" ? "directory" : "other", size: Number(size) });
    }
  }
  return paths.map(path => byName.get(path));
}

/** Run `use` with a scratch index of the repository, removed afterwards. */
async function withIndex<T>(provider: ExecutionWorldProvider, directory: string, repo: Repository, use: (git: Git) => Promise<T>): Promise<T> {
  const env = { GIT_INDEX_FILE: `${repo.gitDir}/workbench-index-${Math.random().toString(36).slice(2, 10)}` };
  try {
    return await use((args, options = {}) => repo.git(args, { ...options, env: { ...options.env, ...env } }));
  } finally {
    await provider.process.exec({ argv: ["rm", "-f", "--", env.GIT_INDEX_FILE], cwd: directory, timeoutMs: 10_000 }).catch(() => undefined);
  }
}

/** path -> "mode sha". */
type Versions = ReadonlyMap<string, string>;
interface Staged { readonly head: Versions; readonly work: Versions }

/** `ls-files -s` or `ls-tree` records, the name being everything after the first tab. */
function parseVersions(text: string, into: Map<string, string>): void {
  for (const record of text.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const fields = record.slice(0, tab).split(" ");
    // `ls-tree` puts the object's type before its name; `ls-files` puts the stage after.
    into.set(record.slice(tab + 1), `${fields[0]} ${fields[1] === "blob" || fields[1] === "commit" ? fields[2] : fields[1]}`);
  }
}

async function indexVersions(git: Git, paths: readonly string[]): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  for (const batch of batches(paths)) {
    parseVersions(complete(await git([...READ_CONFIG, "ls-files", "-s", "-z", "--", ...batch], { limitBytes: MAX_STATUS_BYTES }), "reading the files").stdout, versions);
  }
  return versions;
}

/** Stage the working content of `paths` over the last commit, in the index `git` points at: the
 *  one way a version is read, so what is shown, committed and saved compare exactly (filters and
 *  line endings applied, links not followed). Without `store` no object is written. */
async function stage(git: Git, base: string, paths: readonly string[], store: boolean): Promise<Staged> {
  const names = paths.map(fileName);
  mustGit(await git([...READ_CONFIG, "read-tree", base]), "reading the last commit");
  const head = await indexVersions(git, names);
  const unreadable: string[] = [];
  const add = (batch: readonly string[]) => git([...READ_CONFIG, "update-index", "--add", "--remove", "--replace", ...(store ? [] : ["--info-only"]), "--", ...batch], { timeoutMs: 300_000 });
  for (const batch of batches(names)) {
    if ((await add(batch)).ok) continue;
    // One at a time: a nested repository with no commit, say, must not hide the others.
    for (const path of batch) {
      let output = await add([path]);
      // A folder replaced by a link: what was in it is gone, and the link is not followed.
      if (!output.ok && output.stderr.includes("beyond a symbolic link")) output = await git([...READ_CONFIG, "update-index", "--force-remove", "--", path]);
      if (output.ok) continue;
      if (store) mustGit(output, "reading the files");
      unreadable.push(path);
    }
  }
  const work = await indexVersions(git, names);
  for (const path of unreadable) work.set(path, "unreadable");
  return { head, work };
}

const fileName = (path: string): string => path.replace(/\/$/, "");

/** What is committed or saved from this index differs from `base` in the chosen paths and nothing
 *  else: staging a file where a folder was (or the reverse) drops what was in the way. */
async function refuseOthers(git: Git, repo: Repository, base: string, paths: readonly string[], staged: Staged): Promise<void> {
  const output = complete(await git([...READ_CONFIG, "diff-index", "--cached", "--name-only", "--no-renames", "-z", base, "--"], { limitBytes: MAX_STATUS_BYTES }), "checking the files");
  const changed = new Set(output.stdout.split("\0").filter(Boolean).map(full => posix.relative(`/${repo.prefix}`, `/${full}`)));
  const meant = new Set(paths.map(fileName).filter(path => staged.head.get(path) !== staged.work.get(path)));
  const extra = [...changed].filter(path => !meant.has(path));
  if (extra.length) throw new Error(`This also removes ${extra.join(", ")}: select ${extra.length === 1 ? "it" : "them"} too`);
  const missing = [...meant].find(path => !changed.has(path));
  if (missing !== undefined) throw changedSince(missing);
}

/** What identifies the version of an entry the person was shown. */
function fingerprintOf(entry: Entry, staged: Staged): string {
  const paths = [...(entry.orig ? [entry.orig] : []), entry.path].map(fileName);
  const versions = paths.map(path => [path, staged.head.get(path) ?? "-", staged.work.get(path) ?? "-"]);
  return createHash("sha256").update(JSON.stringify(versions)).digest("hex").slice(0, 32);
}

const observe = async (provider: ExecutionWorldProvider, directory: string, repo: Repository, entries: readonly Entry[]): Promise<Staged> =>
  !entries.length ? { head: new Map(), work: new Map() } : withIndex(provider, directory, repo, git => stage(git, repo.base, bothSides(entries), false));

const changedSince = (path: string) => new Error(`'${path}' changed since you looked at it: check it again`);

export async function gitStatus(provider: ExecutionWorldProvider, directory: string): Promise<GitStatus> {
  const repo = await openRepository(provider, directory);
  if ("reason" in repo) return { repository: false, reason: repo.reason };
  const { entries, headers, truncated } = await scan(repo);
  const listed = entries.slice(0, MAX_FILES);
  const counts = await numstat(repo);
  const staged = await observe(provider, directory, repo, listed);

  // Untracked files are counted by one diff against a scratch index that only intends to add them.
  const untracked = listed.filter(entry => entry.state === "untracked" && !entry.folder).map(entry => entry.path);
  if (untracked.length) {
    await withIndex(provider, directory, repo, async git => {
      for (const batch of batches(untracked)) {
        await git([...READ_CONFIG, "add", "--intent-to-add", "--force", "--", ...batch]);
      }
      const output = await git([...READ_CONFIG, "diff", ...DIFF_FLAGS, "--numstat", "-z", "--no-renames", "--relative"], { limitBytes: MAX_STATUS_BYTES });
      for (const [path, count] of parseNumstat(output.stdout)) counts.set(path, count);
    });
  }

  const files: ChangedFile[] = listed.map(entry => {
    const count = counts.get(entry.path);
    return {
      path: entry.path,
      ...(entry.orig ? { orig: entry.orig } : {}),
      state: entry.state,
      additions: count?.additions ?? 0,
      deletions: count?.deletions ?? 0,
      binary: count?.binary ?? false,
      fingerprint: fingerprintOf(entry, staged),
      ...(entry.folder ? { folder: true } : {}),
    };
  });

  const head = headers.get("branch.head") ?? "";
  const oid = headers.get("branch.oid") ?? "";
  const [ahead = "+0", behind = "-0"] = (headers.get("branch.ab") ?? "").split(" ").filter(Boolean);
  const upstream = headers.get("branch.upstream");
  const subject = repo.born ? await repo.git(["log", "-1", "--no-show-signature", "--format=%s"], { limitBytes: 4096 }) : undefined;
  return {
    repository: true,
    branch: head === "(detached)" ? "" : head,
    head: oid === "(initial)" ? "" : oid,
    ...(upstream ? { upstream } : {}),
    ahead: Math.abs(Number(ahead)) || 0,
    behind: Math.abs(Number(behind)) || 0,
    lastSubject: subject?.ok ? subject.stdout.trim() : "",
    files,
    truncated: truncated || entries.length > MAX_FILES,
  };
}

/** The lexical half of path safety, with the reason a person can act on. */
function checkPath(path: unknown): string {
  if (typeof path !== "string" || path === "" || path.includes("\0")) throw new Error("name a file");
  if (path.startsWith("-")) throw new Error(`'${path}' starts with "-": refused`);
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw new Error(`'${path}' is an absolute path: name a file inside the workspace`);
  const parts = path.split("/");
  if (parts.includes("..")) throw new Error(`'${path}' leaves the workspace folder`);
  if (parts.some(part => part.toLowerCase() === ".git")) throw new Error("files inside .git cannot be named");
  return path;
}

/** The changed entries for exactly the chosen paths; anything else is refused. */
async function chosen(repo: Repository, paths: unknown): Promise<readonly Entry[]> {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error("choose at least one file");
  const names = [...new Set(paths.map(checkPath))];
  const changed = new Map((await scan(repo)).entries.map(entry => [entry.path, entry]));
  return names.map(name => {
    const entry = changed.get(name);
    if (!entry) throw new Error(`'${name}' has no changes to act on`);
    return entry;
  });
}

/** The chosen entries, and the version of each that the person was shown. */
async function chosenAsShown(repo: Repository, files: unknown): Promise<{ readonly entries: readonly Entry[]; readonly shown: ReadonlyMap<string, string> }> {
  if (!Array.isArray(files) || files.length === 0) throw new Error("choose at least one file");
  const shown = new Map<string, string>();
  for (const item of files as readonly ({ readonly path?: unknown; readonly fingerprint?: unknown } | null)[]) {
    const path = checkPath(item?.path);
    if (typeof item!.fingerprint !== "string") throw changedSince(path);
    shown.set(path, item!.fingerprint);
  }
  return { entries: await chosen(repo, [...shown.keys()]), shown };
}

function refuseUnshown(entries: readonly Entry[], shown: ReadonlyMap<string, string>, staged: Staged): void {
  const other = entries.find(entry => fingerprintOf(entry, staged) !== shown.get(entry.path));
  if (other) throw changedSince(other.path);
}

/** A rename's old name may since have been taken by another file, which was not chosen. */
async function refuseReusedNames(repo: Repository, entries: readonly Entry[]): Promise<void> {
  const chosenPaths = new Set(entries.map(entry => entry.path));
  const changed = new Set((await scan(repo)).entries.map(entry => entry.path));
  const reused = entries.find(entry => entry.orig && changed.has(entry.orig) && !chosenPaths.has(entry.orig));
  if (reused) throw new Error(`'${reused.orig}' is both renamed away and a new file: choose it together with '${reused.path}'`);
}

/** Git replaces a folder with a file (or the reverse) by deleting what is in the way, which the
 *  saved copy would not hold. */
async function refuseSwaps(provider: ExecutionWorldProvider, directory: string, paths: readonly string[]): Promise<void> {
  const above = paths.flatMap(path => path.split("/").slice(1).map((_, index) => path.split("/").slice(0, index + 1).join("/")));
  const all = [...new Set([...paths, ...above])];
  const stats = await statMany(provider, directory, all);
  const kind = new Map(all.map((path, index) => [path, stats[index]?.kind]));
  const blocked = paths.find(path => kind.get(path) === "directory") ?? above.find(parent => kind.get(parent) === "file" && !paths.includes(parent));
  if (blocked) throw new Error(`'${blocked}' changed between a file and a folder: sort it out in the terminal before discarding`);
}

const bothSides = (entries: readonly Pick<Entry, "path" | "orig">[]): string[] => [...new Set(entries.flatMap(entry => entry.orig ? [entry.orig, entry.path] : [entry.path]))];

export async function gitDiff(provider: ExecutionWorldProvider, directory: string, path: unknown): Promise<{ readonly path: string; readonly fingerprint: string; readonly patch: string; readonly truncated: boolean; readonly binary: boolean }> {
  const repo = await repository(provider, directory);
  const [entry] = await chosen(repo, [path]);
  const file = entry!;
  const version = async () => fingerprintOf(file, await observe(provider, directory, repo, [file]));
  const before = await version();
  if (file.folder) return { path: file.path, fingerprint: before, patch: "", truncated: false, binary: false };
  const args = file.state === "untracked"
    ? [...READ_CONFIG, "diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", file.path]
    : [...READ_CONFIG, "diff", ...DIFF_FLAGS, "-M", "--relative", repo.base, "--", ...bothSides([file])];
  const output = await repo.git(args, { limitBytes: MAX_PATCH_BYTES });
  // `--no-index` exits 1 when the files differ, which is the point.
  if (!output.ok && !(file.state === "untracked" && output.exitCode === 1)) throw new Error(`reading the diff: ${firstLine(output)}`);
  // A file written while it was read has no version to name: "" matches none.
  const fingerprint = await version() === before ? before : "";
  return { path: file.path, fingerprint, patch: output.stdout, truncated: output.truncated, binary: /^(Binary files |GIT binary patch)/m.test(output.stdout) };
}

export type CommitResult =
  | { readonly ok: true; readonly commit: string; readonly subject: string; readonly output: string; readonly unsigned?: boolean; readonly notes?: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly output: string };

/** Commit the working content of exactly the chosen files, leaving whatever else is staged where
 *  it is. The commit is built in its own index, which is checked against what was shown before Git
 *  (and its hooks) sees it, so a later write cannot slip in. Hooks run and may rewrite it. */
export async function gitCommit(
  provider: ExecutionWorldProvider,
  directory: string,
  files: unknown,
  message: unknown,
  /** Set where no signing key can be reached: the commit is made unsigned, and says so if one was asked for. */
  sandbox?: { readonly signingWanted: boolean },
): Promise<CommitResult> {
  if (typeof message !== "string" || !message.trim()) throw new Error("write a commit message");
  const repo = await repository(provider, directory);
  const { entries, shown } = await chosenAsShown(repo, files);
  await refuseReusedNames(repo, entries);
  const conflicted = entries.find(entry => entry.state === "conflicted");
  if (conflicted) throw new Error(`'${conflicted.path}' has an unresolved conflict: resolve it first`);
  // A commit from another index would drop the rest of a merge.
  for (const [ref, what] of [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"]] as const) {
    if ((await repo.git(["rev-parse", "--verify", "--quiet", ref])).ok) {
      return { ok: false, reason: `A ${what} is in progress: finish it in the terminal, then commit here.`, output: "" };
    }
  }
  const expected = repo.born ? mustGit(await repo.git(["rev-parse", "--verify", "HEAD"]), "reading HEAD").stdout.trim() : "";
  // The branch the commit is for, "" with a detached HEAD: no other one is ever moved.
  const branch = nameLine((await repo.git(["symbolic-ref", "--quiet", "HEAD"])).stdout);
  const before = await indexVersions(repo.git, bothSides(entries));
  let approved: Versions = new Map();
  const output = await withIndex(provider, directory, repo, async git => {
    const staged = await stage(git, expected || repo.base, bothSides(entries), true);
    approved = staged.work;
    refuseUnshown(entries, shown, staged);
    await refuseOthers(git, repo, expected || repo.base, bothSides(entries), staged);
    return git([...(sandbox ? ["-c", "commit.gpgsign=false"] : []), "commit", "-m", message], { timeoutMs: 600_000, limitBytes: 64 * 1024 });
  });
  if (!output.ok) {
    return { ok: false, reason: "Git did not make the commit. A repository hook or setting refused it; its output is below.", output: said(output) };
  }
  // Git names the commit it made; a hook may have moved HEAD on since.
  const made = /^\[[^\n]*? ([0-9a-f]{4,64})\] /m.exec(output.stdout)?.[1];
  // No answer here must not read as "no commit": the person would make it a second time.
  const orMade = (error: unknown): never => {
    throw new Error(`Git made the commit${made ? ` ${made}` : ""}, but it could not be checked: ${(error as Error).message}. Look at the branch in a terminal before committing again.`);
  };
  const [commit = "", parent = ""] = await repo.git(["rev-list", "--parents", "-n", "1", made ?? "HEAD"])
    .then(answer => mustGit(answer, "reading the commit").stdout.trim().split(" ")).catch(orMade);
  const detached = async () => !(await repo.git(["symbolic-ref", "--quiet", "HEAD"])).ok;
  const contains = async (ref: string) => (await repo.git(["merge-base", "--is-ancestor", commit, ref])).ok;
  const holders = async (): Promise<string[]> => [
    ...complete(await repo.git(["for-each-ref", "--contains", commit, "--format=%(refname)"]), "finding the commit").stdout.split("\n").filter(Boolean),
    ...(await detached() && await contains("HEAD") ? ["the detached HEAD"] : []),
  ];
  const where = (refs: readonly string[]) => refs.length ? `on ${refs.join(", ")}` : "on no branch";
  if (parent !== expected) {
    // The branch moved between reading it and committing: this tree would undo what arrived.
    // Only the recorded branch is put back, and only while it still holds our commit.
    const putBack = async () => {
      if (!made || !(branch || await detached())) return false;
      const move = [...(branch ? [] : ["--no-deref"]), ...(parent ? [] : ["-d"]), branch || "HEAD", ...(parent ? [parent] : []), commit];
      return (await repo.git(["update-ref", ...move])).ok;
    };
    const taken = await putBack().catch(orMade);
    const left = await holders().catch(orMade);
    if (taken && !left.length) throw new Error("The branch moved while committing, so nothing was committed: check the changes again");
    throw new Error(`The branch moved while committing. Commit ${commit.slice(0, 7)} was made and is ${where(left)}: check it in a terminal before committing again.`);
  }
  const notes: string[] = [];
  // From here the commit exists: whatever cannot be read or done is told beside it, never instead of it.
  const after = async <T>(problem: string, act: () => Promise<T>): Promise<T | undefined> => {
    try { return await act(); }
    catch (error) { notes.push(`The commit was made, but ${problem}: ${(error as Error).message}.`); return undefined; }
  };
  await after("it could not be checked which branch it is on", async () => {
    if (branch ? await contains(branch) : await detached() && await contains("HEAD")) return;
    notes.push(`Another branch was checked out meanwhile: commit ${commit.slice(0, 7)} is ${where(await holders())}.`);
  });
  // The person's index follows what was committed (hooks may have added files).
  const names = await after("the files in it could not be listed", async () =>
    complete(await repo.git(["diff-tree", "-r", "-z", "--root", "--no-commit-id", "--name-only", "--no-renames", commit], { limitBytes: MAX_STATUS_BYTES }), "reading the commit").stdout.split("\0").filter(Boolean)) ?? [];
  const done = [...new Set([...bothSides(entries), ...names.map(name => posix.relative(`/${repo.prefix}`, `/${name}`))])];
  await after("the staged list was not updated", async () => {
    const left = await resetCommitted(provider, directory, repo, commit, expected, done, bothSides(entries), before);
    if (left.length) notes.push(`These were staged separately and left as they are: ${left.join(", ")}.`);
  });
  const meant = new Set(bothSides(entries).map(fileName));
  const added = done.filter(path => !meant.has(fileName(path)));
  if (added.length) notes.push(`A repository hook also put ${added.length === 1 ? "a file" : `${added.length} files`} you did not select into this commit: ${added.slice(0, 10).join(", ")}${added.length > 10 ? ", …" : ""}. Check before you push.`);
  await after("it could not be compared with what you reviewed", async () => {
    const inCommit = new Map<string, string>();
    // Only the entry at each name: a folder a hook put there is one entry, however much it holds.
    for (const batch of batches([...meant])) {
      parseVersions(complete(await repo.git(["--literal-pathspecs", "ls-tree", "-z", commit, "--", ...batch], { limitBytes: MAX_STATUS_BYTES }), "reading the commit").stdout, inCommit);
    }
    const rewritten = [...meant].filter(path => inCommit.get(path) !== approved.get(path));
    if (rewritten.length) notes.push(`A repository hook changed what you selected in ${rewritten.slice(0, 10).join(", ")}${rewritten.length > 10 ? ", …" : ""}: the commit differs from what you reviewed. Check before you push.`);
  });
  const unsigned = sandbox !== undefined && (sandbox.signingWanted || await after("it could not be read whether commits are to be signed", async () =>
    (await repo.git(["config", "--bool", "--get", "commit.gpgsign"])).stdout.trim() === "true") === true);
  const [short = commit.slice(0, 7), subject = ""] = (await after("its title could not be read", async () =>
    mustGit(await repo.git(["log", "-1", "--no-show-signature", "--format=%h%n%s", commit]), "reading the commit").stdout.split("\n"))) ?? [];
  return { ok: true, commit: short, subject, output: said(output), ...(unsigned ? { unsigned } : {}), ...(notes.length ? { notes } : {}) };
}

// Discarded work is kept as a commit under a private ref, shaped like a stash: its tree is the
// working files, its parents are HEAD and a commit of what was staged for those paths.
const DISCARDED = "refs/workbench/discarded/";
const SNAPSHOT_IDENTITY = ["-c", "user.name=Workbench", "-c", "user.email=workbench@localhost", "-c", "commit.gpgsign=false"];

/** Change the person's index under Git's own lock, so nothing can be staged in between, and only
 *  if `paths` are still staged as `expected`. `change` works on the locked copy, which replaces the
 *  index when it succeeds. */
async function withLockedIndex<T>(
  provider: ExecutionWorldProvider,
  directory: string,
  repo: Repository,
  paths: readonly string[],
  expected: Versions,
  refusal: (path: string) => Error,
  change: (git: Git) => Promise<T>,
): Promise<T> {
  const index = `${repo.gitDir}/index`;
  const lock = `${index}.lock`;
  const run = async (argv: readonly string[]) => (await provider.process.exec({ argv: [...argv], cwd: directory, timeoutMs: 30_000 })).exitCode === 0;
  const script = (text: string, ...args: string[]) => run(["bash", "-c", text, "bash", ...args]);
  if (!await script('set -C; : > "$1"', lock)) throw new Error("Git is busy in this repository (index.lock exists): try again");
  let done = false;
  try {
    const git: Git = (args, options = {}) => repo.git(args, { ...options, env: { ...options.env, GIT_INDEX_FILE: lock } });
    if (!await script('if [ -e "$1" ]; then cp -p -- "$1" "$2"; else GIT_INDEX_FILE="$2" git read-tree --empty; fi', index, lock)) throw new Error("the staged list could not be read");
    const staged = await indexVersions(git, paths);
    const other = [...new Set([...staged.keys(), ...expected.keys()])].find(path => staged.get(path) !== expected.get(path));
    if (other !== undefined) throw refusal(other);
    const result = await change(git);
    if (!await run(["mv", "-f", "--", lock, index])) throw new Error("the staged list could not be written");
    done = true;
    return result;
  } finally {
    if (!done) await run(["rm", "-f", "--", lock]);
  }
}

/** Point the staged version of each committed path at `commit`, under the index lock, and only
 *  where it is still what the commit started from: what was staged when it began for a chosen
 *  path, the previous commit's version for one a hook added. Returns the paths left alone. */
async function resetCommitted(
  provider: ExecutionWorldProvider,
  directory: string,
  repo: Repository,
  commit: string,
  parent: string,
  done: readonly string[],
  chosen: readonly string[],
  before: Versions,
): Promise<string[]> {
  // A staged file where a folder of a committed path goes would be removed with it.
  const folders = done.flatMap(path => path.split("/").slice(1).map((_, index) => path.split("/").slice(0, index + 1).join("/"))).filter(name => name !== "..");
  const paths = [...new Set([...done, ...folders])];
  return withLockedIndex(provider, directory, repo, [], new Map(), changedSince, async git => {
    const staged = await indexVersions(git, paths);
    const started = new Map<string, string>();
    for (const batch of parent ? batches(paths) : []) {
      parseVersions(complete(await repo.git(["--literal-pathspecs", "ls-tree", "-r", "-z", parent, "--", ...batch], { limitBytes: MAX_STATUS_BYTES }), "reading the last commit").stdout, started);
    }
    const own = (name: string) => chosen.some(path => name === path || name.startsWith(`${path}/`));
    for (const name of [...started.keys()]) if (own(name)) started.delete(name);
    for (const [name, version] of before) started.set(name, version);
    const changed = [...new Set([...staged.keys(), ...started.keys()])].filter(name => staged.get(name) !== started.get(name));
    const left = done.filter(path => changed.some(name => name === path || name.startsWith(`${path}/`) || path.startsWith(`${name}/`)));
    for (const batch of batches(done.filter(path => !left.includes(path)))) {
      mustGit(await git(["--literal-pathspecs", "reset", "--quiet", commit, "--", ...batch]), "updating the staged list");
    }
    return left;
  });
}

interface Snapshot {
  readonly ref: string;
  /** What the saved copy holds for each path, the exact bytes of each file, and what was staged. */
  readonly work: Versions;
  readonly raw: ReadonlyMap<string, string>;
  readonly index: Versions;
}

async function snapshot(provider: ExecutionWorldProvider, directory: string, repo: Repository, entries: readonly Entry[], shown: ReadonlyMap<string, string>): Promise<Snapshot> {
  const paths = bothSides(entries);
  const stamp = `${new Date().toISOString().replace(/[-:.]/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
  const must = async (output: Promise<GitOutput>) => complete(await output, "saving what would be discarded").stdout.trim();
  const commit = async (tree: string, parents: readonly string[], message: string) =>
    must(repo.git([...SNAPSHOT_IDENTITY, "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", message]));
  const add = async (git: Git, versions: ReadonlyMap<string, string>) => {
    for (const batch of batches([...versions])) {
      await must(git(["update-index", "--add", "--replace", ...batch.flatMap(([path, version]) => ["--cacheinfo", `${version.replace(" ", ",")},${repo.prefix}${path}`])]));
    }
  };
  const head = repo.born ? [await must(repo.git(["rev-parse", "HEAD"]))] : [];
  const staged = await indexVersions(repo.git, paths);
  const index = await withIndex(provider, directory, repo, async git => {
    mustGit(await git(["read-tree", repo.base]), "saving what would be discarded");
    for (const batch of batches(paths.filter(path => !staged.has(path)))) await must(git(["update-index", "--force-remove", "--", ...batch]));
    await add(git, staged);
    return commit(await must(git(["write-tree"])), head, "Staged changes discarded in Workbench");
  });
  return withIndex(provider, directory, repo, async git => {
    const saved = await stage(git, repo.base, paths, true);
    // The saved copy must be the version the person asked to discard, and nothing more.
    refuseUnshown(entries, shown, saved);
    await refuseOthers(git, repo, repo.base, paths, saved);
    const tree = await must(git(["write-tree"]));
    // The tree holds what Git would commit; filters and line endings can lose bytes, so each
    // file is also kept exactly as it is.
    const raw = new Map<string, string>();
    for (const batch of batches(paths.filter(path => saved.work.get(path)?.startsWith("100")))) {
      const shas = (await must(repo.git(["hash-object", "-w", "--no-filters", "--", ...batch], { timeoutMs: 300_000 }))).split("\n");
      batch.forEach((path, at) => raw.set(path, shas[at]!));
    }
    mustGit(await git(["read-tree", "--empty"]), "saving what would be discarded");
    await add(git, new Map([...raw].map(([path, sha]) => [path, `${saved.work.get(path)!.split(" ")[0]} ${sha}`])));
    const bytes = await commit(await must(git(["write-tree"])), [], "Exact files discarded in Workbench");
    const work = await commit(tree, [...head, index, bytes], `Discarded in Workbench: ${paths.join(", ").slice(0, 200)}`);
    const ref = `${DISCARDED}${stamp}`;
    await must(repo.git(["update-ref", ref, work, ""]));
    return { ref, work: saved.work, raw, index: staged };
  });
}

/** Whether what was moved to `aside` is a file of this `mode` whose exact bytes are one of
 *  `bytes` (blob ids), so that removing it loses nothing; a link must point where `sha` says. */
async function holds(provider: ExecutionWorldProvider, directory: string, repo: Repository, aside: string, version: string, bytes: () => Promise<readonly string[]>): Promise<boolean> {
  const [mode, sha] = version.split(" ");
  const run = (argv: readonly string[]) => provider.process.exec({ argv: [...argv], cwd: directory, timeoutMs: 30_000 });
  const link = (await run(["test", "-L", aside])).exitCode === 0;
  if (link || mode === "120000") {
    if (!link || mode !== "120000") return false;
    const target = await run(["readlink", "--", aside]);
    return target.exitCode === 0 && target.stdout.replace(/\n$/, "") === (await repo.git(["cat-file", "blob", sha!])).stdout;
  }
  const actual = await repo.git(["hash-object", "--no-filters", "--", aside]);
  if (!actual.ok || !(await bytes()).includes(actual.stdout.trim())) return false;
  if ((await repo.git(["config", "--bool", "--get", "core.filemode"])).stdout.trim() === "false") return true;
  return ((await run(["test", "-x", aside])).exitCode === 0) === (mode === "100755");
}

/** The blob ids of a committed version as it is stored and as Git checks it out. */
async function committedBytes(provider: ExecutionWorldProvider, directory: string, repo: Repository, path: string, sha: string): Promise<readonly string[]> {
  const output = await provider.process.exec({
    argv: ["bash", "-c", 'set -o pipefail; git cat-file --filters --path="$1" "$2" | git hash-object --no-filters --stdin', "bash", `${repo.prefix}${path}`, sha],
    cwd: directory,
    timeoutMs: 300_000,
  });
  return output.exitCode === 0 ? [sha, output.stdout.trim()] : [sha];
}

/** Put other content where `paths` are without ever destroying bytes that are not saved. Each file
 *  is first moved aside (one rename) and checked with `unchanged`; when all pass, `write` puts the
 *  new content in, creating files only where none is. Otherwise every file goes back and nothing is
 *  changed. A path in `expected` has a file now; any other must have none (a folder may be there).
 *  What remains open: a program that already holds a file open can still write into the moved
 *  file between its check and its removal. */
async function replace<T>(
  provider: ExecutionWorldProvider,
  directory: string,
  paths: readonly string[],
  expected: Versions,
  unchanged: (aside: string, path: string) => Promise<boolean>,
  refusal: (path: string) => Error,
  write: () => Promise<T>,
): Promise<T> {
  const run = async (argv: readonly string[]) => (await provider.process.exec({ argv: [...argv], cwd: directory, timeoutMs: 30_000 })).exitCode === 0;
  const exists = async (path: string) => await run(["test", "-e", path]) || await run(["test", "-L", path]);
  const folder = async (path: string) => await run(["test", "-d", path]) && !await run(["test", "-L", path]);
  const tag = `.workbench-aside-${Math.random().toString(36).slice(2, 8)}`;
  const moved: [path: string, aside: string][] = [];
  const folders: string[] = [];
  try {
    for (const path of paths) {
      if (!await exists(path)) {
        if (expected.has(path)) throw refusal(path);
        continue;
      }
      if (!expected.has(path) && await folder(path)) {
        folders.push(path);
        continue;
      }
      // Beside the outermost path that is changing, so a folder to be replaced can empty.
      const outer = paths.filter(other => path.startsWith(`${other}/`)).sort((a, b) => a.length - b.length)[0] ?? path;
      const aside = `${outer}${tag}-${moved.length}`;
      if (!await run(["mv", "--", path, aside])) throw refusal(path);
      moved.push([path, aside]);
      if (!expected.has(path) || !await unchanged(aside, path)) throw refusal(path);
    }
    // Only empty folders go; one that still holds something stays and stops the act.
    for (const path of folders) {
      await run(["find", path, "-depth", "-type", "d", "-empty", "-delete"]);
      if (await exists(path)) throw refusal(path);
    }
    const result = await write();
    for (const [, aside] of moved) await run(["rm", "-f", "--", aside]);
    return result;
  } catch (error) {
    // Back where it was, unless something new is there: then both are kept and named.
    const kept: string[] = [];
    for (const [path, aside] of moved) {
      if (!await exists(path)) {
        await run(["mkdir", "-p", "--", posix.dirname(path)]);
        await run(["mv", "-n", "--", aside, path]);
      }
      if (await exists(aside)) kept.push(`The earlier '${path}' is kept as '${aside}'.`);
    }
    if (!kept.length) throw error;
    throw new Error([(error as Error).message, ...kept].join(" "));
  }
}

const writtenAgain = (path: string) => `'${path}' was written again meanwhile and was left as it is.`;

/** Create the files from the index `git` points at, only where nothing is. The index notes what
 *  was written, or a file whose checkout changes its size would still show as changed. */
export async function createFiles(git: Git, prefix: string, paths: readonly string[]): Promise<string[]> {
  const notes: string[] = [];
  // Git ends what it says about a file with a line break, so a name that holds one goes alone.
  const alone = (path: string) => `${prefix}${path}`.includes("\n");
  for (const batch of [...batches(paths.filter(path => !alone(path))), ...paths.filter(alone).map(path => [path])]) {
    const output = await git(["--literal-pathspecs", "checkout-index", "--index", "--", ...batch], { timeoutMs: 300_000 });
    if (output.ok) continue;
    // Only "already exists" is a file left alone; anything else Git says is a failure to report.
    // Git names it from the top of the repository.
    const said = new Map(batch.map(path => [`${prefix}${path} already exists, no checkout`, path]));
    const lines = alone(batch[0]!) ? [output.stderr.replace(/\n$/, "")] : output.stderr.split("\n").filter(line => line.trim());
    const taken = lines.flatMap(line => said.get(line) ?? []);
    const others = lines.filter(line => !said.has(line)).join("\n");
    if (!taken.length || others) mustGit({ ...output, stderr: others }, "writing the files");
    notes.push(...taken.map(writtenAgain));
  }
  return notes;
}

/** Where open descriptors are named, which lets a file be created beneath a folder held open. */
const PROC_FD = "/proc/self/fd";

/** A fixed script: create the file exclusively, write the blob's exact bytes and set the mode
 *  through the descriptor that created it; the name is never opened again. Where /proc is
 *  available each folder on the way is opened and then checked to be where it should be, and the
 *  next is made and opened beneath it, so a folder swapped for a link is not followed. Without it
 *  (macOS) the folders are only checked before the file is created, and the executable bit is not
 *  set, as that would take the name again.
 *  $1 blob, $2 path, $3 mode, $4 PROC_FD. Exit 3: something is there. Exit 5: not made executable. */
const WRITE_EXACT = `set -C -f
if [ -d "$4" ]; then
  exec 9< . || exit 4
  here=$(pwd -P); here=\${here%/}
  [ "$(readlink -- "$4/9")" = "\${here:-/}" ] || exit 4
  case $2 in */*) folders=\${2%/*};; *) folders=;; esac
  IFS=/
  for part in $folders; do
    mkdir -- "$4/9/$part" 2>/dev/null
    [ -d "$4/9/$part" ] || exit 4
    exec 9< "$4/9/$part" || exit 4
    here="$here/$part"
    [ "$(readlink -- "$4/9")" = "$here" ] || exit 4
  done
  unset IFS
  file="$4/9/\${2##*/}"
  open=$4/3
else
  folder=$(dirname -- "$2")
  while [ "$folder" != . ]; do [ -L "$folder" ] && exit 4; folder=$(dirname -- "$folder"); done
  mkdir -p -- "$(dirname -- "$2")" || exit 4
  file=$2
  open=
fi
{ [ ! -e "$file" ] && [ ! -L "$file" ]; } || exit 3
exec 3> "$file" || exit 3
[ -f "\${open:-/dev/fd/3}" ] || exit 3
git cat-file blob "$1" >&3 || exit 4
[ "$3" = 100755 ] || exit 0
[ -n "$open" ] || exit 5
chmod +x -- "$open" || exit 5`;

async function writeExact(provider: ExecutionWorldProvider, directory: string, path: string, version: string): Promise<string[]> {
  const [mode, sha] = version.split(" ");
  const output = await provider.process.exec({ argv: ["bash", "-c", WRITE_EXACT, "bash", sha!, path, mode!, PROC_FD], cwd: directory, timeoutMs: 300_000 });
  if (output.exitCode === 3) return [writtenAgain(path)];
  if (output.exitCode === 5) return [`'${path}' was restored but could not be made executable: run chmod +x on it.`];
  if (output.exitCode !== 0) throw new Error(`'${path}' could not be written in full: check it`);
  return [];
}

export interface Discarded { readonly ref: string; readonly paths: readonly string[]; readonly notes?: readonly string[] }

/** Files taken out of the index (`git rm --cached`) that are still on disk, often ignored ones
 *  that hold secrets. Git no longer tracks what is in them, so they are neither copied nor written. */
async function stillThere(provider: ExecutionWorldProvider, directory: string, entries: readonly Entry[]): Promise<ReadonlySet<string>> {
  const removed = entries.flatMap(entry => entry.xy.startsWith("D") ? [entry.path] : entry.xy.startsWith("R") && entry.orig ? [entry.orig] : []);
  const there = await statMany(provider, directory, removed);
  return new Set(removed.filter((_, index) => there[index] !== undefined && there[index]!.kind !== "directory"));
}

const touches = (paths: ReadonlySet<string>) => (entry: { readonly path: string; readonly orig?: string }) =>
  paths.has(entry.path) || (entry.orig !== undefined && paths.has(entry.orig));

const MAX_INDEX_BYTES = 64 * 1024 * 1024;

/** The ignore rules that decide which files in the folder Git lists, as one digest. */
async function ignoreRules(provider: ExecutionWorldProvider, directory: string, repo: Repository): Promise<string> {
  const read = async (args: readonly string[]) => complete(await repo.git([...READ_CONFIG.filter(flag => flag !== "--literal-pathspecs"), ...args], { limitBytes: MAX_STATUS_BYTES }), "reading the ignore rules").stdout;
  const inside = (await read(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/.gitignore"])).split("\0").filter(Boolean);
  const above = repo.prefix.split("/").slice(1).map((_, index) => `${"../".repeat(index + 1)}.gitignore`);
  const names = [...new Set([...above, ...inside])].sort();
  const stats = await statMany(provider, directory, names);
  const versions: (readonly [string, string])[] = [];
  for (const batch of batches(names.filter((_, index) => stats[index] !== undefined))) {
    const shas = (await read(["hash-object", "--no-filters", "--", ...batch])).trim().split("\n");
    batch.forEach((name, at) => versions.push([name, shas[at]!]));
  }
  // The rules kept outside the folder; a file that is not there reads as none.
  const outside = [(await read(["rev-parse", "--git-path", "info/exclude"])).replace(/\n$/, ""), nameLine((await repo.git(["config", "--path", "--get", "core.excludesFile"])).stdout)];
  for (const file of outside) {
    const answer = file ? await repo.git(["hash-object", "--no-filters", "--", file]) : undefined;
    versions.push([file, answer?.ok ? answer.stdout.trim() : "-"]);
  }
  return createHash("sha256").update(JSON.stringify(versions)).digest("hex");
}

/** Everything a rewind could alter, read without changing anything. */
export interface FolderState {
  /** The changes a rewind may discard. */
  readonly files: readonly ChangedFile[];
  /** Files removed from the index and still there: never copied or written. */
  readonly left: readonly string[];
  /** Some change is in neither list in a form a copy can hold. */
  readonly omitted: boolean;
  readonly rules: string;
  /** Of the index, the exact bytes of the changed files and which paths are handled or left. */
  readonly digest: string;
}

export async function gitState(provider: ExecutionWorldProvider, directory: string): Promise<FolderState> {
  const status = await gitStatus(provider, directory);
  if (!status.repository) throw new Error(status.reason);
  if (status.truncated) throw new Error("There are too many changed files to rewind, so nothing was changed.");
  const repo = await repository(provider, directory);
  const { entries } = await scan(repo);
  const there = await stillThere(provider, directory, entries);
  const alone = touches(there);
  const files = status.files.filter(file => !alone(file));
  // A rename whose old name is a file again, and a file only marked to be added, cannot be copied.
  const omitted = entries.some(entry => entry.xy === ".A" || (entry.xy.startsWith("R") && entry.orig !== undefined && there.has(entry.orig)));
  const index = complete(await repo.git([...READ_CONFIG, "ls-files", "-s", "-z", "--", "."], { limitBytes: MAX_INDEX_BYTES }), "reading the files").stdout;
  const handled = entries.filter(entry => !alone(entry));
  const staged = await observe(provider, directory, repo, handled);
  // Line endings and filters can hide a change in the bytes, so those are read as they are.
  const raw: string[] = [];
  for (const batch of batches(bothSides(handled).filter(path => staged.work.get(path)?.startsWith("100")))) {
    raw.push(complete(await repo.git(["hash-object", "--no-filters", "--", ...batch], { timeoutMs: 300_000 }), "reading the files").stdout);
  }
  const left = [...there].sort();
  const digest = createHash("sha256").update(JSON.stringify([index, files.map(file => [file.path, file.orig, file.state, file.fingerprint]), raw, left])).digest("hex");
  return { files, left, omitted, rules: await ignoreRules(provider, directory, repo), digest };
}

/** Save every change as it is now, under a ref that `gitRestore` takes back, and change nothing.
 *  Files removed from the index are not saved. No ref when there is nothing to save. */
export async function gitSave(provider: ExecutionWorldProvider, directory: string): Promise<{ readonly head: string; readonly ref?: string; readonly left?: readonly string[]; readonly omitted?: true; readonly rules: string }> {
  const repo = await repository(provider, directory);
  if (!repo.born) throw new Error("no copy can be kept before the first commit");
  const head = mustGit(await repo.git(["rev-parse", "HEAD"]), "reading the repository").stdout.trim();
  const scanned = await scan(repo);
  const { truncated } = scanned;
  const there = await stillThere(provider, directory, scanned.entries);
  const alone = touches(there);
  const entries = scanned.entries.filter(entry => !alone(entry));
  const omitted = scanned.entries.some(entry => entry.xy === ".A" || (entry.xy.startsWith("R") && entry.orig !== undefined && there.has(entry.orig)));
  const also = { rules: await ignoreRules(provider, directory, repo), ...(there.size ? { left: [...there].sort() } : {}), ...(omitted ? { omitted } : {}) };
  if (truncated || entries.some(entry => entry.folder || entry.state === "conflicted")) throw new Error("these changes cannot be copied: there are conflicts, a nested repository or too many files");
  if (!entries.length) return { head, ...also };
  const staged = await observe(provider, directory, repo, entries);
  const shown = new Map(entries.map(entry => [entry.path, fingerprintOf(entry, staged)]));
  const { ref } = await snapshot(provider, directory, repo, entries, shown);
  return { head, ref, ...also };
}

/** Restore the chosen files to HEAD, after saving them under a ref that `gitRestore` takes back. */
export async function gitDiscard(provider: ExecutionWorldProvider, directory: string, files: unknown, /** Told the saved copy's name before anything is changed. */ onSaved?: (ref: string) => void): Promise<Discarded> {
  const repo = await repository(provider, directory);
  const { entries, shown } = await chosenAsShown(repo, files);
  for (const entry of entries) {
    if (entry.state === "conflicted") throw new Error(`'${entry.path}' has an unresolved conflict: resolve it instead of discarding it`);
    if (entry.folder) throw new Error(`'${entry.path}' holds its own repository: discard inside it`);
  }
  await refuseReusedNames(repo, entries);
  await refuseSwaps(provider, directory, bothSides(entries));
  const saved = await snapshot(provider, directory, repo, entries, shown);
  onSaved?.(saved.ref);
  const all = bothSides(entries);
  const tracked = new Set(repo.born
    ? complete(await repo.git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...all], { limitBytes: MAX_STATUS_BYTES }), "reading HEAD").stdout.split("\0").filter(Boolean)
    : []);
  const restore = all.filter(path => tracked.has(path));
  const remove = all.filter(path => !tracked.has(path));
  const unchanged = (aside: string, path: string) =>
    holds(provider, directory, repo, aside, saved.work.get(path)!, async () => [saved.raw.get(path)!]);
  const notes = await replace(provider, directory, all, saved.work, unchanged, changedSince, () =>
    withLockedIndex(provider, directory, repo, all, saved.index, changedSince, async git => {
      if (remove.length) mustGit(await git(["--literal-pathspecs", "rm", "--cached", "--force", "--quiet", "-r", "--ignore-unmatch", "--", ...remove]), "discarding");
      if (!restore.length) return [];
      mustGit(await git(["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", ...restore]), "discarding");
      return createFiles(git, repo.prefix, restore);
    }));
  return { ref: saved.ref, paths: entries.map(entry => entry.path), ...(notes.length ? { notes } : {}) };
}

/** What a saved copy is made of, and the paths bringing it back would write. */
async function savedCopy(repo: Repository, ref: string) {
  const names = async (args: readonly string[]) => complete(await repo.git(args, { limitBytes: MAX_STATUS_BYTES }), "reading the discarded change").stdout.split("\0").filter(Boolean);
  // The saved commit's parents: HEAD (none before the first commit), what was staged, the exact files.
  const parented = (await repo.git(["rev-parse", "--verify", "--quiet", `${ref}^3`])).ok;
  const staged = `${ref}^${parented ? 2 : 1}`;
  const exact = `${ref}^${parented ? 3 : 2}`;
  const from = parented ? `${ref}^1` : mustGit(await repo.git(["hash-object", "-t", "tree", "/dev/null"]), "reading the repository").stdout.trim();
  const touched = [...new Set([
    ...await names(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, ref]),
    ...await names(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, staged]),
  ])].filter(full => full.startsWith(repo.prefix)).map(full => full.slice(repo.prefix.length));
  return { names, staged, exact, from, touched };
}

/** A path of the saved copy `ref` that could not be written even once the changes in `handled` are
 *  discarded: something Git would not move is there, such as an ignored file or a folder. */
export async function gitInTheWay(provider: ExecutionWorldProvider, directory: string, ref: string, handled: readonly ChangedFile[]): Promise<string | undefined> {
  const repo = await repository(provider, directory);
  const { names, touched } = await savedCopy(repo, ref);
  if (!touched.length) return undefined;
  const tracked = await names(["--literal-pathspecs", "ls-files", "-z", "--", ...touched]);
  const going = new Set(bothSides(handled).map(fileName));
  const parents = (path: string) => path.split("/").slice(1).map((_, index) => path.split("/").slice(0, index + 1).join("/"));
  const loose = touched.filter(path => !tracked.includes(path) && !tracked.some(name => name.startsWith(`${path}/`)));
  const all = [...new Set([...loose, ...loose.flatMap(parents)])];
  const stats = await statMany(provider, directory, all);
  const kind = new Map(all.map((path, index) => [path, stats[index]?.kind]));
  const taken = (path: string) => kind.get(path) !== undefined && !going.has(path);
  return loose.find(path => taken(path) || parents(path).some(parent => kind.get(parent) !== "directory" && taken(parent)));
}

/** Bring discarded work back. Refused when any of those files changed again meanwhile. */
export async function gitRestore(provider: ExecutionWorldProvider, directory: string, ref: unknown): Promise<Discarded> {
  if (typeof ref !== "string" || !ref.startsWith(DISCARDED) || !/^[A-Za-z0-9-]+$/.test(ref.slice(DISCARDED.length))) {
    throw new Error("that is not a discarded change");
  }
  const repo = await repository(provider, directory);
  if (!(await repo.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok) throw new Error("that discarded change no longer exists");
  const { names, staged, exact, from, touched } = await savedCopy(repo, ref);
  const changed = new Set(bothSides((await scan(repo)).entries));
  // Also newer commits to these files, and an ignored file now in the way (neither shows in status).
  const committedSince = repo.born && touched.length
    ? await names(["--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--relative", "--name-only", from, "HEAD", "--", ...touched])
    : [];
  const tracked = new Set(await names(["--literal-pathspecs", "ls-files", "-z", "--", ...touched]));
  // A folder holding tracked files is where a discard put them back, not something in the way.
  const loose = touched.filter(path => !tracked.has(path) && ![...tracked].some(name => name.startsWith(`${path}/`)));
  const there = await statMany(provider, directory, loose);
  const inTheWay = loose.find((_, index) => there[index] !== undefined);
  const clash = touched.find(path => changed.has(path)) ?? committedSince[0] ?? inTheWay;
  const refusal = (path: string) => new Error(`'${path}' has changed since you discarded it: undo would overwrite it (your discarded work is still saved as ${ref})`);
  if (clash) throw refusal(clash);

  const inTree = async (tree: string) => new Set(await names(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", tree, "--", ...touched]));
  const inIndex = async () => new Set(await names(["--literal-pathspecs", "ls-files", "-z", "--", ...touched]));
  const work = await inTree(ref);
  const now = await inIndex();
  const files = touched.filter(path => work.has(path) || now.has(path));
  const committed = async (paths: readonly string[]) => {
    const versions = new Map<string, string>();
    if (paths.length) parseVersions(complete(await repo.git(["--literal-pathspecs", "ls-tree", "-r", "-z", from, "--", ...paths], { limitBytes: MAX_STATUS_BYTES }), "reading the discarded change").stdout, versions);
    return versions;
  };
  const current = await committed(files);
  const then = await inTree(staged);
  const index = touched.filter(path => then.has(path) || now.has(path));
  const bytes = new Map<string, string>();
  if (files.length) parseVersions(complete(await repo.git(["--literal-pathspecs", "ls-tree", "-r", "-z", exact, "--", ...files], { limitBytes: MAX_STATUS_BYTES }), "reading the discarded change").stdout, bytes);
  const unchanged = (aside: string, path: string) => {
    const version = current.get(path)!;
    return holds(provider, directory, repo, aside, version, () => committedBytes(provider, directory, repo, path, version.split(" ")[1]!));
  };
  const was = await committed(index);
  const notes = await replace(provider, directory, files, current, unchanged, refusal, () =>
    withLockedIndex(provider, directory, repo, index, was, refusal, async git => {
      const written: string[] = [];
      const links = files.filter(path => work.has(path) && !bytes.has(path));
      for (const path of files.filter(path => bytes.has(path))) written.push(...await writeExact(provider, directory, path, bytes.get(path)!));
      if (links.length) {
        written.push(...await withIndex(provider, directory, repo, async saved => {
          mustGit(await saved(["read-tree", ref]), "restoring");
          return createFiles(saved, repo.prefix, links);
        }));
      }
      if (index.length) mustGit(await git(["--literal-pathspecs", "reset", "--quiet", staged, "--", ...index]), "restoring");
      return written;
    }));
  return { ref, paths: touched, ...(notes.length ? { notes } : {}) };
}

export type PushResult =
  | { readonly ok: true; readonly remote: string; readonly branch: string; readonly sha: string; readonly upstreamSet: boolean; readonly message: string; readonly notes?: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly message: string; readonly confirm?: { readonly host: string; readonly repository: string; readonly branch: string; readonly url: string; readonly commit: string; readonly key: string } };

/** The commit the person was shown, as named by their request. */
export function shownCommit(head: unknown): string {
  if (typeof head !== "string" || !/^[0-9a-f]{40,64}$/.test(head)) throw new Error("name the commit to push");
  return head;
}

export const moved = (): PushResult => ({ ok: false, reason: "The branch changed since you looked at it: check it again.", message: "" });

/** A ref name as Git printed it. It may end in a space of another kind, so only the line break goes. */
const nameLine = (printed: string): string => printed.replace(/\r?\n$/, "");

/** The checked-out branch, which must be the one the person was shown: a terminal may switch. */
export function shownBranch(head: GitOutput, shown: unknown): string {
  const branch = nameLine(head.stdout).replace(/^refs\/heads\//, "");
  if (!head.ok || !branch) throw new Error("no branch is checked out (detached HEAD)");
  if (typeof shown !== "string" || !shown) throw new Error("name the branch to publish");
  if (branch !== shown) throw new Error(`'${branch}' is checked out now, not '${shown}': look at it before you publish`);
  return branch;
}

/** Where the current branch is published: its upstream, else a same-named branch on origin. */
async function publishTarget(repo: Repository, shown: unknown): Promise<{ readonly branch: string; readonly remote: string; readonly remoteBranch: string; readonly upstream: boolean }> {
  const branch = shownBranch(await repo.git(["symbolic-ref", "--quiet", "HEAD"]), shown);
  const config = async (key: string) => nameLine((await repo.git(["config", "--get", `branch.${branch}.${key}`])).stdout);
  const remote = await config("remote");
  const merge = await config("merge");
  if (remote && merge.startsWith("refs/heads/") && !remote.startsWith("-")) {
    return { branch, remote, remoteBranch: merge.slice("refs/heads/".length), upstream: true };
  }
  return { branch, remote: "origin", remoteBranch: branch, upstream: false };
}

export interface PushInput { readonly branch?: unknown; readonly head?: unknown }

export async function gitPush(provider: ExecutionWorldProvider, directory: string, input: PushInput): Promise<PushResult> {
  const repo = await repository(provider, directory);
  const sha = shownCommit(input.head);
  if (!repo.born) throw new Error("there is nothing to push: make a commit first");
  const target = await publishTarget(repo, input.branch);
  if (!target.upstream && !(await repo.git(["remote", "get-url", target.remote])).ok) {
    return { ok: false, reason: "This repository has no remote named origin and the branch has no upstream.", message: "" };
  }
  const tip = await repo.git(["rev-parse", "--verify", `refs/heads/${target.branch}`]);
  if (tip.stdout.trim() !== sha) return moved();
  // The commit itself, not the branch name, which may move; without "+" only a fast-forward.
  const output = await repo.git([
    "push", "--porcelain", "--", target.remote, `${sha}:refs/heads/${target.remoteBranch}`,
  ], { timeoutMs: 300_000, limitBytes: 64 * 1024 });
  const message = said(output);
  if (!output.ok) {
    const behind = /non-fast-forward|fetch first|\[rejected\]/.test(message);
    return { ok: false, reason: behind ? "The remote has commits this branch does not. Pull them first, then push." : "The push failed.", message };
  }
  const tracked = target.upstream || (await repo.git(["branch", `--set-upstream-to=${target.remote}/${target.remoteBranch}`, target.branch])).ok;
  const notes = tracked ? [] : ["The push succeeded, but the branch could not be set to follow it."];
  return { ok: true, remote: target.remote, branch: target.remoteBranch, sha, upstreamSet: !target.upstream && tracked, message, ...(notes.length ? { notes } : {}) };
}

export type PullRequestResult =
  | { readonly ok: true; readonly url: string; readonly existing: boolean }
  | { readonly ok: false; readonly reason: string; readonly compareUrl?: string };

/** The GitHub compare page for a branch, when the remote is on github.com. */
export function compareUrl(remoteUrl: string, branch: string): string | undefined {
  // Only the owner and repository are taken; a query or fragment is matched and dropped.
  const match = /^(?:(?:git@)?github\.com:|(?:ssh:\/\/|https?:\/\/)(?:[^@/]+@)?github\.com(?::\d+)?\/)([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?\/?(?:[?#]\S*)?$/.exec(remoteUrl.trim());
  if (!match) return undefined;
  return `https://github.com/${match[1]}/${match[2]}/compare/${branch.split("/").map(encodeURIComponent).join("/")}?expand=1`;
}

export interface PullRequestInput { readonly branch?: unknown; readonly title?: unknown; readonly body?: unknown; readonly draft?: unknown }

export async function gitPullRequest(provider: ExecutionWorldProvider, directory: string, input: PullRequestInput): Promise<PullRequestResult> {
  const repo = await repository(provider, directory);
  const target = await publishTarget(repo, input.branch);
  if (!target.upstream) return { ok: false, reason: "Push the branch first." };
  const unpushed = await repo.git(["rev-list", "--count", "@{upstream}..HEAD"]);
  if (unpushed.ok && Number(unpushed.stdout.trim()) > 0) return { ok: false, reason: "This branch has commits that are not pushed. Push first." };
  const remote = await repo.git(["remote", "get-url", target.remote]);
  return ghPullRequest(provider, directory, { branch: target.remoteBranch, compare: remote.ok ? compareUrl(remote.stdout, target.remoteBranch) : undefined, input });
}

/** Ask `gh`, on the machine `provider` runs on, for the branch's open pull request or a new one. */
export async function ghPullRequest(
  provider: ExecutionWorldProvider,
  cwd: string,
  { branch, repo, compare, input }: { readonly branch: string; readonly repo?: string; readonly compare: string | undefined; readonly input: PullRequestInput },
): Promise<PullRequestResult> {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) throw new Error("write a title for the pull request");
  const body = typeof input.body === "string" ? input.body : "";
  const where = repo ? [`--repo=${repo}`] : [];
  const refused = (reason: string): PullRequestResult => ({ ok: false, reason, ...(compare ? { compareUrl: compare } : {}) });
  const gh = async (args: readonly string[]) => {
    const result = await provider.process.exec({ argv: ["gh", ...args], cwd, timeoutMs: 120_000, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } })
      .catch((error: Error & { code?: string }) => {
        if (error.code === "ENOENT" || /not found|ENOENT/i.test(error.message)) return { exitCode: 127, stdout: "", stderr: "", timedOut: false };
        throw error;
      });
    if (result.timedOut) throw new Error("gh took too long to answer");
    return result;
  };
  const failure = (result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }): PullRequestResult => {
    if (result.exitCode === 127) return refused("The GitHub command line tool (gh) is not installed on this machine.");
    const text = redact(`${result.stderr}\n${result.stdout}`.trim());
    if (/gh auth login|not logged in|authentication|HTTP 401/i.test(text)) return refused("gh is signed out. Run gh auth login in a terminal.");
    return refused(text.split("\n").slice(0, 5).join("\n") || `gh exited ${result.exitCode}`);
  };

  const view = await gh(["pr", "view", branch, ...where, "--json", "url,state"]);
  if (view.exitCode === 0) {
    const found = JSON.parse(view.stdout) as { readonly url: string; readonly state: string };
    if (found.state === "OPEN") return { ok: true, url: found.url, existing: true };
  } else if (!/no pull requests found/i.test(view.stderr)) {
    return failure(view);
  }
  const created = await gh(["pr", "create", ...where, `--head=${branch}`, `--title=${title}`, `--body=${body}`, ...(input.draft === true ? ["--draft"] : [])]);
  const url = created.stdout.trim().split("\n").reverse().find(line => /^https?:\/\//.test(line.trim()));
  if (created.exitCode !== 0 || !url) return failure(created);
  return { ok: true, url: url.trim(), existing: false };
}
