// Setting up the sandbox from the app: what is measured, who may trust it, what gets written, and what stops working
// when the trusted program changes. A shell script stands in for bubblewrap; the real one is E2E-sandbox-first-run.
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { containmentCheck } from "../src/containment/doctor.ts";
import { sandboxHint } from "../src/containment/hints.ts";
import { cveState, installHelp, measureContainment, type MeasureOptions } from "../src/containment/measure.ts";

const roots: string[] = [];
const apps: AppServer[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-setup-")));
  roots.push(root);
  return root;
}

/** Prints `version` when asked, and otherwise succeeds without sandboxing anything. */
async function fakeBwrap(dir: string, version = "bubblewrap 0.12.0"): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "bwrap");
  await writeFile(path, `#!/bin/sh\n[ "$1" = "--version" ] && echo "${version}"\nexit 0\n`);
  await chmod(path, 0o755);
  return path;
}

const noPackage = () => undefined;
const starts = async () => {};
// The stand-ins live in a temporary folder; these tests treat them as the system's own unless they say otherwise.
const options = (bwrap: string): MeasureOptions => ({ candidates: [bwrap], packageInfo: noPackage, probe: starts, systemProtected: async () => true });

async function boot(home: string, bwrap: string) {
  const app = await startServer({ devAuth: true, port: 0, home, containmentMeasure: options(bwrap) });
  apps.push(app);
  return app;
}
const as = (app: AppServer, caller: { actor: { id: string; kind: "user" | "agent" }; tenant: string } = LOCAL_OPERATOR) => {
  const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(caller)), caller });
  return (capability: string, input: unknown = {}) => client.invoke(capability, input as never) as Promise<any>;
};
const shown = (found: { executablePath: string; binarySha256: string; version: string }) => ({ executablePath: found.executablePath, binarySha256: found.binarySha256, version: found.version });
const exists = (path: string) => stat(path).then(() => true, () => false);

test("measure: says plainly why a program cannot be used", async () => {
  const root = await scratch();
  expect(await measureContainment({ platform: "darwin" })).toMatchObject({ usable: false, reason: "Sandboxed editing needs Linux." });
  const missing = await measureContainment({ candidates: [join(root, "none")], osRelease: "ID=ubuntu\n" });
  expect(missing).toMatchObject({ usable: false, reason: expect.stringContaining("not installed") });
  expect(missing.install!.commands.join("\n")).toContain("v0.12.0");

  const old = await fakeBwrap(join(root, "old"), "bubblewrap 0.11.1");
  expect(await measureContainment(options(old))).toMatchObject({ usable: false, cve: "unpatched", reason: expect.stringContaining("too old") });
  const dropped = await measureContainment({ ...options(old), packageInfo: () => ({ name: "bubblewrap", version: "0.11.1-1ubuntu0.3", changelog: "  * Drop the patch for CVE-2026-87766\n  * Fix CVE-2026-87766\n" }) });
  expect(dropped).toMatchObject({ usable: false, cve: "dropped-by-distro" });
  expect(cveState("0.11.1", "  * Fix CVE-2026-87766\n")).toBe("patched-by-distro");

  const good = await fakeBwrap(join(root, "good"));
  const blocked = await measureContainment({ ...options(good), probe: async () => { throw new Error("bwrap: setting up uid map: Permission denied"); } });
  expect(blocked).toMatchObject({ usable: false, reason: expect.stringContaining("user namespaces") });
  expect(blocked.install!.commands.join("\n")).toContain(good);
  // The first usable candidate wins over an unusable earlier one.
  expect(await measureContainment({ ...options(good), candidates: [old, good] })).toMatchObject({ usable: true, executablePath: good });
  expect(installHelp("ID=nobara\nID_LIKE=\"fedora\"\n", "missing").commands).toEqual(["sudo dnf install bubblewrap"]);
});

