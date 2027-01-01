/**
 * Shared instrumentation helpers for `scripts/standing-scale.ts` (SCALE-1..SCALE-6).
 * Fixed-program participants only: measures coordination, authority, evidence, and settlement
 * machinery, and makes no claim about large-scale collective model thinking quality.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import { externalAuthorityFromEnv, type ExternalAuthority } from "../src/capabilities/governance.ts";
import { sha256 } from "../src/institutions/manifest.ts";
import { DOMAINFORGE_BIN as DF, assertDomainforgeLockstep } from "../test/support/domainforge.ts";

/** Computes the exact derived caseId that StandingWork creates for an observed event on a mandate. */
export function derivedCaseId(mandateId: string, source: string, eventId: string): string {
  const signalKey = sha256({ source, eventId }).slice(7, 47);
  return `case-${sha256({ mandate: mandateId, key: signalKey }).slice(7, 47)}`;
}

/** Counts real human-bound/person-decided steps on a settled case (plus any recorded person-resolved waits). */
export function countHumanInterventions(
  inst: { readonly manifest: { readonly interactions: readonly { readonly id: string; readonly performed_by: string; readonly requires_person?: boolean }[] }; readonly revisions: readonly { readonly bindings: readonly { readonly role: string; readonly substrate: string }[] }[] },
  c: { readonly revision?: number; readonly steps: Readonly<Record<string, { readonly status?: string; readonly verdict?: string | null; readonly by?: string | null }>> },
): number {
  const rev = inst.revisions[(c.revision ?? 1) - 1] ?? inst.revisions[0];
  const personRoles = new Set((rev?.bindings ?? []).filter((b) => b.substrate === "person").map((b) => b.role));
  let count = 0;
  for (const step of inst.manifest.interactions) {
    const rec = c.steps[step.id];
    if (!rec) continue;
    const isPersonStep = step.requires_person === true || personRoles.has(step.performed_by);
    const acted = rec.status === "done" || rec.status === "failed" || rec.verdict === "holds" || rec.verdict === "fails";
    if (isPersonStep && acted) count++;
  }
  return count;
}

/** Splits step durations into productive execution vs. review/settlement/decision administration. */
export function classifyCaseWork(
  inst: { readonly manifest: { readonly interactions: readonly { readonly id: string; readonly kind?: string; readonly reviews?: string | null }[] } },
  c: { readonly steps: Readonly<Record<string, { readonly status?: string; readonly startedAt?: string | null; readonly endedAt?: string | null; readonly durationMs?: number }>> },
): { productiveSteps: number; adminSteps: number; productiveMs: number; adminStepMs: number } {
  let productiveSteps = 0;
  let adminSteps = 0;
  let productiveMs = 0;
  let adminStepMs = 0;
  for (const step of inst.manifest.interactions) {
    const rec = c.steps[step.id];
    if (!rec || (rec.status !== "done" && rec.status !== "failed")) continue;
    let dur = 0;
    if (typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
      dur = rec.durationMs;
    } else {
      const t0 = rec.startedAt ? Date.parse(rec.startedAt) : NaN;
      const t1 = rec.endedAt ? Date.parse(rec.endedAt) : NaN;
      dur = Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? t1 - t0 : 0;
    }
    const isAdmin = step.kind === "settlement" || step.kind === "decision" || Boolean(step.reviews);
    if (isAdmin) { adminSteps++; adminStepMs += dur; }
    else { productiveSteps++; productiveMs += dur; }
  }
  return { productiveSteps, adminSteps, productiveMs, adminStepMs };
}

/**
 * How long a case's own steps took to run, evidence-producing work apart from settlement (SCALE-2). This is execution, not the
 * later check of the records. A program step's `durationMs` is the program alone: writing its result down is not in it.
 * A settlement step counts as settlement even when it also keeps evidence, so that no time is counted twice.
 */
export function phaseDurations(
  inst: { readonly manifest: { readonly interactions: readonly { readonly id: string; readonly kind?: string; readonly evidence?: string | null }[] } },
  c: { readonly steps: Readonly<Record<string, { readonly status?: string; readonly startedAt?: string | null; readonly endedAt?: string | null; readonly durationMs?: number }>> },
): { evidenceProductionMs: number[]; settlementExecutionMs: number[] } {
  const evidenceProductionMs: number[] = [], settlementExecutionMs: number[] = [];
  for (const step of inst.manifest.interactions) {
    const rec = c.steps[step.id];
    if (!rec || (rec.status !== "done" && rec.status !== "failed")) continue;
    const into = step.kind === "settlement" ? settlementExecutionMs : step.evidence ? evidenceProductionMs : undefined;
    const ms = rec.durationMs ?? Date.parse(rec.endedAt ?? "") - Date.parse(rec.startedAt ?? "");
    // A step with no recorded time is left out, never counted as taking none.
    if (into && Number.isFinite(ms) && ms >= 0) into.push(ms);
  }
  return { evidenceProductionMs, settlementExecutionMs };
}

