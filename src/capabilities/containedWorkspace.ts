// Opt-in Linux child-process namespace containment. Binary trust and runtime roots are host-owned;
// a caller can choose only an existing workspace directory, never the sandbox implementation.
import { NotShownYet, recordFact, SavedInDoubt } from "../workbench/record.ts";
import type { ExecutionPosture } from "../executionPosture.ts";
import { randomUUID } from "node:crypto";
import { readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { bubblewrapExecutionWorld, type BubblewrapExecutionWorldOptions, type ContainmentShowing, type ExecutionWorldProvider, type ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CODING } from "../agents/agentCoding.ts";
import { AGENT_HARNESS } from "../agents/agentHarness.ts";
import { EXPERT_AGENT } from "../experts/types.ts";
import { containedWorldId } from "./executionWorlds.ts";
import { workspaceForRoot, workspaceIdFor } from "./workspaceSelect.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";

export type ContainmentConfig = Omit<BubblewrapExecutionWorldOptions, "worldId" | "workspaceRoot">;
const ALLOWED_RUNTIME_ROOTS = new Set(["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64"]);

/** Structural validation only; this checks operator input shape, not binary provenance or patch status. */
export function validateContainmentConfig(value: unknown): ContainmentConfig {
  const fail = (reason: string): never => { throw new Error(`invalid host containment configuration: ${reason}`); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("expected an object");
  const raw = value as Record<string, unknown>;
  const allowed = new Set(["executablePath", "provenance", "runtimeRoots", "bunExecutable", "timeoutMs", "maxOutputBytes"]);
  if (Object.keys(raw).some(key => !allowed.has(key))) return fail("contains unsupported fields");
  if (typeof raw.executablePath !== "string" || !raw.executablePath.startsWith("/") || raw.executablePath.includes("\0")) return fail("executablePath must be an absolute path");
  const proof = raw.provenance;
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return fail("operator-verified provenance is required");
  const p = proof as Record<string, unknown>;
  if (Object.keys(p).some(key => !["operatorVerified", "binarySha256", "version", "source", "patchedCve202687766"].includes(key))
      || p.operatorVerified !== true || p.patchedCve202687766 !== true
      || typeof p.binarySha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.binarySha256)
      || typeof p.version !== "string" || !p.version.trim()
      || typeof p.source !== "string" || !p.source.trim()) return fail("provenance fields are invalid");
  if (!Array.isArray(raw.runtimeRoots) || raw.runtimeRoots.length === 0
      || raw.runtimeRoots.some(root => typeof root !== "string" || !ALLOWED_RUNTIME_ROOTS.has(root))) return fail("runtimeRoots must contain explicit supported public runtime directories");
  if (raw.bunExecutable !== undefined && (typeof raw.bunExecutable !== "string" || !raw.bunExecutable.startsWith("/") || raw.bunExecutable.includes("\0"))) return fail("bunExecutable must be an absolute path");
  if (raw.timeoutMs !== undefined && (!Number.isSafeInteger(raw.timeoutMs) || Number(raw.timeoutMs) < 1 || Number(raw.timeoutMs) > 300_000)) return fail("timeoutMs is outside the supported range");
  if (raw.maxOutputBytes !== undefined && (!Number.isSafeInteger(raw.maxOutputBytes) || Number(raw.maxOutputBytes) < 1024 || Number(raw.maxOutputBytes) > 16_777_216)) return fail("maxOutputBytes is outside the supported range");
  return {
    executablePath: raw.executablePath,
    provenance: {
      operatorVerified: p.operatorVerified as true,
      binarySha256: p.binarySha256,
      version: p.version,
      source: p.source,
      patchedCve202687766: p.patchedCve202687766 as true,
    },
    runtimeRoots: [...new Set(raw.runtimeRoots as string[])],
    ...(raw.bunExecutable ? { bunExecutable: raw.bunExecutable as string } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs as number } : {}),
    ...(raw.maxOutputBytes !== undefined ? { maxOutputBytes: raw.maxOutputBytes as number } : {}),
  };
}

