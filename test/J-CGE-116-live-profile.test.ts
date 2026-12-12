// J-CGE-116-LIVE-PROFILE (#116 host-side proof): the contained spawn is bound, before any sandbox starts, to a
// REAL sea-forge-server's committed boundary allow for exactly the execution profile about to launch.
// This supplements (never replaces) the fast stand-in suites (`test/containedProfileAuthority.test.ts`), which
// fake the policy engine, the ledger commit and the world registry. Here the policy engine, the ledger and the
// Cognate client binding checks all run for real, against a throwaway sea-forge-server binary cell; only the
// launcher is a fake (the `containedProfileAuthority.test.ts` rig: a script named `bwrap` that logs every
// invocation to a marker file — the observed-spawn oracle — and so needs no real bubblewrap for the profile
// legs). Freshness is structural (ticket ruling R3): the host asks synchronously immediately before spawn, the
// Cognate client mints a fresh random operation id per ask and rejects a decision whose world, request_ref,
// operation_id or lineage does not match the ask it just sent, and the port re-resolves profile+plan after the
// allow (drift check). No expiry/TTL semantics are invented. Gate: required-run semantics like the #221 live
// legs (test/support/bwrapGate.ts — COGNATE_REQUIRE_SEA_STACK / COGNATE_REQUIRE_BWRAP turn a skip into a
// failure). This proof is test-only: it registers no production `rlmContainedPort` and changes no server
// posture (ruling R6); production admission stays closed until a separate joined-proof decision.
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { expect } from "bun:test";
import { gatedTest } from "./support/bwrapGate.ts";
import { RlmRefusedError, SeaForgeAuthority } from "@godspeedai/cognate-runtime-bun";
import type { StdioSpawnSpec } from "@godspeedai/cognate-runtime-api";
import { resolveCeilings, type ContainedStdioPortConfig } from "../src/capabilities/containedLaunch.ts";
import { CONTAINED_SPAWN_CAPABILITY, profileAuthorize, type ProfileAuthorization } from "../src/capabilities/containedProfileAuthority.ts";
import { scopedPort } from "./support/scopedPort.ts";
import { assertDomainforgeLockstep, DOMAINFORGE_BIN as DF } from "./support/domainforge.ts";

const BIN = process.env.SEA_FORGE_SERVER_BIN;
const liveTest = gatedTest({ attestation: true, binaries: ["sea-forge"] });

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const sha256Digest = (text: string): string => `sha256:${sha(text)}`;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// ---- throwaway real-binary cell (template: test/J-SEA-FORGE-AUTHORITY.test.ts:89ff) ----

interface Cell {
  readonly root: string;
  readonly socket: string;
  readonly worldRef: string;
  stop(): Promise<void>;
  killServer(): void;
}

