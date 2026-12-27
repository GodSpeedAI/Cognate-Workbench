// Standing responsibilities in a real browser on the real app: found from the start screen, proposed, started, answered, paused,
// changed and ended, by pointer and by keyboard; the same records through the capability Horizon calls; and what the page says
// when something goes wrong. No model is called.
import { describe, expect, test } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { answer, give, go, hear, items, loop, machine, machineHeld, mandateOf, mandates, office, officeHeld, quiet, start, terms, type Any } from "./standing-helpers.ts";
import { matterWords } from "../src/ui/experts/standing/words.ts";
import { faults } from "./support/a11y.ts";
import { shotsDir } from "./support/shots.ts";

const SHOTS = shotsDir("screenshots/standing");
const PAGE = ".as.st";
interface Desk { readonly app: ExpertTestApp; readonly page: Page; readonly office: string; readonly turn: () => Promise<unknown> }

/** The app with one team at work, and a browser on its start screen. */
async function desk(fn: (d: Desk) => Promise<void>, setUp: (app: ExpertTestApp, office: string) => Promise<void> = async () => {}, context: { readonly reducedMotion?: "reduce" } = {}): Promise<void> {
  await withExpertApp(quiet, async (app) => {
    for (const step of ["notice", "apikey"]) await go(app, "onboarding.dismiss", { step });
    const id = await start(app, "Office", office(), officeHeld), l = loop(app);
    await setUp(app, id);
    const browser = await chromium.launch();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, ...context })).newPage(), errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message)); page.setDefaultTimeout(12_000);
      await page.goto(app.app.url); await fn({ app, page, office: id, turn: () => l.turn() }); expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
}
const entry = (page: Page) => page.getByRole("navigation", { name: "Global panels" }).getByRole("button", { name: /^Standing responsibilities/ });
const rows = (page: Page) => page.locator(`${PAGE} [data-row]`);
const row = (page: Page, words: string) => rows(page).filter({ hasText: words }).last();
const press = (page: Page, name: string) => page.locator(PAGE).getByRole("button", { name, exact: true }).click();
const heading = (page: Page, name: string) => page.locator(".st-detail").getByRole("heading", { name, exact: true }).first();
const state = (page: Page, is: string) => page.locator(`.st-detail [data-state="${is}"]`).first();
const until = async (what: string, is: () => Promise<boolean>): Promise<void> => { const end = Date.now() + 10_000; while (!(await is())) { if (Date.now() > end) throw new Error(`Never happened: ${what}`); await Bun.sleep(50); } };