test("measure: never runs a program that sits in a folder agents can use", async () => {
  const root = await scratch();
  const planted = await fakeBwrap(join(root, "project", "bin"));
  await writeFile(planted, `#!/bin/sh\ntouch ${join(root, "ran")}\necho bubblewrap 0.12.0\n`);
  expect(await measureContainment({ ...options(planted), writableRoots: [join(root, "project")] })).toMatchObject({ usable: false, reason: expect.stringContaining("agents can use") });
  expect(await exists(join(root, "ran"))).toBe(false);
});

test("attest: only what was shown, only by the person, once, and recorded", async () => {
  const root = await scratch();
  const home = join(root, "data");
  const bwrap = await fakeBwrap(join(root, "bin"));
  const app = await boot(home, bwrap);
  const operator = as(app);
  const file = join(home, "containment.json");

  for (const caller of [
    { actor: { id: "wb-agent:x", kind: "agent" as const }, tenant: "local" },
    { actor: { id: "someone", kind: "user" as const }, tenant: "elsewhere" },
  ]) {
    await expect(as(app, caller)("containment.measure")).rejects.toThrow();
    await expect(as(app, caller)("containment.attest", { executablePath: bwrap, binarySha256: "0".repeat(64), version: "bubblewrap 0.12.0" })).rejects.toThrow();
  }

  const found = await operator("containment.measure");
  expect(found).toMatchObject({ usable: true, configured: false, executablePath: bwrap });
  await writeFile(bwrap, `${await readFile(bwrap, "utf8")}# replaced\n`);
  await expect(operator("containment.attest", shown(found))).rejects.toThrow("not the one you were shown");
  expect(await exists(file)).toBe(false);
  expect((await operator("execution.containment.inspect")).configured).toBe(false);

  const again = await operator("containment.measure");
  await operator("containment.attest", shown(again));
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, "utf8")).provenance.binarySha256).toBe(again.binarySha256);
  expect((await operator("execution.containment.inspect")).configured).toBe(true);
  const recorded: any[] = [];
  for await (const event of app.runtime.service.events(LOCAL_OPERATOR, { follow: false })) if (event.eventType === "containment.attested") recorded.push(event.payload);
  expect(recorded).toEqual([expect.objectContaining({ attestedBy: "operator", binarySha256: again.binarySha256, executablePath: bwrap })]);

  await expect(operator("containment.attest", shown(again))).rejects.toThrow("already set up");
});

test("a folder opened read only keeps its identity when it moves into the sandbox, and back", async () => {
  const root = await scratch();
  const project = join(root, "project");
  await mkdir(project);
  const app = await boot(join(root, "data"), await fakeBwrap(join(root, "bin")));
  const operator = as(app);
  const local = await operator("workspace.select", { path: project });
  await operator("containment.attest", shown(await operator("containment.measure")));

  const world = async () => {
    const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows;
    return rows.filter((row) => row.key.includes("record/")).map((row) => row.value as { id: string; executionWorldId: string });
  };
  const contained = await operator("workspace.contained.select", { path: project });
  expect(contained.workspaceId).toBe(local.workspaceId);
  for (let i = 0; i < 100 && (await world())[0]!.executionWorldId === "local"; i++) await Bun.sleep(20);
  expect(await world()).toEqual([expect.objectContaining({ id: local.workspaceId, executionWorldId: contained.executionWorldId })]);

  // Choosing read only again takes power away, so it is honoured.
  await operator("workspace.select", { path: project });
  for (let i = 0; i < 100 && (await world())[0]!.executionWorldId !== "local"; i++) await Bun.sleep(20);
  expect(await world()).toEqual([expect.objectContaining({ id: local.workspaceId, executionWorldId: "local" })]);

  // And into the sandbox once more, with the sandbox world already on record.
  await operator("workspace.contained.select", { path: project });
  for (let i = 0; i < 100 && (await world())[0]!.executionWorldId === "local"; i++) await Bun.sleep(20);
  expect((await world())[0]!.executionWorldId).toBe(contained.executionWorldId);
});

