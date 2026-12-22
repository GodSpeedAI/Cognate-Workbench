// Journey J-WS-git-deliver: the person reviews, commits, discards, pushes and opens a pull request
// against a real repository with a bare remote. A fake `gh` on PATH stands in for GitHub.
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { compareUrl, parseStatus, redact } from "../src/workbench/gitReview.ts";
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
const committed = async (dir: string) => (await gitIn(dir, ["show", "--name-only", "--format=", "HEAD"])).trim().split("\n").sort();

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
      expect(await refusal("workspace.git.discard", { workspaceId, paths: [path] })).toMatch(reason);
      expect(await refusal("workspace.git.commit", { workspaceId, paths: [path], message: "m" })).toMatch(reason);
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
    const result = await call<{ ok: boolean; subject: string }>("workspace.git.commit", { workspaceId, paths: ["a.txt", "new file ü.txt"], message: "Two of them" });
    expect(result).toMatchObject({ ok: true, subject: "Two of them" });
    expect(await gitIn(dir, ["-c", "core.quotepath=false", "show", "--name-only", "--format=", "HEAD"])).toBe("a.txt\nnew file ü.txt\n");
    expect((await gitIn(dir, ["diff", "--cached", "--name-only"])).trim()).toBe("b.txt");
    expect((await status(workspaceId)).ahead).toBe(1);
  }, 90_000);

  test("commits a rename and a deletion", async () => {
    const { dir, workspaceId } = await repo();
    await gitIn(dir, ["mv", "a.txt", "moved.txt"]);
    await rm(join(dir, "b.txt"));
    expect(await call("workspace.git.commit", { workspaceId, paths: ["moved.txt", "b.txt"], message: "Move" })).toMatchObject({ ok: true });
    expect((await status(workspaceId)).files).toEqual([]);
    expect((await gitIn(dir, ["ls-files"])).trim()).toBe("moved.txt");
  }, 90_000);

  test("refuses an empty message, no paths and a conflicted file", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "changed\n");
    expect(await refusal("workspace.git.commit", { workspaceId, paths: ["a.txt"], message: "  " })).toMatch(/commit message/);
    expect(await refusal("workspace.git.commit", { workspaceId, paths: [], message: "m" })).toMatch(/at least one file/);
    await gitIn(dir, ["commit", "-am", "ours"]);
    await gitIn(dir, ["switch", "-c", "other", "HEAD~1"]);
    await writeFile(join(dir, "a.txt"), "theirs\n");
    await gitIn(dir, ["commit", "-am", "theirs"]);
    await gitIn(dir, ["merge", "main"]).catch(() => undefined);
    expect(file(await status(workspaceId), "a.txt")?.state).toBe("conflicted");
    expect(await refusal("workspace.git.commit", { workspaceId, paths: ["a.txt"], message: "m" })).toMatch(/unresolved conflict/);
    expect(await refusal("workspace.git.discard", { workspaceId, paths: ["a.txt"] })).toMatch(/unresolved conflict/);
  }, 90_000);

  test("a failing hook returns its output and leaves the files as they were", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint: tabs are not allowed' >&2\nexit 1\n");
    await chmod(join(dir, ".git", "hooks", "pre-commit"), 0o755);
    await writeFile(join(dir, "new.txt"), "n\n");
    const result = await call<{ ok: boolean; output: string }>("workspace.git.commit", { workspaceId, paths: ["new.txt"], message: "m" });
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
    expect(await call("workspace.git.commit", { workspaceId, taskId, paths: ["a.txt"], message: "In checkout" })).toMatchObject({ ok: true });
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
    const discarded = await call<{ ref: string }>("workspace.git.discard", { workspaceId, paths });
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
    const { ref } = await call<{ ref: string }>("workspace.git.discard", { workspaceId, paths: ["b.txt"] });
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
    expect(await refusal("workspace.git.discard", { workspaceId, paths: ["a.txt"] })).toMatch(/file and a folder/);
    expect(await readFile(join(dir, "a.txt", "inside"), "utf8")).toBe("only copy\n");
  }, 90_000);

  test("will not undo over a later commit or an ignored file", async () => {
    const { dir, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "old idea\n");
    await writeFile(join(dir, "note.txt"), "old note\n");
    const first = await call<{ ref: string }>("workspace.git.discard", { workspaceId, paths: ["a.txt"] });
    const second = await call<{ ref: string }>("workspace.git.discard", { workspaceId, paths: ["note.txt"] });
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
    expect(await refusal("workspace.git.commit", { workspaceId, paths: ["moved.txt"], message: "m" })).toMatch(/choose it together/);
    expect(await call("workspace.git.commit", { workspaceId, paths: ["moved.txt", "a.txt"], message: "m" })).toMatchObject({ ok: true });
  }, 90_000);
});

