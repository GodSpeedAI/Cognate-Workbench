// Journey J-COG-focus-authority: an operator's focus changes only by the operator's own act.
// The human-only guard is wired into both the UI request path and the focus publish path, and the
// authenticated origin survives the transport. An agent or browser-mediated principal may propose a
// focus through the existing path (`ui.request` op `focus`) — the proposal is recorded and leaves
// focus where it was — and a request that claims the operator's own identity is refused, naming the
// origin the runtime authenticated. A governed-event warning may stay salient without moving focus.
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { allowCapabilities, type Component } from "@godspeedai/cognate-kernel-api";
import type { Json } from "@godspeedai/cognate-events";
import { createExecutionWorldRegistry, localExecutionWorld } from "@godspeedai/cognate-execution";
import { createRuntime, type Runtime } from "@godspeedai/cognate-runtime-bun";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";
import { cognitiveComponent } from "../src/capabilities/cognitive.ts";
import { agentCognitiveAgent } from "../src/agents/agentCognitive.ts";

const OPERATOR = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
const AGENT = { actor: { id: "agent.coding", kind: "agent" as const }, tenant: "local" };
const SYSTEM = { actor: { id: "system", kind: "system" as const }, tenant: "local" };

const FOCUS_CAPABILITIES = [
  "ui.focus.publish", "ui.context", "ui.request", "ui.pending",
  "case.open", "criterion.freeze", "world.freeze", "verification.run", "world.settle", "affordance.field",
  "filesystem.resolve", "filesystem.readText", "filesystem.list", "process.exec",
];

const dependencyContracts = ["filesystem.resolve", "filesystem.readText", "filesystem.list", "process.exec"].map((id) => ({ id, version: "1.0.0" }));

/** The bounded stub the cognitive handlers sit on: no real filesystem or process. */
function stubDependencies(): Component {
  const [resolveContract, readContract, listContract, execContract] = dependencyContracts;
  let rev = 0;
  return {
    id: "test:cognitive-dependencies",
    provides: dependencyContracts,
    activate(fiber) {
      fiber.provide(resolveContract!, async (input) => ({ path: String((input as { path?: unknown }).path ?? ".") }));
      fiber.provide(readContract!, async () => ({ content: "" }));
      fiber.provide(listContract!, async () => ({ entries: [] }));
      // Distinct `git rev-parse HEAD` output per call, so a baseline and a candidate hash differently.
      fiber.provide(execContract!, async (input) => {
        const argv = (input as { argv?: readonly string[] }).argv ?? [];
        if (argv[0] === "git") return { exitCode: 0, stdout: `rev-${++rev}\n`, stderr: "", timedOut: false };
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      });
    },
  };
}

