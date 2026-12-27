// Shared harness for the live settlement journeys (J-SW01, J-SW02): a real sea-forge-server governing the
// Workbench world with RealityTrace corroboration, a real RealityTrace, and the host's bwrap attestation.
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect } from "bun:test";
import { gatedTest } from "./support/bwrapGate.ts";
import { externalAuthorityFromEnv, type ExternalAuthority } from "../src/capabilities/governance.ts";
import type { ContainmentConfig } from "../src/capabilities/containedWorkspace.ts";
import type { RealityTraceSettings } from "../src/settlement/realitytrace.ts";
import { signerFromSeed } from "../src/settlement/sxrSigning.ts";

export const SF = process.env.SEA_FORGE_SERVER_BIN;
export const RT = process.env.REALITYTRACE_BIN;
import { assertDomainforgeLockstep, DOMAINFORGE_BIN as DF } from "./support/domainforge.ts";
/** The live journeys' shared prerequisites: SEA-Forge, RealityTrace and real bwrap on Linux. Skips unless opted in; FAILS under COGNATE_REQUIRE_SEA_STACK=1. */
export const liveSettlementTest = gatedTest({ attestation: true, binaries: ["sea-forge", "realitytrace"] });

export const SETTLEMENT_POLICY = `version: "0.1"
rules:
  - name: consequential-agent-effects
    verdict: allow
    requires_approval: true
    actor_role: service
    operation_kind: cognate_capability
    resources: ["tool.edit", "tool.bash", "tool.run_code"]
  - { name: workbench-capabilities, verdict: allow, actor_role: service, operation_kind: cognate_capability }
  - { name: workbench-actions, verdict: allow, actor_role: service, operation_kind: cognate_action }
  - { name: evidence, verdict: allow, actor_role: service, operation_kind: evidence_mutation }
  - { name: settlement, verdict: allow, actor_role: service, operation_kind: settlement_declaration }
  - { name: operator-approves, verdict: allow, actor_role: operator, operation_kind: approval_resolution }
`;