describe("standing responsibilities", () => {
  test("a person finds the page, proposes, starts, pauses, resumes and ends, and every act is on the same record", () => desk(async ({ app, page }) => {
    await entry(page).click();
    await page.getByText("Nothing is looked after yet").waitFor();
    await press(page, "Propose one");
    await page.getByLabel("Short name").fill("Shelves");
    await page.getByLabel("What it looks after").fill("Keep the shelves full");
    await page.getByLabel("A case went well when").fill("Every shelf was looked at\nNothing is missing");
    // A limit nobody can use is in the part that is folded away. It opens, and what was written stays.
    await page.locator(".st-limits summary").click(); await page.getByLabel("Cases a day").fill("0"); await page.locator(".st-limits summary").click();
    await press(page, "Propose it"); await page.getByLabel("Cases a day").waitFor(); expect(await mandates(app)).toEqual([]);
    await page.getByLabel("Cases a day").fill("4"); await press(page, "Propose it");
    await heading(page, "Shelves").waitFor(); await page.getByText("Nothing runs until you start it").waitFor();
    const [made] = await mandates(app), id = made!.mandateId as string;
    expect(made).toMatchObject({ status: "proposed", terms: { title: "Shelves", owner: "Manager", doneWhen: ["Every shelf was looked at", "Nothing is missing"], limits: { open: 1, perDay: 4 } } });

    // What is only proposed is changed by proposing it again; the one before is taken back.
    await press(page, "Change it"); expect(await page.getByLabel("Short name").inputValue()).toBe("Shelves");
    await page.getByLabel("Short name").fill("All shelves"); await press(page, "Propose it"); await heading(page, "All shelves").waitFor();
    await until("only the new one is left", async () => (await mandates(app)).length === 1);
    const now = (await mandates(app))[0]!.mandateId as string; expect(now).not.toBe(id);

    await press(page, "Start it"); await until("it started", async () => (await mandateOf(app, now)).status === "active"); await state(page, "dormant").waitFor();
    await press(page, "Pause"); await until("it paused", async () => (await mandateOf(app, now)).status === "paused"); await state(page, "paused").waitFor();
    await press(page, "Resume"); await until("it went on", async () => (await mandateOf(app, now)).status === "active"); await state(page, "dormant").waitFor();
    // Ending cannot be taken back, so it is said once more; Escape keeps it.
    await press(page, "End it"); await press(page, "Keep it"); expect((await mandateOf(app, now)).status).toBe("active");
    await press(page, "End it"); await page.getByRole("button", { name: "Keep it" }).waitFor(); await page.locator(PAGE).getByRole("button", { name: "End it", exact: true }).last().click();
    await until("it ended", async () => (await mandates(app)).every((m) => m.mandateId !== now)); await state(page, "ended").waitFor();
    expect(await page.locator(PAGE).getByRole("button", { name: "Resume" }).count()).toBe(0);
  }), 90_000);

  test("what is done through the capability shows here, and an answer given here is the answer there", () => desk(async ({ app, page, office: id, turn }) => {
    await entry(page).click(); await page.getByText("Nothing is looked after yet").waitFor();
    // As Horizon does it: nothing in the page is touched until its records say so.
    const p = await go(app, "mandate.propose", { institutionId: id, ...terms(app) });
    await heading(page, "Shelves").waitFor(); await state(page, "proposed").waitFor();
    await go(app, "mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest }); await state(page, "dormant").waitFor();
    await hear(app, "e1"); await turn();
    await page.locator(".st-waiting").getByText("1").waitFor();
    const [item] = await items(app);
    await page.locator(".st-need").getByRole("heading", { name: "Is the “settle” step finished?" }).waitFor(); await page.getByText("What is known: shelf A, stock 1").waitFor().catch(async () => { throw new Error(`What was shown: ${await page.locator(".st-need").first().innerText()}`); });
    await press(page, "Done");
    await until("the answer is on record there", async () => (await items(app)).length === 0);
    await expect(answer(app, item!, "done")).rejects.toThrow("settled already");
    await until("the case is settled", async () => (await mandateOf(app, p.mandateId)).settled === 1); await page.locator(".st-waiting").waitFor({ state: "detached" });
    await row(page, "Shelves").click(); await page.getByText("1 settled, 0 stopped").waitFor();
    await go(app, "mandate.manage", { mandateId: p.mandateId, action: "pause" }); await state(page, "paused").waitFor();
    // A link names one, as Horizon writes it.
    await page.goto("about:blank"); await page.goto(`${app.app.url}#standing/${p.mandateId}`); await heading(page, "Shelves").waitFor();
  }), 90_000);

  test("terms of one at work are changed with a reason, and the words before stay on record", () => desk(async ({ app, page }) => {
    const [d] = await mandates(app);
    await entry(page).click(); await heading(page, "Shelves").waitFor();
    await press(page, "Change it"); await page.getByLabel("What it looks after").fill("Keep the lower shelves full"); await page.getByLabel("Why you change it").fill("The upper ones are gone");
    await page.locator("form").getByRole("button", { name: "Change it", exact: true }).click(); await until("it changed", async () => (await mandateOf(app, d!.mandateId)).revision === 2);
    expect(await mandateOf(app, d!.mandateId)).toMatchObject({ status: "active", terms: { direction: "Keep the lower shelves full", watches: d!.terms.watches } });
    await page.locator(".st-detail").getByText("The upper ones are gone").first().waitFor(); await page.screenshot({ path: `${SHOTS}/changed.png` });
  }, async (app, id) => { await give(app, id); }), 60_000);

  test("a conflict and what a team asks to change say what they rest on and what a yes does, and are answered on the same record", () => desk(async ({ app, page, office: id }) => {
    const l = loop(app), tag = (title: string, more: Any): Any => ({ title, serves: { kind: "policy", name: "Keep the shelves full" }, watches: [{ kind: "event", source: "shop", type: title }], ...more });
    const counts = await give(app, id, tag("Labels", { relies: [{ subject: "price", expects: "unchanged" }] }), true), moves = await give(app, id, tag("Sale", { effects: [{ subject: "price", change: "lower" }] }), true);
    await l.turn(); await until("both meet", async () => (await items(app)).some((i) => i.kind === "conflict"));
    // The door a return of an Expert goes through, without waiting for a model.
    const cases: string[] = []; for (const shelf of ["A", "B", "C"]) cases.push((await go(app, "institution.open_case", { institutionId: id, facts: { stock: 1, shelf, dirt: "yes" }, text: "Look at it" })).caseId);
    const { record } = await l.institutions.institution("local", id), { record: c } = await l.institutions.caseOf("local", record, cases[0]!);
    const said = await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", "change-test-1", { kind: "duty.revise", target: moves, reason: "It keeps getting dirty", shows: "dirt = yes", evidence: cases, terms: { direction: "Lower prices and clean the shelf" } }, { record, c, step: "look", holder: "Ann" }));
    expect(said.status, said.because).toBe("waiting");
    await go(app, "mandate.propose", { institutionId: id, ...terms(app, tag("Discount", { effects: [{ subject: "price", change: "lower" }] })) });

    await entry(page).click(); await rows(page).filter({ hasText: "Labels" }).first().waitFor();
    const conflict = (await items(app)).find((i) => i.kind === "conflict")!, change = (await items(app)).find((i) => i.kind === "change")!;
    await page.locator(`.as-list [data-row]`, { hasText: change.title }).first().click(); const need = page.locator(".st-detail .st-need").first();
    await need.locator("del", { hasText: "Keep the shelves full" }).waitFor(); await need.locator("ins", { hasText: "Lower prices and clean the shelf" }).waitFor(); await need.getByText("It keeps getting dirty").first().waitFor(); await need.getByText("Worked out, not seen").waitFor();
    expect(await need.innerText()).not.toMatch(/case-[0-9a-f]{6}|mandate-|inst-/); expect(await faults(page, PAGE)).toEqual([]); await page.screenshot({ path: `${SHOTS}/change.png` });
    await need.getByRole("button", { name: "No", exact: true }).click(); await until("the no is on record", async () => (await go(app, "change.list", {})).changes[0].status === "declined"); expect((await mandateOf(app, moves)).terms.direction).toBe("Keep the shelves full");
    await page.locator(".st-answered").waitFor();

    await page.locator(`.as-list [data-row]`, { hasText: matterWords(conflict as never).name }).first().click(); await need.getByText(conflict.asks).waitFor(); expect(await need.innerText()).not.toMatch(/case-[0-9a-f]{6}|mandate-|inst-/); expect(await faults(page, PAGE)).toEqual([]); await page.screenshot({ path: `${SHOTS}/conflict.png` });
    await need.getByRole("button", { name: conflict.choices.at(-1).label, exact: true }).click(); await until("the conflict is settled", async () => (await items(app)).every((i) => i.kind !== "conflict")); expect((await mandateOf(app, counts)).status).toBe("active");
    await page.locator(".st-answered").waitFor();
    // A proposal says what it would clash with before anybody starts it.
    await row(page, "Discount").click(); await heading(page, "Discount").waitFor(); await page.locator(".st-duty").getByText("If you start it, this will need you").waitFor(); await page.locator(".st-duty li", { hasText: "Labels counts on it staying as it is" }).first().waitFor(); await page.screenshot({ path: `${SHOTS}/clash.png` });
  }), 90_000);

  test("everything often done takes at most three acts from the start screen", () => desk(async ({ app, page, turn }) => {
    const spent: Record<string, number> = {};
    const count = async (name: string, acts: readonly (() => Promise<unknown>)[], done: () => Promise<boolean>): Promise<void> => {
      await page.goto("about:blank"); await page.goto(app.app.url); await entry(page).waitFor();
      for (const a of acts) await a();
      await until(name, done); spent[name] = acts.length;
    };
    const one = async (title: string): Promise<Any> => (await mandates(app)).find((m) => m.terms.title === title)!, open = () => entry(page).click();
    await hear(app, "e1"); await turn();
    await count("answer what waits", [open, () => press(page, "Done")], async () => (await items(app)).length === 0);
    await count("start a proposal", [open, () => row(page, "Window").click(), () => press(page, "Start it")], async () => (await one("Window")).status === "active");
    await count("read one", [open, () => row(page, "Shelves").click()], () => heading(page, "Shelves").isVisible());
    await count("pause", [open, () => row(page, "Shelves").click(), () => press(page, "Pause")], async () => (await one("Shelves")).status === "paused");
    await count("resume", [open, () => row(page, "Shelves").click(), () => press(page, "Resume")], async () => (await one("Shelves")).status === "active");
    for (const [name, n] of Object.entries(spent)) expect(n, name).toBeLessThanOrEqual(3);
  }, async (app, id) => {
    await give(app, id);
    await go(app, "mandate.propose", { institutionId: await start(app, "Depot", machine("depot"), machineHeld), ...terms(app, { title: "Window", watches: [{ kind: "event", source: "shop", type: "window.dirty" }] }) });
  }), 90_000);

  test("setting one up takes seven acts, more than three: its name, what it looks after and when it went well are words only a person has", () => desk(async ({ app, page }) => {
    const acts: readonly (() => Promise<unknown>)[] = [() => entry(page).click(), () => press(page, "Propose one"), () => page.getByLabel("Short name").fill("Lamps"), () => page.getByLabel("What it looks after").fill("Keep the lamps lit"), () => page.getByLabel("A case went well when").fill("Every lamp is lit"), () => press(page, "Propose it"), () => press(page, "Start it")];
    for (const a of acts) await a();
    await until("set up", async () => (await mandates(app)).some((m) => m.terms.title === "Lamps" && m.status === "active")); expect(acts.length).toBeLessThanOrEqual(7);
  }), 60_000);

  test("what a person is reading stays put when something new needs them", () => desk(async ({ app, page, turn }) => {
    await entry(page).click(); await heading(page, "Window").waitFor();
    // It goes to the top of the list. The button under the pointer must still be the one that was read.
    await hear(app, "e1"); await turn(); await row(page, "Keep the shelves full").waitFor();
    await heading(page, "Window").waitFor(); await press(page, "Start it"); await until("the one that was read started", async () => (await mandates(app)).find((m) => m.terms.title === "Window")!.status === "active");
  }, async (app, id) => {
    await give(app, id);
    await go(app, "mandate.propose", { institutionId: await start(app, "Depot", machine("depot"), machineHeld), ...terms(app, { title: "Window", watches: [{ kind: "event", source: "shop", type: "window.dirty" }] }) });
  }), 60_000);

  test("keyboard alone: found by intention, answered, read, paused, and the focus never falls off the page", () => desk(async ({ app, page, turn }) => {
    await hear(app, "e1"); await turn();
    const key = (k: string) => page.keyboard.press(k), at = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""), inside = () => page.evaluate((p) => !!document.activeElement?.closest(p), PAGE);
    const tabTo = async (name: string): Promise<void> => { for (let n = 0; n < 60; n++) { await key("Tab"); if ((await at()) === name && (await inside())) return; } throw new Error(`Tab never reached ${name}`); };
    await key("Control+K"); await page.keyboard.type("standing resp"); await page.waitForTimeout(200); await key("Enter");
    await page.locator(".st-need").waitFor();
    await tabTo("Done"); await key("Enter"); await until("answered", async () => (await items(app)).length === 0); await page.locator(".st-need").waitFor({ state: "detached" });
    await until("the focus is still in the page", inside);
    // The list is one stop, and the arrows move in it.
    expect(await page.locator('[data-row][tabindex="0"]').count()).toBe(1);
    await page.locator('[data-row][tabindex="0"]').focus(); await key("End"); const last = await at(); await key("Home"); expect(await at()).not.toBe(last); await key("ArrowDown"); expect(await at()).toBe(last);
    await row(page, "Shelves").focus(); await key("Enter"); await heading(page, "Shelves").waitFor();
    await tabTo("Pause"); await key("Enter"); await until("paused", async () => (await mandates(app)).some((m) => m.terms.title === "Shelves" && m.status === "paused")); await state(page, "paused").waitFor();
    expect(await inside()).toBe(true);
    // Everything that has the focus shows it.
    await page.locator('[data-row][tabindex="0"]').focus(); await tabTo("Resume"); expect(await page.evaluate(() => { const s = getComputedStyle(document.activeElement!); return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== "none"; })).toBe(true);
  }, async (app, id) => { await give(app, id); await give(app, await start(app, "Depot", machine("depot"), machineHeld), { title: "Window", watches: [{ kind: "event", source: "shop", type: "window.dirty" }] }, true); }), 90_000);

  test("readable by everybody: both themes, wide and narrow, every part, and nothing moves for who asked for that", () => desk(async ({ app, page, turn }) => {
    await hear(app, "e1"); await turn(); await entry(page).click(); await page.locator(".st-need").waitFor();
    const back = async () => { const b = page.getByRole("button", { name: "Back to the list" }); if (await b.isVisible()) await b.click(); };
    for (const appearance of ["light", "dark"]) {
      await go(app, "settings.changeAppearance", { appearance }); await page.waitForFunction((t) => document.querySelector(".app-shell")?.getAttribute("data-theme") === t, appearance);
      for (const [width, height] of [[1280, 820], [380, 844]] as const) {
        await page.setViewportSize({ width, height });
        for (const [name, show] of [["list", async () => {}], ["need", () => row(page, "Keep the shelves full").click()], ["duty", () => row(page, "Shelves").click()], ["proposed", () => row(page, "Window").click()], ["new", () => press(page, "New")]] as const) {
          await back(); await show(); await page.waitForTimeout(150);
          expect(await faults(page, PAGE), `${name}, ${appearance}, ${width}`).toEqual([]);
          await page.screenshot({ path: `${SHOTS}/${name}-${appearance}-${width}.png` });
        }
        await press(page, "Cancel");
      }
    }
    expect(await page.evaluate((p) => document.querySelector(p)!.getAnimations({ subtree: true }).length, PAGE)).toBe(0);
    // The check itself can tell: what is put in broken is found.
    await page.evaluate((p) => { document.querySelector(p)!.insertAdjacentHTML("beforeend", '<button type="button"></button><p style="color:#999;background:#fff">Hard to read</p>'); }, PAGE);
    const found = await faults(page, PAGE); expect(found.some((f) => f.startsWith("No name"))).toBe(true); expect(found.some((f) => f.startsWith("Contrast") && f.includes("Hard to read"))).toBe(true);
  }, async (app, id) => { await give(app, id); await go(app, "mandate.propose", { institutionId: id, ...terms(app, { title: "Window" }) }); }, { reducedMotion: "reduce" }), 110_000);

  test("two hundred of them: the one meant is found by its words, and only its state is shown when asked", () => desk(async ({ page }) => {
    await entry(page).click(); await rows(page).nth(199).waitFor({ state: "attached", timeout: 30_000 }); expect((await rows(page).locator("b").allInnerTexts()).slice(0, 3).map((t) => t.trim())).toEqual(["Shelf 1 in hall 1", "Shelf 2 in hall 2", "Shelf 3 in hall 3"]);
    await page.getByRole("searchbox").fill("shelf 187"); await until("one is left", async () => (await rows(page).count()) === 1); await heading(page, "Shelf 187 in hall 7").waitFor();
    await page.getByRole("searchbox").fill("nobody"); await page.locator(PAGE).getByText("Nothing here has these words").first().waitFor();
  }, async (app, id) => { for (let n = 1; n <= 200; n++) await go(app, "mandate.propose", { institutionId: id, ...terms(app, { title: `Shelf ${n} in hall ${n % 9 || 9}` }) }); }), 110_000);
});