describe("J-WS-git-deliver: push and pull request", () => {
  test("pushes to the upstream, sets one for a new branch, and never forces", async () => {
    const { dir, bare, workspaceId } = await repo();
    await writeFile(join(dir, "a.txt"), "mine\n");
    await call("workspace.git.commit", { workspaceId, paths: ["a.txt"], message: "Mine" });
    expect(await call("workspace.git.push", { workspaceId })).toMatchObject({ ok: true, remote: "origin", branch: "main", upstreamSet: false });
    expect((await gitIn(bare, ["log", "-1", "--format=%s", "main"])).trim()).toBe("Mine");

    await gitIn(dir, ["switch", "-c", "feature/x"]);
    expect(await call("workspace.git.push", { workspaceId })).toMatchObject({ ok: true, upstreamSet: true });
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
    await call("workspace.git.commit", { workspaceId, paths: ["b.txt"], message: "Diverged" });
    const rejected = await call<{ ok: boolean; reason: string; message: string }>("workspace.git.push", { workspaceId });
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toMatch(/Pull them first/);
    expect(rejected.message).toMatch(/rejected/);
    expect((await gitIn(bare, ["log", "-1", "--format=%s", "feature/x"])).trim()).toBe("Theirs");
  }, 120_000);

  test("creates a pull request with gh, returns an existing one, and explains a signed-out or missing gh", async () => {
    const { dir, workspaceId } = await repo();
    await gitIn(dir, ["switch", "-c", "topic"]);
    expect(await call("workspace.git.pullRequest", { workspaceId, title: "T" })).toMatchObject({ ok: false, reason: "Push the branch first." });
    await call("workspace.git.push", { workspaceId });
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
      expect(await call<unknown>("workspace.git.pullRequest", { workspaceId, title: "T" })).toEqual({
        ok: false, reason: "gh is signed out. Run gh auth login in a terminal.", compareUrl: "https://github.com/acme/widgets/compare/topic?expand=1",
      });
      await rm(join(bin, "signed-out"));
      expect(await call<unknown>("workspace.git.pullRequest", { workspaceId, title: "Add $(widgets)", body: "-x body", draft: true }))
        .toEqual({ ok: true, url: "https://github.com/acme/widgets/pull/7", existing: false });
      expect((await readFile(state, "utf8")).split("\n")).toEqual(["pr", "create", "--head=topic", "--title=Add $(widgets)", "--body=-x body", "--draft", ""]);
      expect(await call("workspace.git.pullRequest", { workspaceId, title: "Again" })).toMatchObject({ ok: true, existing: true });

      // A PATH with git but no gh.
      const only = await temp();
      await symlink(Bun.which("git", { PATH: path ?? "" })!, join(only, "git"));
      process.env.PATH = only;
      expect(await call("workspace.git.pullRequest", { workspaceId, title: "T" })).toMatchObject({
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
      "workspace.git.commit": { workspaceId, paths: ["a.txt"], message: "agent" },
      "workspace.git.discard": { workspaceId, paths: ["a.txt"] },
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
    expect(redact("fatal: https://user:secret@host/r.git")).toBe("fatal: https://***@host/r.git");
  });
});
