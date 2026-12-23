// Journey J-WS-git-deliver: the person reviews, commits, discards, pushes and opens a pull request
// against a real repository with a bare remote. A fake `gh` on PATH stands in for GitHub.
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { localExecutionWorld, type ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { compareUrl, gitCommit, gitDiff, gitDiscard, gitPush, gitRestore, gitStatus, parseStatus, redact } from "../src/workbench/gitReview.ts";
import type { ChangedFile, GitStatus } from "../src/workbench/gitReview.ts";
import { LOCAL_OPERATOR, SYSTEM, bootApp, createTask, gitIn, inv, seedWorkspaceOnly, withTempHome } from "./wb-helpers.ts";

type Booted = Awaited<ReturnType<typeof bootApp>>;
type Status = Extract<GitStatus, { repository: true }> & { directory: string; checkout: boolean };

let booted: Booted;
let appHome: string;
let release: () => void;
let held: Promise<void>;
const scratch: string[] = [];

// One app for the whole file, under the DEFAULT posture: these acts must work there.
beforeAll(async () => {
  let ready: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  held = withTempHome(async (home) => {
    appHome = home;
    booted = await bootApp(home, { executionPosture: "contained" });
    ready();
    await new Promise<void>(resolve => { release = resolve; });
    await booted.client.close();
    await booted.app.stop();
  });
  await Promise.race([started, held]);
}, 120_000);

afterAll(async () => {
  release();
  await held;
  await Promise.all(scratch.map(path => rm(path, { recursive: true, force: true })));
}, 60_000);

const temp = async (): Promise<string> => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "cognate-git-")));
  scratch.push(path);
  return path;
};

const call = <T = unknown>(capability: string, input: unknown) => inv(booted.client, capability, input) as unknown as Promise<T>;
const refusal = async (capability: string, input: unknown): Promise<string> =>
  call(capability, input).then(() => "", (error: Error) => error.message);

async function identity(dir: string): Promise<void> {
  await gitIn(dir, ["config", "user.name", "Person"]);
  await gitIn(dir, ["config", "user.email", "person@example.invalid"]);
  await gitIn(dir, ["config", "commit.gpgsign", "false"]);
  await gitIn(dir, ["config", "core.hooksPath", ".git/hooks"]);
}

/** A repository on `main` with one commit, tracking a bare remote. */
async function repo(): Promise<{ readonly dir: string; readonly bare: string; readonly workspaceId: string }> {
  const base = await temp();
  const dir = join(base, "project");
  const bare = join(base, "remote.git");
  await mkdir(dir);
  await gitIn(base, ["init", "--bare", "--initial-branch=main", bare]);
  await gitIn(dir, ["init", "--initial-branch=main"]);
  await identity(dir);
  await writeFile(join(dir, "a.txt"), "one\ntwo\n");
  await writeFile(join(dir, "b.txt"), "bee\n");
  await gitIn(dir, ["add", "-A"]);
  await gitIn(dir, ["commit", "-m", "Start"]);
  await gitIn(dir, ["remote", "add", "origin", bare]);
  await gitIn(dir, ["push", "-u", "origin", "main"]);
  const { workspaceId } = await call<{ workspaceId: string }>("workspace.select", { path: dir });
  await booted.app.runtime.idle();
  return { dir, bare, workspaceId };
}

const status = (workspaceId: string) => call<Status>("workspace.git.status", { workspaceId });
const file = (s: Status, path: string): ChangedFile | undefined => s.files.find(entry => entry.path === path);
/** The files as the person's tab would name them: with the version it showed. */
const shown = async (workspaceId: string, paths: readonly string[], taskId?: string) => {
  const s = await call<Status>("workspace.git.status", { workspaceId, ...(taskId ? { taskId } : {}) });
  return paths.map(path => ({ path, fingerprint: file(s, path)?.fingerprint ?? "unknown" }));
};
const branchOf = async (dir: string) => (await gitIn(dir, ["symbolic-ref", "--short", "HEAD"])).trim();
const headOf = async (dir: string) => (await gitIn(dir, ["rev-parse", "HEAD"])).trim();

describe("J-WS-git-deliver: status and diff", () => {
  test("reports branch, upstream, ahead, last commit and each kind of change with counts", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "one\n2\nthree\n");
    await rename(join(dir, "b.txt"), join(dir, "bee renamed.txt"));
    await gitIn(dir, ["add", "-A", "b.txt", "bee renamed.txt"]);
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "né w.md"), "x\ny\n");
    await writeFile(join(dir, "blob.bin"), Buffer.from([1, 0, 2]));
    const s = await status(workspaceId);
    expect(s).toMatchObject({ repository: true, branch: "main", upstream: "origin/main", ahead: 0, behind: 0, lastSubject: "Start", checkout: false, directory: dir });
    expect(file(s, "a.txt")).toMatchObject({ state: "modified", additions: 2, deletions: 1 });
    expect(file(s, "bee renamed.txt")).toMatchObject({ state: "renamed", orig: "b.txt" });
    expect(file(s, "docs/né w.md")).toMatchObject({ state: "untracked", additions: 2 });
    expect(file(s, "blob.bin")).toMatchObject({ state: "untracked", binary: true });

    const added = await call<{ patch: string; binary: boolean; truncated: boolean }>("workspace.git.diff", { workspaceId, path: "docs/né w.md" });
    expect(added.patch).toContain("+x");
    expect(added).toMatchObject({ binary: false, truncated: false });
    const renamed = await call<{ patch: string }>("workspace.git.diff", { workspaceId, path: "bee renamed.txt" });
    expect(renamed.patch).toContain("rename from b.txt");
    expect((await call<{ binary: boolean }>("workspace.git.diff", { workspaceId, path: "blob.bin" })).binary).toBe(true);

    // The fingerprint "Reviewed" hangs on follows the content.
    const before = file(s, "a.txt")!.fingerprint;
    await writeFile(join(dir, "a.txt"), "one\n2\nfour\n");
    expect(file(await status(workspaceId), "a.txt")!.fingerprint).not.toBe(before);
  }, 90_000);

  test("a large diff is cut and says so", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), `${"long line of text\n".repeat(40_000)}`);
    const diff = await call<{ patch: string; truncated: boolean }>("workspace.git.diff", { workspaceId, path: "a.txt" });
    expect(diff.truncated).toBe(true);
    expect(diff.patch.length).toBeLessThanOrEqual(256 * 1024);
  }, 90_000);

  test("a folder that is not a repository says so", async () => {
    const dir = await temp();
    const { workspaceId } = await call<{ workspaceId: string }>("workspace.select", { path: dir });
    await booted.app.runtime.idle();
    expect(await call("workspace.git.status", { workspaceId })).toMatchObject({ repository: false, reason: "This folder is not a Git repository." });
    expect(await refusal("workspace.git.push", { workspaceId })).toMatch(/not a Git repository/);
  }, 60_000);

  test("the application's own folder is reported as unavailable, and refuses acts", async () => {
    const inside = join(appHome, "inside");
    await mkdir(inside);
    const { workspaceId } = await call<{ workspaceId: string }>("workspace.select", { path: inside });
    await booted.app.runtime.idle();
    expect(await call("workspace.git.status", { workspaceId })).toMatchObject({ repository: false, reason: "The Workbench application folder is protected." });
    expect(await refusal("workspace.git.push", { workspaceId })).toMatch(/protected/);
  }, 60_000);

  test("paths that leave the folder, start with '-' or are not changes are refused by every act", async () => {
    const { dir, workspaceId } = await repo();
    const outside = await temp();
    await writeFile(join(outside, "secret.txt"), "keep\n");
    await symlink(outside, join(dir, "way-out"));
    for (const [path, reason] of [
      ["../secret.txt", /leaves the workspace folder/], ["docs/../../x", /leaves the workspace folder/],
      ["/etc/passwd", /absolute path/], ["-f", /starts with/], ["--all", /starts with/],
      [".git/config", /\.git/], ["way-out/secret.txt", /no changes/], ["*", /no changes/],
    ] as const) {
      expect(await refusal("workspace.git.diff", { workspaceId, path })).toMatch(reason);
      expect(await refusal("workspace.git.discard", { workspaceId, files: await shown(workspaceId, [path]) })).toMatch(reason);
      expect(await refusal("workspace.git.commit", { workspaceId, files: await shown(workspaceId, [path]), message: "m" })).toMatch(reason);
    }
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("keep\n");
  }, 90_000);
});