async function startCell(policy: string): Promise<Cell> {
  const root = await mkdtemp(join(tmpdir(), "cge116-cell-"));
  const socket = join(tmpdir(), `cge116-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  let server: ReturnType<typeof Bun.spawn> | undefined;
  const stop = async () => {
    server?.kill();
    await rm(root, { recursive: true, force: true });
    await rm(socket, { force: true });
  };
  try {
    await mkdir(join(root, "worlds"));
    await copyFile(join(import.meta.dir, "../.sea/interaction/interaction-model.sea"), join(root, "worlds/interaction-model.sea"));
    assertDomainforgeLockstep(DF);
    const envelope = Bun.spawnSync([DF, "envelope", "--emit", "cep", "--world-name", "workbench", "interaction-model.sea"], { cwd: join(root, "worlds") });
    expect(envelope.exitCode, envelope.stderr.toString()).toBe(0);
    const worldRef = JSON.parse(envelope.stdout.toString()).scope.world_ref as string;
    const uid = process.getuid!();
    await writeFile(join(root, "policy.yaml"), policy);
    await writeFile(join(root, "server.yaml"), JSON.stringify({
      socket_path: socket,
      root,
      identity: { bindings: [{ uid, actor_id: "cognate-service", roles: ["service"] }, { actor_id: "operator", roles: ["operator"] }] },
      gateway: { uid, actor: "cognate-service", delegable_actors: ["operator"] },
      cep_authority: { enabled: true, policy: "policy.yaml", worlds: [{ name: "workbench", base: "worlds", entry: "interaction-model.sea", files: ["interaction-model.sea"] }] },
    }));
    server = Bun.spawn([BIN!], { env: { ...process.env, SEA_FORGE_ROOT: root, SEA_FORGE_SOCKET: socket }, stdout: "ignore", stderr: process.env.WB_116_LOG ? Bun.file(process.env.WB_116_LOG) : "ignore" });
    const end = Date.now() + 30_000;
    for (;;) {
      if (existsSync(socket)) break;
      if (server.exitCode !== null) throw new Error(`sea-forge-server exited ${server.exitCode} before binding ${socket}`);
      if (Date.now() > end) throw new Error(`timed out waiting for sea-forge-server socket ${socket}`);
      await Bun.sleep(50);
    }
    return {
      root, socket, worldRef,
      stop,
      killServer: () => { server?.kill(); },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The operator policy: one boundary rule authorizing exactly the profile digest on the launch target, plus the
 *  parent `rlm.invoke` admission as a plain allow (the two are authored and scoped independently, review M8). */
const profilePolicy = (digest: string): string => `version: "0.1"
rules:
  - name: contained-profile
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    resources: ["${CONTAINED_SPAWN_CAPABILITY}"]
    disposition: boundary
    boundary_constraints:
      execution_profile: ["${digest}"]
  - name: parent-admission
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    resources: ["rlm.invoke"]
`;

const broadPolicy = `version: "0.1"
rules:
  - name: broad
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
`;

/** R7: the decision's `ledger_entry` must be a committed row in the REAL cell's ledger, not merely echoed. */
async function ledgerHasEntry(cellRoot: string, ulid: string): Promise<boolean> {
  const path = join(cellRoot, "ledgers", "cognate-authority", "entries.jsonl");
  if (!existsSync(path)) return false;
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.includes(ulid)) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row["entry_ulid"] === ulid || row["entry_id"] === ulid || row["id"] === ulid) return true;
    } catch { /* fall through to the text check below */ }
    return true; // the ULID only appears inside a committed row's text
  }
  return false;
}

// ---- fake-launcher rig (from test/containedProfileAuthority.test.ts:27-48) ----

let rigRoot: string; let workspace: string; let marker: string; let spec: StdioSpawnSpec;
let launcherPath: string; let childPath: string; let launcherText: string; let exeText: string;
/** Shared by reference into the port config so a leg can change a ceiling after the allow (drift leg). */
const liveCeilings: { outputBytes: number } = { outputBytes: 1_048_576 };
let baseConfig: ContainedStdioPortConfig;

async function rigDir(): Promise<void> {
  rigRoot = await mkdtemp(join(tmpdir(), "cge116-rig-"));
  workspace = join(rigRoot, "ws");
  await mkdir(workspace);
  await mkdir(join(rigRoot, "bin"));
  marker = join(rigRoot, "launcher-ran");
  launcherText = `#!/bin/sh\necho "$@" >> ${marker}\nif [ "$1" = "--version" ]; then echo "bubblewrap 0.13.1"; exit 0; fi\nexit 0\n`;
  exeText = "#!/bin/sh\necho child\n";
  launcherPath = join(rigRoot, "bin", "bwrap");
  childPath = join(rigRoot, "bin", "child");
  await writeFile(launcherPath, launcherText); await chmod(launcherPath, 0o755);
  await writeFile(childPath, exeText); await chmod(childPath, 0o755);
  baseConfig = { authorize: async () => {}, launcher: { path: launcherPath, sha256: sha(launcherText) }, executables: [{ path: childPath, sha256: sha(exeText) }], workspaceRoot: workspace, writableRoots: [], ceilings: liveCeilings };
  spec = { argv: [childPath, "--serve"], cwd: workspace, env: {}, restrictions: {} };
}

const everyLaunch = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
const serveLines = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter((l) => l.includes("--serve")).length : 0);

async function untilServeLines(want: number): Promise<void> {
  for (let i = 0; i < 200 && serveLines() < want; i++) await Bun.sleep(20);
  expect(serveLines()).toBe(want);
}