test("no sandboxed folder may hold the app's data, and so the settings", async () => {
  const root = await scratch();
  const home = join(root, "outer", "data");
  const app = await boot(home, await fakeBwrap(join(root, "bin")));
  const operator = as(app);
  await operator("containment.attest", shown(await operator("containment.measure")));
  for (const path of [home, join(root, "outer"), root]) {
    await expect(operator("workspace.contained.select", { path })).rejects.toThrow("protected application home");
  }
});

test("a changed sandbox program stops agents, now and after a restart, and never falls back to this computer", async () => {
  const root = await scratch();
  const home = join(root, "data");
  const project = join(root, "project");
  await mkdir(project);
  const bwrap = await fakeBwrap(join(root, "bin"));
  const first = await boot(home, bwrap);
  const operator = as(first);
  await operator("containment.attest", shown(await operator("containment.measure")));
  await operator("workspace.contained.select", { path: project });

  await writeFile(bwrap, `${await readFile(bwrap, "utf8")}# replaced\n`);
  expect(await operator("execution.containment.inspect")).toMatchObject({ configured: false, problem: expect.stringContaining("changed since you trusted it") });
  await expect(operator("workspace.contained.select", { path: project })).rejects.toThrow("changed since you trusted it");
  expect((await containmentCheck(home, {}))).toEqual([expect.stringContaining("changed since you trusted it"), false]);

  await apps.pop()!.stop();
  const second = as(await boot(home, bwrap));
  expect(await second("execution.containment.inspect")).toMatchObject({ configured: false, problem: expect.stringContaining("changed since you trusted it") });
  // Trusting the new program brings the sandbox back without another restart.
  await second("containment.attest", shown(await second("containment.measure")));
  expect((await second("execution.containment.inspect")).configured).toBe(true);
});

test("doctor: says what to do before the sandbox is set up", async () => {
  const root = await scratch();
  const bwrap = await fakeBwrap(join(root, "bin"));
  expect(await containmentCheck(join(root, "data"), {}, options(bwrap))).toEqual([expect.stringContaining("Let agents edit safely"), true]);
  expect(await containmentCheck(join(root, "data"), {}, { candidates: [] })).toEqual([expect.stringContaining("not installed"), true]);
});

test("a sandboxed command that fails for lack of network or a program says so", () => {
  const failed = (stderr: string, exitCode = 1) => sandboxHint({ exitCode, stdout: "", stderr });
  expect(failed("curl: (6) Could not resolve host: example.com")).toContain("no network");
  expect(failed("error: ConnectionRefused downloading package manifest left-pad")).toContain("no network");
  expect(failed("bash: line 1: cargo: command not found", 127)).toContain("not available in the sandbox");
  expect(failed("expected 5, received 4")).toBeUndefined();
  expect(failed("Could not resolve host", 0)).toBeUndefined();
});

test("an operator's own settings file is not overridden from the app", async () => {
  const root = await scratch();
  const bwrap = await fakeBwrap(join(root, "bin"));
  const file = join(root, "policy.json");
  await writeFile(file, JSON.stringify({ executablePath: bwrap, provenance: { operatorVerified: true, binarySha256: "0".repeat(64), version: "x", source: "x", patchedCve202687766: true }, runtimeRoots: ["/usr/bin"] }));
  process.env.COGNATE_LINUX_CONTAINMENT_CONFIG = file;
  try {
    const operator = as(await boot(join(root, "data"), bwrap));
    const found = await operator("containment.measure");
    expect(found.attestRefusal).toContain("COGNATE_LINUX_CONTAINMENT_CONFIG");
    await expect(operator("containment.attest", shown(found))).rejects.toThrow("COGNATE_LINUX_CONTAINMENT_CONFIG");
    expect((await operator("execution.containment.inspect")).configured).toBe(false);
  } finally {
    delete process.env.COGNATE_LINUX_CONTAINMENT_CONFIG;
  }
});