/** Reads total user+system CPU ms for a child process on Linux via /proc/<pid>/stat; returns null if unavailable. */
export async function readProcCpuMs(pid: number | undefined): Promise<number | null> {
  if (!pid) return null;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const utime = Number(afterComm[11]);
    const stime = Number(afterComm[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    // Linux USER_HZ is 100 ticks/sec on standard x86_64/arm64 kernels (10 ms/tick).
    return (utime + stime) * 10;
  } catch {
    return null;
  }
}

export interface Dist {
  readonly count: number;
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly mean: number;
}

export function dist(samples: readonly number[]): Dist {
  if (samples.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number) => +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(3);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: +sorted[0]!.toFixed(3),
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: +sorted[sorted.length - 1]!.toFixed(3),
    mean: +(sum / sorted.length).toFixed(3),
  };
}

export function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSort);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalSort((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export interface WorkloadSpec {
  readonly schemaVersion: 1;
  readonly participants: number;
  readonly teams: number;
  readonly teamSize: number;
  readonly events: number;
  readonly authority: "sea-forge" | "off";
  readonly evidenceEnabled: boolean;
  readonly mode: string;
  readonly scenarios?: boolean;
  readonly cohort?: boolean;
  readonly seedPreexistingOffline?: boolean;
}

export function workloadSignature(spec: WorkloadSpec): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(canonicalSort(spec))).digest("hex")}`;
}

export async function dirBytes(rootDir: string): Promise<number> {
  if (!existsSync(rootDir)) return 0;
  let total = 0;
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) total += await dirBytes(full);
    else if (entry.isFile()) total += (await lstat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

export interface ResourceSnapshot {
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly storageBytes: number;
}

export async function snapshotResources(storageDir: string): Promise<ResourceSnapshot> {
  const cpu = process.cpuUsage();
  const mem = process.memoryUsage();
  return {
    cpuUserMs: +(cpu.user / 1000).toFixed(2),
    cpuSystemMs: +(cpu.system / 1000).toFixed(2),
    rssMb: +(mem.rss / (1024 * 1024)).toFixed(2),
    heapUsedMb: +(mem.heapUsed / (1024 * 1024)).toFixed(2),
    storageBytes: await dirBytes(storageDir),
  };
}

export function diffResources(before: ResourceSnapshot, after: ResourceSnapshot) {
  return {
    cpuUserMs: +(after.cpuUserMs - before.cpuUserMs).toFixed(2),
    cpuSystemMs: +(after.cpuSystemMs - before.cpuSystemMs).toFixed(2),
    cpuTotalMs: +((after.cpuUserMs - before.cpuUserMs) + (after.cpuSystemMs - before.cpuSystemMs)).toFixed(2),
    rssDeltaMb: +(after.rssMb - before.rssMb).toFixed(2),
    maxEndpointRssMb: +Math.max(before.rssMb, after.rssMb).toFixed(2),
    heapUsedMb: after.heapUsedMb,
    storageBytesBefore: before.storageBytes,
    storageBytesAfter: after.storageBytes,
    storageDeltaBytes: after.storageBytes - before.storageBytes,
  };
}

const DENIAL_CODES = new Set(["permission_denied", "unauthenticated", "unauthorized", "forbidden"]);
const DENIAL_PATTERN = /only a person may use institutions|permission[_ ]denied|unauthoriz|forbidden|not authorized|not allowed|sea-forge decided deny|approval[_ ]refused|policy denied|cannot perform/i;

/** Returns true strictly for genuine authorization denials; never counts timeouts, crashes, or generic errors. */
export function isAuthorizationDenial(error: unknown): boolean {
  if (error instanceof ServiceError && DENIAL_CODES.has(error.code)) return true;
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && DENIAL_CODES.has(code)) return true;
    const msg = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
    return DENIAL_PATTERN.test(msg);
  }
  return typeof error === "string" && DENIAL_PATTERN.test(error);
}

export interface EventOutcomeCheck {
  readonly expectedEvents: number;
  readonly settledExactlyOnce: number;
  readonly missing: readonly string[];
  readonly duplicated: readonly string[];
  readonly backpressured: readonly string[];
  readonly refusedDegraded: readonly string[];
  readonly ok: boolean;
}

export function verifyEventLedger(
  expectedIds: readonly string[],
  countsByEventId: ReadonlyMap<string, number>,
  backpressuredIds: ReadonlySet<string> = new Set(),
  refusedDegradedIds: ReadonlySet<string> = new Set(),
): EventOutcomeCheck {
  const missing: string[] = [];
  const duplicated: string[] = [];
  const backpressured: string[] = [];
  const refusedDegraded: string[] = [];
  let settledExactlyOnce = 0;
  for (const id of expectedIds) {
    const n = countsByEventId.get(id) ?? 0;
    if (n === 1) settledExactlyOnce++;
    else if (n > 1) duplicated.push(id);
    else if (refusedDegradedIds.has(id)) refusedDegraded.push(id);
    else if (backpressuredIds.has(id)) backpressured.push(id);
    else missing.push(id);
  }
  return {
    expectedEvents: expectedIds.length,
    settledExactlyOnce,
    missing,
    duplicated,
    backpressured,
    refusedDegraded,
    ok: missing.length === 0 && duplicated.length === 0,
  };
}

export const SCALE_POLICY = `version: "0.1"
rules:
  - name: workbench-capabilities
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
  - name: workbench-actions
    verdict: allow
    actor_role: service
    operation_kind: cognate_action
  - name: operator-approves
    verdict: allow
    actor_role: operator
    operation_kind: approval_resolution
