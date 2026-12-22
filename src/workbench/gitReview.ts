// Git reads and acts behind the Changes tab (`capabilities/workspaceGit.ts`), built on gitOps'
// single spawner. Every path the caller names is checked against what `git status` reports inside
// the directory, so a path cannot leave it (through `..`, a symlinked folder or an option).
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { posix } from "node:path";
import { SANDBOX_KIND } from "./gitSandbox.ts";
import { mustGit, runGit, type GitOutput } from "./gitOps.ts";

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
  /** Changes when the file's content does: what "Reviewed" is tied to. */
  readonly fingerprint: string;
  /** A folder holding its own repository (or a submodule): shown, never discarded. */
  readonly folder?: boolean;
}

export type GitStatus =
  | { readonly repository: false; readonly reason: string }
  | {
      readonly repository: true;
      readonly branch: string;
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
const READ_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "--no-optional-locks", "--literal-pathspecs"];
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

interface RunOptions { readonly limitBytes?: number; readonly timeoutMs?: number; readonly env?: Readonly<Record<string, string>> }
type Git = (args: readonly string[], options?: RunOptions) => Promise<GitOutput>;

const gitIn = (provider: ExecutionWorldProvider, cwd: string): Git => (args, options = {}) =>
  runGit(provider, cwd, args, { ...options, env: { ...BASE_ENV, ...options.env } });

const firstLine = (output: GitOutput): string => output.stderr.trim().split("\n")[0] || output.stdout.trim().split("\n")[0] || `git exited ${output.exitCode}`;

/** Remote URLs can carry a token; no output leaves here with one. */
export const redact = (text: string): string => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1***@");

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
  const inside = await git(["rev-parse", "--is-inside-work-tree", "--show-prefix", "--absolute-git-dir"], { limitBytes: 16 * 1024 });
  const [isInside, prefix = "", gitDir = ""] = inside.stdout.split("\n");
  if (!inside.ok || isInside !== "true") {
    const detail = inside.stderr.trim();
    return { reason: !detail || /not a git repository/i.test(detail) ? "This folder is not a Git repository." : redact(detail.split("\n")[0]!) };
  }
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], { limitBytes: 4096 });
  const base = head.ok ? "HEAD" : mustGit(await git(["hash-object", "-t", "tree", "/dev/null"]), "reading the repository").stdout.trim();
  return { git, prefix, base, born: head.ok, gitDir };
}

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
    ...READ_CONFIG, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--renames", "--", ".",
  ], { limitBytes: MAX_STATUS_BYTES }), "reading the status");
  return { ...parseStatus(output.stdout, repo.prefix), truncated: output.truncated };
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
    return await use((args, options = {}) => repo.git(args, { ...options, env }));
  } finally {
    await provider.process.exec({ argv: ["rm", "-f", "--", env.GIT_INDEX_FILE], cwd: directory, timeoutMs: 10_000 }).catch(() => undefined);
  }
}