describe("J-WS-git-deliver: commit", () => {
  test("commits exactly the chosen paths; other staged content stays staged", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "b.txt"), "staged by hand\n");
    await gitIn(dir, ["add", "b.txt"]);
    await writeFile(join(dir, "a.txt"), "changed\n");
    await writeFile(join(dir, "new file ü.txt"), "new\n");
    await writeFile(join(dir, "left.txt"), "left out\n");
    const result = await call<{ ok: boolean; subject: string }>("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["a.txt", "new file ü.txt"]), message: "Two of them" });
    expect(result).toMatchObject({ ok: true, subject: "Two of them" });
    expect(await gitIn(dir, ["-c", "core.quotepath=false", "show", "--name-only", "--format=", "HEAD"])).toBe("a.txt\nnew file ü.txt\n");
    expect((await gitIn(dir, ["diff", "--cached", "--name-only"])).trim()).toBe("b.txt");
    expect((await status(workspaceId)).ahead).toBe(1);
  }, 90_000);

  test("commits a rename and a deletion", async () => {
    const { dir, workspaceId } = await repo();
    await gitIn(dir, ["mv", "a.txt", "moved.txt"]);
    await rm(join(dir, "b.txt"));
    expect(await call("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["moved.txt", "b.txt"]), message: "Move" })).toMatchObject({ ok: true });
    expect((await status(workspaceId)).files).toEqual([]);
    expect((await gitIn(dir, ["ls-files"])).trim()).toBe("moved.txt");
  }, 90_000);

  test("refuses an empty message, no paths and a conflicted file", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "changed\n");
    expect(await refusal("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["a.txt"]), message: "  " })).toMatch(/commit message/);
    expect(await refusal("workspace.git.commit", { workspaceId, files: await shown(workspaceId, []), message: "m" })).toMatch(/at least one file/);
    await gitIn(dir, ["commit", "-am", "ours"]);
    await gitIn(dir, ["switch", "-c", "other", "HEAD~1"]);
    await writeFile(join(dir, "a.txt"), "theirs\n");
    await gitIn(dir, ["commit", "-am", "theirs"]);
    await gitIn(dir, ["merge", "main"]).catch(() => undefined);
    expect(file(await status(workspaceId), "a.txt")?.state).toBe("conflicted");
    expect(await refusal("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["a.txt"]), message: "m" })).toMatch(/unresolved conflict/);
    expect(await refusal("workspace.git.discard", { workspaceId, files: await shown(workspaceId, ["a.txt"]) })).toMatch(/unresolved conflict/);
  }, 90_000);

  test("a failing hook returns its output and leaves the files as they were", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint: tabs are not allowed' >&2\nexit 1\n");
    await chmod(join(dir, ".git", "hooks", "pre-commit"), 0o755);
    await writeFile(join(dir, "new.txt"), "n\n");
    const result = await call<{ ok: boolean; output: string }>("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["new.txt"]), message: "m" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("lint: tabs are not allowed");
    expect(file(await status(workspaceId), "new.txt")?.state).toBe("untracked");
    expect((await gitIn(dir, ["log", "-1", "--format=%s"])).trim()).toBe("Start");
  }, 90_000);

  test("works on the Task's checkout when the Task has one, leaving the workspace alone", async () => {
    const { dir, workspaceId } = await repo();
    const taskId = await createTask(booted.app, booted.client, workspaceId, "Isolated");
    // Attaching a checkout is refused under this posture, so bind one by the same record it writes.
    const root = join(await temp(), "checkout");
    await gitIn(dir, ["worktree", "add", "-b", "workbench/iso", root]);
    await booted.app.runtime.service.startRun(SYSTEM, {
      agent: (await import("../src/agents/agentConfig.ts")).AGENT_CONFIG,
      input: { kind: "workbench.recorded", events: [{ type: "workbench.checkout.bound", payload: { taskId, workspaceId, root, branch: "workbench/iso" } }] },
      idempotencyKey: crypto.randomUUID(),
    } as never);
    await booted.app.runtime.idle();
    await writeFile(join(root, "a.txt"), "in the checkout\n");
    const s = await call<Status>("workspace.git.status", { workspaceId, taskId });
    expect(s).toMatchObject({ checkout: true, directory: root, branch: "workbench/iso" });
    expect(s.files.map(entry => entry.path)).toEqual(["a.txt"]);
    expect(await call("workspace.git.commit", { workspaceId, taskId, files: await shown(workspaceId, ["a.txt"], taskId), message: "In checkout" })).toMatchObject({ ok: true });
    expect((await gitIn(dir, ["log", "-1", "--format=%s"])).trim()).toBe("Start");
  }, 120_000);
});

describe("J-WS-git-deliver: discard and undo", () => {
  test("discards modified, untracked, renamed and staged work, then brings it all back", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "staged\n");
    await gitIn(dir, ["add", "a.txt"]);
    await writeFile(join(dir, "a.txt"), "working\n");
    await gitIn(dir, ["mv", "b.txt", "c.txt"]);
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "draft é.md"), "draft\n");
    const porcelain = await gitIn(dir, ["status", "--porcelain", "--untracked-files=all"]);

    const paths = ["a.txt", "c.txt", "docs/draft é.md"];
    const discarded = await call<{ ref: string }>("workspace.git.discard", { workspaceId, files: await shown(workspaceId, paths) });
    expect(discarded.ref).toStartWith("refs/workbench/discarded/");
    expect((await status(workspaceId)).files).toEqual([]);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("one\ntwo\n");
    expect(existsSync(join(dir, "b.txt"))).toBe(true);
    expect(existsSync(join(dir, "docs", "draft é.md"))).toBe(false);

    await call("workspace.git.discard", { workspaceId, undo: discarded.ref });
    expect(await gitIn(dir, ["status", "--porcelain", "--untracked-files=all"])).toBe(porcelain);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("working\n");
    expect(await gitIn(dir, ["show", ":a.txt"])).toBe("staged\n");
    expect(await readFile(join(dir, "docs", "draft é.md"), "utf8")).toBe("draft\n");
  }, 90_000);

  test("brings back a deletion, and will not undo over newer work", async () => {
    const { dir, workspaceId } = await repo();
    await rm(join(dir, "b.txt"));
    const { ref } = await call<{ ref: string }>("workspace.git.discard", { workspaceId, files: await shown(workspaceId, ["b.txt"]) });
    await writeFile(join(dir, "b.txt"), "newer work\n");
    expect(await refusal("workspace.git.discard", { workspaceId, undo: ref })).toMatch(/changed since you discarded it/);
    expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("newer work\n");
    await gitIn(dir, ["restore", "b.txt"]);
    await call("workspace.git.discard", { workspaceId, undo: ref });
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect(await refusal("workspace.git.discard", { workspaceId, undo: "refs/heads/main" })).toMatch(/not a discarded change/);
  }, 90_000);
});

