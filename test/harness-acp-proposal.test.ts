// What a CLI agent asks to change, as the approval shows it: nothing outside the workspace is read, a
// pipe is never waited on, and every file the request names is listed.
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffLines } from "../src/agents/agentHarness.ts";
import { AcpDriver } from "../src/agents/harness/adapters/acp.ts";
import type { HarnessEvent } from "../src/agents/harness/types.ts";

type Approval = Extract<HarnessEvent, { kind: "approval" }>;

async function workspace(run: (dir: { work: string; outside: string; ask: (toolCall: Record<string, unknown>, earlier?: readonly Record<string, unknown>[]) => Promise<{ events: HarnessEvent[]; approval: Approval; replies: unknown[] }>; later: (update: Record<string, unknown>) => Promise<void> }) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "acp-proposal-"));
  const work = join(base, "work");
  const outside = join(base, "outside");
  await mkdir(work);
  await mkdir(outside);
  await writeFile(join(outside, "private.txt"), "PRIVATE-BYTES\n");
  await writeFile(join(work, "a.txt"), "one\n");
  let current: AcpDriver | undefined;
  const later = async (update: Record<string, unknown>) => { await current!.onFrame({ method: "session/update", params: { sessionId: "s", update } }); };
  const ask = async (toolCall: Record<string, unknown>, earlier: readonly Record<string, unknown>[] = []) => {
    const events: HarnessEvent[] = [];
    const replies: unknown[] = [];
    const io = { write: (frame: unknown) => replies.push(frame), push: (e: HarnessEvent) => events.push(e), fail: (m: string) => { throw new Error(m); }, finish() {} };
    const driver = new AcpDriver({ cwd: work, mode: "ask", message: "go", entry: { label: "OpenCode" } } as never, io as never);
    await driver.onFrame({ id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
    await driver.onFrame({ id: 2, result: { sessionId: "s" } });
    current = driver;
    for (const update of earlier) await later(update);
    events.length = 0;
    replies.length = 0;
    await driver.onFrame({ id: 9, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t", title: "write", kind: "edit", ...toolCall }, options: [{ kind: "allow_once", optionId: "y" }, { kind: "reject_once", optionId: "n" }] } });
    return { events, approval: events.find((e): e is Approval => e.kind === "approval")!, replies };
  };
  try {
    await run({ work, outside, ask, later });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

describe("a proposed edit", () => {
  test("of a path outside the workspace, however it is spelled, is not read", () =>
    workspace(async ({ work, outside, ask }) => {
      await symlink(join(outside, "private.txt"), join(work, "link.txt"));
      await symlink(outside, join(work, "linked"));
      await symlink(join(outside, "not-yet"), join(work, "dangling"));
      for (const path of [join(outside, "private.txt"), "../outside/private.txt", "link.txt", "linked/private.txt", "linked/new.txt"]) {
        const { events, approval } = await ask({ rawInput: { path, content: "new\n" } });
        expect(approval.justification).toContain("Outside the workspace");
        expect(JSON.stringify(events)).not.toContain("PRIVATE-BYTES");
      }
    }), 30_000);

  test("of a link that leads nowhere is declined, as which file it means cannot be told", () =>
    workspace(async ({ work, outside, ask }) => {
      await symlink(join(outside, "not-yet"), join(work, "dangling"));
      const { events, approval } = await ask({ rawInput: { path: "dangling", content: "new\n" } });
      expect(approval).toBeUndefined();
      expect(JSON.stringify(events)).toContain("cannot be told for certain");
    }), 30_000);

  test("of a named pipe is answered without waiting for a writer", () =>
    workspace(async ({ work, ask }) => {
      expect(Bun.spawnSync(["mkfifo", join(work, "pipe")]).exitCode).toBe(0);
      const { approval } = await ask({ rawInput: { path: "pipe", content: "x" } });
      expect(approval.justification).toContain("Not shown here in full: pipe");
      expect(approval.diff).toBeUndefined();
    }), 10_000);

  test("of two files names both and shows both changes", () =>
    workspace(async ({ ask }) => {
      const content = [{ type: "diff", path: "a.txt", oldText: "one\n", newText: "two\n" }, { type: "diff", path: "b.txt", oldText: "", newText: "three\n" }];
      const { approval } = await ask({ locations: [{ path: "a.txt" }, { path: "b.txt" }], content });
      expect(approval.args.files).toBe("a.txt\nb.txt");
      expect(approval.args.file_path).toBeUndefined();
      const shown = diffLines(approval.diff!);
      expect(shown).toContain(" === a.txt");
      expect(shown).toContain(" === b.txt");
      expect(shown).toContain("+three");
      expect(approval.justification).toBe("");
    }));

  test("of many files lists all of them and says which changes are not shown", () =>
    workspace(async ({ ask }) => {
      const names = Array.from({ length: 30 }, (_, i) => `file-${i}.txt`);
      const content = names.map((path) => ({ type: "diff", path, oldText: "", newText: `${"x".repeat(900)}\n` }));
      const { approval } = await ask({ locations: names.map((path) => ({ path })), content });
      expect((approval.args.files as string).split("\n")).toEqual(names);
      expect(approval.justification).toContain("Not shown here in full:");
      for (const name of names) expect(`${approval.diff}\n${approval.justification}`).toContain(name);
    }));

  test("naming more files than can be listed is declined", () =>
    workspace(async ({ ask }) => {
      const locations = Array.from({ length: 1_000 }, (_, i) => ({ path: `file-${i}.txt` }));
      const { approval, replies } = await ask({ locations });
      expect(approval).toBeUndefined();
      expect(JSON.stringify(replies)).toContain('"optionId":"n"');
    }), 60_000);
});

describe("a request whose paths disagree", () => {
  const change = { type: "diff", path: "b.txt", oldText: "", newText: "three\n" };
  const cases: Record<string, Record<string, unknown>> = {
    "arguments name a file the change does not": { rawInput: { path: "a.txt" }, content: [change] },
    "a location the change does not": { locations: [{ path: "a.txt" }, { path: "b.txt" }], content: [change] },
    "a change the locations do not": { locations: [{ path: "a.txt" }], content: [change] },
    "arguments name a file the location does not": { rawInput: { path: "a.txt" }, locations: [{ path: "b.txt" }] },
  };
  for (const [name, toolCall] of Object.entries(cases)) {
    test(`is declined with the reason: ${name}`, () =>
      workspace(async ({ ask }) => {
        const { events, approval, replies } = await ask(toolCall);
        expect(approval).toBeUndefined();
        expect(JSON.stringify(events)).toContain("names different files");
        expect(events.some((e) => e.kind === "tool.started")).toBe(false);
        expect(JSON.stringify(replies)).toContain('"optionId":"n"');
      }));
  }

  test("a path spelled two ways is one file, shown as the change spells it", () =>
    workspace(async ({ work, ask }) => {
      const { approval } = await ask({ rawInput: { path: join(work, "b.txt") }, content: [change] });
      expect(approval.args.file_path).toBe("b.txt");
      expect(approval.args.path).toBeUndefined();
    }));

  test("twenty thousand changes are declined by their number, before they are compared", () =>
    workspace(async ({ ask }) => {
      const content = Array.from({ length: 20_000 }, (_, i) => ({ ...change, path: `f${i}` }));
      const began = performance.now();
      const { events, approval } = await ask({ content });
      expect(approval).toBeUndefined();
      expect(JSON.stringify(events)).toContain("names 20000 files");
      expect(performance.now() - began).toBeLessThan(2000);
    }), 60_000);
});

describe("a call's names are all kept and read as the system reads them", () => {
  const change = { type: "diff", path: "b.txt", oldText: "", newText: "three\n" };

  test("a name announced earlier is not replaced by one worked out later", () =>
    workspace(async ({ ask }) => {
      const { events, approval } = await ask({ locations: [{ path: "b.txt" }], content: [change] }, [{ sessionUpdate: "tool_call", toolCallId: "t", kind: "edit", title: "write", rawInput: { file_path: "a.txt" } }]);
      expect(approval).toBeUndefined();
      expect(JSON.stringify(events)).toContain("names different files");
    }));

  test("a name added while the person is deciding withdraws the request", () =>
    workspace(async ({ ask, later }) => {
      const { approval, replies } = await ask({ locations: [{ path: "b.txt" }], content: [change] });
      expect(approval).toBeDefined();
      await later({ sessionUpdate: "tool_call_update", toolCallId: "t", locations: [{ path: "a.txt" }] });
      expect(JSON.stringify(replies)).toContain('"optionId":"n"');
    }));

  test("\"..\" after a link is not taken for where it started", () =>
    workspace(async ({ work, ask }) => {
      await mkdir(join(work, "sub", "dir"), { recursive: true });
      await symlink(join(work, "sub", "dir"), join(work, "link"));
      const { events, approval } = await ask({ rawInput: { path: "link/../b.txt" }, content: [change] });
      expect(approval).toBeUndefined();
      expect(JSON.stringify(events)).toContain("cannot be told for certain");
    }));
});