`;

export interface ScaleSeaForgeHandle {
  readonly root: string;
  readonly socket: string;
  readonly worldRef: string;
  readonly externalAuthority: ExternalAuthority;
  readonly metrics: {
    calls: number;
    errors: number;
    latenciesMs: number[];
    degraded: boolean;
    callerWaitCpuMs: number;
  };
  procCpuMs(): Promise<number | null>;
  stop(): Promise<void>;
}

async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for sea-forge-server socket at ${path}`);
}

export async function startScaleSeaForge(seaForgeBin: string, modelSeaPath: string): Promise<ScaleSeaForgeHandle> {
  if (!existsSync(seaForgeBin)) throw new Error(`SEA_FORGE_SERVER_BIN not found: ${seaForgeBin}`);
  assertDomainforgeLockstep(DF);
  const root = await mkdtemp(join(tmpdir(), "wb-scale-sf-"));
  const socket = join(tmpdir(), `wb-scale-sf-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  await mkdir(join(root, "worlds"), { recursive: true });
  await copyFile(modelSeaPath, join(root, "worlds/interaction-model.sea"));
  const envelope = Bun.spawnSync([DF, "envelope", "--emit", "cep", "--world-name", "workbench", "interaction-model.sea"], { cwd: join(root, "worlds") });
  if (envelope.exitCode !== 0) throw new Error(`domainforge envelope failed: ${envelope.stderr.toString()}`);
  const worldRef = JSON.parse(envelope.stdout.toString()).scope.world_ref as string;

  const uid = process.getuid!();
  await writeFile(join(root, "policy.yaml"), SCALE_POLICY);
  await writeFile(join(root, "server.yaml"), JSON.stringify({
    socket_path: socket,
    root,
    identity: { bindings: [{ uid, actor_id: "cognate-service", roles: ["service"] }, { actor_id: "operator", roles: ["operator"] }] },
    gateway: { uid, actor: "cognate-service", delegable_actors: ["operator"] },
    cep_authority: { enabled: true, policy: "policy.yaml", worlds: [{ name: "workbench", base: "worlds", entry: "interaction-model.sea", files: ["interaction-model.sea"] }] },
  }));

  const proc = Bun.spawn([seaForgeBin], {
    env: { ...process.env, SEA_FORGE_ROOT: root, SEA_FORGE_SOCKET: socket },
    stdout: "ignore",
    stderr: "pipe",
  });
  await waitForFile(socket);

  const raw = externalAuthorityFromEnv({
    COGNATE_GOVERNANCE: "sea-forge",
    COGNATE_SEA_FORGE_SOCKET: socket,
    COGNATE_WORLD_REF: worldRef,
    COGNATE_SEA_FORGE_OPERATOR: "operator",
  });
  if (!raw) throw new Error("Failed to construct externalAuthority for scale benchmark");

  const metrics = { calls: 0, errors: 0, latenciesMs: [] as number[], degraded: false, callerWaitCpuMs: 0 };
  const origClient = raw.client;
  const wrappedClient = {
    ...origClient,
    async decide(operation: unknown, wr: unknown) {
      if (metrics.degraded) {
        metrics.errors++;
        throw new Error("SEA-Forge authority temporarily unavailable (injected degradation)");
      }
      const cpuBefore = process.cpuUsage();
      const t0 = performance.now();
      try {
        return await (origClient as { decide: (o: unknown, w: unknown) => Promise<unknown> }).decide(operation, wr);
      } catch (err) {
        metrics.errors++;
        throw err;
      } finally {
        metrics.calls++;
        metrics.latenciesMs.push(performance.now() - t0);
        const cpuAfter = process.cpuUsage(cpuBefore);
        metrics.callerWaitCpuMs += (cpuAfter.user + cpuAfter.system) / 1000;
      }
    },
  };
  // Preserve prototype methods from origClient while intercepting decide().
  const proxyClient = new Proxy(origClient, {
    get(target, prop, receiver) {
      if (prop === "decide") return wrappedClient.decide;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

  const externalAuthority: ExternalAuthority = {
    ...raw,
    client: proxyClient,
    governance: { ...raw.governance, authority: proxyClient },
  };

  return {
    root,
    socket,
    worldRef,
    externalAuthority,
    metrics,
    procCpuMs: () => readProcCpuMs(proc.pid),
    async stop() {
      try { proc.kill(); } catch { /* ignore */ }
      await proc.exited.catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
      await rm(socket, { force: true }).catch(() => undefined);
      await rm(`${socket}.lock`, { force: true }).catch(() => undefined);
    },
  };
}