export interface ContainedWorkspaceOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly registry: ExecutionWorldRegistry;
  /** Read at each use: a server can gain its configuration once, when a person attests. */
  readonly config?: ContainmentConfig | undefined;
  /** Why the configured sandbox is not in force. */
  readonly problem?: () => Promise<string | undefined>;
  /** Files that decide the sandbox policy; a workspace may not contain them. */
  readonly protectedFiles?: readonly string[];
  /** Host capture for this provider's showings (#215), threaded as a host option — never config JSON. */
  readonly onShowing?: (showing: ContainmentShowing) => void;
  /** The server's execution posture, reported by inspection (default "contained"). */
  readonly executionPosture?: ExecutionPosture;
  /** Host application data/config directory; used to prevent exposing secrets through the workspace bind. */
  readonly protectedHome?: string;
  /** Further secret-bearing directories (for example the Horizon key directory) that a workspace root must neither contain nor sit inside. */
  readonly protectedSecrets?: readonly string[];
  readonly semanticRefs: { readonly contained?: SemanticRef; readonly containmentInspect?: SemanticRef };
}

export interface ContainedWorkspaceInput { readonly path: string }

export interface ContainmentInspection {
  /** Where agent effects may run on this server (src/executionPosture.ts). */
  readonly executionPosture: ExecutionPosture;
  readonly configured: boolean;
  readonly platformSupported: boolean;
  readonly preflightRequired: true;
  /** Recorded sandbox worlds this server could not bring back; their folders need protecting again. */
  readonly unavailableWorlds?: readonly string[];
  readonly problem?: string;
  readonly reason?: string;
  readonly limits: {
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly runtimeRootCount: number;
  };
}

function inside(root: string, path: string): boolean { return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep); }
function titleFor(root: string): string { return root.split(sep).filter(Boolean).at(-1) ?? "Contained workspace"; }

function safeInspection(config: ContainmentConfig | undefined, executionPosture: ExecutionPosture): ContainmentInspection {
  const platformSupported = process.platform === "linux";
  let checked: ContainmentConfig | undefined;
  try { if (config) checked = validateContainmentConfig(config); } catch {}
  const limits = { timeoutMs: checked?.timeoutMs ?? 30_000, maxOutputBytes: checked?.maxOutputBytes ?? 1_048_576, runtimeRootCount: checked?.runtimeRoots.length ?? 0 };
  if (!config) return { executionPosture, configured: false, platformSupported, preflightRequired: true, reason: "host containment configuration is unavailable", limits };
  if (!checked) return { executionPosture, configured: false, platformSupported, preflightRequired: true, reason: "host containment configuration is invalid", limits };
  if (!platformSupported) return { executionPosture, configured: true, platformSupported: false, preflightRequired: true, reason: "Linux namespace containment is unavailable on this host", limits };
  return { executionPosture, configured: true, platformSupported: true, preflightRequired: true, reason: "select a dedicated root to run native containment preflight", limits };
}

/** Every path that is looked up to reach `file`, links and what they lead to included. */
export async function placesOnTheWay(file: string): Promise<readonly string[]> {
  const places: string[] = [];
  let rest = resolve(file).split(sep).filter(Boolean);
  let at: string = sep;
  for (let links = 0; rest.length > 0;) {
    const name = rest.shift()!;
    if (name === ".") continue;
    if (name === "..") { at = dirname(at); continue; }
    const here = join(at, name);
    places.push(here);
    const target = await readlink(here).catch(() => undefined);
    if (target === undefined) { at = here; continue; }
    if (++links > 40) throw new Error("too many links lead to the sandbox settings");
    rest = [...target.split(sep).filter(Boolean), ...rest];
    if (isAbsolute(target)) at = sep;
  }
  return places;
}

/** Runs that are not over and work in this folder, or may: an Expert's run does not name one. A run keeps the place it started in. */
export async function liveRunsIn(service: RuntimeService, caller: Caller, workspaceId: string): Promise<readonly string[]> {
  const live: string[] = [];
  for (const agent of [AGENT_CODING, AGENT_HARNESS, EXPERT_AGENT]) {
    for (const run of await service.listRuns(caller, { agent })) {
      if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") continue;
      const named = (run.input as { readonly workspaceId?: unknown } | null | undefined)?.workspaceId;
      if (named === undefined || named === workspaceId) live.push(run.runId);
    }
  }
  return live;
}

