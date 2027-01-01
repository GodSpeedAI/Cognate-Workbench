// Standing responsibilities in a real browser on the real app: found from the start screen, proposed, started, answered, paused,
// changed and ended, by pointer and by keyboard; the same records through the capability Horizon calls; and what the page says
// when something goes wrong. No model is called.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { answer, crew, give, go, hear, items, loop, machine, machineHeld, mandateOf, mandates, office, officeHeld, quiet, start, terms, type Any } from "./standing-helpers.ts";
import { matterWords } from "../src/ui/experts/standing/words.ts";
import { assertReducedMotion, faults } from "./support/a11y.ts";
import { shotsDir } from "./support/shots.ts";

const SHOTS = shotsDir("screenshots/standing");
const VISUAL_BASELINE_PATH = join(import.meta.dir, "fixtures/standing-visual-baseline.json");
const PAGE = ".as.st";
const p95 = (xs: readonly number[]): number => { const s = [...xs].sort((a, b) => a - b); return Number((s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? 0).toFixed(2)); };
interface VisualSignature { readonly width: number; readonly height: number; readonly overflowX: number; readonly bg: string; readonly color: string; readonly hasHeading: boolean; readonly headingText: string; readonly controlsCount: number; readonly pngWidth: number; readonly pngHeight: number }
const pngSize = (buf: Uint8Array): { pngWidth: number; pngHeight: number } => {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { pngWidth: v.getUint32(16, false), pngHeight: v.getUint32(20, false) };
};
const compareVisual = (actual: VisualSignature, expected: VisualSignature): string[] => {
  const diffs: string[] = [];
  if (actual.overflowX > 0) diffs.push(`overflowX ${actual.overflowX} > 0`);
  if (actual.pngWidth !== expected.pngWidth || actual.pngHeight !== expected.pngHeight) diffs.push(`png ${actual.pngWidth}x${actual.pngHeight} !== ${expected.pngWidth}x${expected.pngHeight}`);
  if (actual.bg !== expected.bg) diffs.push(`bg ${actual.bg} !== ${expected.bg}`);
  if (actual.color !== expected.color) diffs.push(`color ${actual.color} !== ${expected.color}`);
  if (actual.hasHeading !== expected.hasHeading) diffs.push(`hasHeading ${actual.hasHeading} !== ${expected.hasHeading}`);
  if (actual.headingText !== expected.headingText) diffs.push(`headingText ${actual.headingText} !== ${expected.headingText}`);
  if (actual.controlsCount !== expected.controlsCount) diffs.push(`controlsCount ${actual.controlsCount} !== ${expected.controlsCount}`);
  return diffs;
};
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

  test("setting one up takes six acts, more than three: what it looks after and when it went well are words only a person has, and the name starts as the first of them", () => desk(async ({ app, page }) => {
    const acts: readonly (() => Promise<unknown>)[] = [() => entry(page).click(), () => press(page, "Propose one"), () => page.getByLabel("What it looks after").fill("Keep wb.v2 lamps lit. Look at each one."), () => page.getByLabel("A case went well when").fill("Every lamp is lit"), () => press(page, "Propose it"), () => press(page, "Start it")];
    for (const a of acts.slice(0, 4)) await a();
    // The name is there to be read and changed before anything is proposed. Starting it is still said separately.
    expect(await page.getByLabel("Short name").inputValue()).toBe("Keep wb.v2 lamps lit");
    for (const a of acts.slice(4)) await a();
    await until("set up", async () => (await mandates(app)).some((m) => m.terms.title === "Keep wb.v2 lamps lit" && m.status === "active")); expect(acts.length).toBeLessThanOrEqual(6);
  }), 60_000);

  test("Back and Forward move between the views a person has looked at", () => desk(async ({ page }) => {
    const back = page.getByRole("button", { name: "Previous view" }), forward = page.getByRole("button", { name: "Next view" });
    await entry(page).click(); await heading(page, "Window").waitFor(); expect(await forward.isDisabled()).toBe(true);
    await row(page, "Shelves").click(); await heading(page, "Shelves").waitFor();
    await page.getByRole("button", { name: "Experts and Teams" }).click(); await page.locator(PAGE).waitFor({ state: "detached" });
    await back.click(); await heading(page, "Shelves").waitFor();
    await back.click(); await heading(page, "Window").waitFor();
    await forward.click(); await heading(page, "Shelves").waitFor();
    await forward.click(); await page.locator(PAGE).waitFor({ state: "detached" }); expect(await forward.isDisabled()).toBe(true);
  }, async (app, id) => {
    await give(app, id);
    await go(app, "mandate.propose", { institutionId: await start(app, "Depot", machine("depot"), machineHeld), ...terms(app, { title: "Window", watches: [{ kind: "event", source: "shop", type: "window.dirty" }] }) });
  }), 60_000);

  test("every kind of view is gone back through and forward again, and it ends where it began", () => desk(async ({ app, page }) => {
    const back = page.getByRole("button", { name: "Previous view" }), forward = page.getByRole("button", { name: "Next view" });
    const where = async () => { await page.waitForTimeout(300); return page.evaluate(() => [...document.querySelectorAll('.view-switch-btn[aria-pressed="true"], .global-panel-btn.active')].map((e) => e.getAttribute("aria-label") ?? e.textContent!.replace(/\d+$/, "").trim()).sort().join(" + ")); };
    const global = (name: RegExp) => page.getByRole("navigation", { name: "Global panels" }).getByRole("button", { name }), view = (name: string) => page.locator(".view-switch").getByRole("button", { name, exact: true });
    // Experts is looked at before there is any conversation, which nothing can put back.
    await view("Experts and Teams").click(); const seen = [await where()];
    const { sessionId } = await go(app, "session.create", { workspaceId: app.workspaceId, requestId: "back-forward" });
    await page.evaluate((id) => { location.hash = `sessions/${id}`; }, sessionId);
    for (const act of [async () => {}, () => view("Canvas").click(), () => view("Trajectory").click(), () => view("Workbench").click(), () => global(/^Plugins$/).click(), () => global(/Assurance/).click(), () => entry(page).click()]) { await act(); seen.push(await where()); }
    expect(new Set(seen).size).toBe(seen.length);
    for (let n = seen.length - 2; n >= 0; n--) { await back.click(); expect(await where()).toBe(seen[n]!); }
    expect(await back.isDisabled()).toBe(true);
    for (const at of seen.slice(1)) { await forward.click(); expect(await where()).toBe(at); }
    expect(await forward.isDisabled()).toBe(true);
  }), 60_000);

  test("the panel beside takes no room from the list when it has nothing to show, and comes back on leaving", () => desk(async ({ page }) => {
    const toggle = page.getByRole("button", { name: "Toggle inspector" });
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
    await entry(page).click(); await heading(page, "Shelves").waitFor();
    expect(await toggle.getAttribute("aria-pressed")).toBe("false"); expect(await page.locator("#inspector:visible").count()).toBe(0);
    await page.getByRole("button", { name: "Conversation", exact: true }).click(); await until("the panel is back", async () => (await toggle.getAttribute("aria-pressed")) === "true");
  }, async (app, id) => { await give(app, id); }), 60_000);

  test("what the last answer led to never stands above a matter that arrives after it", () => desk(async ({ app, page, turn }) => {
    await hear(app, "e1"); await turn(); await entry(page).click(); await page.locator(".st-need").waitFor();
    await press(page, "Done"); await page.locator(".st-answered").waitFor();
    await hear(app, "e2"); await turn(); await page.locator(`.as-list [data-row] .is-due`).first().waitFor();
    // The list and the summary name the new one; the words about the old one stay where its question was, with nothing under them.
    expect(await page.locator(".st-head").innerText()).not.toContain("Your answer is on record"); expect(await page.locator(".st-detail .st-need").count()).toBe(0);
    await page.getByRole("button", { name: "See what still needs you" }).click(); await page.locator(".st-need").waitFor(); expect(await page.locator(PAGE).innerText()).not.toContain("Your answer is on record");
  }, async (app, id) => { await give(app, id); }), 60_000);

  test("what a person is reading stays put when something new needs them", () => desk(async ({ app, page, turn }) => {
    await entry(page).click(); await heading(page, "Window").waitFor();
    // It goes to the top of the list. The button under the pointer must still be the one that was read.
    await hear(app, "e1"); await turn(); await row(page, "Keep the shelves full").waitFor();
    await heading(page, "Window").waitFor(); await press(page, "Start it"); await until("the one that was read started", async () => (await mandates(app)).find((m) => m.terms.title === "Window")!.status === "active");
  }, async (app, id) => {
    await give(app, id);
    await go(app, "mandate.propose", { institutionId: await start(app, "Depot", machine("depot"), machineHeld), ...terms(app, { title: "Window", watches: [{ kind: "event", source: "shop", type: "window.dirty" }] }) });
  }), 60_000);

  test("keyboard alone: found by intention, answered, read, paused, resumed, and the focus never falls off the page", () => desk(async ({ app, page, turn }) => {
    await hear(app, "e1"); await turn();
    const key = (k: string) => page.keyboard.press(k), at = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""), inside = () => page.evaluate((p) => !!document.activeElement?.closest(p), PAGE);
    const hasVisibleFocus = () => page.evaluate(() => { const el = document.activeElement; if (!el) return false; const s = getComputedStyle(el); return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 1; });
    const tabTo = async (name: string, dir: "Tab" | "Shift+Tab" = "Tab"): Promise<void> => {
      for (let n = 0; n < 80; n++) { await key(dir); if ((await at()) === name && (await inside())) return; }
      throw new Error(`${dir} never reached ${name}`);
    };
    const tabToRow = async (dir: "Tab" | "Shift+Tab" = "Tab"): Promise<void> => {
      for (let n = 0; n < 80; n++) {
        await key(dir);
        if (await page.evaluate((p) => !!document.activeElement?.matches(`${p} [data-row]`), PAGE)) return;
      }
      throw new Error(`${dir} never reached a standing row`);
    };
    const moveRowTo = async (needle: string): Promise<void> => {
      await key("Home");
      for (let n = 0; n < 10; n++) {
        if ((await at()).includes(needle)) return;
        await key("ArrowDown");
      }
      throw new Error(`Arrow navigation never reached ${needle}`);
    };
    // Open via command palette using keyboard only.
    await key("Control+K"); await page.keyboard.type("standing resp"); await page.waitForTimeout(200); await key("Enter");
    await page.locator(".st-need").waitFor();
    // Answer the waiting need via keyboard only.
    await tabTo("Done"); expect(await hasVisibleFocus()).toBe(true); await key("Enter");
    await until("answered", async () => (await items(app)).length === 0); await page.locator(".st-need").waitFor({ state: "detached" });
    await until("the focus is still in the page", inside);
    // Roving tabindex list: reach strictly by Tab/Shift+Tab (no .focus() or .click()).
    expect(await page.locator('[data-row][tabindex="0"]').count()).toBe(1);
    const inRow = await page.evaluate((p) => !!document.activeElement?.matches(`${p} [data-row]`), PAGE);
    if (!inRow) {
      try { await tabToRow("Tab"); } catch { await tabToRow("Shift+Tab"); }
    }
    await key("End"); const last = await at(); await key("Home"); expect(await at()).not.toBe(last); await key("ArrowDown"); expect(await at()).toBe(last);
    await moveRowTo("Shelves"); await key("Enter"); await heading(page, "Shelves").waitFor();
    await tabTo("Pause"); expect(await hasVisibleFocus()).toBe(true); await key("Enter");
    await until("paused", async () => (await mandates(app)).some((m) => m.terms.title === "Shelves" && m.status === "paused")); await state(page, "paused").waitFor();
    expect(await inside()).toBe(true);
    // Reach Resume strictly by Tab/Shift+Tab and confirm visible focus ring.
    try { await tabTo("Resume", "Tab"); } catch { await tabTo("Resume", "Shift+Tab"); }
    expect(await hasVisibleFocus()).toBe(true);
    await key("Enter");
    await until("resumed", async () => (await mandates(app)).some((m) => m.terms.title === "Shelves" && m.status === "active"));
    await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
    expect(await inside()).toBe(true);
    expect(await at()).toBe("Shelves");
  }, async (app, id) => { await give(app, id); await give(app, await start(app, "Depot", machine("depot"), machineHeld), { title: "Window", watches: [{ kind: "event", source: "shop", type: "window.dirty" }] }, true); }), 90_000);

  test("readable by everybody: both themes, wide and narrow, every part, reduced motion, visual baseline, and broken screen caught", () => desk(async ({ app, page, turn }) => {
    await hear(app, "e1"); await turn(); await entry(page).click(); await page.locator(".st-need").waitFor();
    const back = async () => { const b = page.getByRole("button", { name: "Back to the list" }); if (await b.isVisible()) await b.click(); };
    const updateBaseline = process.env.UPDATE_VISUAL_BASELINE === "1";
    if (!updateBaseline && !existsSync(VISUAL_BASELINE_PATH)) throw new Error(`missing visual baseline: ${VISUAL_BASELINE_PATH}`);
    const baseline: Record<string, VisualSignature> = updateBaseline ? {} : JSON.parse(readFileSync(VISUAL_BASELINE_PATH, "utf8"));
    const captured: Record<string, VisualSignature> = {};
    for (const appearance of ["light", "dark"]) {
      await go(app, "settings.changeAppearance", { appearance }); await page.waitForFunction((t) => document.querySelector(".app-shell")?.getAttribute("data-theme") === t, appearance);
      for (const [width, height] of [[1280, 820], [380, 844]] as const) {
        await page.setViewportSize({ width, height });
        for (const [name, show] of [["list", async () => {}], ["need", () => row(page, "Keep the shelves full").click()], ["duty", () => row(page, "Shelves").click()], ["proposed", () => row(page, "Window").click()], ["new", () => press(page, "New")]] as const) {
          await back(); await show(); await page.waitForTimeout(150);
          const key = `${name}-${appearance}-${width}`;
          expect(await faults(page, PAGE), `${key} a11y+axe`).toEqual([]);
          expect(await assertReducedMotion(page, PAGE), `${key} reduced-motion`).toEqual([]);
          const shotBuf = await page.screenshot({ path: `${SHOTS}/${key}.png` });
          const metrics = await page.evaluate((sel) => {
            const el = document.querySelector<HTMLElement>(sel)!;
            const cs = getComputedStyle(el);
            const shell = getComputedStyle(document.querySelector<HTMLElement>(".app-shell") ?? el);
            const visibleHeadings = [...el.querySelectorAll<HTMLElement>("h1, h2, h3")].filter((h) => h.checkVisibility());
            const heading = visibleHeadings[visibleHeadings.length - 1] ?? null;
            const controlsCount = [...el.querySelectorAll<HTMLElement>("button, input, textarea, select")].filter((c) => c.checkVisibility()).length;
            return {
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
              bg: cs.backgroundColor === "rgba(0, 0, 0, 0)" ? shell.backgroundColor : cs.backgroundColor,
              color: cs.color,
              hasHeading: !!heading,
              headingText: (heading?.textContent ?? "").trim(),
              controlsCount,
            };
          }, PAGE);
          const sig: VisualSignature = { width, height, ...metrics, ...pngSize(shotBuf) };
          captured[key] = sig;
          if (!updateBaseline) {
            expect(baseline[key], `missing baseline for ${key}`).toBeDefined();
            expect(compareVisual(sig, baseline[key]!), `${key} visual baseline`).toEqual([]);
          }
        }
        await press(page, "Cancel");
      }
    }
    expect(captured["list-light-1280"]!.bg).not.toBe(captured["list-dark-1280"]!.bg);
    expect(compareVisual(captured["duty-light-1280"]!, captured["list-light-1280"]!).length).toBeGreaterThanOrEqual(1);
    if (updateBaseline) {
      mkdirSync(join(import.meta.dir, "fixtures"), { recursive: true });
      writeFileSync(VISUAL_BASELINE_PATH, JSON.stringify(captured, null, 2) + "\n", "utf8");
    }
    // Deliberately broken visual signature fails comparison.
    expect(compareVisual({ ...captured["list-light-1280"]!, overflowX: 24, bg: "rgb(255, 0, 0)" }, captured["list-light-1280"]!).length).toBeGreaterThanOrEqual(2);
    // Deliberately broken screen fails BOTH built-in checks AND unconditional axe-core.
    await page.evaluate((p) => { document.querySelector(p)!.insertAdjacentHTML("beforeend", '<button type="button"></button><p style="color:#999;background:#fff">Hard to read</p>'); }, PAGE);
    const found = await faults(page, PAGE);
    expect(found.some((f) => f.startsWith("No name"))).toBe(true);
    expect(found.some((f) => f.startsWith("Contrast") && f.includes("Hard to read"))).toBe(true);
    expect(found.some((f) => f.startsWith("axe button-name"))).toBe(true);
    expect(found.some((f) => f.startsWith("axe color-contrast"))).toBe(true);
  }, async (app, id) => { await give(app, id); await go(app, "mandate.propose", { institutionId: id, ...terms(app, { title: "Window" }) }); }, { reducedMotion: "reduce" }), 180_000);

  test("two hundred of them: fast typing and switching under load, independent of delayed routes, and idle near zero", () => desk(async ({ page }) => {
    const STANDING_POLL_CAPABILITIES = new Set(["institution.attention", "mandate.list", "institution.list", "change.list"]);
    const capabilityOf = (raw: string | null): string => {
      if (!raw) return "";
      try {
        const parsed = JSON.parse(raw) as { capability?: unknown; name?: unknown };
        return typeof parsed.capability === "string" ? parsed.capability : (typeof parsed.name === "string" ? parsed.name : "");
      } catch {
        return "";
      }
    };
    await entry(page).click(); await rows(page).nth(199).waitFor({ state: "attached", timeout: 30_000 }); expect((await rows(page).locator("b").allInnerTexts()).slice(0, 3).map((t) => t.trim())).toEqual(["Shelf 1 in hall 1", "Shelf 2 in hall 2", "Shelf 3 in hall 3"]);
    // Keep one real unrelated Invoke request pending across the typing and switching loops to prove independence.
    let delayedCount = 0;
    let routeActive = true;
    await page.route("**/cognate.v1.RuntimeService/Invoke", async (r) => {
      const cap = capabilityOf(r.request().postData());
      if (cap && !STANDING_POLL_CAPABILITIES.has(cap)) {
        delayedCount++;
        await Bun.sleep(2500);
      }
      if (!routeActive) return;
      await r.continue().catch(() => undefined);
    });
    const pendingUnrelated = page.evaluate(() =>
      fetch("/cognate.v1.RuntimeService/Invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capability: "settings.list", input: {} }),
      }).catch(() => null),
    );
    await until("delayed unrelated request intercepted", async () => delayedCount >= 1);
    const typeTimes: number[] = [];
    let typed = "";
    for (const ch of "shelf 187 in hall 7") {
      typed += ch;
      const ms = await page.evaluate(async (v) => {
        const input = document.querySelector<HTMLInputElement>('input[type="search"], [role="searchbox"]')!;
        const t0 = performance.now();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        const normWords = v.trim().toLowerCase().split(/\s+/).filter(Boolean);
        while (true) {
          const shownRows = [...document.querySelectorAll<HTMLElement>("[data-row]")];
          const allMatch = shownRows.length > 0 && shownRows.every((el) => {
            const text = (el.textContent ?? "").toLowerCase();
            return normWords.every((w) => text.includes(w));
          });
          if (allMatch) break;
          if (performance.now() - t0 > 5000) throw new Error(`search never rendered matches for ${v}`);
          await new Promise(requestAnimationFrame);
        }
        await new Promise(requestAnimationFrame);
        return performance.now() - t0;
      }, typed);
      typeTimes.push(ms);
    }
    await until("one is left", async () => (await rows(page).count()) === 1); await heading(page, "Shelf 187 in hall 7").waitFor();
    await page.getByRole("searchbox").fill("nobody"); await page.locator(PAGE).getByText("Nothing here has these words").first().waitFor();
    await page.getByRole("searchbox").fill(""); await rows(page).nth(12).waitFor({ state: "attached" });
    const switchTimes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const ms = await page.evaluate(async (idx) => {
        const btn = document.querySelectorAll<HTMLElement>("[data-row]")[idx % 10]!;
        const want = (btn.querySelector("b")?.textContent ?? "").trim();
        const t0 = performance.now();
        btn.click();
        while ((document.querySelector(".st-detail h3")?.textContent ?? "").trim() !== want) {
          if (performance.now() - t0 > 5000) throw new Error(`detail never showed ${want}`);
          await new Promise(requestAnimationFrame);
        }
        await new Promise(requestAnimationFrame);
        return performance.now() - t0;
      }, i);
      switchTimes.push(ms);
    }
    expect(delayedCount).toBeGreaterThanOrEqual(1);
    await pendingUnrelated;
    // Comprehensive 8-second idle measurement across ALL URLs (standing polls exact 4 capabilities every NEAR_MS = 4s; zero other idle traffic allowed).
    routeActive = false;
    await page.unroute("**/cognate.v1.RuntimeService/Invoke");
    await page.waitForTimeout(300);
    let idleRequests = 0, nonStandingIdleRequests = 0;
    const onReq = (r: { postData(): string | null }) => {
      idleRequests++;
      const cap = capabilityOf(r.postData());
      if (!STANDING_POLL_CAPABILITIES.has(cap)) nonStandingIdleRequests++;
    };
    page.on("request", onReq);
    await page.waitForTimeout(8000);
    page.off("request", onReq);
    const metrics = { count: 200, delayedUnrelatedCount: delayedCount, typingP95Ms: p95(typeTimes), switchingP95Ms: p95(switchTimes), idleRequests8s: idleRequests, nonStandingIdleRequests8s: nonStandingIdleRequests };
    console.log("WB_UX10_METRICS", JSON.stringify(metrics));
    expect(metrics.typingP95Ms).toBeLessThan(100);
    expect(metrics.switchingP95Ms).toBeLessThan(100);
    expect(metrics.idleRequests8s).toBeLessThanOrEqual(8);
    expect(metrics.nonStandingIdleRequests8s).toBe(0);
  }, async (app, id) => { for (let n = 1; n <= 200; n++) await go(app, "mandate.propose", { institutionId: id, ...terms(app, { title: `Shelf ${n} in hall ${n % 9 || 9}` }) }); }), 110_000);
});

