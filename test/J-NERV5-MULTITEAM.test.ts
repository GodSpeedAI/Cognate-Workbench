// NERV-5: two Teams of model Experts work at the same time and talk among themselves. At several points of the run every
// agent-to-agent message in the store is absent from every person's conversation and from Needs You (all that Workbench hands
// Horizon for it), and each one opens through the calls the inspection surfaces use: `expert.context` and `trajectory.read`.
import type { ModelRequest, ModelResponse } from "@godspeedai/cognate-capabilities";
import { expect, test } from "bun:test";
import type { ExpertMessage } from "../src/experts/types.ts";
import { configureDefaultRoutes, invoke, route, waitForAssignment, withExpertApp } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { go, items, office, start, type Any } from "./standing-helpers.ts";

const TEAMS = [{ id: "cognate-team", mark: "ALPHA" }, { id: "second-team", mark: "BETA" }] as const;

test("NERV-5: during a multi-team run agent messages stay out of conversations and Needs You, and every one opens by inspection", async () => {
  const gates = new Map<string, () => void>(), held = new Map<string, Promise<void>>(), waiting = new Set<string>();
  for (const t of TEAMS) held.set(t.mark, new Promise<void>((open) => gates.set(t.mark, open)));
  const responder = async (modelRoute: ReturnType<typeof route>, request: ModelRequest): Promise<ModelResponse> => {
    const mark = /WORK_(ALPHA|BETA)/.exec(JSON.stringify(request.messages))![1]!, told = request.messages.some((m) => m.role === "tool");
    const calls = (...toolCalls: ModelResponse["toolCalls"]): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls, finishReason: "tool_calls", model: modelRoute.model });
    if (modelRoute.model === "pm-model" && !told) return calls({ id: `del-${mark}`, name: "team_delegate", arguments: { expertId: "builder", purpose: `WORK_${mark}: check the schema`, acceptance: ["Done"] } });
    if (modelRoute.model === "builder-model" && !told) {
      return calls(
        { id: `m1-${mark}`, name: "team_message", arguments: { recipientId: "product-manager", text: `AGENT_TALK_${mark}_ONE: the schema moved` } },
        { id: `m2-${mark}`, name: "team_message", arguments: { recipientId: "reviewer", text: `AGENT_TALK_${mark}_TWO: a note for later` } },
      );
    }
    if (modelRoute.model === "builder-model") { waiting.add(mark); await held.get(mark); }
    return { message: { role: "assistant", content: "Checked." }, toolCalls: [], finishReason: "stop", model: modelRoute.model };
  };

  await withExpertApp(responder, async (app) => {
    await configureDefaultRoutes(app, { productManager: route("pm-model"), builder: route("builder-model") });
    const builder = (await app.state()).experts.builder!;
    await invoke(app, "expert.save", { expertId: "builder", name: builder.name, specialization: builder.definition.specialization, instructions: builder.definition.instructions, tools: ["read", "team_message", "expert_return"], route: route("builder-model") });
    await invoke(app, "team.copy", { teamId: "cognate-team", id: "second-team", name: "Second team" });
    await invoke(app, "team.activate", { teamId: "second-team", active: true });

    // Something a person really is needed for, so that an empty Needs You cannot pass for a clean one.
    const inst = await start(app, "Desk", office("desk"), [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Mara", "", "operator")]);
    await go(app, "institution.open_case", { institutionId: inst, facts: { shelf: "A", stock: 1 }, text: "A shelf to settle" });

    const roots: { conversationId: string; assignmentId: string }[] = [];
    for (const t of TEAMS) roots.push(await invoke(app, "team.converse", { teamId: t.id, workspaceId: app.workspaceId, message: `Human request WORK_${t.mark}: verify readiness.` }) as never);

    const returned: Record<string, number> = { "both running": 0, "one finished": 1, "both finished": 2 };
    const check = async (point: string, marks: readonly string[]) => {
      const state = await app.state();
      // Agent to agent: an Expert speaking to an Expert, whether it addressed a colleague or handed its work back.
      const agent = Object.values(state.messages).filter((m) => m.sender.kind === "expert" && m.recipientId !== "human");
      expect({ point, texts: agent.filter((m) => !m.id.startsWith("return:")).map((m) => m.text.split(":")[0]).sort() }).toEqual({ point, texts: marks.flatMap((m) => [`AGENT_TALK_${m}_ONE`, `AGENT_TALK_${m}_TWO`]).sort() });
      expect({ point, returned: agent.filter((m) => m.id.startsWith("return:")).length }).toEqual({ point, returned: returned[point]! });

      // No person's conversation holds one, whether read whole or by page.
      for (const conversationId of Object.keys(state.conversations)) {
        for (const page of [{}, { limit: 50 }]) {
          const read = await invoke(app, "expert.context", { conversationId, ...page }) as unknown as { messages: ExpertMessage[] };
          expect({ point, leaked: read.messages.filter((m) => m.text.includes("AGENT_TALK") || agent.some((a) => a.id === m.id)) }).toEqual({ point, leaked: [] });
          expect(read.messages.some((m) => m.text.includes("Human request"))).toBe(true);
        }
      }
      // Nor does Needs You, which has something in it.
      const needs = await items(app), said = JSON.stringify(needs);
      expect({ point, needs: needs.length > 0, leaked: said.includes("AGENT_TALK") || agent.some((a) => said.includes(a.id)) }).toEqual({ point, needs: true, leaked: false });

      // Every one of them opens from the conversation's agent-message drawer and from the trajectory of its work.
      for (const m of agent) {
        const drawer = await invoke(app, "expert.context", { conversationId: m.conversationId, limit: 50 }) as unknown as { agentMessages: ExpertMessage[] };
        expect({ point, id: m.id, drawer: drawer.agentMessages.find((x) => x.id === m.id)?.text }).toEqual({ point, id: m.id, drawer: m.text });
        const root = roots.find((r) => r.conversationId === m.conversationId)!;
        const { trajectory } = await invoke(app, "trajectory.read", { id: `assignment:${root.assignmentId}` }) as unknown as { trajectory: { things: Any[] } };
        const opened = trajectory.things.find((x) => x.id === `message:${m.id}`);
        expect({ point, id: m.id, trajectory: String(opened?.sent ?? "").includes(m.text) }).toEqual({ point, id: m.id, trajectory: true });
      }
    };

    // Both Teams are mid-run: each has sent its messages and neither has finished.
    for (let n = 0; n < 600 && waiting.size < 2; n++) await Bun.sleep(25);
    expect([...waiting].sort()).toEqual(["ALPHA", "BETA"]);
    const running = await app.state();
    for (const r of roots) expect(running.assignments[r.assignmentId]!.handoff).toBeFalsy();
    await check("both running", ["ALPHA", "BETA"]);

    gates.get("ALPHA")!();
    await waitForAssignment(app, roots[0]!.assignmentId, (a) => Boolean(a.handoff));
    expect((await app.state()).assignments[roots[1]!.assignmentId]!.handoff).toBeFalsy();
    await check("one finished", ["ALPHA", "BETA"]);

    gates.get("BETA")!();
    await waitForAssignment(app, roots[1]!.assignmentId, (a) => Boolean(a.handoff));
    await check("both finished", ["ALPHA", "BETA"]);
  }, { runCapacity: 4 });
}, 110_000);