export function containedWorkspaceComponent(options: ContainedWorkspaceOptions): Component {
  const inspect = { id: "execution.containment.inspect", version: "1.0.0", semanticRef: options.semanticRefs.containmentInspect };
  const contained = { id: "workspace.contained.select", version: "1.0.0", semanticRef: options.semanticRefs.contained };
  const inFlight = new Map<string, Promise<{ readonly workspaceId: string; readonly root: string; readonly executionWorldId: string; readonly title: string; readonly choiceId: string }>>();
    async function select(input: unknown, ctx: HandlerContext) {
    await operatorOnly(ctx, contained.id, `${contained.id}: only a direct human operator may select a contained workspace`);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${contained.id}: accepts only a path`);
    const record = input as Record<string, unknown>;
    if (Object.keys(record).some(key => key !== "path") || typeof record.path !== "string" || !record.path.trim() || record.path.includes("\0")) {
      throw new Error(`${contained.id}: accepts only a path`);
    }
    if (!options.config) throw new Error(`${contained.id}: host containment configuration is unavailable`);
    let config: ContainmentConfig;
    try { config = validateContainmentConfig(options.config); }
    catch (error) { throw new Error(`${contained.id}: ${error instanceof Error ? error.message : "host containment configuration is invalid"}`); }
    if (process.platform !== "linux") throw new Error(`${contained.id}: Linux namespace containment is unavailable on this host`);
    if (!options.protectedHome) throw new Error(`${contained.id}: protected application home is unavailable`);

    let root: string;
    let protectedHome: string;
    try {
      [root, protectedHome] = await Promise.all([realpath(record.path), realpath(options.protectedHome)]);
    } catch {
      throw new Error(`${contained.id}: workspace root and protected application home must exist`);
    }
    if (root === "/" || !(await stat(root)).isDirectory()) throw new Error(`${contained.id}: choose an existing dedicated directory, not the filesystem root`);
    if (inside(root, protectedHome)) throw new Error(`${contained.id}: workspace root must not contain the protected application home`);
    for (const secret of options.protectedSecrets ?? []) {
      // The directory may not exist yet (it is created on first use); compare its resolved path then.
      const guarded = await realpath(secret).catch(() => resolve(secret));
      if (inside(root, guarded) || inside(guarded, root)) throw new Error(`${contained.id}: workspace root must not overlap a protected secrets directory`);
    }
    for (const file of options.protectedFiles ?? []) {
      // Every place on the way counts, not only the end: who can replace a link decides what is read.
      if ((await placesOnTheWay(file)).some((place) => inside(root, place))) throw new Error(`${contained.id}: workspace root must not contain the sandbox settings`);
    }
    const unavailable = await options.problem?.();
    if (unavailable) throw new Error(`${contained.id}: ${unavailable}`);

    const worldId = containedWorldId(config, root);
    const title = titleFor(root);
    const service = options.getService();
    const existing = inFlight.get(worldId);
    if (existing) return existing;
    const task = (async () => {
      let provider: ExecutionWorldProvider | undefined;
      let registeredHere = false;
      let durableWorldAlreadyRecorded = false;
      // A folder already open here (read only, or contained under earlier settings) keeps its id, so its sessions stay.
      const row = await workspaceForRoot(service, options.systemCaller, root, (world) => world === worldId || world === "local" || world.startsWith("contained-"));
      const workspaceId = row?.id ?? workspaceIdFor(worldId, root);
      // A run goes on where it started. Left alone it would act outside the sandbox while the folder is shown as contained.
      const moves = row !== undefined && row.executionWorldId !== worldId;
      try {
        if (moves && (await liveRunsIn(service, options.systemCaller, workspaceId)).length > 0) {
          throw new Error(`${contained.id}: an agent is still working or waiting for your answer in this folder. Stop it or let it finish, then try again.`);
        }
        const worldRows = (await service.readProjection(options.systemCaller, { name: "execution-worlds" })).rows;
        durableWorldAlreadyRecorded = worldRows.some(row => row.key === `record/${worldId}` || row.key.endsWith(`/record/${worldId}`));
        if (!options.registry.has(worldId)) {
          const connection = { kind: "linux-bubblewrap" as const, workspaceRoot: root };
          provider = await bubblewrapExecutionWorld({ ...config, worldId, workspaceRoot: root, ...(options.onShowing ? { onShowing: options.onShowing } : {}) } satisfies BubblewrapExecutionWorldOptions);
          options.registry.register(provider);
          registeredHere = true;
        }
        options.registry.get(worldId);
        const metadata = {
          containment: "linux-child-process-namespaces",
          network: "denied",
          workspace: basename(root),
          resourceLimits: "wall-time-and-output-only",
        };
        const connection = { kind: "linux-bubblewrap", workspaceRoot: root } as unknown as Json;
        const correlationId = `contained-config:${workspaceId}`;
        let choiceId: string;
        const moved = row !== undefined && row.executionWorldId !== worldId;
        if (row && durableWorldAlreadyRecorded && !moved) {
          choiceId = await recordFact(service, options.systemCaller, {
            kind: "workspace.selected", workspaceId,
          }, { correlationId });
        } else if ((durableWorldAlreadyRecorded && moved) || (await service.readProjection(options.systemCaller, { name: "workspaces" })).rows.some(entry => entry.key === `deleted/${workspaceId}`)) {
          // Its world is still recorded. The receipt of the first addition would only be answered again, adding nothing.
          // Only for a folder that moved or was removed. A world on record without its folder can also mean that the list of folders is behind.
          choiceId = await recordFact(service, options.systemCaller, {
            kind: "workspace.added", workspaceId, root, title, executionWorldId: worldId,
          }, { correlationId: `${correlationId}:${randomUUID()}` });
        } else {
          choiceId = await recordFact(service, options.systemCaller, {
            kind: "workspace.contained.added", workspaceId, root, title,
            executionWorldId: worldId, worldLabel: `Contained: ${basename(root)}`,
            worldMetadata: metadata, connection,
          }, { correlationId, key: `contained:${worldId}` });
        }
        // What began while the folder was moving may still have been given the old place.
        if (moves) for (const runId of await liveRunsIn(service, options.systemCaller, workspaceId)) {
          await service.cancelRun(options.systemCaller, { runId, reason: "The folder moved into the sandbox.", idempotencyKey: `moved:${worldId}:${runId}` });
        }
        return { workspaceId, root, executionWorldId: worldId, title, choiceId };
      } catch (error) {
        // What is on record, or may be, needs its sandbox to stay.
        const safeToRemoveNewProvider = !(error instanceof SavedInDoubt || error instanceof NotShownYet);
        if (registeredHere && !durableWorldAlreadyRecorded && safeToRemoveNewProvider) await options.registry.unregister(worldId).catch(() => {});
        throw error;
      }
    })();
    inFlight.set(worldId, task);
    try { return await task; }
    finally { if (inFlight.get(worldId) === task) inFlight.delete(worldId); }
  }

  return {
    id: "workspace:contained",
    provides: [inspect, contained],
    activate(fiber) {
      fiber.provide(inspect, async (_raw, ctx) => {
        await operatorOnly(ctx, inspect.id, `${inspect.id}: only a direct human operator may inspect host containment`);
        const inspection = safeInspection(options.config, options.executionPosture ?? "contained");
        const problem = await options.problem?.();
        const rows = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
        const unavailableWorlds = [...new Set(rows.flatMap((row) => {
          const worldId = (row.value as { readonly executionWorldId?: unknown } | null)?.executionWorldId;
          return typeof worldId === "string" && worldId.startsWith("contained-") && !options.registry.has(worldId) ? [worldId] : [];
        }))];
        return { ...(problem ? { ...inspection, configured: false, reason: problem, problem } : inspection), unavailableWorlds };
      });
      fiber.provide(contained, select);
    },
  };
}