describe("closing Workbench", () => {
  test("with a team at work, the page says what closing does and the window asks before it goes", async () => {
    const w = crew(() => ({})), had = process.env.COGNATE_SHELL;
    let asked = 0;
    process.env.COGNATE_SHELL = "chromium-app@test";
    try {
      await withExpertApp(async (_route, _request, signal) => { asked++; return new Promise((_, no) => { signal?.addEventListener("abort", () => no(new Error("closed")), { once: true }); }); }, async (app) => {
        await w.attach(app);
        for (const step of ["notice", "apikey"]) await go(app, "onboarding.dismiss", { step });
        await give(app, await start(app, "Store", machine("store"), [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)]));
        await hear(app, "one");
        await until("the Expert is asked", async () => asked > 0);
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage(); page.setDefaultTimeout(12_000);
          const looked = page.waitForResponse((r) => r.url().endsWith("/health"));
          await page.goto(app.app.url); await looked;
          await entry(page).click(); await page.locator(PAGE).getByText("Teams work only while Workbench is open").waitFor();
          // Leaving is stopped and asked about. Staying is answered, and the page is still there.
          let kind = "";
          page.on("dialog", (d) => { kind = d.type(); void d.dismiss(); });
          await page.evaluate(() => setTimeout(() => location.assign("about:blank"), 0));
          await until("the window asks", async () => kind === "beforeunload");
          await page.locator(PAGE).getByText("Teams work only while Workbench is open").waitFor();
          // Where the server outlives the window, closing it stops nothing, and nothing is asked.
          process.env.COGNATE_CLOSE_STOPS = "0"; kind = "";
          await page.waitForResponse((r) => r.url().endsWith("/health")); await page.waitForTimeout(200);
          await page.goto("about:blank"); expect(kind).toBe("");
          delete process.env.COGNATE_CLOSE_STOPS;
          // What cannot be told is asked about, as the desktop shell does.
          await page.route("**/health", (r) => r.fulfill({ contentType: "application/json", body: '{"ok":true}' }));
          const told = page.waitForResponse((r) => r.url().endsWith("/health"));
          await page.goto(app.app.url); await told; await entry(page).click(); await page.waitForTimeout(200);
          await page.evaluate(() => setTimeout(() => location.assign("about:blank"), 0));
          await until("the window asks when it cannot tell", async () => kind === "beforeunload");
        } finally { await browser.close(); }
      }, { enableScheduleEvaluation: true });
    } finally { if (had === undefined) delete process.env.COGNATE_SHELL; else process.env.COGNATE_SHELL = had; }
  }, 60_000);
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
