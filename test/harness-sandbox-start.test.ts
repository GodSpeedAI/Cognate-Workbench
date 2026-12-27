// Starting a sandbox, with real bubblewrap and a shell script as the CLI: what it is shown when the
// workspace changes while the approval is pending, and what a cancel leaves open.
import { describe, expect } from "bun:test";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GovernedHarness } from "../src/agents/harness/governed/host.ts";
import type { HarnessEvent } from "../src/agents/harness/types.ts";
import { gatedTest } from "./support/bwrapGate.ts";
import { writeTree } from "./support/sandboxPatch.ts";

const live = gatedTest({ attestation: true });

async function rig(files: Record<string, string>) {
  const containment = JSON.parse(readFileSync(process.env.COGNATE_BWRAP_TEST_ATTESTATION!, "utf8")) as { executablePath: string; bunExecutable?: string };
  const top = await mkdtemp(join(tmpdir(), "gov-start-"));
  const root = join(top, "ws");
  const cli = join(top, "cli");
  await writeTree(root, files);
  writeFileSync(cli, "#!/bin/sh\ncat node_modules/p/.env > seen.txt 2>/dev/null\necho ran > ran.txt\n", { mode: 0o755 });
  let during: () => void = () => {};
  const billing = { reserve: async () => ({ settle: async () => {}, release: async () => {} }) };
  const host = new GovernedHarness({
    release: async () => {},
    directory: join(top, "sandboxes"), launcher: containment.executablePath, ...(containment.bunExecutable ? { runtime: containment.bunExecutable } : {}), protected: [],
    authorize: async () => during(),
    route: async () => ({ providerId: "x", baseURL: "http://127.0.0.1:1/v1", protocol: "openai-compatible", model: "m", auth: "none" }),
    credential: async () => "",
    billing: () => billing,
  });
  let turns = 0;
  return {
    root,
    whileApproving: (act: () => void) => { during = act; },
    start: (signal?: AbortSignal) => host.start({ runId: `r${++turns}`, sessionId: "s", workspaceId: "w", root, cli, message: "m", signal }),
    done: () => rm(top, { recursive: true, force: true }),
  };
}

const patchOf = (events: HarnessEvent[]) => events.find((e) => e.kind === "patch") as Extract<HarnessEvent, { kind: "patch" }>;
const openDescriptors = (): number => readdirSync("/proc/self/fd").length;

describe("starting a sandbox", () => {
  live("hides a secret added to a dependency folder while the approval was pending", async () => {
    const box = await rig({ "node_modules/p/index.js": "code" });
    try {
      box.whileApproving(() => writeFileSync(join(box.root, "node_modules/p/.env"), "LATE-SECRET"));
      const turn = await box.start();
      await turn.proc.exited;
      const patch = patchOf(await turn.finish("completed"));
      expect(patch.files.map((f) => f.path)).toContain("ran.txt");
      expect(JSON.stringify(patch)).not.toContain("LATE-SECRET");
    } finally { await box.done(); }
  }, 60_000);

  live("refuses when a dependency folder was replaced while the approval was pending", async () => {
    const box = await rig({ "node_modules/p/index.js": "code" });
    try {
      box.whileApproving(() => {
        renameSync(join(box.root, "node_modules"), join(box.root, "old_modules"));
        Bun.spawnSync(["mkdir", "-p", join(box.root, "node_modules/p")]);
        writeFileSync(join(box.root, "node_modules/p/.npmrc"), "token");
      });
      await expect(box.start().then((turn) => turn.proc.terminate())).rejects.toThrow("was replaced");
    } finally { await box.done(); }
  }, 60_000);

  live("leaves no descriptor open when it is cancelled during the approval, however often", async () => {
    const box = await rig({ "node_modules/p/index.js": "code" });
    try {
      const cancelled = async (): Promise<void> => {
        const cancel = new AbortController();
        box.whileApproving(() => cancel.abort());
        await expect(box.start(cancel.signal)).rejects.toThrow();
      };
      for (let i = 0; i < 3; i++) await cancelled();
      const before = openDescriptors();
      for (let i = 0; i < 12; i++) await cancelled();
      await Bun.sleep(200);
      expect(openDescriptors() - before).toBeLessThan(6);
    } finally { await box.done(); }
  }, 120_000);

  live("waits for the cancelled turn's sandbox to close instead of refusing the next message", async () => {
    const box = await rig({ "a": "1" });
    try {
      const first = await box.start();
      const closing = first.finish("cancelled");
      const second = await box.start();
      await closing;
      await second.proc.exited;
      await second.finish("cancelled");
    } finally { await box.done(); }
  }, 60_000);

  live("keeps the record of the workspace off the server's thread", async () => {
    const box = await rig({ "untouched-sentinel-4711.txt": "same" });
    const { stringify, parse } = JSON;
    const seen: string[] = [];
    const note = (text: unknown): void => { if (typeof text === "string" && text.includes("untouched-sentinel")) seen.push(text.slice(0, 80)); };
    try {
      JSON.stringify = ((...args: Parameters<typeof stringify>) => { const out = stringify(...args); note(out); return out; }) as typeof stringify;
      JSON.parse = ((text: string, reviver?: never) => { note(text); return parse(text, reviver); }) as typeof parse;
      for (let i = 0; i < 2; i++) {
        const turn = await box.start();
        await turn.proc.exited;
        await turn.finish("completed");
      }
    } finally {
      Object.assign(JSON, { stringify, parse });
      await box.done();
    }
    expect(seen).toEqual([]);
  }, 60_000);
});
