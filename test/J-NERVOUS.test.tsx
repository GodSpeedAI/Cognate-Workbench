/** @jsxImportSource react */
// Integration tests for #325 (NERV-1, NERV-2, NERV-4, NERV-5).
// Exercises real Workbench server, real production ScheduleEvaluator, real git commits,
// real billing/mandate spending enforcement, real message-purged case reconstruction,
// and real multi-team agent-to-agent message separation + trajectory inspection.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelRequest, ModelResponse } from "@godspeedai/cognate-capabilities";
import { createClient } from "@godspeedai/cognate-client";
import { LOCAL_OPERATOR, startServer } from "../src/server.ts";
import { EXPERTS_THREAD, type ExpertMessage, type ExpertState } from "../src/experts/types.ts";
import { caseThread } from "../src/institutions/store.ts";
import {
  MAX_CHAIN,
  reconstructInterTeamState,
} from "../src/institutions/service.ts";
import { caseSettlementState } from "../src/domain/workStates.ts";
import { signalDedupKey } from "../src/institutions/mandates.ts";
import type { Institution, InstitutionCase, Manifest } from "../src/institutions/types.ts";
import { ConversationTranscriptView } from "../src/ui/experts/ExpertsTeamsPanel.tsx";
import { configureDefaultRoutes, invoke, route, waitForAssignment, withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { decide, give, go, hear, items, loop, machine, machineHeld, mandateOf, office, officeHeld, quiet, start, team, type Any } from "./standing-helpers.ts";

const T = 120_000;

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(200);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe("J-NERVOUS (#325): production sensing, hard spending ceiling, depth bound, canonical state, and agent-talk separation", () => {
  test("NERV-1: an actual Git repository commit and a due calendar schedule each open exactly one case through the enabled production evaluator", async () => {
    const root = await mkdtemp(join(tmpdir(), "j-nervous-1-"));
    const repoDir = join(root, "repo");
    await mkdir(repoDir, { recursive: true });
    const git = (args: string[]) => execFileSync("git", args, { cwd: repoDir, env: { ...process.env, GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "test@example.com" } });
    git(["init", "-q"]);
    await writeFile(join(repoDir, "README.md"), "v1\n");
    git(["add", "README.md"]);
    git(["commit", "-q", "-m", "initial commit"]);

    let modelCalls = 0;
    const server = await startServer({
      executionPosture: "uncontained-local",
      devAuth: true,
      port: 0,
      home: join(root, "home"),
      enableScheduleEvaluation: true,
      scheduleIntervalMs: 250,
      expertProviderFactory: () => ({
        features: { context_limit: 128_000, supports_tools: true },
        generate: async () => { modelCalls++; throw new Error("unexpected model call"); },
      } as never),
    });
    try {
      const client = createClient({ service: server.runtime.service, caller: LOCAL_OPERATOR });
      const call = async (capability: string, input: unknown) => (await client.invoke(capability, { requestId: crypto.randomUUID(), ...(input as object) } as never)) as Any;
      const { workspaceId } = await call("workspace.select", { path: repoDir });
      await until(async () => (await server.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows.some((r) => (r.value as { id?: string } | null)?.id === workspaceId), "workspace projection");

      // Owning institution for both real triggers (uses program roles so no LLM is needed)
      const mInst = machine("prod-nerv1");
      const proposed = await call("institution.propose", { title: "Production Ops", manifest: mInst, bindings: machineHeld });
      await call("institution.activate", { institutionId: proposed.institutionId, expectedDigest: proposed.digest });
      const instId = proposed.institutionId as string;

      // Trigger A: real due calendar schedule (fires ~1.2s from now on the real wall clock via enabled production ScheduleEvaluator)
      const dueAt = new Date(Date.now() + 1_200).toISOString();
      const schedProp = await call("mandate.propose", {
        institutionId: instId,
        title: "Scheduled Check",
        direction: "Run scheduled check",
        serves: { kind: "policy", name: "Keep the shelves full" },
        owner: "Manager",
        watches: [{ kind: "calendar", recurrence: { kind: "once", at: dueAt } }],
        doneWhen: ["Checked"],
        facts: { shelf: "sched-1", stock: 1 },
        workspaceId,
        limits: { open: 2, perDay: 5, tokens: 100_000, payment: 0 },
        intervene: "risk = high",
        endWhen: "settled >= 100",
        evidence: "evidence_recorded = true",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      await call("mandate.activate", { mandateId: schedProp.mandateId, expectedDigest: schedProp.digest, alongside: true });

      // Trigger B: real Git repository watch (everyMinutes: 1, real production headIn(containedLocalWorld()))
      const repoProp = await call("mandate.propose", {
        institutionId: instId,
        title: "Repo Watch",
        direction: "Check new commit",
        serves: { kind: "policy", name: "Keep the shelves full" },
        owner: "Manager",
        watches: [{ kind: "repository", everyMinutes: 1 }],
        doneWhen: ["Commit checked"],
        facts: { shelf: "repo-1", stock: 1 },
        workspaceId,
        limits: { open: 2, perDay: 5, tokens: 100_000, payment: 0 },
        intervene: "risk = high",
        endWhen: "settled >= 100",
        evidence: "evidence_recorded = true",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      await call("mandate.activate", { mandateId: repoProp.mandateId, expectedDigest: repoProp.digest, alongside: true });

      // Wait for due schedule to fire automatically via the enabled production ScheduleEvaluator
      await until(async () => {
        const list = (await call("mandate.list", {})).mandates as Any[];
        return list.find((m) => m.mandateId === schedProp.mandateId)?.settled === 1;
      }, "production ScheduleEvaluator to open and settle scheduled case", 15_000);

      // Make an actual second Git commit in the real repository folder
      await writeFile(join(repoDir, "README.md"), "v2\n");
      git(["add", "README.md"]);
      git(["commit", "-q", "-m", "second commit"]);

      // Wait for the enabled production ScheduleEvaluator + real Git reader to detect the commit and open exactly one case
      await until(async () => {
        const list = (await call("mandate.list", {})).mandates as Any[];
        return list.find((m) => m.mandateId === repoProp.mandateId)?.settled === 1;
      }, "production ScheduleEvaluator to detect actual Git commit", 75_000);

      // Let several more production evaluator ticks pass and verify ZERO duplicate cases are opened
      await Bun.sleep(1_200);
      const read = await call("institution.read", { institutionId: instId });
      expect(read.cases).toHaveLength(2);
      const schedCases = read.cases.filter((c: Any) => c.origin?.id === schedProp.mandateId);
      const repoCases = read.cases.filter((c: Any) => c.origin?.id === repoProp.mandateId);
      expect(schedCases).toHaveLength(1);
      expect(repoCases).toHaveLength(1);
      expect(modelCalls).toBe(0);
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, T);

  test("NERV-2: hard spending ceiling enforced before and during work (including delegated and concurrent assignments), MAX_CHAIN=8 boundary, recorded dispositions, and instrumented zero-model idle polling", async () => {
    let providerCalls = 0;
    let totalReportedTokens = 0;
    const providerUsagePerCall = { inputTokens: 1_500, outputTokens: 1_500 }; // 3,000 tokens per provider call
    let appRef!: Parameters<Parameters<typeof withExpertApp>[1]>[0];
    const responder = async (modelRoute: ReturnType<typeof route>, request: ModelRequest): Promise<ModelResponse> => {
      providerCalls++;
      totalReportedTokens += providerUsagePerCall.inputTokens + providerUsagePerCall.outputTokens;
      if ((request.tools ?? []).some((t) => t.name === "team_delegate")) {
        const st = await appRef.state();
        const root = Object.values(st.assignments).find((a) => a.arrangement && ["running", "waiting", "queued"].includes(a.status));
        if (root) {
          const { progress } = await import("../src/experts/arrangement.ts");
          const { stepsGiven } = await import("../src/experts/service.ts");
          const open = progress(root.arrangement!.plan, stepsGiven(st, root)).open[0];
          if (open) {
            return {
              message: { role: "assistant", content: "" },
              toolCalls: [{ id: `del-${providerCalls}`, name: "team_delegate", arguments: { expertId: open.expertId, purpose: "Do bounded work", acceptance: ["Done"] } }],
              finishReason: "tool_calls",
              model: modelRoute.model,
              usage: providerUsagePerCall,
            };
          }
        }
      }
      return {
        message: { role: "assistant", content: "Completed bounded step." },
        toolCalls: [],
        finishReason: "stop",
        model: modelRoute.model,
        usage: providerUsagePerCall,
      };
    };

    await withExpertApp(responder, async (app) => {
      appRef = app;
      await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
      const l = loop(app);

      const expertManifest = (ns: string): Manifest => ({
        ...manifest([
          step("work", "Worker", { kind: "work" }),
          step("settle", "Manager", { kind: "settlement", after: ["work"], requires_person: true }),
        ], { policies: [{ name: "Keep the shelves full", modality: "Obligation" }] }),
        namespace: ns,
        world_ref: `world:${ns}@sha256:1`,
      });

      // 1A. Hard spending ceiling BEFORE work: a first assignment whose prompt exceeds the mandate ceiling (1,000 tokens)
      // makes ZERO provider calls — refused strictly before dispatch.
      const preInst = await start(app, "Pre-Bounded Team", expertManifest("pre-bounded"), [
        holds("Worker", "expert", "builder"),
        holds("Manager", "person", "Mara", "", "operator"),
      ]);
      await give(app, preInst, {
        title: "Pre-Bounded Duty",
        watches: [{ kind: "event", source: "pre", type: "go" }],
        limits: { open: 1, perDay: 5, tokens: 1_000, payment: 0 },
      });
      await go(app, "mandate.observe", { source: "pre", type: "go", eventId: "pre-1", facts: { shelf: "P1" } });
      await l.turn();
      await until(async () => {
        const all = Object.values((await app.state()).assignments);
        return all.length >= 1 && all.every((a) => !["queued", "running", "waiting"].includes(a.status));
      }, "pre-bounded assignment to fail before provider dispatch", 20_000);
      expect(providerCalls).toBe(0);

      // 1B. Hard spending ceiling DURING work across delegated + concurrent assignments (NOT pre-exhausted!):
      // Mandate allows 6,000 tokens with open: 2 (concurrent). Each provider call reports 3,000 tokens.
      // Two concurrent cases with delegation would need >= 6 calls (18,000 tokens); the hard mandate ceiling MUST
      // admit at least 1 call and refuse subsequent delegated/concurrent calls BEFORE exceeding 6,000 tokens!
      const boundedInst = await start(app, "Bounded Team", expertManifest("bounded-spend"), [
        holds("Worker", "expert", "builder"),
        holds("Manager", "person", "Mara", "", "operator"),
      ]);
      await give(app, boundedInst, {
        title: "Bounded Duty",
        limits: { open: 2, perDay: 5, tokens: 6_000, payment: 0 },
      });

      const assignmentsBefore = Object.keys((await app.state()).assignments).length;
      await hear(app, "spend-1", { shelf: "S1" });
      await hear(app, "spend-2", { shelf: "S2" });
      await l.turn();
      await l.turn();

      await until(async () => {
        const all = Object.values((await app.state()).assignments);
        return all.length >= assignmentsBefore + 2 && all.every((a) => !["queued", "running", "waiting"].includes(a.status));
      }, "bounded concurrent assignments to reach terminal state", 30_000);

      expect(providerCalls).toBeGreaterThanOrEqual(1);
      expect(providerCalls).toBeLessThanOrEqual(2);
      expect(totalReportedTokens).toBeLessThanOrEqual(6_000);
      const stateAfterSpend = await app.state();
      const failedOrBlocked = Object.values(stateAfterSpend.assignments).some(
        (a) => a.status === "failed" || (a.handoff?.failures ?? []).some((f) => /Mandate token ceiling|budget/i.test(f)),
      );
      expect(failedOrBlocked).toBe(true);

      // 2. Idle polling measurement with instrumented model-call counter (must make 0 writes and 0 model calls).
      const idleInst = await start(app, "Idle Team", machine("idle-team"), machineHeld);
      await give(app, idleInst, { title: "Idle Watch", watches: [{ kind: "event", source: "idle", type: "ping" }] });
      await l.turn();
      const svc = app.app.runtime.service;
      let reads = 0, writes = 0;
      const origRead = svc.readSharedState.bind(svc), origWrite = svc.updateSharedState.bind(svc);
      svc.readSharedState = (c, i) => { reads++; return origRead(c, i); };
      svc.updateSharedState = (c, i) => { writes++; return origWrite(c, i); };
      const callsBeforeIdle = providerCalls;
      const t0 = performance.now();
      for (let k = 0; k < 25; k++) await l.turn();
      const idleElapsedMs = performance.now() - t0;
      svc.readSharedState = origRead;
      svc.updateSharedState = origWrite;
      expect(writes).toBe(0);
      expect(reads).toBeGreaterThan(0);
      expect(providerCalls - callsBeforeIdle).toBe(0);
      expect(idleElapsedMs).toBeGreaterThanOrEqual(0);

      // 3. MAX_CHAIN = 8 boundary on real inter-team delegation (9 institutions T0 -> T1 -> ... -> T8).
      const leafManifest: Manifest = {
        ...manifest([step("finish", "Leaf", { kind: "settlement" })]),
        namespace: "chain-leaf",
        world_ref: "world:chain-leaf@sha256:1",
      };
      const chainIds: string[] = [];
      let nextInstId = await start(app, "Chain-8", leafManifest, [holds("Leaf", "program", "facts.present", "ok")]);
      chainIds[MAX_CHAIN] = nextInstId;
      for (let i = MAX_CHAIN - 1; i >= 0; i--) {
        const mChain: Manifest = {
          ...manifest([
            step("delegate", "NextTeam", { kind: "work" }),
            // Only the first team settles: the same program further down would be settling what it worked on.
            ...(i === 0 ? [step("done", "Settler", { kind: "settlement", after: ["delegate"] })] : []),
          ]),
          namespace: `chain-${i}`,
          world_ref: `world:chain-${i}@sha256:1`,
        };
        nextInstId = await start(app, `Chain-${i}`, mChain, [
          holds("NextTeam", "institution", nextInstId),
          ...(i === 0 ? [holds("Settler", "program", "facts.compare", "ok = yes")] : []),
        ]);
        chainIds[i] = nextInstId;
      }
      await go(app, "institution.open_case", { institutionId: chainIds[0]!, facts: { ok: "yes" }, text: "Test depth boundary" });
      for (let k = 0; k < MAX_CHAIN + 4; k++) await l.turn();
      // Chain-0..Chain-7 each opened 1 case (depth 0..7); Chain-7 hit MAX_CHAIN = 8 and stopped; Chain-8 opened 0 cases!
      const boundaryCases = (await go(app, "institution.read", { institutionId: chainIds[MAX_CHAIN - 1]! })).cases as Any[];
      expect(boundaryCases).toHaveLength(1);
      expect(boundaryCases[0]!.status).toBe("stopped");
      expect(boundaryCases[0]!.reason).toMatch(/maximum depth of 8/i);
      const beyondCases = (await go(app, "institution.read", { institutionId: chainIds[MAX_CHAIN]! })).cases as Any[];
      expect(beyondCases).toHaveLength(0);

      // 4. Every accepted event traced through recorded disposition (including skipped_no_match + cancelled_mandate_ended).
      const dispInst = await start(app, "Disp Team", machine("disp-team"), machineHeld);
      const dispMandate = await give(app, dispInst, {
        title: "Disp Duty",
        watches: [{ kind: "event", source: "disp", type: "alert", when: "sev > 5" }],
      });
      await go(app, "mandate.observe", { source: "disp", type: "alert", eventId: "d-low", facts: { sev: 1 } });
      await go(app, "mandate.observe", { source: "disp", type: "alert", eventId: "d-high", facts: { sev: 9 } });
      await go(app, "mandate.manage", { mandateId: dispMandate, action: "end" });
      const sigLow = await l.institutions.standing.signalRecord("local", signalDedupKey("disp", "d-low"));
      expect(sigLow?.dispositions).toEqual([expect.objectContaining({ mandateId: dispMandate, outcome: "skipped_no_match" })]);
      const endedMandate = (await go(app, "mandate.list", { includeEnded: true })).mandates.find((m: Any) => m.mandateId === dispMandate);
      expect(endedMandate.dispositions).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: signalDedupKey("disp", "d-high"), outcome: "cancelled_mandate_ended" }),
      ]));
    });
  }, T);

  test("NERV-4: inter-team requests, open commitments, and settlements are read back solely from case records after all Expert messages are purged", async () => {
    await withExpertApp(quiet, async (app) => {
      const l = loop(app);
      // Child team waits on a human settlement step so we can inspect the OPEN commitment mid-flight!
      const childId = await start(app, "Supplier Team", office("nerv4-child"), officeHeld);
      const parentManifest: Manifest = {
        ...manifest([
          step("delegate-work", "Supplier", { kind: "work", within_minutes: 60 }),
          step("parent-settle", "ParentGate", { kind: "settlement", after: ["delegate-work"] }),
        ]),
        namespace: "nerv4-parent",
        world_ref: "world:nerv4-parent@sha256:1",
      };
      const parentId = await start(app, "Buyer Team", parentManifest, [
        holds("Supplier", "institution", childId),
        holds("ParentGate", "program", "facts.compare", "stock >= 0"),
      ]);

      const opened = await go(app, "institution.open_case", { institutionId: parentId, facts: { shelf: "B7", stock: 3 }, text: "Order shelf B7" });
      await l.turn();

      // Explicitly purge ALL Expert messages and conversations from durable state and assert ZERO messages exist.
      const purgeMessages = async () => {
        const caller = { actor: { id: "system", kind: "system" as const }, tenant: "local" };
        const cur = await app.app.runtime.service.readSharedState(caller, { threadId: EXPERTS_THREAD });
        if (cur.version > 0) {
          const st = structuredClone(cur.state) as Record<string, any>;
          if (st.messages) st.messages = {};
          if (st.conversations) {
            for (const c of Object.values(st.conversations) as Any[]) c.messageIds = [];
          }
          await app.app.runtime.service.updateSharedState(caller, {
            threadId: EXPERTS_THREAD,
            update: { snapshot: st },
            expectedVersion: cur.version,
            idempotencyKey: `purge-messages-${cur.version}`,
          });
        }
        const checkState = await app.state();
        expect(Object.keys(checkState.messages)).toHaveLength(0);
      };

      await purgeMessages();

      // Read raw InstitutionCase records directly (with zero messages in the system!) -> must reconstruct request AND OPEN commitment
      const parentInstRec = (await l.institutions.institution("local", parentId)).record;
      const childInstRec = (await l.institutions.institution("local", childId)).record;
      const instMap = new Map<string, Pick<Institution, "institutionId" | "manifest">>([
        [parentId, parentInstRec],
        [childId, childInstRec],
      ]);
      const readCases = async (): Promise<InstitutionCase[]> => {
        const pRead = await go(app, "institution.read", { institutionId: parentId });
        const cRead = await go(app, "institution.read", { institutionId: childId });
        const ids = [...pRead.cases.map((x: Any) => x.caseId), ...cRead.cases.map((x: Any) => x.caseId)];
        return (await Promise.all(ids.map(async (id: string) => (await l.institutions.read<InstitutionCase>("local", caseThread(id))).record!)));
      };

      const midState = reconstructInterTeamState(await readCases(), instMap);
      expect(midState.requests).toHaveLength(1);
      expect(midState.requests[0]).toMatchObject({ parentCaseId: opened.caseId, fromInstitutionId: parentId, toInstitutionId: childId, stepId: "delegate-work" });
      expect(midState.commitments).toHaveLength(1);
      expect(midState.commitments[0]).toMatchObject({ parentCaseId: opened.caseId, providerInstitutionId: childId, stepId: "delegate-work", status: "open", withinMinutes: 60 });
      expect(midState.settlements).toHaveLength(0);

      // Now settle the child team's case, verify messages are STILL gone, and read back request + fulfilled commitment + settlement!
      const childCaseId = midState.requests[0]!.childCaseId;
      await decide(app, { institutionId: childId, caseId: childCaseId, interaction: "settle", decision: "done", note: "Shelf B7 supplied" });
      await l.turn();
      await l.turn();
      await purgeMessages();

      const finalState = reconstructInterTeamState(await readCases(), instMap);
      expect(finalState.requests).toHaveLength(1);
      expect(finalState.commitments).toHaveLength(1);
      expect(finalState.commitments[0]!.status).toBe("fulfilled");
      expect(finalState.settlements).toHaveLength(1);
      expect(finalState.settlements[0]).toMatchObject({
        parentCaseId: opened.caseId,
        childCaseId,
        providerInstitutionId: childId,
        stepId: "delegate-work",
      });
      expect(finalState.settlements[0]!.output).toContain("Shelf B7 supplied");
      // The reconstructed standing is the providing case's own, by the one rule.
      expect(finalState.completions.map((x) => x.settlement)).toEqual([caseSettlementState(instMap.get(childId)!.manifest, (await readCases()).find((c) => c.caseId === childCaseId)!)]);
      expect(finalState.completions[0]!.settlement).toBe("settled");
    });
  }, T);

  test("NERV-5: multi-team addressed agent-to-agent messages stay out of human conversations and Needs You, and every one opens via inspection", async () => {
    const sentTexts = [
      "AGENT_TALK_ONE: builder notifying PM about updated schema",
      "AGENT_TALK_TWO: builder queueing note for idle reviewer",
    ];
    let builderTurn = 0;
    const responder = async (modelRoute: ReturnType<typeof route>, request: ModelRequest): Promise<ModelResponse> => {
      if (modelRoute.model === "pm-model" && !request.messages.some((m) => m.role === "tool")) {
        return {
          message: { role: "assistant", content: "" },
          toolCalls: [{ id: "del-1", name: "team_delegate", arguments: { expertId: "builder", purpose: "Check schema and coordinate", acceptance: ["Done"] } }],
          finishReason: "tool_calls",
          model: modelRoute.model,
        };
      }
      if (modelRoute.model === "builder-model") {
        builderTurn++;
        if (builderTurn === 1) {
          // Send TWO addressed agent-to-agent messages: one to active/waiting PM, one queued to idle reviewer (targetAssignmentId: null)
          return {
            message: { role: "assistant", content: "" },
            toolCalls: [
              { id: "msg-1", name: "team_message", arguments: { recipientId: "product-manager", text: sentTexts[0]! } },
              { id: "msg-2", name: "team_message", arguments: { recipientId: "reviewer", text: sentTexts[1]! } },
            ],
            finishReason: "tool_calls",
            model: modelRoute.model,
          };
        }
      }
      return { message: { role: "assistant", content: "All checks completed cleanly." }, toolCalls: [], finishReason: "stop", model: modelRoute.model };
    };

    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app, { productManager: route("pm-model"), builder: route("builder-model") });
      const st0 = await app.state();
      const builder = st0.experts.builder!;
      await invoke(app, "expert.save", {
        expertId: "builder", name: builder.name, specialization: builder.definition.specialization,
        instructions: builder.definition.instructions, tools: [...builder.definition.tools, "team_message"], route: route("builder-model"),
      });

      const root = await invoke(app, "team.converse", {
        teamId: "cognate-team", workspaceId: app.workspaceId, message: "Human request: verify Q4 release readiness.",
      }) as { conversationId: string; assignmentId: string };
      await waitForAssignment(app, root.assignmentId, (a) => Boolean(a.handoff));

      // Inventory EVERY agent-to-agent message from durable state
      const state = await app.state();
      // The two addressed messages, and the Builder handing its work back to the Product Manager.
      const agentMsgs = Object.values(state.messages).filter((m) => m.sender.kind === "expert" && m.recipientId !== "human");
      expect(agentMsgs).toHaveLength(3);
      expect(agentMsgs.filter((m) => m.visibility === "addressed").map((m) => m.text).sort()).toEqual([...sentTexts].sort());
      expect(agentMsgs.filter((m) => m.visibility !== "addressed").map((m) => [m.sender.id, m.recipientId])).toEqual([["builder", "product-manager"]]);

      // 1. Human conversation read (both paginated and unpaginated) MUST contain ZERO agent-to-agent messages
      const ctxFull = (await invoke(app, "expert.context", { conversationId: root.conversationId })) as unknown as { messages: ExpertMessage[]; agentMessages: ExpertMessage[] };
      const ctxPaged = (await invoke(app, "expert.context", { conversationId: root.conversationId, limit: 50 })) as unknown as { messages: ExpertMessage[]; agentMessages: ExpertMessage[] };
      for (const read of [ctxFull, ctxPaged]) {
        expect(read.messages.some((m) => sentTexts.some((t) => m.text.includes(t)))).toBe(false);
        expect(read.messages.some((m) => m.text.includes("verify Q4 release readiness"))).toBe(true);
        expect(read.agentMessages.map((m) => m.id).sort()).toEqual(agentMsgs.map((m) => m.id).sort());
      }

      // 2. Needs You (`institution.attention`) MUST contain ZERO agent-to-agent messages
      const attention = await items(app);
      const attentionJson = JSON.stringify(attention);
      for (const t of sentTexts) expect(attentionJson).not.toContain(t);

      // 3. Rendered human transcript MUST exclude all agent-to-agent messages while the inspection drawer exposes EVERY one
      const html = renderToStaticMarkup(
        <ConversationTranscriptView scope="team" messages={ctxPaged.messages} agentMessages={ctxPaged.agentMessages} experts={state.experts} />,
      );
      const transcriptStart = html.indexOf('class="experts-transcript"');
      const transcriptEnd = html.indexOf("</ol>", transcriptStart);
      const humanHtml = html.slice(transcriptStart, transcriptEnd);
      for (const t of sentTexts) expect(humanHtml).not.toContain(t);
      const inspectHtml = html.slice(html.indexOf("data-agent-messages"));
      for (const m of agentMsgs) {
        expect(inspectHtml).toContain(`data-agent-message-id="${m.id}"`);
        expect(inspectHtml).toContain(m.text);
      }

      // 4. Trajectory inspection surface (`trajectory.read`) MUST open EVERY agent-to-agent message (both active-target AND queued null-target!)
      const traj = await invoke(app, "trajectory.read", { id: `assignment:${root.assignmentId}` }) as { trajectory: { things: { id: string; kind: string; sent?: string; title?: string }[] } };
      const msgThings = traj.trajectory.things.filter((x) => x.kind === "message");
      for (const m of agentMsgs) {
        const opened = msgThings.find((x) => x.id === `message:${m.id}`);
        expect(opened).toBeDefined();
        expect(opened!.sent ?? opened!.title).toContain(m.text);
      }
    });
  }, T);
});