describe("J-WS-git-deliver: nothing unsaved is destroyed", () => {
  test("refuses to discard across a file/folder swap", async () => {
    const { dir, workspaceId } = await repo();
    await rm(join(dir, "a.txt"));
    await mkdir(join(dir, "a.txt"));
    await writeFile(join(dir, "a.txt", "inside"), "only copy\n");
    expect(await refusal("workspace.git.discard", { workspaceId, files: await shown(workspaceId, ["a.txt"]) })).toMatch(/file and a folder/);
    expect(await readFile(join(dir, "a.txt", "inside"), "utf8")).toBe("only copy\n");
  }, 90_000);

  test("will not undo over a later commit or an ignored file", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "old idea\n");
    await writeFile(join(dir, "note.txt"), "old note\n");
    const first = await call<{ ref: string }>("workspace.git.discard", { workspaceId, files: await shown(workspaceId, ["a.txt"]) });
    const second = await call<{ ref: string }>("workspace.git.discard", { workspaceId, files: await shown(workspaceId, ["note.txt"]) });
    await writeFile(join(dir, "a.txt"), "committed since\n");
    await gitIn(dir, ["commit", "-am", "Newer"]);
    expect(await refusal("workspace.git.discard", { workspaceId, undo: first.ref })).toMatch(/changed since/);
    await writeFile(join(dir, ".git", "info", "exclude"), "note.txt\n");
    await writeFile(join(dir, "note.txt"), "ignored but mine\n");
    expect(await refusal("workspace.git.discard", { workspaceId, undo: second.ref })).toMatch(/changed since/);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("committed since\n");
    expect(await readFile(join(dir, "note.txt"), "utf8")).toBe("ignored but mine\n");
  }, 90_000);

  test("a rename whose old name is in use again must be chosen together", async () => {
    const { dir, workspaceId } = await repo();
    await gitIn(dir, ["mv", "a.txt", "moved.txt"]);
    await writeFile(join(dir, "a.txt"), "unrelated new file\n");
    expect(await refusal("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["moved.txt"]), message: "m" })).toMatch(/choose it together/);
    expect(await call("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["moved.txt", "a.txt"]), message: "m" })).toMatchObject({ ok: true });
  }, 90_000);
});

describe("J-WS-git-deliver: push and pull request", () => {
  test("a branch name ending in a non-breaking space is its own name, and publishing tells the two apart", async () => {
    const { dir, bare, workspaceId } = await repo();
    const odd = "topic\u00a0";
    await gitIn(dir, ["switch", "-c", odd]);
    const head = await headOf(dir);
    expect((await call<{ branch: string }>("workspace.git.status", { workspaceId })).branch).toBe(odd);
    expect(await refusal("workspace.git.push", { workspaceId, branch: "topic", head })).toMatch(/is checked out now/);
    // Twice: the second time the upstream is read back from the configuration.
    for (const upstreamSet of [true, false]) {
      expect(await call("workspace.git.push", { workspaceId, branch: odd, head })).toMatchObject({ ok: true, branch: odd, upstreamSet });
    }
    expect((await gitIn(bare, ["for-each-ref", "--format=%(refname)", "refs/heads"])).split("\n").filter(Boolean).sort()).toEqual(["refs/heads/main", `refs/heads/${odd}`]);
    await gitIn(dir, ["switch", "-c", "topic"]);
    expect(await refusal("workspace.git.push", { workspaceId, branch: odd, head })).toMatch(/is checked out now/);
  }, 60_000);

  test("pushes to the upstream, sets one for a new branch, and never forces", async () => {
    const { dir, bare, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "mine\n");
    await call("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["a.txt"]), message: "Mine" });
    expect(await call("workspace.git.push", { workspaceId, branch: await branchOf(dir), head: await headOf(dir) })).toMatchObject({ ok: true, remote: "origin", branch: "main", upstreamSet: false });
    expect((await gitIn(bare, ["log", "-1", "--format=%s", "main"])).trim()).toBe("Mine");

    await gitIn(dir, ["switch", "-c", "feature/x"]);
    expect(await call("workspace.git.push", { workspaceId, branch: await branchOf(dir), head: await headOf(dir) })).toMatchObject({ ok: true, upstreamSet: true });
    expect((await status(workspaceId)).upstream).toBe("origin/feature/x");

    // Someone else moves the remote on.
    const other = join(await temp(), "other");
    await gitIn(dir, ["clone", bare, other]);
    await identity(other);
    await gitIn(other, ["switch", "feature/x"]);
    await writeFile(join(other, "theirs.txt"), "t\n");
    await gitIn(other, ["add", "-A"]);
    await gitIn(other, ["commit", "-m", "Theirs"]);
    await gitIn(other, ["push"]);
    await writeFile(join(dir, "b.txt"), "diverged\n");
    await call("workspace.git.commit", { workspaceId, files: await shown(workspaceId, ["b.txt"]), message: "Diverged" });
    const rejected = await call<{ ok: boolean; reason: string; message: string }>("workspace.git.push", { workspaceId, branch: await branchOf(dir), head: await headOf(dir) });
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toMatch(/Pull them first/);
    expect(rejected.message).toMatch(/rejected/);
    expect((await gitIn(bare, ["log", "-1", "--format=%s", "feature/x"])).trim()).toBe("Theirs");
  }, 120_000);

  test("creates a pull request with gh, returns an existing one, and explains a signed-out or missing gh", async () => {
    const { dir, workspaceId } = await repo();
    await gitIn(dir, ["switch", "-c", "topic"]);
    expect(await call("workspace.git.pullRequest", { workspaceId, branch: await branchOf(dir), title: "T" })).toMatchObject({ ok: false, reason: "Push the branch first." });
    await call("workspace.git.push", { workspaceId, branch: await branchOf(dir), head: await headOf(dir) });
    // Pushes go to the bare repository; the fetch URL says where it lives on GitHub.
    const bare = (await gitIn(dir, ["remote", "get-url", "origin"])).trim();
    await gitIn(dir, ["remote", "set-url", "--push", "origin", bare]);
    await gitIn(dir, ["remote", "set-url", "origin", "git@github.com:acme/widgets.git"]);

    const bin = await temp();
    const state = join(bin, "state");
    await writeFile(join(bin, "gh"), `#!/bin/sh
if [ -f ${bin}/signed-out ]; then echo "To get started with GitHub CLI, please run: gh auth login" >&2; exit 4; fi
if [ "$2" = view ]; then
  if [ -f ${state} ]; then echo '{"url":"https://github.com/acme/widgets/pull/7","state":"OPEN"}'; exit 0; fi
  echo 'no pull requests found for branch "topic"' >&2; exit 1
fi
printf '%s\\n' "$@" > ${state}
echo https://github.com/acme/widgets/pull/7
`);
    await chmod(join(bin, "gh"), 0o755);
    const path = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${path}`;
      await writeFile(join(bin, "signed-out"), "");
      expect(await call<unknown>("workspace.git.pullRequest", { workspaceId, branch: await branchOf(dir), title: "T" })).toEqual({
        ok: false, reason: "gh is signed out. Run gh auth login in a terminal.", compareUrl: "https://github.com/acme/widgets/compare/topic?expand=1",
      });
      await rm(join(bin, "signed-out"));
      // A terminal switched branches after the person opened the form, or looked at what to push.
      expect(await messageOf(call("workspace.git.pullRequest", { workspaceId, branch: "main", title: "T" }))).toContain("'topic' is checked out now, not 'main'");
      expect(await messageOf(call("workspace.git.push", { workspaceId, branch: "main", head: await headOf(dir) }))).toContain("'topic' is checked out now, not 'main'");
      expect(await call<unknown>("workspace.git.pullRequest", { workspaceId, branch: await branchOf(dir), title: "Add $(widgets)", body: "-x body", draft: true }))
        .toEqual({ ok: true, url: "https://github.com/acme/widgets/pull/7", existing: false });
      expect((await readFile(state, "utf8")).split("\n")).toEqual(["pr", "create", "--head=topic", "--title=Add $(widgets)", "--body=-x body", "--draft", ""]);
      expect(await call("workspace.git.pullRequest", { workspaceId, branch: await branchOf(dir), title: "Again" })).toMatchObject({ ok: true, existing: true });

      // A PATH with git but no gh.
      const only = await temp();
      await symlink(Bun.which("git", { PATH: path ?? "" })!, join(only, "git"));
      process.env.PATH = only;
      expect(await call("workspace.git.pullRequest", { workspaceId, branch: await branchOf(dir), title: "T" })).toMatchObject({
        ok: false, reason: expect.stringMatching(/not installed/), compareUrl: "https://github.com/acme/widgets/compare/topic?expand=1",
      });
    } finally {
      process.env.PATH = path;
    }
  }, 120_000);
});

describe("J-WS-git-deliver: only the person", () => {
  test("agent and system callers are refused and nothing changes", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "changed\n");
    const agent = { actor: { id: "agent:coding", kind: "agent" }, tenant: LOCAL_OPERATOR.tenant };
    const inputs: Record<string, unknown> = {
      "workspace.git.status": { workspaceId },
      "workspace.git.diff": { workspaceId, path: "a.txt" },
      "workspace.git.commit": { workspaceId, files: await shown(workspaceId, ["a.txt"]), message: "agent" },
      "workspace.git.discard": { workspaceId, files: await shown(workspaceId, ["a.txt"]) },
      "workspace.git.push": { workspaceId },
      "workspace.git.pullRequest": { workspaceId, title: "T" },
    };
    for (const caller of [agent, SYSTEM]) {
      for (const [capability, input] of Object.entries(inputs)) {
        const message = await booted.app.runtime.service.invoke(caller as never, { capability, input } as never).then(() => "", (error: Error) => error.message);
        expect(message).toMatch(/only a direct human operator|denied|not allowed|refused/i);
      }
    }
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("changed\n");
    expect((await gitIn(dir, ["log", "-1", "--format=%s"])).trim()).toBe("Start");
  }, 90_000);
});

/** A local world that lets something else happen right before or after one spawned command. */
function interleaved(when: (argv: string) => boolean, act: () => Promise<unknown>, after = false): ExecutionWorldProvider {
  const local = localExecutionWorld();
  let done = false;
  return {
    ...local,
    process: {
      exec: async (spec, options) => {
        const hit = !done && when(spec.argv.join(" "));
        if (hit) done = true;
        if (hit && !after) await act();
        const result = await local.process.exec(spec, options);
        if (hit && after) await act();
        return result;
      },
    },
  };
}

const listed = async (dir: string, paths: readonly string[]) => {
  const s = await gitStatus(localExecutionWorld(), dir);
  if (!s.repository) throw new Error("not a repository");
  return paths.map(path => ({ path, fingerprint: s.files.find(f => f.path === path)?.fingerprint ?? "unknown" }));
};
const read = (path: string) => readFile(path, "utf8").catch(() => undefined);
const messageOf = (run: Promise<unknown>) => run.then(result => JSON.stringify(result), (error: Error) => error.message);

describe("J-WS-git-deliver: what changed since it was shown is not acted on", () => {
  const isStaging = (argv: string) => argv.includes("update-index") && argv.includes("--add") && !argv.includes("--info-only");

  for (const [name, prepare] of Object.entries({
    "an edited file": async (dir: string) => writeFile(join(dir, "a.txt"), "shown\n"),
    "a new file": async (dir: string) => writeFile(join(dir, "n.txt"), "shown\n"),
    "a deleted file": async (dir: string) => rm(join(dir, "a.txt")),
  })) {
    test(`commit refuses ${name} written again before it is staged`, async () => {
      const { dir } = await repo();
      await prepare(dir);
      const path = name === "a new file" ? "n.txt" : "a.txt";
      const files = await listed(dir, [path]);
      const world = interleaved(isStaging, () => writeFile(join(dir, path), "later\n"));
      expect(await messageOf(gitCommit(world, dir, files, "m"))).toContain(`'${path}' changed since you looked at it: check it again`);
      expect((await gitIn(dir, ["log", "-1", "--format=%s"])).trim()).toBe("Start");
      expect(await read(join(dir, path))).toBe("later\n");
      expect((await gitIn(dir, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    }, 90_000);
  }

  test("commit holds the version shown when the file is written after staging", async () => {
    const { dir } = await repo();
    await writeFile(join(dir, "a.txt"), "shown\n");
    const files = await listed(dir, ["a.txt"]);
    const world = interleaved(isStaging, () => writeFile(join(dir, "a.txt"), "later\n"), true);
    expect(await gitCommit(world, dir, files, "m")).toMatchObject({ ok: true });
    expect(await gitIn(dir, ["show", "HEAD:a.txt"])).toBe("shown\n");
    expect(await read(join(dir, "a.txt"))).toBe("later\n");
  }, 90_000);

  test("commit is taken back when the branch moved underneath it", async () => {
    const { dir } = await repo();
    await writeFile(join(dir, "a.txt"), "mine\n");
    const files = await listed(dir, ["a.txt"]);
    const world = interleaved(argv => argv.includes("commit -m"), async () => {
      await writeFile(join(dir, "b.txt"), "theirs\n");
      await gitIn(dir, ["commit", "-m", "Theirs", "--", "b.txt"]);
    });
    expect(await messageOf(gitCommit(world, dir, files, "Mine"))).toContain("The branch moved");
    expect((await gitIn(dir, ["log", "-1", "--format=%s"])).trim()).toBe("Theirs");
    expect(await gitIn(dir, ["show", "HEAD:b.txt"])).toBe("theirs\n");
  }, 90_000);

  test("commit keeps a hook's rewrite, and works with CRLF conversion", async () => {
    const { dir } = await repo();
    await writeFile(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho formatted > a.txt\ngit add a.txt\n");
    await chmod(join(dir, ".git", "hooks", "pre-commit"), 0o755);
    await gitIn(dir, ["config", "core.autocrlf", "true"]);
    await writeFile(join(dir, "a.txt"), "x\r\ny\r\n");
    const result = await gitCommit(localExecutionWorld(), dir, await listed(dir, ["a.txt"]), "m");
    expect(result.ok && result.notes?.join(" ")).toContain("changed what you selected in a.txt");
    expect(await gitIn(dir, ["show", "HEAD:a.txt"])).toBe("formatted\n");
    expect((await gitIn(dir, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  }, 90_000);

  test("once the commit exists it is reported, whatever cannot be read about it", async () => {
    const { dir } = await repo();
    // The hook puts a folder where the selected file was.
    await writeFile(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nrm a.txt && mkdir a.txt && echo x > a.txt/x && echo y > a.txt/y && git add -A a.txt\n");
    await chmod(join(dir, ".git", "hooks", "pre-commit"), 0o755);
    await writeFile(join(dir, "a.txt"), "x\n");
    const swapped = await gitCommit(localExecutionWorld(), dir, await listed(dir, ["a.txt"]), "folder");
    expect(swapped.ok && swapped.notes?.join(" ")).toContain("changed what you selected in a.txt");
    await rm(join(dir, ".git", "hooks", "pre-commit"));

    const local = localExecutionWorld();
    let made = false;
    let stall: string | undefined;
    const world: ExecutionWorldProvider = {
      ...local,
      process: { exec: async (spec, options) => {
        if (stall && spec.argv.includes(stall)) throw new Error("git timed out");
        const result = await local.process.exec(spec, options);
        if (spec.argv.includes("commit")) made = true;
        return made && ["diff-tree", "ls-tree", "log", "merge-base"].some(command => spec.argv.includes(command)) ? { ...result, exitCode: 128, stdout: "", stderr: "fatal: no answer" } : result;
      } },
    };
    await writeFile(join(dir, "b.txt"), "changed\n");
    const files = await listed(dir, ["b.txt"]);
    const blind = await gitCommit(world, dir, files, "blind");
    const head = (await gitIn(dir, ["rev-parse", "HEAD"])).trim();
    expect(await gitIn(dir, ["log", "-1", "--format=%s"])).toBe("blind\n");
    expect(blind).toMatchObject({ ok: true, commit: head.slice(0, 7) });
    expect(blind.ok && blind.notes?.join(" ")).toContain("could not be compared with what you reviewed");

    made = false;
    stall = "rev-list";
    await writeFile(join(dir, "b.txt"), "again\n");
    const told = await messageOf(gitCommit(world, dir, await listed(dir, ["b.txt"]), "stalled"));
    expect(await gitIn(dir, ["log", "-1", "--format=%s"])).toBe("stalled\n");
    expect(told).toContain(`Git made the commit ${(await gitIn(dir, ["rev-parse", "--short", "HEAD"])).trim()}, but it could not be checked`);
  }, 90_000);

  test("a rename is another version when it comes from another file", async () => {
    const { dir, workspaceId } = await repo();
    const text = "the same words\n".repeat(20);
    await writeFile(join(dir, "one.txt"), text);
    await writeFile(join(dir, "two.txt"), text);
    await gitIn(dir, ["add", "-A"]);
    await gitIn(dir, ["commit", "-m", "Twins"]);
    await rename(join(dir, "one.txt"), join(dir, "three.txt"));
    await gitIn(dir, ["add", "-A"]);
    const first = file(await status(workspaceId), "three.txt")!;
    await writeFile(join(dir, "one.txt"), text);
    await rm(join(dir, "two.txt"));
    await gitIn(dir, ["add", "-A"]);
    const second = file(await status(workspaceId), "three.txt")!;
    expect([first.state, second.state]).toEqual(["renamed", "renamed"]);
    expect(second.fingerprint).not.toBe(first.fingerprint);
  }, 90_000);

  test("where Git keeps its settings is known or nothing goes on", async () => {
    const { gitStorage } = await import("../src/capabilities/workspaceGit.ts");
    const { dir } = await repo();
    const answering = (refuse: (argv: readonly string[]) => boolean): ExecutionWorldProvider => {
      const local = localExecutionWorld();
      return { ...local, process: { exec: async (spec, options) => {
        const result = await local.process.exec(spec, options);
        return refuse(spec.argv) ? { ...result, exitCode: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" } : result;
      } } };
    };
    expect(await gitStorage(answering(() => false), dir)).toEqual([join(dir, ".git"), join(dir, ".git")]);
    expect(await gitStorage(answering(() => true), dir)).toEqual([]);
    for (const one of ["--git-dir", "--git-common-dir"]) await expect(gitStorage(answering(argv => argv.includes(one)), dir)).rejects.toThrow("could not say where");
  }, 90_000);

  for (const [name, when, after] of [
    ["before it is saved", (argv: string) => isStaging(argv), false],
    ["after it is saved", (argv: string) => argv.includes("update-ref refs/workbench/discarded/"), true],
  ] as const) {
    for (const path of ["a.txt", "n.txt"]) {
      test(`discard refuses ${path} written ${name}`, async () => {
        const { dir } = await repo();
        await writeFile(join(dir, path), "shown\n");
        const files = await listed(dir, [path]);
        const world = interleaved(when, () => writeFile(join(dir, path), "later\n"), after);
        expect(await messageOf(gitDiscard(world, dir, files))).toContain(`'${path}' changed since you looked at it`);
        expect(await read(join(dir, path))).toBe("later\n");
        expect((await gitIn(dir, ["status", "--porcelain"])).trim().split("\n")).toHaveLength(1);
      }, 90_000);
    }
  }

  test("discard does not overwrite a file written while it restores", async () => {
    const { dir } = await repo();
    await writeFile(join(dir, "a.txt"), "shown\n");
    const files = await listed(dir, ["a.txt"]);
    const world = interleaved(argv => argv.includes("checkout-index"), () => writeFile(join(dir, "a.txt"), "later\n"));
    const result = await gitDiscard(world, dir, files);
    expect(result.notes?.join(" ")).toContain("a.txt");
    expect(await read(join(dir, "a.txt"))).toBe("later\n");
    expect(await gitIn(dir, ["show", `${result.ref}:a.txt`])).toBe("shown\n");
  }, 90_000);

  for (const [name, when, refused] of [
    ["before the old version is moved", (argv: string) => argv.startsWith("mv "), true],
    ["while the saved version is written", (argv: string) => argv.includes("cat-file blob"), false],
  ] as const) {
    for (const path of ["a.txt", "n.txt"]) {
      // A new file has nothing on disk to move: only the write can meet one.
      if (refused && path === "n.txt") continue;
      test(`undo leaves ${path} alone when it is written ${name}`, async () => {
        const { dir } = await repo();
        await writeFile(join(dir, path), "discarded\n");
        const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, [path]));
        const world = interleaved(when, () => writeFile(join(dir, path), "later\n"));
        const message = await messageOf(gitRestore(world, dir, ref));
        expect(message).toContain(path);
        expect(await read(join(dir, path))).toBe("later\n");
        expect(await gitIn(dir, ["show", `${ref}:${path}`])).toBe("discarded\n");
      }, 90_000);
    }
  }

  test("push sends the commit shown, never the branch's newer tip", async () => {
    const { dir, bare } = await repo();
    await writeFile(join(dir, "a.txt"), "reviewed\n");
    await gitIn(dir, ["commit", "-am", "Reviewed"]);
    const head = await headOf(dir);
    const newer = async () => {
      await writeFile(join(dir, "a.txt"), "unreviewed\n");
      await gitIn(dir, ["commit", "-am", "Unreviewed"]);
    };
    const during = interleaved(argv => argv.includes(" push "), newer);
    expect(await gitPush(during, dir, { branch: "main", head })).toMatchObject({ ok: true, sha: head });
    expect((await gitIn(bare, ["log", "-1", "--format=%s", "main"])).trim()).toBe("Reviewed");
    expect(await gitPush(localExecutionWorld(), dir, { branch: "main", head })).toMatchObject({ ok: false, reason: expect.stringMatching(/changed since you looked/) });
    expect((await gitIn(bare, ["log", "-1", "--format=%s", "main"])).trim()).toBe("Reviewed");
  }, 90_000);

  test("the fingerprint follows the committed content, a link's target and the diff shown", async () => {
    const { dir } = await repo();
    await writeFile(join(dir, "a.txt"), "staged\n");
    await gitIn(dir, ["add", "a.txt"]);
    await writeFile(join(dir, "a.txt"), "working\n");
    const [before] = await listed(dir, ["a.txt"]);
    await gitIn(dir, ["commit", "-m", "Part"]);
    const [after] = await listed(dir, ["a.txt"]);
    expect(after!.fingerprint).not.toBe(before!.fingerprint);
    expect((await gitDiff(localExecutionWorld(), dir, "a.txt")).fingerprint).toBe(after!.fingerprint);
    await symlink("a.txt", join(dir, "link"));
    const [link] = await listed(dir, ["link"]);
    expect(await gitCommit(localExecutionWorld(), dir, [link!], "Link")).toMatchObject({ ok: true });
    expect(await gitIn(dir, ["ls-files", "-s", "link"])).toStartWith("120000");
  }, 90_000);

  test("a file written while discard is refused keeps both versions", async () => {
    const { dir } = await repo();
    await writeFile(join(dir, "a.txt"), "shown\n");
    const files = await listed(dir, ["a.txt"]);
    // Changed just before the move, and a new file appears right after it.
    const first = interleaved(argv => argv.startsWith("mv "), () => writeFile(join(dir, "a.txt"), "moved away\n"));
    const world: ExecutionWorldProvider = {
      ...first,
      process: {
        exec: async (spec, options) => {
          const result = await first.process.exec(spec, options);
          if (spec.argv[0] === "mv" && spec.argv.at(-2) === "a.txt") await writeFile(join(dir, "a.txt"), "newest\n");
          return result;
        },
      },
    };
    const message = await messageOf(gitDiscard(world, dir, files));
    const aside = /kept as '([^']+)'/.exec(message)?.[1] ?? "missing";
    expect(await read(join(dir, "a.txt"))).toBe("newest\n");
    expect(await read(join(dir, aside))).toBe("moved away\n");
  }, 90_000);

  test("commits a folder that became a link without following it", async () => {
    const { dir } = await repo();
    const outside = await temp();
    await writeFile(join(outside, "f"), "not ours\n");
    await mkdir(join(dir, "d"));
    await writeFile(join(dir, "d", "f"), "ours\n");
    await gitIn(dir, ["add", "-A"]);
    await gitIn(dir, ["commit", "-m", "Folder"]);
    await rm(join(dir, "d"), { recursive: true });
    await symlink(outside, join(dir, "d"));
    expect(await gitCommit(localExecutionWorld(), dir, await listed(dir, ["d", "d/f"]), "Link")).toMatchObject({ ok: true });
    expect((await gitIn(dir, ["ls-tree", "-r", "HEAD", "d"])).trim()).toStartWith("120000");
  }, 90_000);

  test("a staged version under a name with a tab comes back", async () => {
    const { dir } = await repo();
    const path = "a\tb.txt";
    await writeFile(join(dir, path), "staged\n");
    await gitIn(dir, ["add", path]);
    await writeFile(join(dir, path), "working\n");
    const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, [path]));
    await gitRestore(localExecutionWorld(), dir, ref);
    expect(await gitIn(dir, ["show", `:${path}`])).toBe("staged\n");
    expect(await read(join(dir, path))).toBe("working\n");
  }, 90_000);

  test("opening the tab starts no program the repository names", async () => {
    const { dir } = await repo();
    const marker = join(await temp(), "ran");
    await writeFile(join(dir, ".git", "monitor.sh"), `#!/bin/sh\necho x >> ${marker}\n`);
    await chmod(join(dir, ".git", "monitor.sh"), 0o755);
    await gitIn(dir, ["config", "core.fsmonitor", ".git/monitor.sh"]);
    await writeFile(join(dir, "n.txt"), "n\n");
    await rm(marker, { force: true });
    await listed(dir, ["n.txt"]);
    await gitDiff(localExecutionWorld(), dir, "n.txt");
    expect(existsSync(marker)).toBe(false);
  }, 90_000);
});

/** A local world where `act` runs before the first command matching `when`, every time it is asked. */
const git = (dir: string, ...args: string[]) => gitIn(dir, args).then(out => out.trim());
const failed = (run: Promise<unknown>) => run.then(() => false, () => true);

describe("J-WS-git-deliver: an act touches only what was chosen", () => {
  for (const { name, setup, pick, extra, all } of [
    {
      name: "a folder replaced by a file",
      setup: async (dir: string) => {
        await mkdir(join(dir, "docs"));
        await writeFile(join(dir, "docs", "a"), "a\n");
        await writeFile(join(dir, "docs", "b"), "b\n");
        await git(dir, "add", "-A");
        await git(dir, "commit", "-m", "Docs");
        await rm(join(dir, "docs"), { recursive: true });
        await writeFile(join(dir, "docs"), "now a file\n");
      },
      pick: ["docs"], extra: /also removes docs\/a, docs\/b: select them too/, all: ["docs", "docs/a", "docs/b"],
    },
    {
      name: "a file replaced by a folder",
      setup: async (dir: string) => {
        await rm(join(dir, "a.txt"));
        await mkdir(join(dir, "a.txt"));
        await writeFile(join(dir, "a.txt", "x"), "inside\n");
      },
      pick: ["a.txt/x"], extra: /also removes a\.txt: select it too/, all: ["a.txt", "a.txt/x"],
    },
  ]) {
    test(`commit and discard refuse part of ${name}`, async () => {
      const { dir } = await repo();
      await setup(dir);
      const porcelain = await git(dir, "status", "--porcelain");
      const head = await headOf(dir);
      const files = await listed(dir, pick);
      expect(await messageOf(gitCommit(localExecutionWorld(), dir, files, "m"))).toMatch(extra);
      expect(await messageOf(gitDiscard(localExecutionWorld(), dir, files))).toMatch(extra);
      expect(await headOf(dir)).toBe(head);
      expect(await git(dir, "status", "--porcelain")).toBe(porcelain);
      expect(await gitCommit(localExecutionWorld(), dir, await listed(dir, all), "All of it")).toMatchObject({ ok: true });
      expect(await git(dir, "status", "--porcelain")).toBe("");
    }, 90_000);
  }

  test("a folder replaced by a file is discarded whole, and comes back", async () => {
    const { dir } = await repo();
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "a"), "a\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-m", "Docs");
    await rm(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs"), "now a file\n");
    const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, ["docs", "docs/a"]));
    expect(await read(join(dir, "docs", "a"))).toBe("a\n");
    await gitRestore(localExecutionWorld(), dir, ref);
    expect(await read(join(dir, "docs"))).toBe("now a file\n");
  }, 90_000);
});