const refused = async (promise: Promise<unknown>): Promise<RlmRefusedError> => {
  try { await promise; } catch (error) { if (error instanceof RlmRefusedError) return error; throw error; }
  throw new Error("expected a typed refusal, but the spawn went ahead");
};

interface Rig {
  readonly port: ReturnType<typeof scopedPort>;
  readonly records: ProfileAuthorization[];
  readonly client: SeaForgeAuthority;
}

function rigPort(cell: Cell, opts: { socketPath?: string; authorize?: ContainedStdioPortConfig["authorize"]; extra?: Partial<ContainedStdioPortConfig> } = {}): Rig {
  const client = new SeaForgeAuthority({ socketPath: opts.socketPath ?? cell.socket, timeoutMs: 8_000, requestIdPrefix: "workbench" });
  const records: ProfileAuthorization[] = [];
  const authorize = opts.authorize ?? profileAuthorize({ authority: client, worldRef: cell.worldRef, actor: { id: "system", kind: "system" }, tenant: "local", record: (r) => records.push(r) });
  const port = scopedPort({ ...baseConfig, ...opts.extra, authorize });
  return { port, records, client };
}

const profileDigestOf = async (config: ContainedStdioPortConfig = baseConfig): Promise<string> =>
  (await scopedPort(config).executionProfile(spec)).digest;

/** A one-connection replay proxy in front of the real cell: the first request is forwarded and its genuine
 *  response captured; every later request (a fresh operation id from the Cognate client) is answered with that
 *  captured byte-for-byte response — SEA scope-match semantics (world/request_ref/operation_id/lineage) are
 *  then the client's to enforce, exactly as in production. */