async function waitDone(runtime: Runtime, runId: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const state = await runtime.service.getRun(OPERATOR, { runId });
    if (state.status === "completed") return;
    if (state.status === "failed" || state.status === "cancelled") throw new Error(`run ended ${state.status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("run did not finish");
}

const invoke = (runtime: Runtime, caller: typeof OPERATOR | typeof AGENT | typeof SYSTEM, capability: string, input: Json) =>
  runtime.service.invoke(caller, { capability, input });

async function events(runtime: Runtime): Promise<{ eventType: string; payload: any }[]> {
  const out: { eventType: string; payload: any }[] = [];
  for await (const e of runtime.service.events(OPERATOR, {})) out.push({ eventType: e.eventType, payload: e.payload });
  return out;
}

describe("J-COG-focus-authority", () => {
  test("only the operator's own act moves focus; a proposal is recorded and unchanged; claiming the operator is refused with the real origin", async () => {
    // An agent whose run proposes a focus through the existing path — the shape a mediated principal
    // reaches. It cannot move focus; it can only record a proposal.
    const proposingAgent: AgentDefinition = {
      id: "test.focus-proposer",
      version: "1.0.0",
      async run(_input, context) {
        return (await context.invoke("ui.request", { op: "focus", ref: "evidence:7" })) as Json;
      },
    };
    const inspectingAgent: AgentDefinition = {
      id: "test.affordance-inspector",
      version: "1.0.0",
      async run(_input, context) {
        return await context.invoke("affordance.field", { caseId: "C1", directOperator: true }) as Json;
      },
    };
    let runtime: Runtime | undefined, behind = false;
    const component = cognitiveComponent({
      getService: () => {
        if (!runtime) throw new Error("runtime not initialized");
        // A view that has stopped on an error still answers, and says so.
        return behind ? { ...runtime.service, readProjection: async () => ({ rows: [], checkpoint: { position: 0, status: "error" } }) } as unknown as Runtime["service"] : runtime.service;
      },
      systemCaller: SYSTEM,
      registry: createExecutionWorldRegistry([localExecutionWorld()]),
    });
    runtime = await createRuntime({
      store: ":memory:",
      policy: allowCapabilities("focus-authority-test", FOCUS_CAPABILITIES),
      actions: { authorize: () => ({ allow: true, reason: "test" }) },
      agents: [proposingAgent, inspectingAgent, agentCognitiveAgent], execution: { recorders: ["agent.cognitive"] },
      components: [stubDependencies(), component],
    });

    try {
      const focused = async () => ((await invoke(runtime!, OPERATOR, "ui.context", {})) as { neighborhood?: { focused?: string } }).neighborhood?.focused;

      // AC1 — a direct operator input moves focus.
      await invoke(runtime, OPERATOR, "ui.focus.publish", { focus: { ref: "evidence:5", caseId: "C1" } });
      expect(await focused()).toBe("evidence:5");

      // AC2 (page-mediated) — a proposal through the existing focus path is recorded and leaves focus unchanged.
      const page = (await invoke(runtime, OPERATOR, "ui.request", { op: "focus", ref: "evidence:6" })) as { status?: string; ref?: string };
      expect(page.status).toBe("proposed");
      expect(page.ref).toBe("evidence:6");
      expect(await focused()).toBe("evidence:5");

      // AC2 (agent) — an agent run's proposal is recorded and leaves focus unchanged.
      const run = await runtime.service.startRun(AGENT, { agent: proposingAgent.id, input: {}, idempotencyKey: randomUUID() });
      await waitDone(runtime, run.runId);
      expect(await focused()).toBe("evidence:5");

      // The proposals are recorded and observable; the focus they leave behind is still the operator's.
      const pending = (await invoke(runtime, OPERATOR, "ui.pending", {})) as { focus?: { ref?: string }; proposals?: readonly { ref: string; actor: string }[]; surfaces?: readonly { schemaVersion: string; blocks: readonly { kind: string; tone?: string }[] }[] };
      expect(pending.focus?.ref).toBe("evidence:5");
      expect(pending.proposals?.map((p) => p.ref)).toEqual(expect.arrayContaining(["evidence:6", "evidence:7"]));

      // AC4 — a governed-event warning is shown salient (a warn callout the frame renders as a live region) and leaves focus unchanged.
      const warning = pending.surfaces?.find((s) => s.schemaVersion === "cognate.surface/2" && s.blocks.some((b) => b.kind === "callout" && b.tone === "warning"));
      expect(warning).toBeDefined();
      expect(await focused()).toBe("evidence:5");

      // The proposals are recorded durably too — a governed event, not only the ephemeral store.
      // The in-run recording run is submitted fire-and-forget, so poll for it to land.
      let recorded: { eventType: string; payload: any }[] = [];
      for (const end = Date.now() + 3000; Date.now() < end; await Bun.sleep(25)) {
        recorded = (await events(runtime)).filter((e) => e.eventType === "ui.focus.proposed");
        if (recorded.some((e) => e.payload.ref === "evidence:7")) break;
      }
      expect(recorded.map((e) => e.payload.ref)).toEqual(expect.arrayContaining(["evidence:6", "evidence:7"]));

      // AC3 — a request that claims the operator's own act through the transport is refused, naming the authenticated origin.
      await expect(invoke(runtime, AGENT, "ui.focus.publish", { focus: { ref: "evidence:8" } })).rejects.toThrow(/only a direct operator may do this, not agent \\?"agent\.coding/);
      await expect(invoke(runtime, AGENT, "ui.request", { op: "focus", ref: "evidence:9", origin: "operator" })).rejects.toThrow(/only a direct operator may do this, not agent \\?"agent\.coding/);
      expect(await focused()).toBe("evidence:5");

      // AC5 — opening a view leaves focus unchanged.
      // The warning comes from the proposal, not from the view of it, so it is shown although that view is behind.
      behind = true;
      await invoke(runtime, OPERATOR, "ui.request", { op: "focus", ref: "evidence:8" });
      behind = false;
      expect(JSON.stringify(await invoke(runtime, OPERATOR, "ui.pending", {}))).toContain("ui:focus-proposal:evidence:8");

      await invoke(runtime, OPERATOR, "ui.request", { op: "inspect", ref: "evidence:5" });
      expect(await focused()).toBe("evidence:5");

      // AC5 — approving a capability action (settling the candidate) leaves focus unchanged.
      await invoke(runtime, OPERATOR, "case.open", { caseId: "C1", desiredOutcome: "behaviour preserved", checks: [{ id: "unit", argv: ["true"] }] });
      const { criterionHash } = (await invoke(runtime, OPERATOR, "criterion.freeze", { caseId: "C1", spec: { version: 1, requiredChecks: ["unit"], observed: [], unobserved: [], guardrails: [], protectedInvariants: [] } })) as { criterionHash: string };
      const base = (await invoke(runtime, OPERATOR, "world.freeze", { caseId: "C1", kind: "baseline", worldId: "local", root: "/tmp/x", criterionHash })) as { worldHash: string };
      const cand = (await invoke(runtime, OPERATOR, "world.freeze", { caseId: "C1", kind: "candidate", worldId: "local", root: "/tmp/x", parentWorldHash: base.worldHash, criterionHash })) as { worldHash: string };
      await invoke(runtime, OPERATOR, "verification.run", { caseId: "C1", worldId: "local", root: "/tmp/x", candidateHash: cand.worldHash, checks: [{ id: "unit", argv: ["true"] }] });
      // A user-started run inherits a user actor but cannot take the operator's role.
      const inspection = await runtime.service.startRun(OPERATOR, { agent: inspectingAgent.id, input: {}, idempotencyKey: randomUUID() });
      await waitDone(runtime, inspection.runId);
      const { output } = await runtime.service.getRun(OPERATOR, { runId: inspection.runId });
      const agentField = await invoke(runtime, AGENT, "affordance.field", { caseId: "C1", directOperator: true }) as any;
      expect(output).toEqual(agentField);
      expect(agentField.blocked.find((b: any) => b.id === "settle").blockedBy).toContain("human-authority-required");
      await expect(invoke(runtime, AGENT, "world.settle", { caseId: "C1", candidateHash: cand.worldHash })).rejects.toThrow(/not-human-authority/);
      expect((await invoke(runtime, OPERATOR, "affordance.field", { caseId: "C1" }) as any).primary).toBe("settle");
      await invoke(runtime, OPERATOR, "world.settle", { caseId: "C1", candidateHash: cand.worldHash });
      expect(await focused()).toBe("evidence:5");
    } finally {
      await runtime.close();
    }
  }, 120_000);
});