describe("J-WS-git-deliver: taking a commit back moves only the branch it was made on", () => {
  const theirs = (dir: string) => async () => {
    await writeFile(join(dir, "b.txt"), "theirs\n");
    await git(dir, "commit", "-m", "Theirs", "--", "b.txt");
  };
  const hook = async (dir: string, script: string) => {
    await writeFile(join(dir, ".git", "hooks", "post-commit"), `#!/bin/sh\n${script}\n`);
    await chmod(join(dir, ".git", "hooks", "post-commit"), 0o755);
  };
  const isCommit = (argv: string) => argv.includes("commit -m");
  const attempt = async (dir: string, during: () => Promise<unknown>) => {
    await writeFile(join(dir, "a.txt"), "mine\n");
    return messageOf(gitCommit(interleaved(isCommit, during), dir, await listed(dir, ["a.txt"]), "Mine"));
  };
  const subject = (dir: string, ref: string) => git(dir, "log", "-1", "--format=%s", ref);

  test("a hook that switches branch leaves the new branch alone", async () => {
    const { dir } = await repo();
    await hook(dir, "git checkout -q -b other");
    const message = await attempt(dir, theirs(dir));
    expect(await subject(dir, "main")).toBe("Theirs");
    expect(await subject(dir, "other")).toBe("Mine");
    expect(message).toContain("refs/heads/other");
    expect(message).not.toContain("nothing was committed");
  }, 90_000);

  test("a commit that lands on another branch is reported there", async () => {
    const { dir } = await repo();
    const message = await attempt(dir, () => git(dir, "switch", "-q", "-c", "other"));
    expect(message).toContain("refs/heads/other");
    expect(await subject(dir, "other")).toBe("Mine");
    expect(await subject(dir, "main")).toBe("Start");
  }, 90_000);

  test("a detached HEAD that moved is put back, still detached", async () => {
    const { dir } = await repo();
    await git(dir, "switch", "-q", "--detach");
    expect(await attempt(dir, theirs(dir))).toContain("nothing was committed");
    expect(await subject(dir, "HEAD")).toBe("Theirs");
    expect(await subject(dir, "main")).toBe("Start");
    expect(await failed(git(dir, "symbolic-ref", "-q", "HEAD"))).toBe(true);
  }, 90_000);

  test("a branch checked out by a hook after a detached commit is not moved", async () => {
    const { dir } = await repo();
    await git(dir, "switch", "-q", "--detach");
    await hook(dir, "git checkout -q -b other");
    const message = await attempt(dir, theirs(dir));
    expect(await subject(dir, "other")).toBe("Mine");
    expect(message).toContain("refs/heads/other");
  }, 90_000);
});