async function startReplayProxy(realSocket: string): Promise<{ readonly socketPath: string; captured(): string | undefined; close(): Promise<void> }> {
  const socketPath = join(tmpdir(), `cge116-replay-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  let capturedLine: string | undefined;
  const server: Server = createServer((down) => {
    let buf = "";
    down.on("data", (chunk) => {
      buf += String(chunk);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl + 1);
      if (capturedLine !== undefined) { down.end(capturedLine); return; }
      const up = connect(realSocket);
      let ubuf = "";
      up.on("connect", () => up.write(line));
      up.on("data", (c) => {
        ubuf += String(c);
        const j = ubuf.indexOf("\n");
        if (j >= 0) { capturedLine = ubuf.slice(0, j + 1); down.end(capturedLine); up.end(); }
      });
      up.on("error", () => down.destroy());
    });
    down.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    captured: () => capturedLine,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); void rm(socketPath, { force: true }); }),
  };
}

// ---- Leg 1: positive — real committed boundary allow binds this profile, then the spawn proceeds ----

liveTest("J-CGE-116-live-profile: a real committed boundary allow for this profile lets the spawn proceed, ledger-checked", async () => {
  await rigDir();
  const digest = await profileDigestOf();
  const cell = await startCell(profilePolicy(digest));
  const rig = rigPort(cell);
  const ctx = { intentId: "i", runId: "run-116-live-positive" };
  try {
    // Parent grant present: the same cell/policy plain-allows the parent `rlm.invoke` admission — authored
    // independently of (and never confused with) the launch's own profile target.
    const parent = await rig.client.decide({
      kind: "capability",
      request: { operation: "invoke", actor: { id: "system", kind: "system" }, tenant: "local", scopeId: ctx.runId, capability: { id: "rlm.invoke", version: "1.0.0" }, providerId: "workbench-contained-port", correlationId: ctx.runId },
    }, cell.worldRef);
    expect(parent.disposition).toBe("allow");

    const serveBefore = serveLines();
    const launchesBefore = everyLaunch();
    const { id } = await rig.port.spawn(spec, ctx);
    await untilServeLines(serveBefore + 1);
    expect(everyLaunch()).toBeGreaterThan(launchesBefore); // the launcher really ran (preflight + launch)

    expect(rig.records).toHaveLength(1);
    const record = rig.records[0]!;
    expect(Object.keys(record).sort()).toEqual(["at", "decisionId", "executionProfileDigest", "launchPlanDigest", "runId"]);
    expect(record.executionProfileDigest).toBe(digest);
    expect(record.launchPlanDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.decisionId).toMatch(ULID);
    // R7: the ledger entry SEA committed before answering is a row in this cell's real ledger.
    expect(await ledgerHasEntry(cell.root, record.decisionId)).toBe(true);

    const inspected = rig.port.inspect(id);
    expect(inspected.plan.executionProfileDigest).toBe(digest);
    expect(inspected.plan.launcher).toMatchObject({ path: launcherPath, sha256: sha(launcherText) });
    expect(inspected.plan.executable.path).toBe(childPath);
    expect(inspected.plan.executable.sha256).toBe(sha(exeText));
    expect(inspected.plan.restrictions).toEqual({ filesystem: "read-only", network: "none", credentials: "none", subprocess: "contained" });
    expect(inspected.plan.ceilings).toEqual(resolveCeilings(baseConfig));
    expect(inspected.plan.egress).toBeUndefined();
    expect(inspected.plan.sandboxArgv[0]).toBe(launcherPath);
    expect(JSON.stringify(rig.records)).not.toContain("envelope"); // digests and decision id only
  } finally {
    await rig.port.dispose();
    await cell.stop();
    await rm(rigRoot, { recursive: true, force: true });
  }
}, 180_000);

// ---- Leg 2: deny/insufficient — a broad allow cannot supply the profile binding ----

liveTest("J-CGE-116-live-profile: a broad allow without the execution_profile constraint refuses before spawn", async () => {
  await rigDir();
  const cell = await startCell(broadPolicy);
  const rig = rigPort(cell);
  try {
    const serveBefore = serveLines();
    const launchesBefore = everyLaunch();
    const e = await refused(rig.port.spawn(spec, { intentId: "i", runId: "run-116-live-broad" }));
    expect(e.code).toBe("rlm-containment-unavailable");
    expect(e.reason).toContain("rlm-profile-unauthorized");
    expect(e.reason).toMatch(/answered allow/);
    expect(serveLines()).toBe(serveBefore);
    expect(everyLaunch()).toBe(launchesBefore); // zero launcher invocations: refusal precedes the preflight
    expect(rig.records).toEqual([]);
  } finally {
    await rig.port.dispose();
    await cell.stop();
    await rm(rigRoot, { recursive: true, force: true });
  }
}, 180_000);

// ---- Leg 3a: changed ceiling vs policy — the claimed digest leaves policy, real SEA denies ----

liveTest("J-CGE-116-live-profile: a changed ceiling after policy was written is denied by real SEA (profile leaves policy)", async () => {
  await rigDir();
  const policyDigest = await profileDigestOf();
  const cell = await startCell(profilePolicy(policyDigest));
  // Same rig, different ceiling: a different profile digest than the one policy authorizes.
  const rig = rigPort(cell, { extra: { ceilings: { outputBytes: 2048 } } });
  try {
    const serveBefore = serveLines();
    const launchesBefore = everyLaunch();
    const e = await refused(rig.port.spawn(spec, { intentId: "i", runId: "run-116-live-ceiling" }));
    expect(e.code).toBe("rlm-containment-unavailable");
    expect(e.reason).toContain("rlm-profile-unauthorized");
    expect(e.reason).toMatch(/answered deny/);
    expect(serveLines()).toBe(serveBefore);
    expect(everyLaunch()).toBe(launchesBefore);
    expect(rig.records).toEqual([]);
  } finally {
    await rig.port.dispose();
    await cell.stop();
    await rm(rigRoot, { recursive: true, force: true });
  }
}, 180_000);

// ---- Leg 3b: changed ceiling after the allow — the port's drift check refuses before spawn ----

liveTest("J-CGE-116-live-profile: a ceiling changed after the real allow trips the pre-spawn drift check", async () => {
  await rigDir();
  const digest = await profileDigestOf();
  const cell = await startCell(profilePolicy(digest));
  const client = new SeaForgeAuthority({ socketPath: cell.socket, timeoutMs: 8_000, requestIdPrefix: "workbench" });
  const inner = profileAuthorize({ authority: client, worldRef: cell.worldRef, actor: { id: "system", kind: "system" }, tenant: "local" });
  const authorize: ContainedStdioPortConfig["authorize"] = async (...args) => {
    const decisionRef = await inner(...args); // real SEA allow, committed (ledger-checked in leg 1)
    liveCeilings.outputBytes = 4096;          // the host ceiling changes between allow and spawn
    return decisionRef;
  };
  const port = scopedPort({ ...baseConfig, authorize });
  try {
    const serveBefore = serveLines();
    const e = await refused(port.spawn(spec, { intentId: "i", runId: "run-116-live-drift" }));
    expect(e.code).toBe("rlm-containment-unavailable");
    expect(e.reason).toMatch(/execution profile drifted before spawn/);
    expect(serveLines()).toBe(serveBefore); // no sandbox spawn lines the marker
  } finally {
    liveCeilings.outputBytes = 1_048_576;
    await port.dispose();
    await cell.stop();
    await rm(rigRoot, { recursive: true, force: true });
  }
}, 180_000);

// ---- Leg 4: stale/replayed decision — a committed allow for a different operation is refused ----

liveTest("J-CGE-116-live-profile: a replayed allow for a different operation is refused (scope-match), no spawn", async () => {
  await rigDir();
  const digest = await profileDigestOf();
  const cell = await startCell(profilePolicy(digest));
  const proxy = await startReplayProxy(cell.socket);
  const rig = rigPort(cell, { socketPath: proxy.socketPath });
  try {
    // First spawn: genuine real-SEA boundary allow through the proxy, captured verbatim.
    const serveBefore = serveLines();
    await rig.port.spawn(spec, { intentId: "i", runId: "run-116-live-replay-a" });
    await untilServeLines(serveBefore + 1);
    expect(rig.records).toHaveLength(1);
    expect(rig.records[0]!.decisionId).toMatch(ULID);
    expect(await ledgerHasEntry(cell.root, rig.records[0]!.decisionId)).toBe(true);
    const captured = proxy.captured();
    expect(captured).toBeDefined();
    expect(captured).toContain(rig.records[0]!.decisionId);

    // Second spawn (fresh run, fresh Cognate operation id): the proxy replays the first decision byte-for-byte.
    // The client's scope-match (request_ref/operation_id/lineage/world) makes it `unknown`; the host refuses.
    const launchesBefore = everyLaunch();
    const e = await refused(rig.port.spawn(spec, { intentId: "i", runId: "run-116-live-replay-b" }));
    expect(e.code).toBe("rlm-containment-unavailable");
    expect(e.reason).toContain("rlm-profile-unauthorized");
    expect(e.reason).toMatch(/answered unknown/);
    expect(serveLines()).toBe(serveBefore + 1);
    expect(everyLaunch()).toBe(launchesBefore);
    expect(rig.records).toHaveLength(1); // the replay recorded no second authorization
  } finally {
    await rig.port.dispose();
    await proxy.close();
    await cell.stop();
    await rm(rigRoot, { recursive: true, force: true });
  }
}, 180_000);

// ---- Leg 5: unavailable — SEA socket unreachable refuses fail-closed ----

liveTest("J-CGE-116-live-profile: with SEA-Forge unreachable the spawn is prevented fail-closed", async () => {
  await rigDir();
  const digest = await profileDigestOf();
  const cell = await startCell(profilePolicy(digest));
  const rig = rigPort(cell);
  try {
    const serveBefore = serveLines();
    const launchesBefore = everyLaunch();
    cell.killServer();
    await Bun.sleep(300);
    const e = await refused(rig.port.spawn(spec, { intentId: "i", runId: "run-116-live-down" }));
    expect(e.code).toBe("rlm-containment-unavailable");
    expect(e.reason).toContain("rlm-profile-unauthorized");
    expect(e.reason).toMatch(/answered unknown|could not decide/);
    expect(serveLines()).toBe(serveBefore);
    expect(everyLaunch()).toBe(launchesBefore);
    expect(rig.records).toEqual([]);
  } finally {
    await rig.port.dispose();
    await cell.stop();
    await rm(rigRoot, { recursive: true, force: true });
  }
}, 180_000);
