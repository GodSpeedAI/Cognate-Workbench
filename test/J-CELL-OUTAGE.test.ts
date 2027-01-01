// FED-9: work already under way when SEA-Forge stops. A Team of this cell is in the middle of a step for another cell. The permission
// it was accepted under still bounds it while SEA-Forge is out of reach: inside it the work goes on, past it nothing more is done.
import { expect, test } from "bun:test";
import { withExpertApp, type FakeResponder } from "./expert-helpers.ts";
import { shopModel, tick } from "./cell-helpers.ts";
import { seaForgeBook } from "./support/seaForgeBook.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { DAY, go, items, quiet, start, type Any } from "./standing-helpers.ts";

for (const outcome of ["inside the permission", "past its expiry", "past its expiry, with two teams at work"] as const) {
  const two = outcome.endsWith("two teams at work"), past = outcome !== "inside the permission", check = two ? 2 : 1;
  test(`J-CELL-OUTAGE: FED-9 work under way when SEA-Forge stops, ${outcome}`, async () => {
    const shopBook = seaForgeBook("shop"), plantBook = seaForgeBook("plant");
    let calls = 0, release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slow: FakeResponder = async (request, route) => { calls++; await held; return { message: { role: "assistant", content: "Made." }, toolCalls: [], finishReason: "stop", model: "m" }; };
    await withExpertApp(slow, (plant) => withExpertApp(quiet, async (shop) => {
      const model = { ...manifest([step("make", "Maker", { kind: "work" }), ...(two ? [step("wrap", "Wrapper", { kind: "work", when: "shelf = A" })] : []), step("check", "Manager", { kind: "settlement", after: two ? ["make", "wrap"] : ["make"], requires_person: true })], { policies: [{ name: "Keep full", modality: "Obligation" }] }), roles: [{ name: "Maker" }, ...(two ? [{ name: "Wrapper" }] : []), { name: "Manager" }], namespace: "outage", world_ref: "world:outage@sha256:1" };
      await plant.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
      const supplier = await start(plant, "Supplier", model, [holds("Maker", "expert", "Baker", "Make it."), ...(two ? [holds("Wrapper", "expert", "Wrapper", "Wrap it.")] : []), holds("Manager", "person", "Mara", "", "operator")]);
      const lasts = past ? 8_000 : DAY, expiresAt = new Date(Date.now() + lasts).toISOString();
      const { code } = await go(plant, "cell.invite", { institutionId: supplier, name: "Shop", url: `http://127.0.0.1:${plant.app.cellPort}`, workspaceId: plant.workspaceId, limits: { open: 2, perDay: 3 }, expiresAt });
      const joined = await go(shop, "cell.join", { code, name: "ShopCell" });
      const mine = await start(shop, "Shop", shopModel, [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]);
      await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text: "Fill A" });
      const turn = async () => { await tick(shop); await Bun.sleep(100); await tick(plant); };
      const until = async (what: () => Promise<boolean>, said: string) => { for (const end = Date.now() + 20_000; Date.now() < end; ) { await turn(); if (await what()) return; } throw new Error(said); };
      const theirs = async (): Promise<Any> => (await go(plant, "institution.read", { institutionId: supplier })).cases[0];
      await until(async () => calls >= 1 && (await theirs()).steps.slice(0, check).every((x: Any) => x.assignmentId), "the Team never started").catch(async (e) => { console.log("STATE", calls, JSON.stringify(await theirs())?.slice(0, 900), JSON.stringify((await go(shop, "institution.read", { institutionId: mine })).cases.map((c: Any) => [c.status, c.reason, c.steps[0].note]))); throw e; });

      // SEA-Forge stops with the step being worked on.
      shopBook.up = plantBook.up = false;
      const decided = plantBook.log.length, tried = plantBook.tried.length;
      if (past) await Bun.sleep(Math.max(0, Date.parse(expiresAt) - Date.now()) + 200);
      for (let n = 0; n < 3; n++) await turn();
      if (past) {
        // Stopped while SEA-Forge is still out of reach: the answer of the model comes too late to be used.
        release();
        await until(async () => (await theirs()).status === "stopped", "the work was not stopped");
        // Marked as ended, not as still being worked on, or a later try would begin nothing.
        expect((await theirs()).steps.slice(0, check).map((s: Any) => s.status)).toEqual(two ? ["failed", "failed"] : ["failed"]);
      } else {
        release();
        await until(async () => (await theirs()).steps[0].status === "done", "the work inside the permission did not finish");
      }
      for (let n = 0; n < 3; n++) await turn();
      // Nothing further began, nothing was asked of a person, and no decision was made while SEA-Forge was out.
      expect(plantBook.log.length).toBe(decided);
      // Inside the permission the next step is asked about, once, and waits. After it nothing is asked at all.
      expect(plantBook.tried.slice(tried)).toEqual(past ? [] : ["cell.work.step"]);
      expect((await theirs()).steps[check].status).not.toBe("done");
      expect(await items(plant)).toEqual(expect.not.arrayContaining([expect.objectContaining({ step: "check" })]));
      // The second team was waiting for its turn with the model, and never got one.
      expect(calls).toBe(1);
    }, { workAuthority: shopBook.port, cellPort: 0 }), { workAuthority: plantBook.port, cellPort: 0 });
  }, 60_000);
}
