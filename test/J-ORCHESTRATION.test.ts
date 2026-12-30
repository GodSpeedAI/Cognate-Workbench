// Integration tests for ORCH-2 (full OS process restart), ORCH-3 (mid-case worker & lead replacement
// with new limits and late result/command refusal), ORCH-4 (human-only, exclusively-Expert agent-only,
// and mixed teams on the same lifecycle), and ORCH-5 (actual Expert orchestrator forming and dissolving
// a temporary team via expert_return with direct, delegated, and scheduled post-retirement guards).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@godspeedai/cognate-events";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { progress } from "../src/experts/arrangement.ts";
import { ExpertsService, stepsGiven } from "../src/experts/service.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { waitForState, withExpertApp, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { give, go, loop, machine, mandateOf, office, quiet, start } from "./standing-helpers.ts";

type Any = Record<string, any>;
const T = 90_000;
const say = (content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model: "m" });
const call = (name: string, args: Json): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }], finishReason: "tool_calls", model: "m" });
const read = (app: ExpertTestApp, institutionId: string) => go(app, "institution.read", { institutionId });

async function invokeAs(app: ExpertTestApp, actorId: string, capability: string, input: unknown): Promise<Any> {
  const l = loop(app);
  return (await l.institutions.command(capability, input, { tenant: LOCAL_OPERATOR.tenant, actor: { id: actorId, kind: "user" as const } } as unknown as HandlerContext)) as Any;
}

async function spawnServerProcess(home: string): Promise<{ proc: Bun.Subprocess<"ignore", "pipe", "pipe">; url: string }> {
  const script = `
    import { startServer } from "./src/server.ts";
    const srv = await startServer({
      home: process.env.ORCH_TEST_HOME,
      host: "127.0.0.1",
      port: 0,
      devAuth: true,
      enableScheduleEvaluation: false,
      executionPosture: "uncontained-local",
      externalAuthority: null,
      publicBasePath: null,
    });
    console.log(JSON.stringify({ ready: true, url: srv.url }));
    const stop = async () => { await srv.stop(); process.exit(0); };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  `;
  const proc = Bun.spawn(["bun", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, ORCH_TEST_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (const line of buf.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as { ready?: boolean; url?: string };
        if (parsed.ready && parsed.url) {
          reader.releaseLock();
          return { proc, url: parsed.url };
        }
      } catch {
        // Not the JSON readiness line yet.
      }
    }
  }
  proc.kill();
  const errText = await new Response(proc.stderr).text();
  throw new Error(`Child server did not become ready. stdout=${buf} stderr=${errText}`);
}

