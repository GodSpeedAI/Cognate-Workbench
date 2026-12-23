// Push and pull request for a sandboxed repository. They need the network and the person's
// credentials, so they run on the host — from a bare repository the host owns, never from the
// agent-writable one. The sandbox writes the branch to a bundle file; the host copies that file
// and fetches from the copy. Host Git therefore reads no settings, hooks, links or alternates of
// the workspace. The destination comes from the workspace's settings, so it is checked and the
// person confirms it before anything is sent there.
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { mustGit, runGit, type GitOutput } from "./gitOps.ts";
import { compareUrl, ghPullRequest, moved, redact, shownBranch, shownCommit, type PullRequestInput, type PullRequestResult, type PushInput, type PushResult } from "./gitReview.ts";

const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;

export interface Destination {
  readonly host: string;
  readonly repository: string;
  readonly branch: string;
  readonly url: string;
  /** The commit that would be sent. */
  readonly commit: string;
  /** What `confirm` must repeat: it names this URL, branch and commit and nothing else. */
  readonly key: string;
}

export interface Publisher {
  /** The sandboxed Git provider and the folder its world is rooted at. */
  readonly sandbox: ExecutionWorldProvider;
  readonly directory: string;
  readonly root: string;
  /** The unwrapped local provider: the person's own Git and gh. */
  readonly host: ExecutionWorldProvider;
  /** Under the application's data home, which no sandbox can reach. */
  readonly store: string;
}

const HOST = "[A-Za-z0-9](?:[A-Za-z0-9.-]*)|\\[[0-9A-Fa-f:]+\\]";
const USER = "[A-Za-z0-9_][A-Za-z0-9._-]*";
const URL_FORMS = [
  new RegExp(`^(https://)(${HOST})(:\\d+)?/(.+)$`),
  new RegExp(`^(ssh://)(?:${USER}@)?(${HOST})(:\\d+)?/(.+)$`),
  // scp style: [user@]host:path. A transport helper such as ext:: is refused before this.
  new RegExp(`^()(?:${USER}@)?(${HOST})(:)(?!:|//)(.+)$`),
];

/** Only https and ssh remotes without embedded credentials; everything else is refused. `url` is
 *  the address as it may be shown: built from the parts, without user, query or fragment. */
