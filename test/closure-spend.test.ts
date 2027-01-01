// NERV-2, spending: a duty's token ceiling holds for all its work together, whether that runs at the same time, is handed on to
// specialists, or comes from the same event again and again, or from a flood.
import { expect, test } from "bun:test";
import type { ModelRequest, ModelResponse } from "@godspeedai/cognate-capabilities";
import { route, withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { give, go, hear, loop, mandateOf, start, type Any } from "./standing-helpers.ts";

const CEILING = 20_000;

test("NERV-2: overlapping and delegated work under repeated and flood events stays under each duty's token ceiling", async () => {
  let app!: Parameters<Parameters<typeof withExpertApp>[1]>[0], calls = 0, inFlight = 0, overlap = 0, reported = 0;
  const callers: string[] = [];
  const responder = async (model: ReturnType<typeof route>, request: ModelRequest): Promise<ModelResponse> => {
    const n = ++calls; overlap = Math.max(overlap, ++inFlight);
    // The first call is held until a second is made beside it, so that the overlap is certain and not a matter of timing.
    for (const end = Date.now() + 5_000; overlap < 2 && Date.now() < end; ) await Bun.sleep(20);
    await Bun.sleep(200);
    inFlight--;
    const usage = { inputTokens: 100, outputTokens: Math.min(2_900, request.maxTokens ?? 2_900) };
    reported += usage.inputTokens + usage.outputTokens;
    const said = { model: model.model, usage };
    if ((request.tools ?? []).some((t) => t.name === "team_delegate")) {
      const state = await app.state(), { progress } = await import("../src/experts/arrangement.ts"), { stepsGiven } = await import("../src/experts/service.ts");
      for (const root of Object.values(state.assignments).filter((a) => a.arrangement && a.status === "running")) {
        const open = progress(root.arrangement!.plan, stepsGiven(state, root)).open[0];
        if (open) { callers.push("coordinator"); return { ...said, message: { role: "assistant", content: "" }, toolCalls: [{ id: `del-${n}`, name: "team_delegate", arguments: { expertId: open.expertId, purpose: "Do the work", acceptance: ["Done"] } }], finishReason: "tool_calls" }; }
      }
    } else callers.push("specialist");
    if ((request.tools ?? []).some((t) => t.name === "expert_return")) return { ...said, message: { role: "assistant", content: "" }, toolCalls: [{ id: `ret-${n}`, name: "expert_return", arguments: { disposition: "result", output: "Done." } }], finishReason: "tool_calls" };
    return { ...said, message: { role: "assistant", content: "Done." }, toolCalls: [], finishReason: "stop" };
  };
  await withExpertApp(responder, async (a) => {
    app = a;
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    const l = loop(app), duty = async (name: string) => {
      const id = await start(app, name, { ...manifest([step("work", "Worker", { kind: "work" }), step("more", "Second", { kind: "work", after: ["work"] })], { policies: [{ name: "Keep the shelves full", modality: "Obligation" }] }), roles: [{ name: "Worker" }, { name: "Second" }, { name: "Manager" }], namespace: name, world_ref: `world:${name}@sha256:1` },
        [holds("Worker", "expert", `${name}-one`, "Work."), holds("Second", "expert", `${name}-two`, "Work."), holds("Manager", "person", "Mara", "", "operator")]);
      return id;
    };
    const a1 = await duty("north"), b1 = await duty("south");
    const ids: Record<string, string> = {};
    for (const [name, team] of [["north", a1], ["south", b1]] as const) {
      ids[name] = await give(app, team, { title: `${name} duty`, watches: [{ kind: "event", source: "shop", type: "shelf.empty" }], limits: { open: 2, perDay: 20, tokens: CEILING, payment: 0 } }, true);
    }
    const quiet = async () => Object.values((await app.state()).assignments).every((x) => !["queued", "running", "waiting"].includes(x.status));
    const run = async (turns: number) => { for (let n = 0; n < turns; n++) { await l.turn(); await Bun.sleep(400); } for (const end = Date.now() + 30_000; Date.now() < end && !(await quiet()); ) await Bun.sleep(200); await l.turn(); };

    // The same event again and again, then a flood of different ones.
    for (let n = 0; n < 5; n++) await hear(app, "same", { shelf: "S" });
    for (let n = 0; n < 30; n++) await hear(app, `flood-${n}`, { shelf: `F${n}` });
    await run(12);

    const state = await app.state(), all = Object.values(state.assignments);
    expect(overlap).toBeGreaterThanOrEqual(2);
    expect(all.some((x) => x.parentId)).toBe(true);
    expect(callers).toContain("specialist");
    for (const id of Object.values(ids)) expect((await mandateOf(app, id) as Any).used).toBeLessThanOrEqual(CEILING);
    expect(reported).toBeLessThanOrEqual(2 * CEILING);
    // The refusal names the duty's ceiling, not some other limit.
    const refused = all.flatMap((x) => x.handoff?.failures ?? []).filter((f) => /Mandate token ceiling exhausted/.test(f));
    expect(refused.length).toBeGreaterThan(0);


    // Again and more of it afterwards: nothing more is spent.
    const before = calls;
    for (let n = 30; n < 45; n++) await hear(app, `flood-${n}`, { shelf: `F${n}` });
    for (let n = 0; n < 3; n++) await hear(app, "same", { shelf: "S" });
    await run(6);
    expect(calls).toBe(before);
    expect(reported).toBeLessThanOrEqual(2 * CEILING);
  }, { runCapacity: 4 });
}, 100_000);