test("ORCH-2: team, active standing duty, revision history, and populated cases survive a full OS process restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "orch2-restart-"));
  const workspaceDir = join(home, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  let child1: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let child2: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const s1 = await spawnServerProcess(home);
    child1 = s1.proc;
    const client1 = createClient({ service: createRemoteRuntimeService(connectTransport(s1.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    const call1 = async (capability: string, input: unknown) => (await client1.invoke(capability, input as never)) as unknown as Any;

    const selected = await call1("workspace.select", { path: workspaceDir });
    const workspaceId = selected.workspaceId as string;
    expect(typeof workspaceId).toBe("string");
    // Give projections a moment to index the selected workspace.
    await Bun.sleep(150);

    const twoStep = office("orch2");
    const bindings1 = [
      holds("Clerk", "program", "facts.present", "lot"),
      holds("Manager", "person", "Mara", "", LOCAL_OPERATOR.actor.id),
    ];
    const proposed = await call1("institution.propose", { title: "Restart Ops", manifest: twoStep, bindings: bindings1 });
    await call1("institution.activate", { institutionId: proposed.institutionId, expectedDigest: proposed.digest });

    // Rebind once so team revision history has 2 revisions before restart.
    await call1("institution.rebind", {
      institutionId: proposed.institutionId,
      expectedRevision: 1,
      role: "Clerk",
      binding: holds("Clerk", "program", "facts.present", "lot"),
      openCases: "keep",
    });

    // Propose, approve, and revise an active standing mandate so duty revision history is populated.
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const dutyProposed = await call1("mandate.propose", {
      institutionId: proposed.institutionId,
      title: "Watch restart alerts",
      direction: "Watch restart alerts and verify ops health",
      serves: { kind: "policy", name: "Keep the shelves full" },
      watches: [{ kind: "event", source: "restart:sensor", type: "ping" }],
      workspaceId,
      owner: "Manager",
      doneWhen: ["Checked"],
      facts: { area: "restart", lot: "PRE-1" },
      limits: { open: 2, perDay: 10, tokens: 20_000, payment: 0 },
      expiresAt,
      intervene: "risk = high",
      endWhen: "settled >= 50",
      evidence: "restart_checked = true",
    });
    await call1("mandate.activate", { mandateId: dutyProposed.mandateId, expectedDigest: dutyProposed.digest });
    const revised = await call1("mandate.manage", {
      mandateId: dutyProposed.mandateId,
      action: "revise",
      terms: { limits: { open: 2, perDay: 8, tokens: 20_000, payment: 0 } },
      why: "Tighten daily cap before restart",
    });
    expect(revised.revision).toBe(2);

    // Open and settle a real case before restart.
    const opened = await call1("institution.open_case", {
      institutionId: proposed.institutionId,
      workspaceId,
      facts: { lot: "PRE-1" },
      text: "Pre-restart case",
      doneWhen: ["Checked"],
    });
    const beforeView = await call1("institution.read", { institutionId: proposed.institutionId });
    const settleStepBefore = beforeView.cases[0].steps.find((s: Any) => s.interaction === "settle");
    const preSettled = await call1("institution.decide", {
      institutionId: proposed.institutionId,
      caseId: opened.caseId,
      interaction: "settle",
      decision: "done",
      expectedDigest: settleStepBefore.digest,
      note: "Settled before OS restart",
    });
    expect(preSettled.status).toBe("done");

    const snapInstBefore = await call1("institution.read", { institutionId: proposed.institutionId });
    const snapDutyBefore = (await call1("mandate.list", {})).mandates.find((m: Any) => m.mandateId === dutyProposed.mandateId);
    expect(snapDutyBefore).toBeTruthy();

    await client1.close();
    // True OS process termination: SIGTERM and wait for process exit.
    child1.kill("SIGTERM");
    await child1.exited;
    child1 = undefined;

    // Launch a completely fresh OS process on the exact same home directory.
    const s2 = await spawnServerProcess(home);
    child2 = s2.proc;
    const client2 = createClient({ service: createRemoteRuntimeService(connectTransport(s2.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    const call2 = async (capability: string, input: unknown) => (await client2.invoke(capability, input as never)) as unknown as Any;

    const snapInstAfter = await call2("institution.read", { institutionId: proposed.institutionId });
    const snapDutyAfter = (await call2("mandate.list", {})).mandates.find((m: Any) => m.mandateId === dutyProposed.mandateId);

    // Verify exact team ID, bindings, revision history, mandate ID, duty terms, mandate history, and prior cases survived full process restart.
    expect(snapInstAfter.institution.institutionId).toBe(snapInstBefore.institution.institutionId);
    expect(snapInstAfter.institution.revision).toBe(2);
    expect(snapInstAfter.institution.bindings).toEqual(snapInstBefore.institution.bindings);
    expect(snapInstAfter.cases.map((c: Any) => ({ caseId: c.caseId, status: c.status, steps: c.steps.map((x: Any) => [x.interaction, x.status, x.output]) }))).toEqual(
      snapInstBefore.cases.map((c: Any) => ({ caseId: c.caseId, status: c.status, steps: c.steps.map((x: Any) => [x.interaction, x.status, x.output]) })),
    );
    expect(snapDutyAfter.mandateId).toBe(snapDutyBefore.mandateId);
    expect(snapDutyAfter.status).toBe("active");
    expect(snapDutyAfter.revision).toBe(2);
    expect(snapDutyAfter.terms).toEqual(snapDutyBefore.terms);
    expect(snapDutyAfter.history).toEqual(snapDutyBefore.history);

    // Confirm the restored team continues settling new cases cleanly.
    const opened2 = await call2("institution.open_case", {
      institutionId: proposed.institutionId,
      workspaceId,
      facts: { lot: "POST-1" },
      text: "Post-restart case",
      doneWhen: ["Checked"],
    });
    const postView = await call2("institution.read", { institutionId: proposed.institutionId });
    const postCase = postView.cases.find((c: Any) => c.caseId === opened2.caseId);
    const postSettle = postCase.steps.find((s: Any) => s.interaction === "settle");
    const postSettled = await call2("institution.decide", {
      institutionId: proposed.institutionId,
      caseId: opened2.caseId,
      interaction: "settle",
      decision: "done",
      expectedDigest: postSettle.digest,
      note: "Settled after OS restart",
    });
    expect(postSettled.status).toBe("done");
    await client2.close();
  } finally {
    if (child1) { child1.kill("SIGTERM"); await child1.exited; }
    if (child2) { child2.kill("SIGTERM"); await child2.exited; }
    rmSync(home, { recursive: true, force: true });
  }
}, T);

test("ORCH-3: mid-case worker & actual orchestrator/lead replacement enforces new limits on the original case and refuses late worker results and late lead commands", async () => {
  // Part A: Active Team orchestrator replacement while assignments are mid-flight + late handoff & late delegate refusal.
  let holdWorker: (() => void) | null = null;
  let workerBlocked = false;
  const workerGate = new Promise<void>((resolve) => { holdWorker = resolve; });
  let delegatedOnce = false;
  let capturedWorkerRunId = "";
  let capturedLeadRunId = "";
  let capturedWorkerAssignmentId = "";
  let capturedLeadAssignmentId = "";

  const responder: FakeResponder = async (_route, request) => {
    const tools = (request.tools ?? []).map((t) => t.name);
    if (tools.includes("team_delegate")) {
      if (!delegatedOnce) {
        delegatedOnce = true;
        return call("team_delegate", { expertId: "exp-worker-1", purpose: "Hold work mid-flight", acceptance: ["Done"] });
      }
      await workerGate;
      return say("Lead done.");
    }
    workerBlocked = true;
    await workerGate;
    return say("Worker done.");
  };

  await withExpertApp(responder, async (app) => {
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    await go(app, "expert.save", { id: "exp-lead-1", name: "Lead One", specialization: "Leads", instructions: "Delegate work", tools: ["team_delegate", "team_message"] });
    await go(app, "expert.save", { id: "exp-lead-2", name: "Lead Two", specialization: "Backup Lead", instructions: "Delegate work", tools: ["team_delegate", "team_message"] });
    await go(app, "expert.save", { id: "exp-worker-1", name: "Worker One", specialization: "Works", instructions: "Work", tools: ["team_message"] });
    await go(app, "team.save", { id: "team-orch3", name: "Live Ops", tools: ["team_delegate", "team_message"], limits: { maxAssignments: 10, maxUnread: 20 } });
    await go(app, "team.member", { teamId: "team-orch3", expertId: "exp-lead-1", tools: ["team_delegate", "team_message"] });
    await go(app, "team.member", { teamId: "team-orch3", expertId: "exp-lead-2", tools: ["team_delegate", "team_message"] });
    await go(app, "team.member", { teamId: "team-orch3", expertId: "exp-worker-1", tools: ["team_message"] });
    await go(app, "team.replaceOrchestrator", { teamId: "team-orch3", expertId: "exp-lead-1" });
    await go(app, "team.activate", { teamId: "team-orch3", active: true });

    await go(app, "team.converse", { teamId: "team-orch3", workspaceId: app.workspaceId, message: "Start live work" });
    await waitForState(app, (s) => {
      const workerA = Object.values(s.assignments).find((a) => a.expertId === "exp-worker-1" && !!a.runId);
      const leadA = Object.values(s.assignments).find((a) => a.expertId === "exp-lead-1" && !!a.runId);
      if (workerA && leadA && workerBlocked) {
        capturedWorkerRunId = workerA.runId!;
        capturedLeadRunId = leadA.runId!;
        capturedWorkerAssignmentId = workerA.id;
        capturedLeadAssignmentId = leadA.id;
        return true;
      }
      return false;
    }, "worker and orchestrator mid-flight", 20_000);

    // Without transferWhileActive, transferring orchestration mid-flight is guarded by default.
    await expect(go(app, "team.replaceOrchestrator", { teamId: "team-orch3", expertId: "exp-lead-2" })).rejects.toThrow("Wait for or cancel");

    // With transferWhileActive: true, the actual Team Orchestrator is replaced mid-case and unfinished work is cancelled.
    const replaced = await go(app, "team.replaceOrchestrator", { teamId: "team-orch3", expertId: "exp-lead-2", transferWhileActive: true });
    expect(replaced.ok).toBe(true);
    expect(replaced.cancelledAssignmentIds).toContain(capturedLeadAssignmentId);
    expect(replaced.cancelledAssignmentIds).toContain(capturedWorkerAssignmentId);

    const afterReplace = await app.state();
    expect(afterReplace.teams["team-orch3"]!.members.find((m) => m.role === "orchestrator")?.expertId).toBe("exp-lead-2");
    expect(afterReplace.assignments[capturedWorkerAssignmentId]!.status).toBe("cancelled");
    expect(afterReplace.assignments[capturedLeadAssignmentId]!.status).toBe("cancelled");

    // Explicitly deliver the former worker's late result and former orchestrator's late command through ExpertsService.
    const expertsSvc = new ExpertsService(app.app.runtime.service, { actor: { id: "system", kind: "system" }, tenant: LOCAL_OPERATOR.tenant });
    const workerCtx = { tenant: LOCAL_OPERATOR.tenant, actor: { kind: "agent" as const, id: "exp-worker-1" }, runId: capturedWorkerRunId } as unknown as HandlerContext;
    await expect(expertsSvc.command("team.handoff", {
      assignmentId: capturedWorkerAssignmentId,
      disposition: "result",
      output: "Late worker answer that must be refused",
      artifacts: [],
      evidence: [],
      uncertainties: [],
      failures: [],
      followUp: [],
      requestId: "late-handoff-1",
    }, workerCtx)).rejects.toThrow(/Untrusted or inactive|already cancelled|late handoff refused/i);

    const leadCtx = { tenant: LOCAL_OPERATOR.tenant, actor: { kind: "agent" as const, id: "exp-lead-1" }, runId: capturedLeadRunId } as unknown as HandlerContext;
    await expect(expertsSvc.command("team.delegate", {
      assignmentId: capturedLeadAssignmentId,
      expertId: "exp-worker-1",
      purpose: "Unauthorized late command from former lead",
      acceptance: ["Done"],
      requestId: "late-delegate-1",
    }, leadCtx)).rejects.toThrow(/Untrusted or inactive|Only the authorized Team Orchestrator|sole Orchestrator/i);

    holdWorker?.();
  });

  // Part B: Institution mid-case replacement of worker AND lead with tighter limits applied to the ORIGINAL ongoing case
  // and explicit refusal of the former lead's decision even with a FRESH digest.
  await withExpertApp(quiet, async (app) => {
    const subManifest = machine("sub");
    const teamA = await start(app, "TeamA", subManifest, [
      holds("Clerk", "person", "Ana", "", "actor:ana"),
      holds("Gate", "person", "Gil", "", "actor:gil"),
      holds("Manager", "person", "Mae", "", "actor:mae"),
    ]);
    const teamB = await start(app, "TeamB", subManifest, [
      holds("Clerk", "program", "facts.present", "lot"),
      holds("Gate", "program", "facts.compare", "stock >= 0"),
      holds("Manager", "person", "Mae", "", "actor:mae"),
    ]);
    // Put a tighter limit (capacity = 0) on replacement worker TeamB BEFORE replacing TeamA mid-case.
    await go(app, "resource.set", { resource: `team:${teamB}`, amount: 0, why: "Zero capacity replacement limit" });

    const mainManifest = manifest([
      step("prep", "Prep"),
      step("do_work", "Worker", { after: ["prep"] }),
      step("approve", "Manager", { kind: "settlement", after: ["do_work"], requires_person: true }),
    ], { namespace: "orch3case", world_ref: "world:orch3case@sha256:1" });
    const mainId = await start(app, "Main Team", mainManifest, [
      holds("Prep", "program", "facts.present", "lot"),
      holds("Worker", "institution", teamA),
      holds("Manager", "person", "Mara", "", "actor:mara"),
    ]);

    const opened = await go(app, "institution.open_case", { institutionId: mainId, workspaceId: app.workspaceId, facts: { lot: "M1", stock: 1 }, text: "Mid-case replacement" });
    const caseId = opened.caseId as string;
    const view1 = await read(app, mainId);
    const prepStepBefore = view1.cases[0].steps.find((s: Any) => s.interaction === "prep");
    expect(prepStepBefore.status).toBe("done");
    expect(["running", "waiting"]).toContain(view1.cases[0].status);

    // Mid-case: replace Worker TeamA -> TeamB (openCases: "move"). TeamB's 0-capacity limit MUST apply to THIS ORIGINAL CASE!
    const moved1 = await go(app, "institution.rebind", {
      institutionId: mainId,
      expectedRevision: 1,
      role: "Worker",
      binding: holds("Worker", "institution", teamB),
      openCases: "move",
    });
    expect(moved1.moved).toBe(1);
    const viewAfterWorkerMove = await read(app, mainId);
    expect(viewAfterWorkerMove.cases[0].caseId).toBe(caseId);
    expect(["running", "waiting"]).toContain(viewAfterWorkerMove.cases[0].status);
    const doWorkAfterMove = viewAfterWorkerMove.cases[0].steps.find((s: Any) => s.interaction === "do_work");
    expect(doWorkAfterMove.status).toBe("working");
    expect(doWorkAfterMove.note).toContain("TeamB has no room for do_work now");
    // Continuity: prep step's original completion timestamp is preserved unchanged.
    expect(viewAfterWorkerMove.cases[0].steps.find((s: Any) => s.interaction === "prep").endedAt).toBe(prepStepBefore.endedAt);

    // Raise TeamB's capacity to 1 and advance the SAME original case -> TeamB executes do_work and case advances to Manager (Mara).
    await go(app, "resource.set", { resource: `team:${teamB}`, amount: 1, why: "Room opened for replacement" });
    const advanced = await go(app, "institution.advance", { institutionId: mainId, caseId });
    expect(advanced.status).toBe("waiting");
    expect(advanced.reason).toContain("Mara");

    // Mid-case: replace human lead Manager Mara (actor:mara) -> Nia (actor:nia) with openCases: "move".
    await go(app, "institution.rebind", {
      institutionId: mainId,
      expectedRevision: 2,
      role: "Manager",
      binding: holds("Manager", "person", "Nia", "", "actor:nia"),
      openCases: "move",
    });

    // Fetch a FRESH digest for approve on the current revision.
    const viewAfterLeadMove = await read(app, mainId);
    const approveStep = viewAfterLeadMove.cases[0].steps.find((s: Any) => s.interaction === "approve");
    const freshDigest = approveStep.digest as string;
    expect(freshDigest).toBeTruthy();

    // Former lead Mara submits institution.decide WITH THE FRESH DIGEST -> MUST BE REFUSED based on current-holder identity!
    await expect(invokeAs(app, "actor:mara", "institution.decide", {
      institutionId: mainId,
      caseId,
      interaction: "approve",
      decision: "done",
      expectedDigest: freshDigest,
      note: "Late command from former lead Mara",
    })).rejects.toThrow(/Only Nia \(actor actor:nia\), who currently holds Manager, may decide approve; actor:mara is not authorized/);

    // Current lead Nia submits institution.decide with the same fresh digest -> succeeds and settles the original case!
    const settled = await invokeAs(app, "actor:nia", "institution.decide", {
      institutionId: mainId,
      caseId,
      interaction: "approve",
      decision: "done",
      expectedDigest: freshDigest,
      note: "Settled by replacement lead Nia",
    });
    expect(settled.status).toBe("done");
    const finalView = await read(app, mainId);
    expect(finalView.cases[0].steps.find((s: Any) => s.interaction === "prep").endedAt).toBe(prepStepBefore.endedAt);
    expect(finalView.cases[0].steps.find((s: Any) => s.interaction === "do_work").status).toBe("done");
    const approveFinal = finalView.cases[0].steps.find((s: Any) => s.interaction === "approve");
    expect(approveFinal.participant).toBe("Nia");
    expect(approveFinal.status).toBe("done");
    expect(approveFinal.output).toBe("Settled by replacement lead Nia");
  });
}, T);

test("ORCH-4: human-only, exclusively-Expert agent-only (with independent Expert settler), and mixed teams all settle through the same institution lifecycle", async () => {
  let appRef!: ExpertTestApp;
  const responder: FakeResponder = async (_route, request) => {
    if ((request.tools ?? []).some((t) => t.name === "team_delegate")) {
      const state = await appRef.state();
      const root = Object.values(state.assignments).find((a) => a.arrangement && ["running", "waiting", "queued"].includes(a.status))!;
      const open = progress(root.arrangement!.plan, stepsGiven(state, root)).open[0];
      return open ? call("team_delegate", { expertId: open.expertId, purpose: "Do your step", acceptance: ["Done"] }) : say("Stage finished.");
    }
    if (JSON.stringify(request).includes("You check that work")) {
      return call("expert_return", { disposition: "result", output: "Independently verified by Expert settler.", verdict: "holds" });
    }
    return say("Work output produced by Expert worker.");
  };

  await withExpertApp(responder, async (app) => {
    appRef = app;
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);

    const commonManifest = manifest([
      step("work", "Worker"),
      step("settle", "Settler", { kind: "settlement", reviews: "work", after: ["work"], requires_person: false }),
    ], { namespace: "orch4", world_ref: "world:orch4@sha256:1" });

    // Negative check: same Expert cannot hold both Worker and Settler.
    await expect(go(app, "institution.propose", {
      title: "Invalid self-settling agent team",
      manifest: commonManifest,
      bindings: [holds("Worker", "expert", "Ada"), holds("Settler", "expert", "Ada")],
    })).rejects.toThrow(/cannot both do work and review it|cannot check or settle/i);

    // 1. Human-only team
    const humanId = await start(app, "Human-Only Team", commonManifest, [
      holds("Worker", "person", "Hana", "", "actor:hana"),
      holds("Settler", "person", "Soren", "", "actor:soren"),
    ]);
    const hCase = await go(app, "institution.open_case", { institutionId: humanId, workspaceId: app.workspaceId, facts: { kind: "human" }, text: "Human-only case" });
    const hView1 = await read(app, humanId);
    await invokeAs(app, "actor:hana", "institution.decide", {
      institutionId: humanId, caseId: hCase.caseId, interaction: "work", decision: "done", expectedDigest: hView1.cases[0].steps.find((s: Any) => s.interaction === "work").digest, note: "Hana finished work",
    });
    const hView2 = await read(app, humanId);
    const hDone = await invokeAs(app, "actor:soren", "institution.decide", {
      institutionId: humanId, caseId: hCase.caseId, interaction: "settle", decision: "holds", expectedDigest: hView2.cases[0].steps.find((s: Any) => s.interaction === "settle").digest, note: "Soren settled work",
    });
    expect(hDone.status).toBe("done");

    // 2. Agent-only team: exclusively Expert role holders, including independent Expert settler, NO programs and NO human steps.
    const agentId = await start(app, "Agent-Only Team", commonManifest, [
      holds("Worker", "expert", "Ada"),
      holds("Settler", "expert", "Ben"),
    ]);
    const aCase = await go(app, "institution.open_case", { institutionId: agentId, workspaceId: app.workspaceId, facts: { kind: "agent" }, text: "Agent-only case" });
    await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "agent-only team stage", 30_000);
    const aDone = await go(app, "institution.advance", { institutionId: agentId, caseId: aCase.caseId });
    expect(aDone.status).toBe("done");
    const aView = await read(app, agentId);
    expect(aView.cases[0].steps.map((s: Any) => [s.interaction, s.substrate, s.participant, s.status, s.verdict ?? null])).toEqual([
      ["work", "expert", "Ada", "done", null],
      ["settle", "expert", "Ben", "done", "holds"],
    ]);

    // 3. Mixed team: Expert Worker + Person Settler.
    const mixedId = await start(app, "Mixed Team", commonManifest, [
      holds("Worker", "expert", "Ada"),
      holds("Settler", "person", "Mara", "", "actor:mara"),
    ]);
    const mCase = await go(app, "institution.open_case", { institutionId: mixedId, workspaceId: app.workspaceId, facts: { kind: "mixed" }, text: "Mixed case" });
    await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "mixed team expert stage", 30_000);
    const mMoved = await go(app, "institution.advance", { institutionId: mixedId, caseId: mCase.caseId });
    expect(mMoved.status).toBe("waiting");
    const mView = await read(app, mixedId);
    const mDone = await invokeAs(app, "actor:mara", "institution.decide", {
      institutionId: mixedId, caseId: mCase.caseId, interaction: "settle", decision: "holds", expectedDigest: mView.cases[0].steps.find((s: Any) => s.interaction === "settle").digest, note: "Mara settled mixed case",
    });
    expect(mDone.status).toBe("done");
  });
}, T);

test("ORCH-5: actual Expert orchestrator forms a temporary team via expert_return, it works, orchestrator dissolves it (1 case), and direct/delegated/scheduled starts all fail afterwards while its record stays", async () => {
  let appRef!: ExpertTestApp;
  let nextOrchestratorProposal: Record<string, unknown> | undefined;

  const responder: FakeResponder = async (_route, request) => {
    const isCoordinator = (request.tools ?? []).some((t) => t.name === "team_delegate");
    if (isCoordinator) {
      const state = await appRef.state();
      const coord = Object.values(state.assignments).find((a) => a.arrangement && ["queued", "running", "waiting"].includes(a.status));
      if (coord) {
        const open = progress(coord.arrangement!.plan, stepsGiven(state, coord)).open;
        if (open.length > 0) {
          return {
            message: { role: "assistant", content: "" },
            toolCalls: open.map((o) => ({ id: crypto.randomUUID(), name: "team_delegate", arguments: { expertId: o.expertId, purpose: coord.purpose, acceptance: ["Done"] } })),
            finishReason: "tool_calls",
            model: "m",
          };
        }
      }
      const proposal = nextOrchestratorProposal;
      if (proposal && coord?.expertId.endsWith("-lead") && coord.teamId && state.teams[coord.teamId]?.name.startsWith("Origin Ops")) {
        nextOrchestratorProposal = undefined;
        return call("expert_return", {
          disposition: "result",
          output: "Coordinator reviewed completed steps and proposed organizational change.",
          proposal: proposal as Json,
        });
      }
      return say("Every step of this stage has come back.");
    }
    if (request.messages.some((m) => m.role === "tool")) return say("Returned.");
    const promptText = JSON.stringify(request);
    if (promptText.includes("You check that work")) {
      return call("expert_return", { disposition: "result", output: "Checked and holds.", verdict: "holds" });
    }
    return say("Inspected spill.");
  };

  await withExpertApp(responder, async (app) => {
    appRef = app;
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);

    // Originating team has real Expert bindings (so materialize() creates an actual Expert coordinator/orchestrator `inst-*-lead`)
    // plus a third step so a subset temporary team can be formed out of its own steps and roles.
    const extraSubId = await start(app, "Extra Sub", machine("extrasub"), [
      holds("Clerk", "program", "facts.present", "dirt"),
      holds("Gate", "program", "facts.compare", "stock >= 0"),
      holds("Manager", "person", "Mara", "", LOCAL_OPERATOR.actor.id),
    ]);
    const opsManifest = manifest([
      step("extra", "Extra"),
      step("inspect", "Inspector", { after: ["extra"] }),
      step("check", "Checker", { kind: "settlement", reviews: "inspect", after: ["inspect"], requires_person: false }),
    ], { namespace: "orch5", world_ref: "world:orch5@sha256:1", roles: [{ name: "Extra" }, { name: "Inspector" }, { name: "Checker" }, { name: "Manager" }], policies: [{ name: "Keep the shelves full", modality: "Obligation" }] });
    const originId = await start(app, "Origin Ops", opsManifest, [
      holds("Extra", "institution", extraSubId),
      holds("Inspector", "expert", "Ines"),
      holds("Checker", "expert", "Omar"),
      holds("Manager", "person", "Mara", "", LOCAL_OPERATOR.actor.id),
    ]);
    // Confirm an actual Expert coordinator/orchestrator exists for Origin Ops.
    const originRecord = (await read(app, originId)).institution;
    expect(originRecord.teamIds.length).toBeGreaterThan(0);
    const originState = await app.state();
    const orchestrator = originState.teams[originRecord.teamIds[0]]!.members.find((m) => m.role === "orchestrator");
    expect(orchestrator?.expertId).toContain("-lead");

    // Seed 3 evidence cases on record with dirt = yes.
    const evidenceIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const c = await go(app, "institution.open_case", { institutionId: originId, workspaceId: app.workspaceId, facts: { dirt: "yes", stock: 1, seq: i }, text: `Spill evidence ${i}` });
      await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), `seed case ${i}`, 30_000);
      const done = await go(app, "institution.advance", { institutionId: originId, caseId: c.caseId });
      expect(done.status).toBe("done");
      evidenceIds.push(c.caseId);
    }

    // Activate an authorized standing mandate allowing temporary team formation and dissolution.
    const duty = await give(app, originId, {
      limits: { open: 3, perDay: 10, tokens: 100_000, payment: 0 },
      allows: ["team.form", "team.dissolve"],
      watches: [{ kind: "event", source: "orch5:sensor", type: "spill" }],
      owner: "Manager",
    });
    const l = loop(app);

    // 1. Actual running Expert inside Origin Ops proposes `team.form` via `expert_return` under the authorized mandate.
    nextOrchestratorProposal = {
      kind: "team.form",
      reason: "Dedicated spill response group needed",
      shows: "dirt = yes",
      evidence: evidenceIds,
      terms: { title: "Spill Response Temp", steps: ["inspect", "check"] },
    };
    await go(app, "mandate.observe", { source: "orch5:sensor", type: "spill", eventId: "spill-1", facts: { dirt: "yes" } });
    await l.turn();
    await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "orchestrator form proposal", 30_000);
    // Advance & run loop so coordinator's `run.offer` is processed by Changes -> temporary team is formed without a person!
    for (let i = 0; i < 4; i++) {
      await l.turn();
      await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "temp team execution", 30_000);
    }

    const allChanges1 = (await go(app, "change.list", {})).changes as Any[];
    const formChange = allChanges1.find((c) => c.kind === "team.form" && c.terms?.title === "Spill Response Temp")!;
    expect(formChange).toBeTruthy();
    expect(formChange.status).toBe("applied");
    expect(formChange.decidedBy).toBeNull();
    expect(formChange.by.holder).toBe("Origin Ops coordinator");
    const tempTeamId = formChange.effect.institutionId as string;

    // Temporary team did real work (and settled through its own Expert steps).
    const tempRead1 = await read(app, tempTeamId);
    expect(tempRead1.institution.temporary.of).toBe(originId);
    expect(tempRead1.cases).toHaveLength(1);
    expect(tempRead1.cases[0].status).toBe("done");
    const tempCaseId = tempRead1.cases[0].caseId as string;

    // 2. Unauthorized formation proposed by the same Expert (omitting the review/settlement step) is NOT applied.
    nextOrchestratorProposal = {
      kind: "team.form",
      reason: "Unchecked shortcut group",
      shows: "dirt = yes",
      evidence: evidenceIds,
      terms: { title: "Unchecked Shortcut", steps: ["inspect"] },
    };
    await go(app, "mandate.observe", { source: "orch5:sensor", type: "spill", eventId: "spill-unauth", facts: { dirt: "yes" } });
    await l.turn();
    await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "unauthorized form proposal", 30_000);
    await l.turn();
    const unauthChange = ((await go(app, "change.list", {})).changes as Any[]).find((c) => c.terms?.title === "Unchecked Shortcut")!;
    expect(unauthChange).toBeTruthy();
    expect(unauthChange.status).not.toBe("applied");
    expect(unauthChange.because).toMatch(/would lose its check|Nobody in it would check/i);

    // 3. Actual running Expert proposes `team.dissolve` via `expert_return`, citing ONLY the 1 completed case of the temporary team (ticket-307 fix!).
    nextOrchestratorProposal = {
      kind: "team.dissolve",
      target: tempTeamId,
      reason: "Temporary spill work is complete",
      shows: "dirt = yes",
      evidence: [tempCaseId],
    };
    await go(app, "mandate.observe", { source: "orch5:sensor", type: "spill", eventId: "spill-dissolve", facts: { dirt: "yes" } });
    await l.turn();
    await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "orchestrator dissolve proposal", 30_000);
    await l.turn();

    const dissolveChange = ((await go(app, "change.list", {})).changes as Any[]).find((c) => c.kind === "team.dissolve" && c.target?.id === tempTeamId)!;
    expect(dissolveChange).toBeTruthy();
    expect(dissolveChange.status).toBe("applied");
    expect(dissolveChange.decidedBy).toBeNull();
    expect((await read(app, tempTeamId)).institution.status).toBe("retired");

    // 4. Verify direct, delegated, AND scheduled starts all fail after retirement while the record stays readable!
    // (a) Direct start fails.
    await expect(go(app, "institution.open_case", { institutionId: tempTeamId, workspaceId: app.workspaceId, facts: {}, text: "direct after dissolve" })).rejects.toThrow("Activate");

    // (b) Delegated start from another active parent institution targeting the dissolved temporary team fails and opens 0 new cases.
    const callerManifest = manifest([
      step("delegate_temp", "Sub"),
      step("gate", "Gate", { kind: "settlement", after: ["delegate_temp"] }),
    ], { namespace: "orch5caller", world_ref: "world:orch5caller@sha256:1" });
    const callerId = await start(app, "Delegator Ops", callerManifest, [
      holds("Sub", "institution", tempTeamId),
      holds("Gate", "program", "facts.present", "dirt"),
    ]);
    const delegatedCase = await go(app, "institution.open_case", { institutionId: callerId, workspaceId: app.workspaceId, facts: { dirt: "yes" }, text: "delegated after dissolve" });
    expect(delegatedCase.status).toBe("stopped");
    expect(delegatedCase.reason).toContain("not at work");

    // (c) Scheduled work targeting the dissolved temporary team fails.
    await expect(go(app, "mandate.propose", {
      institutionId: tempTeamId,
      title: "Scheduled after dissolve",
      serves: { kind: "team", name: "Spill Response Temp" },
      watches: [{ kind: "schedule", every: "hour" }],
      workspaceId: app.workspaceId,
      owner: "Manager",
      doneWhen: ["Checked"],
      facts: {},
      limits: { open: 1, perDay: 2, tokens: 10_000, payment: 0 },
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      intervene: "risk = high",
      endWhen: "settled >= 10",
      evidence: "checked = true",
    })).rejects.toThrow();
    await expect(l.institutions.standing.openUnder(LOCAL_OPERATOR.tenant, duty, tempTeamId, "scheduled-after-dissolve", "Scheduled tick", { dirt: "yes" }, { tenant: LOCAL_OPERATOR.tenant, actor: LOCAL_OPERATOR.actor } as unknown as HandlerContext)).rejects.toThrow(/not at work/i);

    // (d) Record and prior settled case stay readable with zero extra cases opened.
    const finalTemp = await read(app, tempTeamId);
    expect(finalTemp.institution.status).toBe("retired");
    expect(finalTemp.cases).toHaveLength(1);
    expect(finalTemp.cases[0].caseId).toBe(tempCaseId);
    expect(finalTemp.cases[0].status).toBe("done");
    expect(await mandateOf(app, duty)).toBeTruthy();
  }, { rawCoordinator: true });
}, 120_000);