export function parseRemoteUrl(url: string): { readonly host: string; readonly repository: string; readonly url: string } {
  const refused = () => new Error("the remote's address is not an https or ssh remote without credentials: push from a terminal if it is meant");
  if (!url || url.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(url) || /^[A-Za-z0-9+.-]*::/.test(url)) throw refused();
  for (const form of URL_FORMS) {
    const match = form.exec(url);
    if (!match) continue;
    const [, scheme = "", host = "", port = "", full = ""] = match;
    if (full.startsWith("-")) throw refused();
    const query = full.search(/[?#]/);
    const path = query < 0 ? full : full.slice(0, query);
    let from = 0;
    let to = path.length;
    while (path[from] === "/") from++;
    while (to > from && path[to - 1] === "/") to--;
    return {
      host,
      repository: path.slice(from, to).replace(/\.git$/, ""),
      url: scheme ? `${scheme}${host}${port}/${path}` : `${host}:${path}`,
    };
  }
  throw refused();
}

interface Target { readonly branch: string; readonly remote: string; readonly remoteBranch: string; readonly url: string; readonly sha: string }

const said = (output: GitOutput): string => redact([output.stdout, output.stderr].map(part => part.trim()).filter(Boolean).join("\n"));

const inSandbox = (publisher: Publisher, args: readonly string[], cwd = publisher.directory) =>
  runGit(publisher.sandbox, cwd, ["-c", "core.fsmonitor=false", ...args], { env: { LC_ALL: "C" }, timeoutMs: 300_000 });

/** What the workspace says it wants to push, read inside the sandbox and checked here. */
async function target(publisher: Publisher, shown: unknown): Promise<Target> {
  const branch = shownBranch(await inSandbox(publisher, ["symbolic-ref", "--quiet", "HEAD"]), shown);
  const config = async (key: string) => (await inSandbox(publisher, ["config", "--get", key])).stdout.replace(/\n$/, "");
  const configured = await config(`branch.${branch}.remote`);
  const merge = await config(`branch.${branch}.merge`);
  const tracked = configured !== "" && merge.startsWith("refs/heads/");
  const remote = tracked ? configured : "origin";
  const remoteBranch = tracked ? merge.slice("refs/heads/".length) : branch;
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(remote)) throw new Error("the branch's remote has a name that cannot be used");
  for (const name of [branch, remoteBranch]) {
    const valid = !name.startsWith("-") && (await runGit(publisher.host, publisher.store, ["check-ref-format", `refs/heads/${name}`])).ok;
    if (!valid) throw new Error("the branch has a name that cannot be pushed");
  }
  const url = await config(`remote.${remote}.pushurl`) || await config(`remote.${remote}.url`);
  if (!url) throw new Error(`this repository has no remote named ${remote}`);
  parseRemoteUrl(url);
  const sha = mustGit(await inSandbox(publisher, ["rev-parse", "--verify", `refs/heads/${branch}`]), "reading the branch").stdout.trim();
  return { branch, remote, remoteBranch, url, sha };
}

const LFS_POINTER = "^oid sha256:[0-9a-f]{64}$";
const LFS_LEFT = "Git LFS file contents were not uploaded: run git lfs push from a terminal.";

/** What an ordinary push would also have done, and a push from the host's copy does not.
 *  `published` names the commits just sent, as `git log` arguments. */
async function skipped(publisher: Publisher, published: readonly string[] | undefined): Promise<string[]> {
  const notes: string[] = [];
  const hook = (await inSandbox(publisher, ["rev-parse", "--git-path", "hooks/pre-push"])).stdout.replace(/\n$/, "");
  if (hook && (await publisher.sandbox.process.exec({ argv: ["test", "-x", hook], cwd: publisher.directory, timeoutMs: 10_000 })).exitCode === 0) {
    notes.push("The repository's pre-push hook did not run.");
  }
  if (published) {
    // Pointer files added by those commits, whatever the index or attributes say now.
    const found = await inSandbox(publisher, ["log", "--format=%H", "--no-textconv", "--no-ext-diff", "--no-show-signature", "--text", "--diff-filter=AM", `-G${LFS_POINTER}`, ...published, "--"]);
    if (!found.ok) notes.push("Whether these commits use Git LFS could not be checked: if they do, run git lfs push from a terminal.");
    else if (found.stdout.trim()) notes.push(LFS_LEFT);
  }
  return notes;
}

async function bareRepository(publisher: Publisher): Promise<string> {
  const bare = join(publisher.store, "repo.git");
  const template = join(publisher.store, "empty-template");
  await mkdir(template, { recursive: true });
  mustGit(await runGit(publisher.host, publisher.store, ["init", "--quiet", "--bare", `--template=${template}`, bare]), "preparing the publish area");
  return bare;
}

/** The target as the person's own Git would use it (their `insteadOf` settings apply). */
async function destination(publisher: Publisher, to: Target): Promise<Omit<Destination, "commit">> {
  const bare = await bareRepository(publisher);
  mustGit(await runGit(publisher.host, bare, ["config", "remote.publish.url", to.url]), "preparing the push");
  const url = mustGit(await runGit(publisher.host, bare, ["remote", "get-url", "--push", "publish"]), "preparing the push").stdout.trim();
  // A rewrite of the person's own to something else (a local path, say) is still asked about, and
  // refused at push. Only parsed parts are ever shown.
  let shown: { host: string; repository: string; url: string };
  try {
    shown = parseRemoteUrl(url);
  } catch {
    shown = { host: "this machine or a custom transport", repository: "unknown", url: "not an https or ssh address" };
  }
  return { ...shown, branch: to.remoteBranch, key: createHash("sha256").update(JSON.stringify([to.url, url, to.remoteBranch])).digest("hex").slice(0, 32) };
}

interface Confirmed { readonly key: string; readonly sha: string }

const confirmed = async (publisher: Publisher): Promise<Confirmed | undefined> => {
  try {
    return JSON.parse(await readFile(join(publisher.store, "destination.json"), "utf8")) as Confirmed;
  } catch {
    return undefined;
  }
};

/** Bring the branch into the host's bare repository by way of a bundle the sandbox wrote. */
async function fetchBranch(publisher: Publisher, bare: string, branch: string): Promise<void> {
  const name = `.workbench-publish-${randomBytes(8).toString("hex")}.bundle`;
  const written = join(publisher.root, name);
  const copy = join(publisher.store, name);
  try {
    // Packed from the chosen repository, which may be nested inside the sandbox's folder.
    mustGit(await inSandbox(publisher, ["bundle", "create", posix.relative(publisher.directory, posix.join(publisher.root, name)), `refs/heads/${branch}`]), "packing the branch");
    // The sandbox controls what is at this name: no link is followed, and only a plain file is read.
    const source = await open(written, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await source.stat();
      if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) throw new Error("the packed branch is not a usable file");
      const out = await open(copy, "wx", 0o600);
      try {
        const chunk = Buffer.alloc(1024 * 1024);
        for (let done = 0; done < stat.size;) {
          const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, stat.size - done), done);
          if (bytesRead === 0) break;
          await out.write(chunk, 0, bytesRead);
          done += bytesRead;
        }
      } finally {
        await out.close();
      }
    } finally {
      await source.close();
    }
    mustGit(await runGit(publisher.host, bare, [
      "-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "-c", "core.hooksPath=/dev/null",
      "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", copy, `+refs/heads/${branch}:refs/heads/${branch}`,
    ], { timeoutMs: 600_000, env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", LC_ALL: "C" } }), "reading the packed branch");
  } finally {
    await rm(written, { force: true });
    await rm(copy, { force: true });
  }
}

export async function publishPush(publisher: Publisher, input: PushInput & { readonly confirm?: unknown }): Promise<PushResult> {
  const shown = shownCommit(input.head);
  const { confirm } = input;
  await mkdir(publisher.store, { recursive: true, mode: 0o700 });
  const to = await target(publisher, input.branch);
  if (to.sha !== shown) return moved();
  const where = await destination(publisher, to);
  const before = await confirmed(publisher);
  // A confirmation given must be for exactly this; without one, a destination already confirmed
  // is not asked again.
  const key = createHash("sha256").update(`${where.key}\0${shown}`).digest("hex").slice(0, 32);
  if (confirm !== undefined ? confirm !== key : before?.key !== where.key) {
    return {
      ok: false,
      reason: confirm !== undefined || before ? "The push destination changed. Check it before pushing." : "Check where this will be pushed.",
      message: "",
      confirm: { ...where, commit: shown, key },
    };
  }
  const bare = join(publisher.store, "repo.git");
  await fetchBranch(publisher, bare, to.branch);
  const sha = mustGit(await runGit(publisher.host, bare, ["rev-parse", "--verify", `refs/heads/${to.branch}`]), "reading the branch").stdout.trim();
  if (sha !== shown) return moved();
  // The person's own settings supply credentials; no hooks, and no transport but https and ssh.
  const output = await runGit(publisher.host, bare, [
    "-c", "core.hooksPath=/dev/null", "push", "--porcelain", "--no-recurse-submodules", "--", to.url, `${shown}:refs/heads/${to.remoteBranch}`,
  ], { timeoutMs: 300_000, limitBytes: 64 * 1024, env: { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh", LC_ALL: "C" } });
  const message = said(output);
  if (!output.ok) {
    const behind = /non-fast-forward|fetch first|\[rejected\]/.test(message);
    return { ok: false, reason: behind ? "The remote has commits this branch does not. Pull them first, then push." : "The push failed.", message };
  }
  await writeFile(join(publisher.store, "destination.json"), JSON.stringify({ key: where.key, sha: shown } satisfies Confirmed), { mode: 0o600 });
  // The remote's answer says where it was: "old..new", or a new branch.
  const summary = /^[ *+=!-]\t[^\t]+\t(.*)$/m.exec(output.stdout)?.[1] ?? "";
  const old = /^([0-9a-f]{4,64})\.\./.exec(summary)?.[1];
  const published = old ? [`${old}..${shown}`] : summary.startsWith("[up to date]") ? undefined : [shown, "--not", `--remotes=${to.remote}`];
  const notes = await skipped(publisher, published);
  // Tell the workspace what happened, inside the sandbox, so ahead/behind reads right.
  let recorded = true;
  for (const args of [
    ["config", `branch.${to.branch}.remote`, to.remote],
    ["config", `branch.${to.branch}.merge`, `refs/heads/${to.remoteBranch}`],
    ["update-ref", `refs/remotes/${to.remote}/${to.remoteBranch}`, shown],
  ]) recorded = (await inSandbox(publisher, args)).ok && recorded;
  if (!recorded) notes.push("The push succeeded, but the workspace's record of it could not be updated: ahead and behind may read wrong.");
  return { ok: true, remote: to.remote, branch: to.remoteBranch, sha: shown, upstreamSet: before === undefined, message, ...(notes.length ? { notes } : {}) };
}

export async function publishPullRequest(publisher: Publisher, input: PullRequestInput): Promise<PullRequestResult> {
  await mkdir(publisher.store, { recursive: true, mode: 0o700 });
  const to = await target(publisher, input.branch);
  const where = await destination(publisher, to);
  const before = await confirmed(publisher);
  if (before?.key !== where.key || before.sha !== to.sha) return { ok: false, reason: "Push the branch first." };
  return ghPullRequest(publisher.host, publisher.store, {
    branch: to.remoteBranch,
    repo: `${where.host}/${where.repository}`,
    compare: compareUrl(where.url, to.remoteBranch),
    input,
  });
}
