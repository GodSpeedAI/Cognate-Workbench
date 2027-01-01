// Closing Workbench stops the work, because the work runs inside it (SEA-Forge #317, part 6). It says so before it closes
// (/health, which the desktop shell asks), and the next start carries the case on by itself, with nobody pressing anything.
import { expect, test } from "bun:test";
import { withExpertApp } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { crew, give, go, hear, machine, machineHeld, mandateOf, start } from "./standing-helpers.ts";

test("J-STANDING-CLOSE: work under way is counted for whoever closes Workbench, and is carried on at the next start", async () => {
  const w = crew(() => ({}));
  let held = true, asked = 0;
  await withExpertApp(async (route, request, signal) => {
    if (!held) return w.responder(route, request, signal);
    asked++;
    // The Expert is still at it when Workbench goes.
    return new Promise((_, no) => { signal?.addEventListener("abort", () => no(new Error("Workbench closed")), { once: true }); });
  }, async (app) => {
    await w.attach(app);
    const health = async () => (await (await fetch(new URL("/health", app.app.url))).json()) as { standingAtWork?: number };
    const until = async (what: string, is: () => Promise<boolean> | boolean) => { const end = Date.now() + 30_000; while (!(await is())) { if (Date.now() > end) throw new Error(`Never happened: ${what}`); await Bun.sleep(100); } };
    const id = await start(app, "Store", machine("store"), [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)]);
    const duty = await give(app, id);
    expect(await health()).toMatchObject({ standingAtWork: 0 });
    await hear(app, "one");
    await until("the Expert is asked", () => asked > 0);
    await until("it counts as work under way", async () => (await health()).standingAtWork === 1);
    held = false;
    await app.restart();
    await until("the case is settled after the next start", async () => (await mandateOf(app, duty)).settled === 1);
    expect(await health()).toMatchObject({ standingAtWork: 0 });
    expect((await go(app, "institution.read", { institutionId: id })).cases).toMatchObject([{ status: "done" }]);
  }, { enableScheduleEvaluation: true });
}, 90_000);