describe("J-WS-git-deliver: a discard keeps the very bytes", () => {
  const stripping = async (dir: string) => {
    await git(dir, "config", "filter.strip.clean", "sed /SECRET/d");
    await writeFile(join(dir, ".git", "info", "attributes"), "*.txt filter=strip\n");
  };
  for (const { name, path, setup, content } of [
    { name: "a clean filter drops lines", path: "a.txt", setup: stripping, content: "shown\nSECRET=1\n" },
    { name: "line endings are converted", path: "a.txt", setup: (dir: string) => git(dir, "config", "core.autocrlf", "true"), content: "x\r\ny\nz\r\n" },
    { name: "a new file is filtered", path: "n.txt", setup: stripping, content: "shown\nSECRET=1\n" },
  ]) {
    test(`undo brings the file back exactly when ${name}`, async () => {
      const { dir } = await repo();
      await setup(dir);
      await writeFile(join(dir, path), content);
      const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, [path]));
      expect(await gitStatus(localExecutionWorld(), dir)).toMatchObject({ files: [] });
      await gitRestore(localExecutionWorld(), dir, ref);
      expect(await read(join(dir, path))).toBe(content);
    }, 90_000);
  }

  const saved = (argv: string) => argv.includes("update-ref refs/workbench/discarded/");
  for (const { name, after } of [
    { name: "a line the filter drops", after: (dir: string) => writeFile(join(dir, "a.txt"), "shown\nSECRET=2\n") },
    { name: "its mode", after: (dir: string) => chmod(join(dir, "a.txt"), 0o755) },
  ]) {
    test(`discard refuses when ${name} changed after it was saved`, async () => {
      const { dir } = await repo();
      await stripping(dir);
      await writeFile(join(dir, "a.txt"), "shown\nSECRET=1\n");
      const files = await listed(dir, ["a.txt"]);
      expect(await messageOf(gitDiscard(interleaved(saved, () => after(dir), true), dir, files))).toContain("changed since you looked");
      expect(await read(join(dir, "a.txt"))).not.toBe("one\ntwo\n");
    }, 90_000);
  }

  test("a mode-only change is discarded and comes back", async () => {
    const { dir } = await repo();
    await chmod(join(dir, "a.txt"), 0o755);
    const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, ["a.txt"]));
    expect((await stat(join(dir, "a.txt"))).mode & 0o111).toBe(0);
    await gitRestore(localExecutionWorld(), dir, ref);
    expect((await stat(join(dir, "a.txt"))).mode & 0o111).not.toBe(0);
  }, 90_000);

  test("undo leaves a later edit the filter hides", async () => {
    const { dir } = await repo();
    await stripping(dir);
    await writeFile(join(dir, "a.txt"), "changed\n");
    const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, ["a.txt"]));
    // Written after the look at what changed, so only the bytes themselves can tell.
    const world = interleaved(argv => argv.startsWith("mv -- "), () => writeFile(join(dir, "a.txt"), "one\ntwo\nSECRET=3\n"));
    expect(await messageOf(gitRestore(world, dir, ref))).toContain("changed since you discarded it");
    expect(await read(join(dir, "a.txt"))).toBe("one\ntwo\nSECRET=3\n");
  }, 90_000);
});