export async function gitStatus(provider: ExecutionWorldProvider, directory: string): Promise<GitStatus> {
  const repo = await openRepository(provider, directory);
  if ("reason" in repo) return { repository: false, reason: repo.reason };
  const { entries, headers, truncated } = await scan(repo);
  const listed = entries.slice(0, MAX_FILES);
  const counts = await numstat(repo);

  const stats = await statMany(provider, directory, listed.map(entry => entry.folder ? "." : entry.path));
  const present = listed.filter((entry, index) => !entry.folder && stats[index]?.kind === "file");
  const hashes = new Map<string, string>();
  for (let start = 0; start < present.length; start += 200) {
    const batch = present.slice(start, start + 200);
    const output = await repo.git(["hash-object", "--no-filters", "--", ...batch.map(entry => entry.path)], { limitBytes: 64 * 1024 });
    if (output.ok) output.stdout.trim().split("\n").forEach((hash, index) => hashes.set(batch[index]!.path, hash));
  }

  // Untracked files are counted by one diff against a scratch index that only intends to add them.
  const untracked = listed.filter(entry => entry.state === "untracked" && !entry.folder).map(entry => entry.path);
  if (untracked.length) {
    await withIndex(provider, directory, repo, async git => {
      for (let start = 0; start < untracked.length; start += 200) {
        await git(["--literal-pathspecs", "add", "--intent-to-add", "--force", "--", ...untracked.slice(start, start + 200)]);
      }
      const output = await git([...READ_CONFIG, "diff", ...DIFF_FLAGS, "--numstat", "-z", "--no-renames", "--relative"], { limitBytes: MAX_STATUS_BYTES });
      for (const [path, count] of parseNumstat(output.stdout)) counts.set(path, count);
    });
  }

  const files: ChangedFile[] = listed.map((entry, index) => {
    const count = counts.get(entry.path);
    const stat = entry.folder ? undefined : stats[index];
    return {
      path: entry.path,
      ...(entry.orig ? { orig: entry.orig } : {}),
      state: entry.state,
      additions: count?.additions ?? 0,
      deletions: count?.deletions ?? 0,
      binary: count?.binary ?? false,
      fingerprint: `${entry.state}:${hashes.get(entry.path) ?? (stat ? `${stat.kind}:${stat.size}` : "gone")}`,
      ...(entry.folder ? { folder: true } : {}),
    };
  });

  const head = headers.get("branch.head") ?? "";
  const [ahead = "+0", behind = "-0"] = (headers.get("branch.ab") ?? "").split(" ").filter(Boolean);
  const upstream = headers.get("branch.upstream");
  const subject = repo.born ? await repo.git(["log", "-1", "--no-show-signature", "--format=%s"], { limitBytes: 4096 }) : undefined;
  return {
    repository: true,
    branch: head === "(detached)" ? "" : head,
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

const bothSides = (entries: readonly Entry[]): string[] => [...new Set(entries.flatMap(entry => entry.orig ? [entry.orig, entry.path] : [entry.path]))];

export async function gitDiff(provider: ExecutionWorldProvider, directory: string, path: unknown): Promise<{ readonly path: string; readonly patch: string; readonly truncated: boolean; readonly binary: boolean }> {
  const repo = await repository(provider, directory);
  const [entry] = await chosen(repo, [path]);
  const file = entry!;
  if (file.folder) return { path: file.path, patch: "", truncated: false, binary: false };
  const args = file.state === "untracked"
    ? [...READ_CONFIG, "diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", file.path]
    : [...READ_CONFIG, "diff", ...DIFF_FLAGS, "-M", "--relative", repo.base, "--", ...bothSides([file])];
  const output = await repo.git(args, { limitBytes: MAX_PATCH_BYTES });
  // `--no-index` exits 1 when the files differ, which is the point.
  if (!output.ok && !(file.state === "untracked" && output.exitCode === 1)) throw new Error(`reading the diff: ${firstLine(output)}`);
  return { path: file.path, patch: output.stdout, truncated: output.truncated, binary: /^(Binary files |GIT binary patch)/m.test(output.stdout) };
}

export type CommitResult =
  | { readonly ok: true; readonly commit: string; readonly subject: string; readonly output: string; readonly unsigned?: boolean }
  | { readonly ok: false; readonly reason: string; readonly output: string };

/** Commit the working content of exactly the chosen paths (`git commit -- paths`), leaving
 *  whatever else is staged where it is. Hooks run. */
export async function gitCommit(
  provider: ExecutionWorldProvider,
  directory: string,
  paths: unknown,
  message: unknown,
  /** Set where no signing key can be reached: the commit is made unsigned, and says so if one was asked for. */
  sandbox?: { readonly signingWanted: boolean },
): Promise<CommitResult> {
  if (typeof message !== "string" || !message.trim()) throw new Error("write a commit message");
  const repo = await repository(provider, directory);
  const entries = await chosen(repo, paths);
  await refuseReusedNames(repo, entries);
  const conflicted = entries.find(entry => entry.state === "conflicted");
  if (conflicted) throw new Error(`'${conflicted.path}' has an unresolved conflict: resolve it first`);
  // A path-limited commit needs new files known to the index; undone if the commit does not happen.
  const added = entries.filter(entry => entry.state === "untracked").map(entry => entry.path);
  if (added.length) mustGit(await repo.git(["--literal-pathspecs", "add", "--", ...added]), "adding the new files");
  const unstage = async () => {
    if (added.length) await repo.git(["--literal-pathspecs", "rm", "--cached", "--force", "--quiet", "-r", "--", ...added]);
  };
  let output: GitOutput;
  try {
    output = await repo.git([...(sandbox ? ["-c", "commit.gpgsign=false"] : []), "--literal-pathspecs", "commit", "-m", message, "--", ...bothSides(entries)], { timeoutMs: 600_000, limitBytes: 64 * 1024 });
  } catch (error) {
    await unstage();
    throw error;
  }
  if (!output.ok) {
    await unstage();
    const merging = /partial commit during a (merge|cherry-pick|rebase)/i.exec(output.stderr);
    return {
      ok: false,
      reason: merging ? `A ${merging[1]!.toLowerCase()} is in progress: finish it in the terminal, then commit here.` : "Git did not make the commit. A repository hook or setting refused it; its output is below.",
      output: said(output),
    };
  }
  const unsigned = sandbox !== undefined && (sandbox.signingWanted || (await repo.git(["config", "--bool", "--get", "commit.gpgsign"])).stdout.trim() === "true");
  const commit = mustGit(await repo.git(["log", "-1", "--no-show-signature", "--format=%h%n%s"]), "reading the commit").stdout.split("\n");
  return { ok: true, commit: commit[0] ?? "", subject: commit[1] ?? "", output: said(output), ...(unsigned ? { unsigned } : {}) };
}

// Discarded work is kept as a commit under a private ref, shaped like a stash: its tree is the
// working files, its parents are HEAD and a commit of what was staged for those paths.
const DISCARDED = "refs/workbench/discarded/";
const SNAPSHOT_IDENTITY = ["-c", "user.name=Workbench", "-c", "user.email=workbench@localhost", "-c", "commit.gpgsign=false"];

async function snapshot(provider: ExecutionWorldProvider, directory: string, repo: Repository, entries: readonly Entry[]): Promise<string> {
  const paths = bothSides(entries);
  const stamp = `${new Date().toISOString().replace(/[-:.]/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
  const env = { GIT_INDEX_FILE: `${repo.gitDir}/workbench-discard-${stamp}` };
  const temp: Git = (args, options = {}) => repo.git(args, { ...options, env });
  const must = async (output: Promise<GitOutput>) => mustGit(await output, "saving what would be discarded").stdout.trim();
  const commit = async (tree: string, parents: readonly string[], message: string) =>
    must(repo.git([...SNAPSHOT_IDENTITY, "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", message]));
  try {
    await must(temp(["read-tree", repo.base]));
    const staged = new Map<string, string>();
    for (const record of (await must(repo.git(["--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", ...paths]))).split("\0")) {
      const [meta, full] = record.split("\t");
      if (!meta || full === undefined) continue;
      const [mode, sha] = meta.split(" ");
      staged.set(full, `${mode},${sha},${full}`);
    }
    for (const path of paths) {
      const info = staged.get(repo.prefix + path);
      await must(temp(info ? ["update-index", "--add", "--cacheinfo", info] : ["update-index", "--force-remove", "--", path]));
    }
    const head = repo.born ? [await must(repo.git(["rev-parse", "HEAD"]))] : [];
    const index = await commit(await must(temp(["write-tree"])), head, "Staged changes discarded in Workbench");
    for (const path of paths) {
      const added = await temp(["--literal-pathspecs", "add", "-A", "-f", "--", path]);
      // Only "there is no such file" is expected (added then deleted); anything else must stop the
      // discard before it removes what could not be saved.
      if (!added.ok && !/did not match any files/.test(added.stderr)) mustGit(added, "saving what would be discarded");
      if (!added.ok) await must(temp(["update-index", "--force-remove", "--", path]));
    }
    const work = await commit(await must(temp(["write-tree"])), [...head, index], `Discarded in Workbench: ${paths.join(", ").slice(0, 200)}`);
    const ref = `${DISCARDED}${stamp}`;
    await must(repo.git(["update-ref", ref, work, ""]));
    return ref;
  } finally {
    await provider.process.exec({ argv: ["rm", "-f", "--", env.GIT_INDEX_FILE], cwd: directory, timeoutMs: 10_000 }).catch(() => undefined);
  }
}

/** Restore the chosen paths to HEAD, after saving them under a ref that `gitRestore` takes back. */
export async function gitDiscard(provider: ExecutionWorldProvider, directory: string, paths: unknown): Promise<{ readonly ref: string; readonly paths: readonly string[] }> {
  const repo = await repository(provider, directory);
  const entries = await chosen(repo, paths);
  for (const entry of entries) {
    if (entry.state === "conflicted") throw new Error(`'${entry.path}' has an unresolved conflict: resolve it instead of discarding it`);
    if (entry.folder) throw new Error(`'${entry.path}' holds its own repository: discard inside it`);
  }
  await refuseReusedNames(repo, entries);
  await refuseSwaps(provider, directory, bothSides(entries));
  const ref = await snapshot(provider, directory, repo, entries);
  const all = bothSides(entries);
  const tracked = new Set(repo.born
    ? mustGit(await repo.git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...all]), "reading HEAD").stdout.split("\0").filter(Boolean)
    : []);
  const restore = all.filter(path => tracked.has(path));
  const remove = all.filter(path => !tracked.has(path));
  if (remove.length) {
    mustGit(await repo.git(["--literal-pathspecs", "rm", "--cached", "--force", "--quiet", "-r", "--ignore-unmatch", "--", ...remove]), "discarding");
    mustGit(await repo.git(["--literal-pathspecs", "clean", "-f", "-x", "--quiet", "--", ...remove]), "discarding");
  }
  if (restore.length) mustGit(await repo.git(["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", ...restore]), "discarding");
  return { ref, paths: entries.map(entry => entry.path) };
}

/** Bring discarded work back. Refused when any of those files changed again meanwhile. */
export async function gitRestore(provider: ExecutionWorldProvider, directory: string, ref: unknown): Promise<{ readonly ref: string; readonly paths: readonly string[] }> {
  if (typeof ref !== "string" || !ref.startsWith(DISCARDED) || !/^[A-Za-z0-9-]+$/.test(ref.slice(DISCARDED.length))) {
    throw new Error("that is not a discarded change");
  }
  const repo = await repository(provider, directory);
  if (!(await repo.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok) throw new Error("that discarded change no longer exists");
  const names = async (args: readonly string[]) => mustGit(await repo.git(args, { limitBytes: MAX_STATUS_BYTES }), "reading the discarded change").stdout.split("\0").filter(Boolean);
  // The staged commit's parent is HEAD at the time; before the first commit it has none.
  const parented = (await repo.git(["rev-parse", "--verify", "--quiet", `${ref}^2`])).ok;
  const staged = `${ref}^${parented ? 2 : 1}`;
  const from = parented ? `${ref}^1` : mustGit(await repo.git(["hash-object", "-t", "tree", "/dev/null"]), "reading the repository").stdout.trim();
  const touched = [...new Set([
    ...await names(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, ref]),
    ...await names(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, staged]),
  ])].filter(full => full.startsWith(repo.prefix)).map(full => full.slice(repo.prefix.length));
  const changed = new Set(bothSides((await scan(repo)).entries));
  // Also newer commits to these files, and an ignored file now in the way (neither shows in status).
  const committedSince = repo.born && touched.length
    ? await names(["--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--relative", "--name-only", from, "HEAD", "--", ...touched])
    : [];
  const tracked = new Set(await names(["--literal-pathspecs", "ls-files", "-z", "--", ...touched]));
  const loose = touched.filter(path => !tracked.has(path));
  const there = await statMany(provider, directory, loose);
  const inTheWay = loose.find((_, index) => there[index] !== undefined);
  const clash = touched.find(path => changed.has(path)) ?? committedSince[0] ?? inTheWay;
  if (clash) throw new Error(`'${clash}' has changed since you discarded it: undo would overwrite it (your discarded work is still saved as ${ref})`);

  const inTree = async (tree: string) => new Set(await names(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", tree, "--", ...touched]));
  const inIndex = async () => new Set(await names(["--literal-pathspecs", "ls-files", "-z", "--", ...touched]));
  const work = await inTree(ref);
  const now = await inIndex();
  const files = touched.filter(path => work.has(path) || now.has(path));
  if (files.length) mustGit(await repo.git(["--literal-pathspecs", "restore", `--source=${ref}`, "--worktree", "--", ...files]), "restoring");
  const then = await inTree(staged);
  const index = touched.filter(path => then.has(path) || now.has(path));
  if (index.length) mustGit(await repo.git(["--literal-pathspecs", "restore", `--source=${staged}`, "--staged", "--", ...index]), "restoring");
  return { ref, paths: touched };
}

export type PushResult =
  | { readonly ok: true; readonly remote: string; readonly branch: string; readonly upstreamSet: boolean; readonly message: string; readonly notes?: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly message: string; readonly confirm?: { readonly host: string; readonly repository: string; readonly branch: string; readonly url: string; readonly key: string } };

/** Where the current branch is published: its upstream, else a same-named branch on origin. */
async function publishTarget(repo: Repository): Promise<{ readonly branch: string; readonly remote: string; readonly remoteBranch: string; readonly upstream: boolean }> {
  const head = await repo.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = head.stdout.trim();
  if (!head.ok || !branch) throw new Error("no branch is checked out (detached HEAD)");
  const config = async (key: string) => (await repo.git(["config", "--get", `branch.${branch}.${key}`])).stdout.trim();
  const remote = await config("remote");
  const merge = await config("merge");
  if (remote && merge.startsWith("refs/heads/") && !remote.startsWith("-")) {
    return { branch, remote, remoteBranch: merge.slice("refs/heads/".length), upstream: true };
  }
  return { branch, remote: "origin", remoteBranch: branch, upstream: false };
}

export async function gitPush(provider: ExecutionWorldProvider, directory: string): Promise<PushResult> {
  const repo = await repository(provider, directory);
  if (!repo.born) throw new Error("there is nothing to push: make a commit first");
  const target = await publishTarget(repo);
  if (!target.upstream && !(await repo.git(["remote", "get-url", target.remote])).ok) {
    return { ok: false, reason: "This repository has no remote named origin and the branch has no upstream.", message: "" };
  }
  // An explicit refspec without "+": git refuses anything but a fast-forward.
  const output = await repo.git([
    "push", "--porcelain", ...(target.upstream ? [] : ["--set-upstream"]), "--", target.remote, `refs/heads/${target.branch}:refs/heads/${target.remoteBranch}`,
  ], { timeoutMs: 300_000, limitBytes: 64 * 1024 });
  const message = said(output);
  if (!output.ok) {
    const behind = /non-fast-forward|fetch first|\[rejected\]/.test(message);
    return { ok: false, reason: behind ? "The remote has commits this branch does not. Pull them first, then push." : "The push failed.", message };
  }
  return { ok: true, remote: target.remote, branch: target.remoteBranch, upstreamSet: !target.upstream, message };
}

export type PullRequestResult =
  | { readonly ok: true; readonly url: string; readonly existing: boolean }
  | { readonly ok: false; readonly reason: string; readonly compareUrl?: string };

/** The GitHub compare page for a branch, when the remote is on github.com. */
export function compareUrl(remoteUrl: string, branch: string): string | undefined {
  const match = /^(?:git@github\.com:|(?:ssh:\/\/|https?:\/\/)(?:[^@/]+@)?github\.com(?::\d+)?\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
  if (!match) return undefined;
  return `https://github.com/${match[1]}/${match[2]}/compare/${branch.split("/").map(encodeURIComponent).join("/")}?expand=1`;
}

export interface PullRequestInput { readonly title?: unknown; readonly body?: unknown; readonly draft?: unknown }

export async function gitPullRequest(provider: ExecutionWorldProvider, directory: string, input: PullRequestInput): Promise<PullRequestResult> {
  const repo = await repository(provider, directory);
  const target = await publishTarget(repo);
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