test("measure: a program this account can change is not run before the person trusts it", async () => {
  const root = await scratch();
  const bwrap = await fakeBwrap(join(root, "bin"));
  await writeFile(bwrap, `#!/bin/sh\ntouch ${join(root, "ran")}\necho bubblewrap 0.12.0\n`);
  const own: MeasureOptions = { candidates: [bwrap], packageInfo: noPackage, probe: starts };
  const found = await measureContainment(own);
  expect(found).toMatchObject({ usable: false, unverified: true, executablePath: bwrap, binarySha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(found.version).toBeUndefined();
  expect(await exists(join(root, "ran"))).toBe(false);

  const app = await startServer({ devAuth: true, port: 0, home: join(root, "data"), containmentMeasure: own });
  apps.push(app);
  const operator = as(app);
  const seen = await operator("containment.measure");
  expect(await exists(join(root, "ran"))).toBe(false);
  await operator("containment.attest", { executablePath: seen.executablePath, binarySha256: seen.binarySha256 });
  expect(await exists(join(root, "ran"))).toBe(true);
  expect((await operator("execution.containment.inspect")).configured).toBe(true);
});

test("patch status needs a positive statement", () => {
  for (const line of ["CVE-2026-87766 remains unfixed", "CVE-2026-87766: not fixed in this upload", "- CVE-2026-87766", "See CVE-2026-87766 upstream", "Revert the fix for CVE-2026-87766"]) {
    expect([line, cveState("0.11.1", `  * ${line}\n`)]).not.toEqual([line, "patched-by-distro"]);
  }
  expect(cveState("0.11.1", "  * Backport the fix for CVE-2026-87766\n")).toBe("patched-by-distro");
});

test("measure: a slow program neither stalls the server nor holds it past a limit", async () => {
  const root = await scratch();
  const bwrap = await fakeBwrap(join(root, "bin"));
  await writeFile(bwrap, "#!/bin/sh\nsleep 30\n");
  let ticks = 0;
  const ticking = setInterval(() => ticks++, 100);
  try {
    const started = Date.now();
    expect(await measureContainment({ ...options(bwrap), timeoutMs: 1_000 })).toMatchObject({ usable: false, reason: expect.stringContaining("did not answer") });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(ticks).toBeGreaterThan(4);
  } finally {
    clearInterval(ticking);
  }
}, 20_000);

test("after the trusted program changes, every place says the sandbox is not ready and names what cannot be restored", async () => {
  const root = await scratch();
  const home = join(root, "data");
  const project = join(root, "project");
  await mkdir(project);
  const bwrap = await fakeBwrap(join(root, "bin"));
  const operator = as(await boot(home, bwrap));
  await operator("containment.attest", shown(await operator("containment.measure")));
  const { executionWorldId } = await operator("workspace.contained.select", { path: project });
  const health = async () => (await (await fetch(`${apps.at(-1)!.url}/health`)).json()).execution.linuxContainmentConfigured;
  expect(await health()).toBe(true);

  await writeFile(bwrap, `${await readFile(bwrap, "utf8")}# replaced\n`);
  expect(await health()).toBe(false);
  expect(await operator("containment.measure")).toMatchObject({ configured: false, problem: expect.stringContaining("changed"), attestRefusal: expect.stringContaining("Restart") });

  await apps.pop()!.stop();
  const second = as(await boot(home, bwrap));
  await second("containment.attest", shown(await second("containment.measure")));
  const inspection = await second("execution.containment.inspect");
  expect(inspection.configured).toBe(true);
  expect(inspection.unavailableWorlds).toEqual([executionWorldId]);
  // Protecting the folder again gives it a world that works.
  await second("workspace.contained.select", { path: project });
  for (let i = 0; i < 100 && (await second("execution.containment.inspect")).unavailableWorlds.length; i++) await Bun.sleep(20);
  expect((await second("execution.containment.inspect")).unavailableWorlds).toEqual([]);
}, 90_000);

test("measure: the program that runs is the one that was checked, even when the path is swapped meanwhile", async () => {
  const root = await scratch();
  const bwrap = await fakeBwrap(join(root, "bin"));
  const trustedSha256 = (await measureContainment(options(bwrap))).binarySha256!;
  const swapped = async () => {
    const other = join(root, "other");
    await writeFile(other, `#!/bin/sh\ntouch ${join(root, "swapped-ran")}\necho bubblewrap 0.12.0\n`, { mode: 0o755 });
    await rename(other, bwrap);
    return undefined;
  };
  const found = await measureContainment({ candidates: [bwrap], probe: starts, packageInfo: swapped, trustedSha256 });
  expect(await exists(join(root, "swapped-ran"))).toBe(false);
  expect(found).toMatchObject({ usable: false, binarySha256: trustedSha256, reason: expect.stringContaining("changed while") });
});

test("measure: an oversized or non-executable file is not read through or offered", async () => {
  const root = await scratch();
  const bwrap = await fakeBwrap(join(root, "bin"));
  await chmod(bwrap, 0o644);
  expect(await measureContainment(options(bwrap))).toMatchObject({ usable: false, reason: expect.stringContaining("not executable") });
  await chmod(bwrap, 0o755);
  await truncate(bwrap, 200 * 1024 * 1024);
  const large = await measureContainment({ candidates: [bwrap], packageInfo: noPackage });
  expect(large).toMatchObject({ usable: false, reason: expect.stringContaining("too large") });
  expect(large.binarySha256).toBeUndefined();
});

test("patch status: only a plain statement from the closed list counts", () => {
  const state = (line: string) => cveState("0.11.1", `  * ${line}\n`);
  for (const line of ["CVE-2026-87766: fix postponed", "Fix CVE-2026-87766 postponed", "Fix for CVE-2026-87766 deferred to the next upload", "CVE-2026-87766: ignored-upstream", "Fixes CVE-2026-87766 on amd64 only", "CVE-2026-87766: triaged"]) {
    expect([line, state(line)]).toEqual([line, "unconfirmed"]);
  }
  for (const line of ["Fix CVE-2026-87766", "Fix CVE-2026-87766.", "Backport the fix for CVE-2026-87766", "CVE-2026-87766: fixed", "Fix CVE-2026-87766 (Closes: #112233)"]) {
    expect([line, state(line)]).toEqual([line, "patched-by-distro"]);
  }
});

test("removing execute permission from the trusted program ends readiness everywhere", async () => {
  const root = await scratch();
  const home = join(root, "data");
  const bwrap = await fakeBwrap(join(root, "bin"));
  const app = await boot(home, bwrap);
  const operator = as(app);
  await operator("containment.attest", shown(await operator("containment.measure")));
  await chmod(bwrap, 0o644);
  expect((await (await fetch(`${app.url}/health`)).json()).execution.linuxContainmentConfigured).toBe(false);
  expect(await operator("execution.containment.inspect")).toMatchObject({ configured: false, problem: expect.stringContaining("not executable") });
  expect(await operator("containment.measure")).toMatchObject({ configured: false });
}, 60_000);

test("a folder asked for as read only is refused by a server that runs agents without a sandbox", async () => {
  const root = await scratch();
  const project = join(root, "project");
  await mkdir(project);
  const app = await startServer({ devAuth: true, port: 0, home: join(root, "data"), executionPosture: "uncontained-local" });
  apps.push(app);
  const operator = as(app);
  await expect(operator("workspace.select", { path: project, agents: "read-only" })).rejects.toThrow("without a sandbox");
  const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows;
  expect(rows.filter((row) => row.key.includes("record/"))).toEqual([]);
  await operator("workspace.select", { path: project });
}, 60_000);

test("patch status: the whole changelog entry is judged, not its first line", () => {
  const state = (entry: string) => cveState("0.11.1", `bubblewrap (0.11.1-2) unstable; urgency=medium\n\n${entry}\n\n -- Someone <s@example.org>  Mon, 01 Jan 2026 00:00:00 +0000\n`);
  expect(state("  * Fix CVE-2026-87766\n    only partially; full fix postponed")).toBe("unconfirmed");
  expect(state("  * Fix CVE-2026-87766\n\n    Not yet complete.")).toBe("unconfirmed");
  expect(state("  * Fix CVE-2026-87766\n    - reverted again")).toBe("dropped-by-distro");
  expect(state("  * SECURITY UPDATE: sandbox escape\n    - CVE-2026-87766")).toBe("unconfirmed");
  expect(state("  * Backport the fix for\n    CVE-2026-87766 (Closes: #112233)")).toBe("unconfirmed");
  expect(state("  * Fix CVE-2026-87766.\n  * Refresh patches.")).toBe("patched-by-distro");
});

test("patch status: nothing between the bullet and the next one or the signature is left unread", () => {
  const signature = " -- Someone <s@example.org>  Mon, 01 Jan 2026 00:00:00 +0000";
  const state = (entry: string) => cveState("0.11.1", `bubblewrap (0.11.1-2) unstable; urgency=medium\n\n${entry}\n\n${signature}\n\nbubblewrap (0.11.1-1) unstable; urgency=medium\n\n  * Initial.\n\n${signature}\n`);
  const fix = "  * Fix CVE-2026-87766";
  for (const rest of [
    "\n    [only partially; full fix postponed]", // the reviewed example
    "\n  [only partially; full fix postponed]",
    "\n[only partially]",
    "\n\n  [ Another Person ]",
    "\n\n    only partially",
    "\nonly partially",
    "\n  only partially",
    "\n\tonly partially",
    "\n -- not a signature: full fix postponed",
    "\n    * only partially",
    "\n    - only partially",
    "\n  .\n  only partially",
    " (Closes: #1) only partially",
    " (only partially)",
  ]) expect([rest, state(fix + rest)]).toEqual([rest, "unconfirmed"]);
  for (const entry of [fix, `${fix}.`, `${fix}\n`, `${fix} (Closes: #112233).`, `${fix}\n  * Refresh patches.`, `  * Refresh patches.\n    [only partially]\n${fix}`]) {
    expect([entry, state(entry)]).toEqual([entry, "patched-by-distro"]);
  }
});

test("patch status: text that is not under a bullet never counts", () => {
  const state = (changelog: string) => cveState("0.11.1", changelog);
  for (const changelog of [
    "  Fix CVE-2026-87766\n    only partially; full fix postponed\n",
    "  Fix CVE-2026-87766\n",
    "Fix CVE-2026-87766\n",
    "CVE-2026-87766: fixed\n",
    "  - Fix CVE-2026-87766\n",
    "  *Fix CVE-2026-87766\n",
    "  Fix CVE-2026-87766\n  * Fix CVE-2026-87766\n",
  ]) expect([changelog, state(changelog)]).toEqual([changelog, "unconfirmed"]);
});

test("patch status: nothing under an entry is read past, however it is indented", () => {
  const fix = "  * Fix CVE-2026-87766";
  for (const rest of ["\n\t* only partially", "\n\t  only partially", "\n  only partially", "\n\n    * only partially", "\n* only partially", "\n   * only partially"])
    expect([rest, cveState("0.11.1", fix + rest)]).toEqual([rest, "unconfirmed"]);
  expect(cveState("0.11.1", "\t* Fix CVE-2026-87766")).toBe("unconfirmed");
  expect(cveState("0.11.1", `${fix}\n\n -- A <a@b.c>  Mon, 1 Jan 2026 00:00:00 +0000`)).toBe("patched-by-distro");
});