describe("J-WS-git-deliver: before the first commit", () => {
  test("a new file is discarded and comes back", async () => {
    const dir = await temp();
    await git(dir, "init", "--initial-branch=main");
    await writeFile(join(dir, "n.txt"), "n\n");
    const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, ["n.txt"]));
    expect(existsSync(join(dir, "n.txt"))).toBe(false);
    await gitRestore(localExecutionWorld(), dir, ref);
    expect(await read(join(dir, "n.txt"))).toBe("n\n");
  }, 90_000);
});

describe("J-WS-git-deliver: work staged meanwhile is not lost", () => {
  /** Stage another version and put the file back, so only the index differs. */
  const stageBehind = (dir: string) => async () => {
    const before = await readFile(join(dir, "a.txt"), "utf8");
    await writeFile(join(dir, "a.txt"), "staged meanwhile\n");
    await git(dir, "add", "a.txt");
    await writeFile(join(dir, "a.txt"), before);
  };
  const acts = {
    discard: async (dir: string) => {
      await writeFile(join(dir, "a.txt"), "changed\n");
      const files = await listed(dir, ["a.txt"]);
      return (world: ExecutionWorldProvider) => gitDiscard(world, dir, files);
    },
    undo: async (dir: string) => {
      await writeFile(join(dir, "a.txt"), "changed\n");
      const { ref } = await gitDiscard(localExecutionWorld(), dir, await listed(dir, ["a.txt"]));
      return (world: ExecutionWorldProvider) => gitRestore(world, dir, ref);
    },
  };
  for (const [name, prepare] of Object.entries(acts)) {
    test(`${name} refuses a version staged after it looked`, async () => {
      const { dir } = await repo();
      const run = await prepare(dir);
      await messageOf(run(interleaved(argv => argv.startsWith("mv -- "), stageBehind(dir))));
      expect(await git(dir, "show", ":a.txt")).toBe("staged meanwhile");
    }, 90_000);

    test(`${name} holds Git's index lock while it resets`, async () => {
      const { dir } = await repo();
      const run = await prepare(dir);
      await writeFile(join(dir, "b.txt"), "someone else's\n");
      let shutOut = false;
      await run(interleaved(argv => argv.includes(" reset "), async () => { shutOut = await failed(git(dir, "add", "b.txt")); }));
      expect(shutOut).toBe(true);
      expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
    }, 90_000);
  }
});

