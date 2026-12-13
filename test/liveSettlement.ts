// Shared harness for the live settlement journeys (J-SW01, J-SW02): a real sea-forge-server governing the
// Workbench world with RealityTrace corroboration, a real RealityTrace, and the host's bwrap attestation.
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
  /** Run the real `realitytrace` against this cell's homes; returns its JSON. */
  rtRun(args: string[]): unknown;
  stop(): Promise<void>;
}

export interface StartLiveCellOptions {
  /** Provision a per-cell WP-33 host signer + trusted emitters (env set until stop). Default false:
   *  legacy live cells (SW01/SW02/authority) keep their unsigned posture byte-identically. */
  readonly provisionSigner?: boolean;
  /** Replace the cell's policy YAML (default SETTLEMENT_POLICY). A joined proof prepends its boundary rule here. */
  readonly policy?: string;
}

export const LIVE_CELL_SIGNING_KEY_ID = "wl:cognate-workbench-host/1" as const;
/** The SXR candidate's `source.system` (see sxrIngest.ts); the trust pin must name it. */
export const LIVE_CELL_SOURCE_SYSTEM = "cognate-workbench" as const;

/** Start sea-forge-server (RealityTrace corroboration required) over the Workbench world in a fresh root. */
export async function startLiveCell(prefix: string, options: StartLiveCellOptions = {}): Promise<LiveCell> {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`));
  const socket = join(tmpdir(), `${prefix}-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  const rtData = join(root, "rt-data");
  const rtState = join(root, "rt-state");
  let server: ReturnType<typeof Bun.spawn> | undefined;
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
    server?.kill();
    restoreSignerEnv();
    await rm(root, { recursive: true, force: true });
    await rm(socket, { force: true });
  };
  try {
    await mkdir(rtData);
    await mkdir(rtState);
    await mkdir(join(root, "worlds"));
    await copyFile(join(import.meta.dir, "../.sea/interaction/interaction-model.sea"), join(root, "worlds/interaction-model.sea"));
    assertDomainforgeLockstep(DF);
    const envelope = Bun.spawnSync([DF, "envelope", "--emit", "cep", "--world-name", "workbench", "interaction-model.sea"], { cwd: join(root, "worlds") });
    expect(envelope.exitCode, envelope.stderr.toString()).toBe(0);
    const worldRef = JSON.parse(envelope.stdout.toString()).scope.world_ref as string;
    const uid = process.getuid!();
    await writeFile(join(root, "policy.yaml"), options.policy ?? SETTLEMENT_POLICY);
    await writeFile(join(root, "server.yaml"), JSON.stringify({
      socket_path: socket,
      root,
      identity: { bindings: [{ uid, actor_id: "cognate-service", roles: ["service"] }, { actor_id: "operator", roles: ["operator"] }] },
      gateway: { uid, actor: "cognate-service", delegable_actors: ["operator"] },
      cep_authority: {
        enabled: true, policy: "policy.yaml",
        worlds: [{ name: "workbench", base: "worlds", entry: "interaction-model.sea", files: ["interaction-model.sea"] }],
        realitytrace: { bin: RT, data_home: rtData, state_home: rtState, require_corroboration: true },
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
    server = Bun.spawn([SF!], { env: { ...process.env, SEA_FORGE_ROOT: root, SEA_FORGE_SOCKET: socket }, stdout: "ignore", stderr: process.env.WB_SF_LOG ? Bun.file(process.env.WB_SF_LOG) : "ignore" });
    await until(async () => existsSync(socket), Boolean, "sea-forge-server socket");
    return {
      root, socket, rtData, worldRef,
      realitytrace: { bin: RT!, dataHome: rtData, stateHome: rtState },
      externalAuthority: externalAuthorityFromEnv({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: socket, COGNATE_WORLD_REF: worldRef, COGNATE_SEA_FORGE_OPERATOR: "operator" })!,
      containmentConfig: JSON.parse(await readFile(process.env.COGNATE_BWRAP_TEST_ATTESTATION!, "utf8")) as ContainmentConfig,
      ...(signer ? { signer } : {}),
      rtRun(args) {
        const p = Bun.spawnSync([RT!, ...args, "--json"], { env: { XDG_DATA_HOME: rtData, XDG_STATE_HOME: rtState, PATH: process.env.PATH ?? "" } });
        expect(p.exitCode, p.stderr.toString()).toBe(0);
        return JSON.parse(p.stdout.toString());
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