export async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what} (last: ${JSON.stringify(v).slice(0, 400)})`);
    await Bun.sleep(100);
  }
}

/** RealityTrace's documented target digest, recomputed here without its code. */
export async function treeDigest(root: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== ".git") await walk(p); }
      else if (e.isFile()) lines.push(`${relative(root, p)}\0f\0${createHash("sha256").update(await readFile(p)).digest("hex")}\n`);
    }
  };
  await walk(root);
  lines.sort();
  return `sha256:${createHash("sha256").update(lines.join("")).digest("hex")}`;
}

/** A committed git repository at `dir` holding `files`. */
export async function gitWorkspace(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
  }
}

export interface LiveCell {
  readonly root: string;
  readonly socket: string;
  readonly rtData: string;
  readonly worldRef: string;
  readonly realitytrace: RealityTraceSettings;
  readonly externalAuthority: ExternalAuthority;
  readonly containmentConfig: ContainmentConfig;
  /** WP-33 host signer provisioned for this cell (only when `provisionSigner` was requested):
   *  a 0600 Ed25519 seed file in the cell root, its key id, and the trusted-emitters file
   *  naming its public key for the `cognate-workbench` source system. The matching env vars
   *  are set on `process.env` until `stop()` restores them, so a `startServer` booted after
   *  this cell signs observations and ingestion qualifies them (#221 S0). */
  readonly signer?: {
    readonly keyPath: string;
    readonly keyId: string;
    readonly publicKeyBase64: string;
    readonly trustedEmittersPath: string;
  };
  /** The uid the server runs as when `service` was given, else this process's uid. */
  readonly serverUid: number;
  /** A directory the Workbench owns (the cell root belongs to the server uid when `service` is given). Removed by `stop()`. */
  readonly scratch: string;
  /** Read a file inside the cell root (the server keeps its state tree owner-only when it runs under another uid; test inspection only). */
  readText(path: string): Promise<string>;
  /** The gateway's published ledger trust file (`<socket file name>.ledger-trust.json`), present when `ledgerSigning` was set. */
  readonly ledgerTrustPath: string;
  /** Run the real `realitytrace` against this cell's homes; returns its JSON. */
  rtRun(args: string[]): unknown;
  /** Stops the server and leaves its records; `up` starts it again over them. Not with `service`. */
  down(): Promise<void>;
  up(): Promise<void>;
  stop(): Promise<void>;
}

export interface StartLiveCellOptions {
  /** Provision a per-cell WP-33 host signer + trusted emitters (env set until stop). Default false:
   *  legacy live cells (SW01/SW02/authority) keep their unsigned posture byte-identically. */
  readonly provisionSigner?: boolean;
  /** Replace the cell's policy YAML (default SETTLEMENT_POLICY). A joined proof prepends its boundary rule here. */
  readonly policy?: string;
  /** Run the server under a uid distinct from this process (the dedicated receipt relay refuses a same-uid server). */
  readonly service?: import("./support/serviceUid.ts").ServiceUid;
  /** Configure the gateway's ledger signing key (SEA-Forge#190/#117): decisions and settlement receipts then carry a signed inclusion proof, and the public key is published beside the socket. */
  readonly ledgerSigning?: boolean;
  /** Give the Workbench a sandbox launcher that leaves the host network shared. Every contained run then carries a showing whose
   *  network fact is refuted, so it is recorded but never evidence-eligible, whatever the timing. */
  readonly launcherSharesHostNetwork?: boolean;
}

export const LIVE_CELL_SIGNING_KEY_ID = "wl:cognate-workbench-host/1" as const;
/** The SXR candidate's `source.system` (see sxrIngest.ts); the trust pin must name it. */
export const LIVE_CELL_SOURCE_SYSTEM = "cognate-workbench" as const;

/** Start sea-forge-server (RealityTrace corroboration required) over the Workbench world in a fresh root. */
export async function startLiveCell(prefix: string, options: StartLiveCellOptions = {}): Promise<LiveCell> {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`));
  const socket = join(tmpdir(), `${prefix}-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  const scratch = await mkdtemp(join(tmpdir(), `${prefix}-scratch-`));
  // With a distinct server uid the server keeps its own tree (the root) owner-only, so RealityTrace's homes -- which BOTH uids write --
  // live in the Workbench-owned scratch directory instead, shared by group (the server runs in the Workbench's group).
  const rtData = options.service ? join(scratch, "rt-data") : join(root, "rt-data");
  const rtState = options.service ? join(scratch, "rt-state") : join(root, "rt-state");
  let server: ReturnType<typeof Bun.spawn> | import("./support/serviceUid.ts").ServiceProcess | undefined;
  // Prior signer/trust env, restored by stop() so a provisioned cell never leaks into others.
  const priorSignerEnv: Record<string, string | undefined> = {};
  for (const name of ["COGNATE_SXR_SIGNING_KEY_PATH", "COGNATE_SXR_SIGNING_KEY_ID", "COGNATE_SXR_TRUSTED_EMITTERS"]) {
    priorSignerEnv[name] = process.env[name];
  }
  const restoreSignerEnv = () => {
    for (const [name, value] of Object.entries(priorSignerEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const stop = async () => {
    if (server && "stop" in server) await server.stop(); else server?.kill();
    if (options.service) await options.service.release(root, socket);
    restoreSignerEnv();
    await rm(root, { recursive: true, force: true });
    await rm(socket, { force: true });
    await rm(scratch, { recursive: true, force: true });
  };
  try {
    if (options.service) await chmod(scratch, 0o711);      // the server executes the RealityTrace wrapper from here
    await mkdir(rtData, { mode: options.service ? 0o2770 : 0o777 });
    await mkdir(rtState, { mode: options.service ? 0o2770 : 0o777 });
    if (options.service) { await chmod(rtData, 0o2770); await chmod(rtState, 0o2770); }
    await mkdir(join(root, "worlds"));
    await copyFile(join(import.meta.dir, "../.sea/interaction/interaction-model.sea"), join(root, "worlds/interaction-model.sea"));
    assertDomainforgeLockstep(DF);
    const envelope = Bun.spawnSync([DF, "envelope", "--emit", "cep", "--world-name", "workbench", "interaction-model.sea"], { cwd: join(root, "worlds") });
    expect(envelope.exitCode, envelope.stderr.toString()).toBe(0);
    const worldRef = JSON.parse(envelope.stdout.toString()).scope.world_ref as string;
    const uid = options.service?.clientUid ?? process.getuid!();   // the uid the SERVER sees for this process
    // Two uids share RealityTrace's data and state homes (the server corroborates against what the Workbench's RealityTrace recorded):
    // every file either creates must be group-writable. A wrapper sets the umask for RealityTrace alone, so nothing else changes.
    let rtBin = RT!;          // the Workbench's RealityTrace
    let rtServerBin = RT!;    // the server's RealityTrace (corroboration)
    if (options.service) {
      rtServerBin = join(scratch, "realitytrace-server");
      await writeFile(rtServerBin, `#!/bin/sh\numask 007\nexec '${RT}' "$@"\n`, { mode: 0o755 });
      rtBin = join(scratch, "realitytrace-workbench");
      const reclaim = options.service.reclaimCommand([rtData, rtState]).map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
      await writeFile(rtBin, `#!/bin/sh\n${reclaim} >/dev/null 2>&1 || exit 97\numask 007\nexec '${RT}' "$@"\n`, { mode: 0o755 });
    }
    await writeFile(join(root, "policy.yaml"), options.policy ?? SETTLEMENT_POLICY);
    await writeFile(join(root, "server.yaml"), JSON.stringify({
      socket_path: socket,
      root,
      ...(options.service ? { socket_gid: options.service.socketGid } : {}),
      ...(options.ledgerSigning ? { ledger_signing: { key_dir: join(root, "ledger-key"), key_id: "wb-joined-1" } } : {}),
      identity: { bindings: [{ uid, actor_id: "cognate-service", roles: ["service"] }, { actor_id: "operator", roles: ["operator"] }] },
      gateway: { uid, actor: "cognate-service", delegable_actors: ["operator"] },
      cep_authority: {
        enabled: true, policy: "policy.yaml",
        worlds: [{ name: "workbench", base: "worlds", entry: "interaction-model.sea", files: ["interaction-model.sea"] }],
        realitytrace: { bin: rtServerBin, data_home: rtData, state_home: rtState, require_corroboration: true },
      },
    }));
    // #221 S0: opt-in WP-33 signer provisioning. A fresh random Ed25519 seed per cell (0600 file
    // in the cell root, never in a workspace), its public key pinned in a trusted-emitters file
    // for the `cognate-workbench` source system, and the two env vars `startServer` reads
    // (hostSignerFromEnv + sxrIngestFromEnv) set before it boots. Without this the observation
    // ingests unqualified and SEA-Forge refuses the criterion decision before evaluating it.
    let signer: LiveCell["signer"];
    if (options.provisionSigner) {
      const seed = randomBytes(32);
      const keyId = LIVE_CELL_SIGNING_KEY_ID;
      const publicKeyBase64 = signerFromSeed(new Uint8Array(seed), keyId).publicKeyBase64();
      const keyPath = join(root, "sxr-signing-key");
      await writeFile(keyPath, seed, { mode: 0o600 });
      const trustedEmittersPath = join(root, "trusted-emitters.json");
      await writeFile(trustedEmittersPath, JSON.stringify({
        emitters: [{ key_id: keyId, alg: "ed25519", public_key: publicKeyBase64, source_system: LIVE_CELL_SOURCE_SYSTEM }],
      }));
      process.env.COGNATE_SXR_SIGNING_KEY_PATH = keyPath;
      process.env.COGNATE_SXR_SIGNING_KEY_ID = keyId;
      process.env.COGNATE_SXR_TRUSTED_EMITTERS = trustedEmittersPath;
      signer = { keyPath, keyId, publicKeyBase64, trustedEmittersPath };
    }
    const spawn = async () => {
      server = Bun.spawn([SF!], { env: { ...process.env, SEA_FORGE_ROOT: root, SEA_FORGE_SOCKET: socket }, stdout: "ignore", stderr: process.env.WB_SF_LOG ? Bun.file(process.env.WB_SF_LOG) : "ignore" });
      await until(async () => existsSync(socket), Boolean, "sea-forge-server socket");
    };
    if (options.service) {
      await options.service.prepare(root);
      server = await options.service.start({ bin: SF!, root, socket });
      await until(async () => existsSync(socket), Boolean, "sea-forge-server socket");
    } else await spawn();
    let containmentConfig = JSON.parse(await readFile(process.env.COGNATE_BWRAP_TEST_ATTESTATION!, "utf8")) as ContainmentConfig;
    if (options.launcherSharesHostNetwork) {
      const executablePath = join(scratch, "bwrap-shared-network");
      const script = `#!/bin/bash\n# bubblewrap with the host network shared: adds --share-net before the command\nargs=(); for a; do if [ "$a" = -- ] && [ -z "$done" ]; then args+=(--share-net); done=1; fi; args+=("$a"); done\nexec '${containmentConfig.executablePath}' "\${args[@]}"\n`;
      await writeFile(executablePath, script, { mode: 0o755 });
      containmentConfig = { ...containmentConfig, executablePath, provenance: { ...containmentConfig.provenance, binarySha256: createHash("sha256").update(script).digest("hex") } };
    }
    return {
      root, socket, scratch, rtData, worldRef, readText: (path) => (options.service ? options.service.read(path) : readFile(path, "utf8")), serverUid: options.service?.uid ?? process.getuid!(), ledgerTrustPath: `${socket}.ledger-trust.json`,
      realitytrace: { bin: rtBin, dataHome: rtData, stateHome: rtState },
      externalAuthority: externalAuthorityFromEnv({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: socket, COGNATE_WORLD_REF: worldRef, COGNATE_SEA_FORGE_OPERATOR: "operator" })!,
      containmentConfig,
      ...(signer ? { signer } : {}),
      rtRun(args) {
        const p = Bun.spawnSync([rtBin, ...args, "--json"], { env: { XDG_DATA_HOME: rtData, XDG_STATE_HOME: rtState, PATH: process.env.PATH ?? "" } });
        expect(p.exitCode, p.stderr.toString()).toBe(0);
        return JSON.parse(p.stdout.toString());
      },
      down: async () => { if (server && "kill" in server) { server.kill(); await server.exited; } await rm(socket, { force: true }); },
      up: spawn,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