describe("when something goes wrong", () => {
  const invoke = "**/cognate.v1.RuntimeService/Invoke";
  const asks = (body: string | null, name: string): boolean => !!body?.includes(name);

  test("a question that was settled meanwhile is not answered twice, and the page shows what is so now", () => desk(async ({ app, page, turn }) => {
    await hear(app, "e1"); await turn(); await entry(page).click(); await page.locator(".st-need").waitFor();
    // The page keeps showing the old question while somebody else answers it.
    let hold = true; await page.route(invoke, async (r) => { while (hold && asks(r.request().postData(), "institution.attention")) await Bun.sleep(30); await r.continue(); });
    await answer(app, (await items(app))[0]!, "done"); await until("settled there", async () => (await mandates(app))[0]!.settled === 1);
    await press(page, "Not done"); await Bun.sleep(300); hold = false;
    await page.locator(PAGE).getByRole("alert").getByText("settled already").waitFor();
    await page.locator(".st-need").waitFor({ state: "detached" }); expect((await mandates(app))[0]).toMatchObject({ settled: 1, stopped: 0 });
  }, async (app, id) => { await give(app, id); }), 60_000);

  test("a lost connection: an act is not claimed, what is shown is said to be old, and it comes back by itself", () => desk(async ({ app, page }) => {
    await entry(page).click(); await heading(page, "Shelves").waitFor();
    // The act arrives and its answer is lost on the way back, which is the case nobody can tell from here.
    let lost = false; await page.route(invoke, async (r) => { if (asks(r.request().postData(), "mandate.manage")) { await r.fetch(); lost = true; } if (lost) await r.abort("connectionreset"); else await r.continue(); });
    await press(page, "Pause"); const alert = page.locator(PAGE).getByRole("alert").first();
    await alert.getByText("nobody can say yet whether that arrived").waitFor(); await page.screenshot({ path: `${SHOTS}/lost.png` });
    expect(await page.locator(".st-head p").innerText()).not.toContain("is paused");
    await page.unroute(invoke); await alert.getByRole("button", { name: "Look again" }).click();
    await state(page, "paused").waitFor(); expect((await mandates(app))[0]!.status).toBe("paused");
    await page.route(invoke, (r) => r.abort("connectionrefused")); await alert.getByText("may be out of date").waitFor({ timeout: 25_000 }); expect(await page.locator(".st-head p").innerText()).toBe("What waits for you cannot be told right now");
    await heading(page, "Shelves").waitFor();
    await page.unroute(invoke); await alert.waitFor({ state: "detached", timeout: 25_000 });
  }, async (app, id) => { await give(app, id); }), 90_000);

  test("while the records are being read, and when a person may not see them, the page says which", () => desk(async ({ page }) => {
    let held = true, refuse = true;
    await page.route(invoke, async (r) => {
      if (!asks(r.request().postData(), "mandate.list")) return r.continue();
      while (held) await Bun.sleep(30);
      return refuse ? r.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ code: "permission_denied", message: "permission denied: you may not read these" }) }) : r.continue();
    });
    await entry(page).click(); await page.getByRole("status", { name: "Reading the records" }).waitFor(); expect(await faults(page, PAGE)).toEqual([]); await page.screenshot({ path: `${SHOTS}/loading.png` });
    held = false; await page.locator(PAGE).getByText("You are not permitted to see these records").waitFor({ timeout: 25_000 }); expect(await faults(page, PAGE)).toEqual([]); await page.screenshot({ path: `${SHOTS}/denied.png` });
    refuse = false; await press(page, "Try again"); await heading(page, "Shelves").waitFor();
  }, async (app, id) => { await give(app, id); }), 60_000);

  test("what has ended is out of the way, and there when asked for", () => desk(async ({ page }) => {
    await entry(page).click(); await page.locator(PAGE).getByText("Ended ones are under Show").waitFor(); expect(await rows(page).count()).toBe(0);
    await page.locator(PAGE).getByRole("button", { name: "Show: All" }).click(); await page.getByText("Ended", { exact: true }).last().click();
    await heading(page, "Shelves").waitFor(); await state(page, "ended").waitFor(); expect(await faults(page, PAGE)).toEqual([]); await page.screenshot({ path: `${SHOTS}/ended.png` });
  }, async (app, id) => { const m = await give(app, id); await go(app, "mandate.manage", { mandateId: m, action: "end" }); }), 60_000);

  test("records that cannot be read are not shown as none", () => desk(async ({ page }) => {
    await page.route(invoke, async (r) => (asks(r.request().postData(), "mandate.list") ? r.abort("connectionrefused") : r.continue()));
    await entry(page).click(); await page.locator(PAGE).getByText("could not be read").first().waitFor({ timeout: 25_000 }); await page.screenshot({ path: `${SHOTS}/unread.png` });
    expect(await page.getByText("Nothing is looked after yet").count()).toBe(0); expect(await page.locator(".st-head p").innerText()).toBe("What waits for you cannot be told right now"); expect(await page.locator(PAGE).innerText()).not.toContain("fetch");
    await page.unroute(invoke); await press(page, "Try again"); await heading(page, "Shelves").waitFor();
  }, async (app, id) => { await give(app, id); }), 60_000);

  test("work that stopped, and a responsibility that paused itself, say why and lead back", () => desk(async ({ app, page, turn }) => {
    const id = await give(app, await start(app, "Depot", machine("depot"), machineHeld), { title: "Returns", failuresBeforePause: 1, watches: [{ kind: "event", source: "shop", type: "return.arrived" }] });
    // The fixed check looks for a fact that nobody gave.
    await go(app, "mandate.observe", { source: "shop", type: "return.arrived", eventId: "r1", facts: {} }); await turn(); await turn();
    expect((await items(app)).map((i) => i.kind).sort()).toEqual(["paused", "stopped"]);
    await entry(page).click(); await row(page, "Returns").click(); await heading(page, "Returns").waitFor(); await state(page, "waiting").waitFor(); await page.screenshot({ path: `${SHOTS}/stopped.png` });
    // Both questions stand with it, and nothing offers to resume past them.
    expect(await page.locator(".st-duty .st-need").count()).toBe(2); expect(await page.locator(PAGE).getByRole("button", { name: "Resume", exact: true }).count()).toBe(0);
    for (const i of await items(app)) if (i.recommend) await page.locator(".st-need").getByText(`Recommended: ${i.choices.find((c: Any) => c.id === i.recommend.choice).label}.`).first().waitFor();
    for (const kind of ["stopped", "paused"]) { const i = (await items(app)).find((x) => x.kind === kind)!; await page.locator(".st-need").getByRole("button", { name: i.choices.at(kind === "stopped" ? -1 : 0).label, exact: true }).first().click(); await until(`${kind} is answered`, async () => (await items(app)).every((x) => x.kind !== kind)); await page.locator(".st-answered").waitFor(); expect(await page.locator(".st-need").count()).toBe(0); await page.locator(".st-answered button").click(); }
    await until("it goes on", async () => (await mandateOf(app, id)).status === "active"); await state(page, "dormant").waitFor();
  }), 60_000);
});