describe("remote addresses are shown without secrets", () => {
  test("no userinfo, query or fragment leaves redact or a compare link", () => {
    for (const [from, to] of [
      ["https://user:tok@h.test/o/r.git?access_token=SECRET#f", "https://h.test/o/r.git"],
      ["fatal: unable to access 'https://h.test/o/r?token=SECRET': 403", "fatal: unable to access 'https://h.test/o/r 403"],
      ["ssh://git@h.test:22/o/r#SECRET", "ssh://h.test:22/o/r"],
      ["git@h.test:o/r.git?key=SECRET", "h.test:o/r.git"],
      // An SSH alias has no dot in its host.
      ["alias:o/r.git?key=SECRET#f", "alias:o/r.git"],
    ]) expect(redact(from!)).toBe(to!);
    expect(compareUrl("https://github.com/o/r.git?access_token=SECRET", "topic")).toBe("https://github.com/o/r/compare/topic?expand=1");
  });
});

describe("secrets in free text", () => {
  for (const mark of ["'", '"', "\\", "`", ">"]) {
    test(`a ${mark} before the token does not end the address`, () => {
      for (const address of [
        `https://h.test/r?x=a${mark}&access_token=SECRET`,
        `https://user:pa${mark}SECRET@h.test/r`,
        `ssh://u${mark}SECRET@h.test/r`,
        `git@h.test:o/r?x=a${mark}&t=SECRET`,
        `alias:o/r#a${mark}SECRET`,
      ]) {
        expect(redact(address)).not.toContain("SECRET");
        if (!address.startsWith("alias")) expect(redact(`fatal: unable to access '${address}/': 403\nnext`)).not.toContain("SECRET");
      }
    });
  }

  test("a password with a slash or question mark is not shown", () => {
    for (const address of ["https://u:pa/SECRET@h.test/r", "https://u:pa?SECRET@h.test/r", "https://u:123/SECRET@h.test/r", "https://u:123?SECRET@h.test/r", "https://h.test:8443/r?token=abc@SECRET", "https://u:12@3/SECRET@h.test/r", "https://u:pa/x@h.test/r?t=a@SECRET"]) {
      expect(redact(address)).not.toContain("SECRET");
    }
    expect(redact("https://h.test:8443/o/r.git")).toBe("https://h.test:8443/o/r.git");
  });

  test("long output is cleaned in linear time", () => {
    for (const [size, limit] of [[64 * 1024, 100], [1024 * 1024, 1000]] as const) {
      for (const unit of ["a", "a.", "a:", "a@", "a://", "]:"]) {
        const text = unit.repeat(size / unit.length);
        const start = performance.now();
        redact(text);
        const took = performance.now() - start;
        expect([unit, size, took < limit]).toEqual([unit, size, true]);
      }
    }
  }, 600_000);
});

describe("J-WS-git-deliver: the staged list after a commit", () => {
  const hook = async (dir: string, script: string) => {
    await writeFile(join(dir, ".git", "hooks", "pre-commit"), `#!/bin/sh\n${script}\n`);
    await chmod(join(dir, ".git", "hooks", "pre-commit"), 0o755);
  };
  const commitA = async (dir: string) => {
    await writeFile(join(dir, "a.txt"), "mine\n");
    return gitCommit(localExecutionWorld(), dir, await listed(dir, ["a.txt"]), "Mine");
  };

  test("a file a hook adds follows the commit", async () => {
    const { dir } = await repo();
    await hook(dir, "echo formatted > b.txt\ngit add b.txt");
    const result = await commitA(dir);
    expect(result.ok && result.notes?.join(" ")).toContain("a file you did not select into this commit: b.txt");
    expect(await git(dir, "status", "--porcelain")).toBe("");
  }, 90_000);

  for (const [name, path, script] of [
    ["a file a hook adds", "b.txt", "echo theirs > b.txt\nenv -u GIT_INDEX_FILE git add b.txt\necho formatted > b.txt\ngit add b.txt"],
    ["a chosen file", "a.txt", "echo theirs > a.txt\nenv -u GIT_INDEX_FILE git add a.txt"],
  ] as const) {
    test(`what was staged separately for ${name} is left and named`, async () => {
      const { dir } = await repo();
      await hook(dir, script);
      const result = await commitA(dir);
      expect(await git(dir, "show", `:${path}`)).toBe("theirs");
      expect(result.ok && result.notes?.join(" ")).toContain(path);
    }, 90_000);
  }
});

/** A world whose shell runs `act` once, just before the first command of a script that matches. */
function meanwhile(match: string, act: string, argv: (argv: readonly string[]) => readonly string[] = same => same): ExecutionWorldProvider {
  const local = localExecutionWorld();
  return {
    ...local,
    process: {
      exec: async (spec, options) => {
        if (spec.argv[0] !== "bash" || !spec.argv[2]!.includes("cat-file blob \"$1\"")) return local.process.exec(spec, options);
        const setup = join(await temp(), "setup.sh");
        await writeFile(setup, `done=\ntrap 'if [ -z "$done" ]; then case $BASH_COMMAND in ${match}) done=1; ${act};; esac; fi' DEBUG\n`);
        return local.process.exec({ ...spec, argv: [...argv(spec.argv)], env: { BASH_ENV: setup } }, options);
      },
    },
  };
}

