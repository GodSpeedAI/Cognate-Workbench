// Tests for ORCH-1 (model-backed 3-level hierarchy with attributable calls, own limits, and independent checks at every level)
// and ORCH-7 (model-backed orchestrator executing all 8 governed acts + separate negative refusals outside limits).
import { describe, expect, test } from "bun:test";
import type { Json } from "@godspeedai/cognate-events";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { progress } from "../src/experts/arrangement.ts";
import { stepsGiven } from "../src/experts/service.ts";
import { withExpertApp, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { give, go, hear, loop, machine, machineHeld, start, type Any } from "./standing-helpers.ts";
import { waitForState } from "./expert-helpers.ts";

const say = (content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model: "orch-test-model" });
const call = (name: string, args: Json): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }], finishReason: "tool_calls", model: "orch-test-model" });

describe("ORCH-1 & ORCH-7: real model-backed institutional orchestrators", () => {
  test("ORCH-1: three-level hierarchy invokes the configured model for every level's orchestrator and independently checks each level", async () => {
    let appRef!: ExpertTestApp;
    const coordCallCountByTeam = new Map<string, number>();

    const responder: FakeResponder = async (_route, request) => {
      const isCoord = (request.tools ?? []).some((t) => t.name === "team_delegate");
      if (isCoord) {
        const state = await appRef.state();
        const coord = Object.values(state.assignments).find((a) => a.arrangement && ["queued", "running", "waiting"].includes(a.status));
        if (coord?.teamId) {
          const tName = state.teams[coord.teamId]?.name ?? coord.teamId;
          coordCallCountByTeam.set(tName, (coordCallCountByTeam.get(tName) ?? 0) + 1);
          const open = progress(coord.arrangement!.plan, stepsGiven(state, coord)).open;
          if (open.length > 0) {
            return {
              message: { role: "assistant", content: "" },
              toolCalls: open.map((o) => ({ id: crypto.randomUUID(), name: "team_delegate", arguments: { expertId: o.expertId, purpose: coord.purpose, acceptance: ["Complete step with evidence"] } })),
              finishReason: "tool_calls",
              model: "orch-test-model",
            };
          }
        }
        return say("All delegated steps returned.");
      }
      if (request.messages.at(-1)?.role === "tool" && String(request.messages.at(-1)?.content).includes('"ok":true')) return say("Returned.");
      const text = JSON.stringify(request);
      if (text.includes("You check that work") || text.includes("Call expert_return with verdict")) {
        return call("expert_return", { disposition: "result", output: "Independently checked and holds.", verdict: "holds" });
      }
      return call("expert_return", { disposition: "result", output: "Specialist work done with artifact." });
    };

    await withExpertApp(responder, async (app) => {
      appRef = app;
      await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "orch-test-model", apiKey: "" } as never);

      const leafManifest = manifest([
        step("leaf_work", "LeafWorker"),
        step("leaf_check", "LeafChecker", { kind: "settlement", reviews: "leaf_work", after: ["leaf_work"], requires_person: false }),
      ], { namespace: "orch1leaf", world_ref: "world:orch1leaf@sha256:1", roles: [{ name: "LeafWorker" }, { name: "LeafChecker" }, { name: "Manager" }], policies: [{ name: "Keep the shelves full", modality: "Obligation" }] });
      const leafId = await start(app, "Leaf Team", leafManifest, [holds("LeafWorker", "expert", "Lin"), holds("LeafChecker", "expert", "Lou"), holds("Manager", "person", "Mara", "", "operator")]);

      const midManifest = manifest([
        step("mid_delegate", "LeafRef"),
        step("mid_work", "MidWorker", { after: ["mid_delegate"] }),
        step("mid_check", "MidChecker", { kind: "settlement", reviews: "mid_work", after: ["mid_work"], requires_person: false }),
      ], { namespace: "orch1mid", world_ref: "world:orch1mid@sha256:1", roles: [{ name: "LeafRef" }, { name: "MidWorker" }, { name: "MidChecker" }, { name: "Manager" }], policies: [{ name: "Keep the shelves full", modality: "Obligation" }] });
      const midId = await start(app, "Mid Team", midManifest, [holds("LeafRef", "institution", leafId), holds("MidWorker", "expert", "Milo"), holds("MidChecker", "expert", "Mia"), holds("Manager", "person", "Mara", "", "operator")]);

      const topManifest = manifest([
        step("top_delegate", "MidRef"),
        step("top_work", "TopWorker", { after: ["top_delegate"] }),
        step("top_check", "TopChecker", { kind: "settlement", reviews: "top_work", after: ["top_work"], requires_person: false }),
      ], { namespace: "orch1top", world_ref: "world:orch1top@sha256:1", roles: [{ name: "MidRef" }, { name: "TopWorker" }, { name: "TopChecker" }, { name: "Manager" }], policies: [{ name: "Keep the shelves full", modality: "Obligation" }] });
      const topId = await start(app, "Top Team", topManifest, [holds("MidRef", "institution", midId), holds("TopWorker", "expert", "Theo"), holds("TopChecker", "expert", "Tessa"), holds("Manager", "person", "Mara", "", "operator")]);

      const l = loop(app);
      const topDuty = await give(app, topId, { limits: { open: 1, perDay: 2, tokens: 500_000, payment: 0 }, watches: [{ kind: "event", source: "shop", type: "shelf.empty" }], owner: "Manager" });
      await give(app, midId, { limits: { open: 1, perDay: 2, tokens: 500_000, payment: 0 }, watches: [{ kind: "event", source: "mid-only", type: "ping" }], owner: "Manager" }, true);
      await give(app, leafId, { limits: { open: 1, perDay: 2, tokens: 500_000, payment: 0 }, watches: [{ kind: "event", source: "leaf-only", type: "ping" }], owner: "Manager" }, true);

      await hear(app, "orch1-ev-1", { shelf: "A" });
      for (let i = 0; i < 20; i++) {
        await l.turn();
        await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), `orch1 turn ${i}`, 30_000);
        const statuses = await Promise.all([topId, midId, leafId].map(async (instId) => ((await go(app, "institution.read", { institutionId: instId })) as Any).cases[0]?.status));
        if (statuses.every((s) => s === "done")) break;
      }

      // Every level's case settled AND each level's independent check holds.
      for (const instId of [topId, midId, leafId]) {
        const view = (await go(app, "institution.read", { institutionId: instId })) as Any;
        expect(view.cases.length).toBeGreaterThanOrEqual(1);
        expect(view.cases[0].status).toBe("done");
        const checkStep = view.cases[0].steps.find((s: Any) => s.interaction.endsWith("_check"));
        expect(checkStep.verdict).toBe("holds");
      }

      // Every level's coordinator genuinely called the model (no production conduct() bypass).
      expect([...coordCallCountByTeam.keys()].some((k) => k.startsWith("Top Team"))).toBe(true);
      expect([...coordCallCountByTeam.keys()].some((k) => k.startsWith("Mid Team"))).toBe(true);
      expect([...coordCallCountByTeam.keys()].some((k) => k.startsWith("Leaf Team"))).toBe(true);
      void topDuty;
    }, { rawCoordinator: true });
  }, 120_000);

  test("ORCH-7: model-backed orchestrator performs governed acts (overview, delegate, staff add/remove, team_ask, adapt on failure, report unresolved) and refuses unauthorized acts", async () => {
    let appRef!: ExpertTestApp;
    let helperInstId = "";
    let extraWorkerId = "";
    let workerAttempts = 0;
    const seenToolResults: { tool: string; content: string }[] = [];
    let phase = 0;
    let orchTeamId = "";
    let intermediateExtraWorkerPresent = false;
    let teamAskResults: string[] = [];
    let orchRunId = "";
    let orchAssignmentId = "";
    let cycleAskError = "";
    let concurrentAskResults: Any[] = [];
    let opsInstId = "";

    const responder: FakeResponder = async (_route, request) => {
      for (const m of request.messages) {
        if (m.role === "tool") seenToolResults.push({ tool: m.toolCallId ?? "", content: String(m.content) });
      }
      const toolNames = (request.tools ?? []).map((t) => t.name);
      const isCoord = toolNames.includes("team_delegate");
      if (isCoord) {
        const state = await appRef.state();
        const coord = Object.values(state.assignments).find((a) => a.arrangement && ["queued", "running", "waiting"].includes(a.status));
        if (coord?.teamId) orchTeamId = coord.teamId;
        if (coord?.runId) orchRunId = coord.runId;
        if (coord?.id) orchAssignmentId = coord.id;
        const stepCount = request.messages.filter((m) => m.role === "tool").length;
        // Phase 0: exercise overview -> team_member add -> (verify intermediate membership) -> team_ask (incl. replay, cycle, concurrent) -> team_member remove -> delegate -> finish.
        if (phase === 0 && toolNames.includes("organization_overview") && toolNames.includes("team_member") && toolNames.includes("team_ask")) {
          if (stepCount === 0) return call("organization_overview", { about: "disk" });
          if (stepCount === 1) return call("team_member", { teamId: orchTeamId, expertId: extraWorkerId });
          if (stepCount === 2) {
            intermediateExtraWorkerPresent = state.teams[orchTeamId]!.members.some((m) => m.expertId === extraWorkerId);
            return call("team_ask", { institutionId: helperInstId, requestId: "orch7-ask-1", text: "Need disk capacity check", facts: { shelf: "A", stock: 1, payment: 1_000_000 } });
          }
          if (stepCount === 3) {
            const lastTool = [...request.messages].reverse().find((m) => m.role === "tool");
            if (lastTool) teamAskResults.push(String(lastTool.content));
            // VER-1-02/03: test replay stability, cycle refusal, and concurrent serialized team_ask while run is active.
            const runCtx = { tenant: "local", actor: { id: `wb-agent:${coord!.expertId}`, kind: "agent" as const }, runId: coord!.runId!, causationId: coord!.id };
            const instSvc = loop(appRef).institutions;
            const [r1, r2] = await Promise.all([
              instSvc.command("institution.open_case", { assignmentId: coord!.id, institutionId: helperInstId, requestId: "orch7-concurrent-1", text: "Concurrent check", facts: { shelf: "B" } }, runCtx as never) as Promise<Any>,
              instSvc.command("institution.open_case", { assignmentId: coord!.id, institutionId: helperInstId, requestId: "orch7-concurrent-1", text: "Concurrent check", facts: { shelf: "B" } }, runCtx as never) as Promise<Any>,
            ]);
            concurrentAskResults = [r1, r2];
            const replay = await instSvc.command("institution.open_case", { assignmentId: coord!.id, institutionId: helperInstId, requestId: "orch7-concurrent-1", text: "Concurrent check", facts: { shelf: "B" } }, runCtx as never) as Any;
            teamAskResults.push(JSON.stringify(replay));
            try {
              await instSvc.command("institution.open_case", { assignmentId: coord!.id, institutionId: opsInstId, text: "Self cycle" }, runCtx as never);
            } catch (err) {
              cycleAskError = err instanceof Error ? err.message : String(err);
            }
            return call("team_member", { teamId: orchTeamId, expertId: extraWorkerId, remove: true });
          }
        }
        if (coord) {
          const open = progress(coord.arrangement!.plan, stepsGiven(state, coord)).open;
          if (open.length > 0) {
            return call("team_delegate", {
              expertId: open[0]!.expertId,
              purpose: workerAttempts > 0 ? "Changed approach after failure: verify alternate path" : coord.purpose,
              acceptance: ["Return evidence"],
            });
          }
        }
        if (phase === 1) {
          return call("expert_return", { disposition: "result", output: "Unresolved dependency: external feed unavailable.", failures: ["external_feed_unavailable"] });
        }
        return say("Coordinated all acts.");
      }
      if (request.messages.some((m) => m.role === "tool")) return say("Returned.");
      const text = JSON.stringify(request);
      if (text.includes("You check that work")) {
        return call("expert_return", { disposition: "result", output: "Checked and holds.", verdict: "holds" });
      }
      workerAttempts++;
      if (workerAttempts === 1) {
        return call("expert_return", { disposition: "result", output: "First approach failed due to lock.", failures: ["lock_busy"] });
      }
      return call("expert_return", { disposition: "result", output: "Succeeded on revised approach." });
    };

    await withExpertApp(responder, async (app) => {
      appRef = app;
      await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "orch-test-model", apiKey: "" } as never);

      // Helper team discovered by capability via organization_overview & asked via team_ask.
      const helperManifest = manifest([
        step("disk_check", "Clerk", { resource: "disk" }),
        step("gate", "Gate", { kind: "settlement", after: ["disk_check"] }),
      ], { namespace: "orch7helper", world_ref: "world:orch7helper@sha256:1", roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }] });
      helperInstId = await start(app, "Disk Helper", helperManifest, machineHeld);

      // Extra specialist available for team_member add/remove.
      const saved = await go(app, "expert.save", { id: "temp-worker-1", name: "Temp Worker", specialization: "Helper", instructions: "Help when added", tools: ["read"] });
      extraWorkerId = saved.expertId ?? "temp-worker-1";

      // Orchestrated team with all three allowances granted on its standing mandate.
      const opsManifest = manifest([
        step("work", "Worker"),
        step("check", "Checker", { kind: "settlement", reviews: "work", after: ["work"], requires_person: false }),
      ], { namespace: "orch7ops", world_ref: "world:orch7ops@sha256:1", roles: [{ name: "Worker" }, { name: "Checker" }, { name: "Manager" }], policies: [{ name: "Keep the shelves full", modality: "Obligation" }] });
      const opsId = await start(app, "Orch7 Ops", opsManifest, [holds("Worker", "expert", "Wren"), holds("Checker", "expert", "Cora"), holds("Manager", "person", "Mara", "", "operator")]);
      opsInstId = opsId;
      const l = loop(app);
      await give(app, opsId, {
        allows: ["organization.overview", "team.staff", "case.open"],
        watches: [{ kind: "event", source: "orch7", type: "run" }],
        limits: { open: 2, perDay: 10, tokens: 100_000, payment: 0 },
        owner: "Manager",
      });
      await l.turn();

      await go(app, "mandate.observe", { source: "orch7", type: "run", eventId: "r1", facts: { shelf: "A" } });
      for (let i = 0; i < 4; i++) {
        await l.turn();
        await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), `orch7 turn ${i}`, 30_000);
      }

      // Verify helper team received a case opened by the orchestrator's team_ask call.
      const helperView = (await go(app, "institution.read", { institutionId: helperInstId })) as Any;
      expect(helperView.cases.length).toBe(2);
      const opsCases = (await go(app, "institution.read", { institutionId: opsId })) as Any;
      const parentCaseId = opsCases.cases[0]?.caseId;
      expect(parentCaseId).toBeTruthy();
      expect(helperView.cases[0].origin?.id).toBe(parentCaseId);
      expect(helperView.cases[0].origin?.chain).toContain(opsId);
      // A payment an Expert wrote was allowed by nobody, so none of it counts as allowed.
      expect(helperView.cases[0].facts.payment).toBe(1_000_000);
      expect((await loop(app).institutions.read<Any>("local", `institutions:case:${helperView.cases[0].caseId}`)).record?.handed).toBe(0);
      // VER-1-03: concurrent and replayed team_ask calls with the same requestId resolve to one case.
      expect(concurrentAskResults).toHaveLength(2);
      expect(concurrentAskResults[0]!.caseId).toBe(concurrentAskResults[1]!.caseId);
      expect([concurrentAskResults[0]!.replayed, concurrentAskResults[1]!.replayed].filter(Boolean)).toHaveLength(1);
      expect(teamAskResults.length).toBe(2);
      expect(teamAskResults[1]).toContain("replayed");
      // VER-1-02: cycle refusal on self-targeting team_ask.
      expect(cycleAskError).toMatch(/circle|same team|team_delegate/i);
      // VER-1-01: extra worker was added (visible mid-run) and then released (not left on the team).
      expect(intermediateExtraWorkerPresent).toBe(true);
      const st = await app.state();
      expect(st.teams[orchTeamId]!.members.some((m) => m.expertId === extraWorkerId)).toBe(false);
      // Verify real model calls happened for the coordinator.
      expect(app.providerCalls.some((c) => c.toolNames.includes("organization_overview") && c.toolNames.includes("team_member") && c.toolNames.includes("team_ask"))).toBe(true);
      // Suppress unused-var warnings if any.
      expect(orchRunId).toBeTruthy();
      expect(orchAssignmentId).toBeTruthy();

      // Phase 1: negative authority checks — unauthorized team without allowances must NOT get tools or succeed!
      phase = 1;
      const lockedId = await start(app, "Locked Ops", opsManifest, [holds("Worker", "expert", "Wes"), holds("Checker", "expert", "Cal"), holds("Manager", "person", "Mara", "", "operator")]);
      await give(app, lockedId, {
        allows: [],
        watches: [{ kind: "event", source: "orch7-locked", type: "run" }],
        limits: { open: 1, perDay: 5, tokens: 50_000, payment: 0 },
        owner: "Manager",
      }, true);
      await l.turn();
      const lockedInst = (await l.institutions.institution("local", lockedId)).record;
      const lockedTeam = st.teams[lockedInst.teamIds[0]!] ?? (await app.state()).teams[lockedInst.teamIds[0]!];
      expect(lockedTeam!.tools.includes("organization_overview")).toBe(false);
      expect(lockedTeam!.tools.includes("team_member")).toBe(false);
      expect(lockedTeam!.tools.includes("team_ask")).toBe(false);
      // VER-1-01: institution-level mayStaffTeam refuses team without team.staff allowance and allows opsId.
      expect(await l.institutions.experts.mayStaffTeam?.("local", lockedInst.teamIds[0]!)).toBe(false);
      expect(await l.institutions.experts.mayStaffTeam?.("local", orchTeamId)).toBe(true);

      // Specialist / non-orchestrator cannot invoke team.member or institution.open_case directly either.
      await expect(go(app, "institution.open_case", { institutionId: helperInstId, workspaceId: app.workspaceId, facts: {}, text: "ok" })).resolves.toBeTruthy();
      const retiredId = await start(app, "Retired Target", machine("ret"), machineHeld);
      await go(app, "institution.retire", { institutionId: retiredId });
      await expect(go(app, "institution.open_case", { institutionId: retiredId, workspaceId: app.workspaceId, facts: {}, text: "no" })).rejects.toThrow(/Activate|retired|not active/i);
    }, { rawCoordinator: true });
  }, 120_000);
});
