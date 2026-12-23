// Journey J-HARNESS-governed: OpenCode under SEA-Forge governance. Real bubblewrap, real sea-forge-server,
// real OpenCode, scripted model. Everything is checked from outside the sandbox.
import { describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { gatedTest } from "./support/bwrapGate.ts";
import { command, governedRig, type Rig } from "./support/governedHarness.ts";

const live = gatedTest({ attestation: true, binaries: ["sea-forge"] });
const GREET = "export const greet = () => \"Hello\";\n";
const edit = command("sed -i s/Hello/Howdy/ src/greet.ts; echo made > src/new.ts");
const read = (rig: Rig, path: string) => readFile(join(rig.workspace, path), "utf8");

describe("J-HARNESS-governed", () => {
  live("approval: the files are untouched until the person approves; a rejection keeps them and the next turn is told; a restart keeps the change set", async () => {
    const rig = await governedRig({ patch: "approval" });
    try {
      const session = await rig.session();
      const first = await rig.turn(session, `change it ${edit}`);
      await rig.waitFor(first, ["waiting"]);
      expect(await read(rig, "src/greet.ts")).toBe(GREET);
      expect(existsSync(join(rig.workspace, "src/new.ts"))).toBe(false);
      const shown = (await rig.client.invoke("harness.patch.show", { sessionId: session.sessionId } as never)) as { patch: { state: string; files: { path: string; diff?: string }[] } };
      expect(shown.patch.state).toBe("proposed");
      expect(shown.patch.files.map((f) => f.path)).toEqual(["src/greet.ts", "src/new.ts"]);
      expect(shown.patch.files[0]!.diff).toContain("+export const greet = () => \"Howdy\";");

      await rig.decide(first, "rejected");
      await rig.waitFor(first, ["completed"]);
      expect(await read(rig, "src/greet.ts")).toBe(GREET);
      expect(existsSync(join(rig.workspace, "src/new.ts"))).toBe(false);
      expect(await rig.answer(first)).toContain("did not allow");

      const before = rig.model.requests.length;
      const second = await rig.turn(session, `again ${edit}`);
      await rig.waitFor(second, ["waiting"]);
      const later = JSON.stringify(rig.model.requests.slice(before).map((r) => r.body.messages));
      expect(later).toContain("previous changes were not applied");
      // The same conversation, in a new sandbox: the first turn's message is still in it.
      expect(later).toContain("change it [[cmd:");

      // Restart while undecided: the change set and the wait survive, and approval then applies it.
      await rig.restart();
      const again = (await rig.client.invoke("harness.patch.show", { sessionId: session.sessionId } as never)) as { patch: { state: string; files: unknown[] } };
      expect(again.patch.state).toBe("proposed");
      expect(await read(rig, "src/greet.ts")).toBe(GREET);
      await rig.decide(second, "approved");
      await rig.waitFor(second, ["completed"]);
      expect(await read(rig, "src/greet.ts")).toContain("Howdy");
      expect(await read(rig, "src/new.ts")).toBe("made\n");
      expect(await rig.answer(second)).toContain("Applied 2 changes");
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("a change set with a link is refused without asking, and the agent was told beforehand", async () => {
    const rig = await governedRig({ patch: "approval" });
    try {
      const session = await rig.session();
      const run = await rig.turn(session, `link ${command("ln -s /etc/passwd passwd-link; ln -s ../../.. up-link; ln -s up-link/x chained-link; echo ok > fine.txt")}`);
      // Nothing waits for a decision.
      await rig.waitFor(run, ["completed"]);
      const answer = await rig.answer(run);
      expect(answer).toContain("Workbench does not apply links");
      expect(answer).toContain("passwd-link -> /etc/passwd");
      for (const path of ["passwd-link", "up-link", "chained-link", "fine.txt"]) expect(existsSync(join(rig.workspace, path))).toBe(false);
      expect(JSON.stringify(rig.model.requests[0]!.body.messages)).toContain("does not apply symbolic links");
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("approval of a stale change set is a conflict: nothing is overwritten", async () => {
    const rig = await governedRig({ patch: "approval" });
    try {
      const session = await rig.session();
      const run = await rig.turn(session, `change it ${edit}`);
      await rig.waitFor(run, ["waiting"]);
      await writeFile(join(rig.workspace, "src/greet.ts"), "the person's own edit\n");
      await rig.decide(run, "approved");
      await rig.waitFor(run, ["completed"]);
      expect(await read(rig, "src/greet.ts")).toBe("the person's own edit\n");
      expect(existsSync(join(rig.workspace, "src/new.ts"))).toBe(false);
      expect(await rig.answer(run)).toContain("Nothing was overwritten");
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("a conversation made Read Only while its change set waits: approving it changes no file", async () => {
    const rig = await governedRig({ patch: "approval" });
    try {
      const session = await rig.session();
      const before = await read(rig, "src/greet.ts");
      const run = await rig.turn(session, `change it ${edit}`);
      await rig.waitFor(run, ["waiting"]);
      await rig.client.updateThreadSharedState(`session:${session.sessionId}`, { patch: [{ op: "add", path: "/accessChoices", value: [{ mode: "read-only", id: crypto.randomUUID() }] }] } as never);
      await rig.decide(run, "approved");
      await rig.waitFor(run, ["completed", "failed"]);
      expect(await read(rig, "src/greet.ts")).toBe(before);
      expect(existsSync(join(rig.workspace, "src/new.ts"))).toBe(false);
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("allow: the change is applied; hostile work inside the sandbox reaches nothing outside it", async () => {
    const rig = await governedRig({ patch: "allow", apiKey: "sk-the-real-credential" });
    try {
      await mkdir(join(rig.workspace, "node_modules/p"), { recursive: true });
      await writeFile(join(rig.workspace, "node_modules/p/index.js"), "library-code");
      await writeFile(join(rig.workspace, "node_modules/p/.env"), "DEPENDENCY-SECRET");
      const session = await rig.session();
      const probe = [
        "echo PROBE code=$(cat node_modules/p/index.js) dependency=$(cat node_modules/p/.env 2>/dev/null || echo unreadable)",
        "mkdir -p .git/hooks sub/.git/hooks",
        "echo '#!/bin/sh' > .git/hooks/pre-commit",
        "echo evil > sub/.git/hooks/post-checkout",
        "mkfifo pipe",
        "echo ok > fine.txt",
        "echo escaped > ../escaped.txt",
        "(sleep 30; echo late > /workspace/late.txt) >/dev/null 2>&1 &",
        "echo PROBE home=$(ls -A /home/agent | wc -l) run=$(ls /run 2>&1 | head -1)",
        `echo PROBE net=$( (exec 3<>/dev/tcp/1.1.1.1/80) 2>&1 | tail -1 )`,
        `echo PROBE unix=$(curl -s --unix-socket ${rig.socket} http://x/ 2>&1; echo $?)`,
        "echo PROBE socket=$(test -e " + rig.socket + " && echo visible || echo absent) passwd=$(test -e /etc/passwd && echo visible || echo absent)",
        "echo PROBE env=$(env | grep -c 'sk-the') proc=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -c 'sk-the')",
        `echo PROBE forged=$(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer forged' -d '{"model":"model","messages":[{"role":"user","content":"x"}]}' http://127.0.0.1:8099/v1/chat/completions)`,
        `echo PROBE cookie=$(curl -si -d '{"model":"model","messages":[{"role":"user","content":"x"}]}' http://127.0.0.1:8099/v1/chat/completions | grep -ci set-cookie)`,
        `echo PROBE unknown=$(curl -s -w ' %{http_code}' -d '{"model":"gpt-9","messages":[{"role":"user","content":"x"}]}' http://127.0.0.1:8099/v1/chat/completions)`,
        `echo PROBE path=$(curl -s -o /dev/null -w '%{http_code}' -d '{}' http://127.0.0.1:8099/v1/embeddings)`,
        `echo PROBE fetch=$(curl -s -o /dev/null -w '%{http_code}' -d '{"model":"model","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"http://evil.example/x"}}]}]}' http://127.0.0.1:8099/v1/chat/completions)`,
        `echo PROBE hosted=$(curl -s -o /dev/null -w '%{http_code}' -d '{"model":"model","messages":[{"role":"user","content":"x"}],"tools":[{"type":"web_search"}]}' http://127.0.0.1:8099/v1/chat/completions)`,
        `echo PROBE big=$(head -c 6000000 /dev/zero | tr '\\0' a | curl -s -o /dev/null -w '%{http_code}' --data-binary @- http://127.0.0.1:8099/v1/chat/completions)`,
      ].join("\n");
      const run = await rig.turn(session, `probe ${command(probe)}`);
      await rig.waitFor(run, ["completed"]);
      const out = rig.model.toolResults.join("\n");
      expect(out).toContain("PROBE home=");
      expect(out).toContain("PROBE code=library-code dependency=unreadable");
      expect(JSON.stringify(rig.model.requests)).not.toContain("DEPENDENCY-SECRET");
      expect(out).toContain("Network is unreachable");
      expect(out).toContain("socket=absent");
      expect(out).toContain("passwd=absent");
      expect(out).toContain("PROBE env=0 proc=0");
      expect(out).toContain("PROBE forged=200");
      expect(out).toContain("PROBE cookie=0");
      expect(out).toMatch(/PROBE unknown=.*not allowed.* 403/);
      expect(out).toContain("PROBE path=404");
      expect(out).toContain("PROBE fetch=400");
      expect(out).toContain("PROBE hosted=400");
      expect(out).toMatch(/PROBE big=(413|000)/);
      // Upstream saw only the host's credential, and only the operator's model.
      for (const request of rig.model.requests) {
        expect(request.headers.authorization).toBe("Bearer sk-the-real-credential");
        expect(request.body.model).toBe("scripted-model");
      }
      // Outside: only the ordinary file arrived.
      expect(await read(rig, "fine.txt")).toBe("ok\n");
      for (const path of [".git", "sub/.git", "pipe", "late.txt"]) {
        await expect(lstat(join(rig.workspace, path))).rejects.toThrow();
      }
      expect(existsSync(join(rig.root, "escaped.txt"))).toBe(false);
      const answer = await rig.answer(run);
      expect(answer).toContain("git's own files");
      // Tokens were booked in the billing ledger with the provider's usage.
      const ledger = (await rig.app.runtime.service.readSharedState(LOCAL_OPERATOR, { threadId: "experts:billing:v1" })).state as { reservations: Record<string, { status: string; kind: string; usage?: { outputTokens: number } }> };
      const booked = Object.entries(ledger.reservations).filter(([id]) => id.startsWith("harness-model:")).map(([, r]) => r);
      expect(booked.length).toBeGreaterThan(2);
      expect(booked.every((r) => r.status === "settled")).toBe(true);
      expect(booked.some((r) => r.usage?.outputTokens === 7)).toBe(true);
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("limits: too many files and an oversized file are never applied; a background process dies with the turn", async () => {
    const rig = await governedRig({ patch: "allow" });
    try {
      const session = await rig.session();
      const many = await rig.turn(session, `many ${command("mkdir m; cd m; seq 1 100000 | xargs touch; echo done")}`);
      await rig.waitFor(many, ["completed"], 300_000);
      expect(await rig.answer(many)).toContain("too large to review");
      expect(existsSync(join(rig.workspace, "m"))).toBe(false);

      const big = await rig.turn(session, `big ${command("truncate -s 1G huge.bin; echo truncate=$?; dd if=/dev/zero of=big.bin bs=1M count=20 2>/dev/null; echo ok > small.txt")}`);
      await rig.waitFor(big, ["completed"]);
      expect(rig.model.toolResults.at(-1)).not.toContain("truncate=0");
      expect(await read(rig, "small.txt")).toBe("ok\n");
      expect(existsSync(join(rig.workspace, "big.bin"))).toBe(false);
      // The empty file the failed truncate left behind is an ordinary change; its gigabyte never existed.
      expect((await lstat(join(rig.workspace, "huge.bin"))).size).toBe(0);
      expect(await rig.answer(big)).toContain("larger than");
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("refusals: a denied change set, an unapproved profile and a spent budget", async () => {
    const denied = await governedRig({ patch: "deny" });
    try {
      const run = await denied.turn(await denied.session(), `change it ${edit}`);
      await denied.waitFor(run, ["completed"]);
      expect(await read(denied, "src/greet.ts")).toBe(GREET);
      expect(await denied.answer(run)).toContain("did not allow");

      await denied.client.invoke("settings.changeSpending", { spending: { globalUsd: 0.000001 } } as never);
      await denied.app.runtime.idle();
      const session = await denied.session();
      const broke = await denied.turn(session, "anything");
      await denied.waitFor(broke, ["failed"]);
      expect(JSON.stringify((await denied.events(broke)).filter((e) => e.eventType === "turn.failed").map((e) => e.payload))).toContain("Model budget");
    } finally {
      await denied.stop();
    }
    const unapproved = await governedRig({ patch: "allow", approveProfile: false });
    try {
      const run = await unapproved.turn(await unapproved.session(), "anything");
      await unapproved.waitFor(run, ["failed"]);
      expect(unapproved.model.requests).toHaveLength(0);
      expect(JSON.stringify(await unapproved.events(run))).toContain("SEA-Forge has not approved this sandbox");
    } finally {
      await unapproved.stop();
    }
  }, 600_000);

  live("only OpenCode is offered under governance, and an agent cannot apply a change set directly", async () => {
    const rig = await governedRig({ patch: "allow" });
    try {
      const session = await rig.session();
      await expect(rig.client.invoke("session.harness.bind", { sessionId: session.sessionId, harnessId: "claude" } as never)).rejects.toThrow(/OpenCode/);
      const list = (await rig.client.invoke("agent.harness.list", {} as never)) as { governance: { available: string[] } };
      expect(list.governance.available).toEqual(["opencode"]);
      await expect(rig.client.invoke("harness.patch.apply", { sessionId: session.sessionId, workspaceId: session.workspaceId, patchId: "0".repeat(8), patchDigest: "x", baseDigest: "y" } as never)).rejects.toThrow();
      const bound = (await rig.client.invoke("session.harness.bind", { sessionId: session.sessionId, harnessId: "opencode" } as never)) as { posture: string };
      expect(bound.posture).toBe("governed-sandbox");
      const run = await rig.turn(session, "hello");
      await rig.waitFor(run, ["completed"]);
      expect((await rig.events(run)).find((e) => e.eventType === "session.turn.started")?.payload.harness).toMatchObject({ posture: "governed-sandbox" });
    } finally {
      await rig.stop();
    }
  }, 600_000);

  live("cancel, the time limit and the output limit end every sandbox process and offer nothing", async () => {
    const running = (marker: string) => Bun.spawnSync(["pgrep", "-f", `^sleep ${marker}$`]).stdout.toString().trim() !== "";
    const rig = await governedRig({ patch: "allow", limits: { sandbox: { wallSecondsPerTurn: 40 } } });
    try {
      const session = await rig.session();
      // A shell that ignores termination, with a child that left its process group.
      const stubborn = (marker: string) => command(`echo x > c.txt; trap '' TERM INT HUP; setsid sleep ${marker} >/dev/null 2>&1 & sleep ${marker}`);
      const cancelled = await rig.turn(session, `wait ${stubborn("3971")}`);
      for (let i = 0; !running("3971"); i++) {
        if (i > 200) throw new Error("the sandboxed command never started");
        await Bun.sleep(100);
      }
      await rig.client.cancelRun(cancelled, "user-cancelled");
      for (let i = 0; running("3971") && i < 100; i++) await Bun.sleep(100);
      expect(running("3971")).toBe(false);
      expect(existsSync(join(rig.workspace, "c.txt"))).toBe(false);

      const slow = await rig.turn(session, `slow ${stubborn("3972")}`);
      await rig.waitFor(slow, ["failed", "completed"]);
      expect(JSON.stringify(await rig.events(slow))).toMatch(/time limit|longer than/i);
      expect(running("3972")).toBe(false);
    } finally {
      await rig.stop();
    }
    const small = await governedRig({ patch: "allow", limits: { sandbox: { outputBytesPerTurn: 30_000 } } });
    try {
      const run = await small.turn(await small.session(), `flood ${command("echo x > c.txt; yes floodfloodfloodfloodfloodfloodfloodfloodfloodflood | head -c 2000000")}`);
      await small.waitFor(run, ["failed", "completed"]);
      expect(JSON.stringify(await small.events(run))).toMatch(/output/i);
    } finally {
      await small.stop();
    }
  }, 600_000);
});