describe("J-WS-git-deliver: undo writes only where it created", () => {
  const discarded = async (dir: string, path: string) => {
    await writeFile(join(dir, path), "discarded\n");
    await chmod(join(dir, path), 0o755);
    return (await gitDiscard(localExecutionWorld(), dir, await listed(dir, [path]))).ref;
  };

  test("a file swapped for a link while it is written is not followed", async () => {
    const { dir } = await repo();
    const outside = join(await temp(), "outside");
    await writeFile(outside, "not ours\n");
    const ref = await discarded(dir, "n.txt");
    const world = meanwhile(`"git cat-file blob"*`, `rm -f n.txt; ln -s ${outside} n.txt`);
    await messageOf(gitRestore(world, dir, ref));
    expect(await read(outside)).toBe("not ours\n");
    expect((await stat(outside)).mode & 0o111).toBe(0);
  }, 90_000);

  test("a folder swapped for a link is not followed", async () => {
    const { dir } = await repo();
    const outside = await temp();
    await mkdir(join(dir, "d"));
    await writeFile(join(dir, "d", "keep"), "k\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-m", "Folder");
    const ref = await discarded(dir, "d/n.txt");
    const world = meanwhile(`"exec 3>"*|": >"*|*"! -e"*`, `mv d d.moved; ln -s ${outside} d`);
    await messageOf(gitRestore(world, dir, ref));
    expect(await read(join(outside, "n.txt"))).toBeUndefined();
  }, 90_000);

  test("without /proc the bytes come back and the person is told about the permission", async () => {
    const { dir } = await repo();
    const ref = await discarded(dir, "n.txt");
    const world = meanwhile("nothing", "true", argv => argv.map(arg => arg === "/proc/self/fd" ? "/nowhere" : arg));
    const result = await gitRestore(world, dir, ref);
    expect(await read(join(dir, "n.txt"))).toBe("discarded\n");
    expect(result.notes?.join(" ")).toContain("executable");
  }, 90_000);

  test("undo refuses a list of files that was cut", async () => {
    const { dir } = await repo();
    const ref = await discarded(dir, "n.txt");
    const local = localExecutionWorld();
    for (const command of ["diff-tree", "ls-files"]) {
      const world: ExecutionWorldProvider = {
        ...local,
        process: { exec: async (spec, options) => {
          const result = await local.process.exec(spec, options);
          return spec.argv.includes(command) ? { ...result, truncated: true } as typeof result : result;
        } },
      };
      expect(await messageOf(gitRestore(world, dir, ref))).toContain("too much to read");
    }
    expect(await read(join(dir, "n.txt"))).toBeUndefined();
  }, 90_000);
});

describe("git review parsing", () => {
  test("porcelain v2: conflicts, renames and a subfolder prefix", () => {
    const record = ["# branch.head main", "1 .M N... 100644 100644 100644 a b sub/a b.txt", "2 R. N... 100644 100644 100644 a b R100 sub/new", "sub/old", "u UU N... 100644 100644 100644 100644 a b c sub/c", "? elsewhere"].join("\0");
    expect(parseStatus(`${record}\0`, "sub/").entries.map(entry => [entry.path, entry.state, entry.orig])).toEqual([
      ["a b.txt", "modified", undefined], ["new", "renamed", "old"], ["c", "conflicted", undefined],
    ]);
  });

  test("compare URLs only for GitHub, and no credentials in output", () => {
    expect(compareUrl("https://x-token@github.com/o/r.git", "a/b c")).toBe("https://github.com/o/r/compare/a/b%20c?expand=1");
    expect(compareUrl("ssh://git@github.com/o/r", "m")).toBe("https://github.com/o/r/compare/m?expand=1");
    expect(compareUrl("https://gitlab.com/o/r.git", "m")).toBeUndefined();
    expect(compareUrl("https://github.com.evil.example/o/r", "m")).toBeUndefined();
    expect(redact("fatal: https://user:secret@host/r.git")).toBe("fatal: https://host/r.git");
  });
});

describe("J-WS-git-deliver: programs a repository's own settings name", () => {
  test("nothing runs until the person agrees to exactly these programs", async () => {
    const { dir, workspaceId } = await repo();
    const marker = join(await temp(), "ran");
    await gitIn(dir, ["config", "filter.mark.clean", `touch '${marker}'; cat`]);
    await writeFile(join(dir, ".git", "info", "attributes"), "*.txt filter=mark\n");
    await writeFile(join(dir, "new.txt"), "new\n");
    type Asked = { repository: boolean; programs: { id: string; commands: string[] } };
    const asked = await call<Asked>("workspace.git.status", { workspaceId });
    expect(asked).toMatchObject({ repository: false, programs: { commands: [expect.stringContaining("filter.mark.clean")] } });
    expect(await refusal("workspace.git.diff", { workspaceId, path: "new.txt" })).toContain("run programs");
    expect(existsSync(marker)).toBe(false);

    const agreed = { workspaceId, programs: asked.programs.id };
    expect(file(await call<Status>("workspace.git.status", agreed), "new.txt")).toBeDefined();
    expect(existsSync(marker)).toBe(true);
    // Another program is another question.
    await gitIn(dir, ["config", "filter.mark.clean", "cat"]);
    expect((await call<Asked>("workspace.git.status", agreed)).repository).toBe(false);
  }, 90_000);

  test("reading does not enter a submodule, whose settings are its own", async () => {
    const { dir, workspaceId } = await repo();
    const { dir: inner } = await repo();
    await gitIn(dir, ["-c", "protocol.file.allow=always", "submodule", "add", inner, "sub"]);
    await gitIn(dir, ["commit", "-m", "Sub"]);
    const marker = join(await temp(), "ran");
    await gitIn(join(dir, "sub"), ["config", "filter.mark.clean", `touch '${marker}'; cat`]);
    await writeFile(join(dir, ".git", "modules", "sub", "info", "attributes"), "*.txt filter=mark\n");
    await writeFile(join(dir, "sub", "a.txt"), "ONE\ntwo\n");
    await writeFile(join(dir, "a.txt"), "mine\n");
    const listed = await status(workspaceId);
    expect(listed.files.map(entry => entry.path)).toEqual(["a.txt"]);
    await call("workspace.git.diff", { workspaceId, path: "a.txt" });
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  test("a workspace folder with a line break in its name works, and an unanswered question about its settings stops Git", async () => {
    const { dir } = await repo();
    const odd = join(dir, "a\nb");
    await mkdir(odd);
    await writeFile(join(odd, "x.txt"), "one\n");
    await gitIn(dir, ["add", "-A"]);
    await gitIn(dir, ["commit", "-m", "Odd"]);
    await writeFile(join(odd, "x.txt"), "two\n");
    const { workspaceId } = await call<{ workspaceId: string }>("workspace.select", { path: odd });
    await booted.app.runtime.idle();
    const { ref } = await call<{ ref: string }>("workspace.git.discard", { workspaceId, files: await shown(workspaceId, ["x.txt"]) });
    expect(await readFile(join(odd, "x.txt"), "utf8")).toBe("one\n");
    await call("workspace.git.discard", { workspaceId, undo: ref });
    expect(await readFile(join(odd, "x.txt"), "utf8")).toBe("two\n");

    await writeFile(join(dir, ".git", "config"), "[broken\n");
    expect(await status(workspaceId)).toMatchObject({ repository: false, reason: expect.stringContaining("could not say where") });
  }, 90_000);

  test("undo reports a file Git could not write beside one that was written again", async () => {
    const { createFiles } = await import("../src/workbench/gitReview.ts");
    const said = (stderr: string, paths = ["a", "x/a", "b"]) => createFiles(async () => ({ ok: false, exitCode: 128, stdout: "", stderr, truncated: false }), "x/", paths);
    expect(await said("x/a already exists, no checkout\n")).toEqual([expect.stringContaining("'a'")]);
    expect(await said("x/a already exists, no checkout\nx/x/a already exists, no checkout\n")).toHaveLength(2);
    expect(await said("x/c\nd already exists, no checkout\n", ["c\nd"])).toEqual([expect.stringContaining("'c\nd'")]);
    const deep = await createFiles(async args => ({ ok: false, exitCode: 1, stdout: "", stderr: `a\nb/${args.at(-1)} already exists, no checkout\n`, truncated: false }), "a\nb/", ["x", "y"]);
    expect(deep).toEqual([expect.stringContaining("'x'"), expect.stringContaining("'y'")]);
    // A name that reads like Git's words about two other files is asked about on its own.
    const odd = "a already exists, no checkout\nx/b";
    const asked: string[][] = [];
    const notes = await createFiles(async args => {
      asked.push(args.slice(4));
      return args.includes(odd) ? { ok: true, exitCode: 0, stdout: "", stderr: "", truncated: false }
        : { ok: false, exitCode: 1, stdout: "", stderr: "x/a already exists, no checkout\nx/b already exists, no checkout\n", truncated: false };
    }, "x/", ["a", "b", odd]);
    expect(asked).toEqual([["a", "b"], [odd]]);
    expect(notes).toHaveLength(2);
    await expect(said("x/a already exists, no checkout\nfatal: b: smudge filter mark failed\n")).rejects.toThrow("smudge filter mark failed");
  });
});
