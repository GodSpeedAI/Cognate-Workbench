// External agent-harness capabilities (J-HARNESS-detect / -session / -approval / -cancel / -unavailable).
//
//   agent.harness.list       {refresh?}  -> detected CLIs on the SERVER HOST (+ host platform)
//   session.harness.bind     {sessionId, harnessId|null, permissionMode?, model?} -> durable binding
//   session.harness.resolve  {sessionId} -> the binding the agent reads (recorded step)
//   harness.turn.advance     internal step the `agent.harness` run invokes repeatedly
//
// Local world only: harness sessions use the explicit host-process runner (src/agents/harness/
// hostProcess.ts) because the Cognate execution port cannot stream or accept stdin. Workspaces in
// remote, contained, SSH or WSL worlds are refused with a reason. See
// .agents/reports/ui-production-readiness/framework-gap-streaming-process.md.
import { randomUUID } from "node:crypto";
import type { ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import type { CapabilityContract, Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { operatorOnly, requireOperator } from "../workbench/operatorGuard.ts";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { giveUp, inSessionTurn, nowUses } from "./sessionAgentGate.ts";
import { findHarness, isPermissionMode, postureFor, type HarnessPermissionMode } from "../agents/harness/catalog.ts";
import type { HarnessDetector } from "../agents/harness/detect.ts";
import type { GovernedHarness } from "../agents/harness/governed/host.ts";
import type { HarnessSessionHost, AdvanceInput } from "../agents/harness/sessions.ts";
import type { SessionHarnessBindingRow } from "../projections/sessionHarnessBindings.ts";


/** The CLIs with a sandboxed launch. */
export const GOVERNED_HARNESSES: ReadonlySet<string> = new Set(["opencode"]);
export const GOVERNED_POSTURE = "governed-sandbox";
const governedRefusal = (governed: GovernedHarness | undefined): string =>
  governed
    ? "its actions cannot be governed. Choose OpenCode (it runs in a sandbox) or the native agent."
    : "running an external CLI needs a configured Linux sandbox (COGNATE_LINUX_CONTAINMENT_CONFIG). Use the native agent.";

export interface HarnessBindInput {
  readonly sessionId: string;
  readonly harnessId: string | null;
  readonly permissionMode?: string;
  readonly model?: string;
}

export interface HarnessAdvanceInput {
  readonly op: "start" | "respond" | "continue" | "stop" | "patch-refused";
  readonly patchId?: string;
  readonly reason?: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly message?: string;
  readonly responses?: readonly { readonly requestId: string; readonly approved: boolean }[];
  readonly harnessId?: string;
}

export interface HarnessResolved {
  readonly harnessId: string | null;
  readonly label?: string;
  readonly permissionMode?: string;
  readonly model?: string;
  readonly posture?: string;
  readonly resumeId?: string;
}

interface WorkspaceValue { readonly root: string; readonly executionWorldId: string; readonly title: string }

export function harnessComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly registry: ExecutionWorldRegistry;
  readonly detector: HarnessDetector;
  readonly host: HarnessSessionHost;
  /** SEA-Forge governance on: only a CLI with a sandboxed launch may run. */
  readonly governanceActive: boolean;
  /** Present when governed launches are possible on this host. */
  readonly governed?: GovernedHarness | undefined;
  readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>>;
}): Component {
  const contract = (id: string): CapabilityContract => ({ id, version: "1.0.0", semanticRef: options.semanticRefs[id] });
  const contracts = ["agent.harness.list", "session.harness.bind", "session.harness.resolve", "harness.turn.advance", "session.turn.find"].map(contract);

  const sessionRow = async (sessionId: string): Promise<{ readonly workspaceId: string } | undefined> => {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: "sessions" })).rows;
    return rows.find((r) => r.key === sessionId || r.key.endsWith(`/${sessionId}`))?.value as { readonly workspaceId: string } | undefined;
  };
  const bindingRow = async (sessionId: string): Promise<SessionHarnessBindingRow | undefined> => {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: "session-harness-bindings" })).rows;
    return rows.find((r) => r.key === sessionId || r.key.endsWith(`/${sessionId}`))?.value as unknown as SessionHarnessBindingRow | undefined;
  };
  const workspaceOf = async (workspaceId: string): Promise<WorkspaceValue> => {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
    const row = rows.find((r) => r.key === `record/${workspaceId}`);
    if (!row) throw new Error(`harness: unknown workspace ${workspaceId}`);
    return row.value as unknown as WorkspaceValue;
  };
  /** Refuses anything but a workspace in a world of kind `local`, with the reason. */
  const assertWorld = (workspace: WorkspaceValue, sandboxed: boolean): void => {
    const world = options.registry.list().find((w) => w.worldId === workspace.executionWorldId);
    // A sandboxed CLI copies the folder from this machine, so a contained workspace on this machine works too.
    if (!world || !(world.kind === "local" || (sandboxed && world.kind === "linux-bubblewrap"))) {
      throw new Error(
        `harness sessions run only on workspaces in this machine's local world. "${workspace.title}" lives in ${world ? `a ${world.kind} world ("${world.worldId}")` : `an unavailable world ("${workspace.executionWorldId}")`}. ` +
          `Use the native agent here, or open the folder on the machine running the Workbench. (Remote, contained, SSH and WSL harness sessions wait for a streaming process port in the Cognate execution layer.)`,
      );
    }
  };
  /** Under governance a CLI runs only if it has a sandboxed launch. Returns whether this one will be sandboxed. */
  const assertGovernable = (harnessId: string): boolean => {
    if (!options.governanceActive) return false;
    if (options.governed && GOVERNED_HARNESSES.has(harnessId)) return true;
    throw new Error(`${findHarness(harnessId)?.label ?? harnessId} is unavailable while SEA-Forge governance is on: ${governedRefusal(options.governed)}`);
  };
  const activeRun = async (sessionId: string): Promise<boolean> => {
    const runs = await options.getService().listRuns(options.systemCaller, { correlationId: `session:${sessionId}` });
    return runs.some((r) => r.status === "running" || r.status === "waiting");
  };

  /** The bindings follow the record. The next start reads them, so the change is over only once they show it. */
  const shows = async (sessionId: string, harnessId: string | null): Promise<void> => {
    for (const deadline = Date.now() + 10_000; ; await Bun.sleep(5)) {
      const { rows } = await options.getService().readProjection(options.systemCaller, { name: "session-harness-bindings" });
      const row = rows.find((r) => r.key === sessionId || r.key.endsWith(`/${sessionId}`))?.value as { readonly harnessId?: string | null } | null | undefined;
      if ((row?.harnessId ?? null) === harnessId) return;
      if (Date.now() > deadline) throw new Error("session.harness.bind: the change of agent is recorded but not shown yet. Look at the session's agent before you send.");
    }
  };

  const finished = async (runId: string): Promise<void> => {
    for (const deadline = Date.now() + 10_000; ; await Bun.sleep(5)) {
      const run = await options.getService().getRun(options.systemCaller, { runId });
      if (run.status === "completed") return;
      if (run.status !== "running") throw new Error("session.harness.bind: the change of agent could not be recorded. Try again.");
      // It may still be recorded later. A turn checks the agent again when it runs, so it cannot reach another one.
      if (Date.now() > deadline) throw new Error("session.harness.bind: it is not known yet whether the agent was changed. Look at the session's agent before you send.");
    }
  };

  return {
    id: "harness",
    provides: contracts,
    activate(fiber) {
      fiber.provide(contract("agent.harness.list"), async (raw,ctx) => {
        const input = (raw ?? {}) as { readonly refresh?: boolean; readonly modelsFor?: string };
        if (typeof input.modelsFor === "string") {
          await operatorOnly(ctx,"agent.harness.list");
          // The sandbox uses the model configured in Workbench, so there is no list to choose from.
          if (assertGovernable(input.modelsFor)) return { models: [] };
          return {models:await options.detector.models(input.modelsFor,input.refresh===true)} as unknown as Json;
        }
        const list = await options.detector.list({ refresh: input.refresh === true });
        if (!options.governanceActive) return list as unknown as Json;
        // The sandbox has one behaviour: no permission mode or model to choose.
        const harnesses = list.harnesses.map((h) => options.governed && GOVERNED_HARNESSES.has(h.id)
          ? { ...h, governed: "sandbox" as const, permissionModes: [], modelMechanism: "none" as const }
          : { ...h, governed: "refused" as const });
        return { ...list, harnesses, governance: { refusal: governedRefusal(options.governed), available: options.governed ? [...GOVERNED_HARNESSES] : [] } } as unknown as Json;
      });

      fiber.provide(contract("session.harness.resolve"), async (raw) => {
        const { sessionId } = raw as { readonly sessionId: string };
        const row = await bindingRow(sessionId);
        const entry = row?.harnessId ? findHarness(row.harnessId) : undefined;
        const out: HarnessResolved = row?.harnessId && entry
          ? { harnessId: row.harnessId, label: entry.label, ...(row.permissionMode ? { permissionMode: row.permissionMode } : {}), ...(row.model ? { model: row.model } : {}), ...(options.governanceActive ? { posture: GOVERNED_POSTURE } : row.posture ? { posture: row.posture } : {}), ...(row.resumeId ? { resumeId: row.resumeId } : {}) }
          : { harnessId: null };
        return out as unknown as Json;
      });

      // What became of a start whose answer was lost. It waits its turn, so a start still being made is seen.
      fiber.provide(contract("session.turn.find"), async (raw, ctx) => {
        await operatorOnly(ctx, "session.turn.find");
        const { sessionId, messageId } = (raw ?? {}) as { readonly sessionId?: unknown; readonly messageId?: unknown };
        if (typeof sessionId !== "string" || typeof messageId !== "string" || !messageId) throw new Error("session.turn.find: a sessionId and a messageId are required");
        return inSessionTurn(sessionId, async () => {
          const runs = await options.getService().listRuns(options.systemCaller, { correlationId: `session:${sessionId}` });
          const run = runs.find((r) => (r.input as { messageId?: unknown } | null)?.messageId === messageId);
          // The page takes "none" as final, so it is: a start that has not got here yet is refused when it does.
          if (!run) giveUp(messageId);
          return { runId: run?.runId ?? null } as unknown as Json;
        });
      });

      fiber.provide(contract("session.harness.bind"), async (raw, ctx) => {
        // Capability-bundles tranche P (§1.6.iv): binding an external agent CLI to a session decides
        // which harness executes — a human act, refused (and recorded) from inside any run.
        // SLP: the refusal records through the `agent.config` seam — the kernel injects no `emit`
        // into handler contexts (Cognate 0.16.0), so an emit-cast recorder would silently drop it.
        await requireOperator(ctx, "session.harness.bind", async (event) => {
          await options.getService().startRun(options.systemCaller, {
            agent: AGENT_CONFIG,
            input: { kind: "workbench.recorded", events: [event] } as never,
            idempotencyKey: randomUUID(),
          });
        });
        const input = raw as HarnessBindInput;
        if (typeof input.sessionId !== "string" || !input.sessionId.trim()) throw new Error("session.harness.bind: a sessionId is required");
        // A turn that is starting and this change take turns, see sessionAgentGate.
        return inSessionTurn(input.sessionId, async () => {
          const session = await sessionRow(input.sessionId);
          if (!session) throw new Error(`session.harness.bind: unknown session ${input.sessionId}`);
          if (await activeRun(input.sessionId)) throw new Error("session.harness.bind: a run is active in this session — stop it or wait for it to finish before changing the agent");
          const record = async (payload: Record<string, Json>): Promise<void> => {
            const { runId } = await options.getService().startRun(options.systemCaller, {
              agent: AGENT_CONFIG,
              input: { kind: "session.recorded", events: [{ type: "session.harness.bound", payload: { sessionId: input.sessionId, workspaceId: session.workspaceId, ...payload } }] },
              idempotencyKey: randomUUID(),
              correlationId: `session:${input.sessionId}`,
              scopeId: input.sessionId,
            });
            // In the record before this turn ends, so the next start reads it.
            await finished(runId);
            await shows(input.sessionId, (payload.harnessId as string | null | undefined) ?? null);
          };
          if (input.harnessId === null || input.harnessId === undefined) {
            await record({ harnessId: null });
            return { sessionId: input.sessionId, workspaceId: session.workspaceId, harnessId: null };
          }
          const entry = typeof input.harnessId === "string" ? findHarness(input.harnessId) : undefined;
          if (!entry) throw new Error(`session.harness.bind: unknown harness ${String(input.harnessId)}`);
          const sandboxed = assertGovernable(entry.id);
          // In the sandbox nothing is asked for; what leaves it is decided by SEA-Forge.
          const mode = sandboxed ? "ask" : ((input.permissionMode ?? "ask") as string);
          if (!isPermissionMode(entry, mode)) throw new Error(`session.harness.bind: ${entry.label} does not offer the "${mode}" permission mode (offers: ${entry.permissionModes.join(", ")})`);
          const model = !sandboxed && typeof input.model === "string" ? input.model.trim() : undefined;
          if (model !== undefined && model !== "" && (model.length > 200 || /^-|[\u0000-\u001f\s]/.test(model))) throw new Error("session.harness.bind: the model must be a plain identifier (no spaces, control characters or a leading dash)");
          assertWorld(await workspaceOf(session.workspaceId), sandboxed);
          const launch = await options.detector.launchFor(entry.id);
          if (!launch) throw new Error(`session.harness.bind: ${entry.label} is not installed on this machine. Install it (${entry.installHint.command ?? entry.installHint.url}), then refresh the list. ${entry.signInHint}`);
          const posture = sandboxed ? GOVERNED_POSTURE : postureFor(entry, mode as HarnessPermissionMode);
          await record({ harnessId: entry.id, permissionMode: mode, ...(model ? { model } : {}), posture });
          return { sessionId: input.sessionId, workspaceId: session.workspaceId, harnessId: entry.id, label: entry.label, permissionMode: mode, ...(model ? { model } : {}), posture };
        });
      });

      fiber.provide(contract("harness.turn.advance"), async (raw, ctx) => {
        const input = raw as HarnessAdvanceInput;
        if (!ctx.runId) throw new Error("harness.turn.advance: only an agent run may drive a harness session");
        if (input.op === "patch-refused") {
          if (!options.governed || typeof input.patchId !== "string") throw new Error("harness.turn.advance: there is no change set to refuse");
          options.governed.refuse(input.sessionId, input.patchId, input.reason ?? "refused");
          return { events: [], stop: "completed" };
        }
        let step: AdvanceInput;
        if (input.op === "start") {
          if (typeof input.message !== "string" || !input.message.trim()) throw new Error("harness.turn.advance: a message is required");
          const binding = await bindingRow(input.sessionId);
          const entry = binding?.harnessId ? findHarness(binding.harnessId) : undefined;
          if (!binding || !entry) throw new Error("harness.turn.advance: this session is not bound to a harness");
          if (input.harnessId !== undefined && entry.id !== input.harnessId) throw new Error(nowUses(entry.id));
          if (binding.workspaceId !== input.workspaceId) throw new Error("harness.turn.advance: the session is bound in a different workspace");
          const sandboxed = assertGovernable(entry.id);
          const workspace = await workspaceOf(input.workspaceId);
          assertWorld(workspace, sandboxed);
          step = {
            runId: ctx.runId,
            op: "start",
            harnessId: entry.id,
            cwd: workspace.root,
            message: input.message,
            mode: (binding.permissionMode ?? "ask") as HarnessPermissionMode,
            ...(binding.model ? { model: binding.model } : {}),
            ...(binding.resumeId ? { resumeId: binding.resumeId } : {}),
            ...(sandboxed ? { governed: { sessionId: input.sessionId, workspaceId: input.workspaceId } } : {}),
          };
        } else if (input.op === "respond") {
          step = { runId: ctx.runId, op: "respond", responses: input.responses ?? [] };
        } else {
          step = { runId: ctx.runId, op: input.op === "stop" ? "stop" : "continue" };
        }
        const progress = ctx.progress ? (p: { kind: "text"; text: string }) => ctx.progress!(p as unknown as Json) : undefined;
        const result = await options.host.advance(step, { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(progress ? { progress } : {}) });
        return result as unknown as Json;
      });
    },
  };
}
