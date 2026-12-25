// Run only against the disposable profiles in scripts/composition.md.
import { chromium } from "playwright";
import fs from "node:fs";
import { enter } from "./journey-host.mjs";
import assert from "node:assert/strict";
const { HZ_TTY_LOG, SAMPLE_WORKSPACE, EVIDENCE_DIR } = process.env;
assert(HZ_TTY_LOG && SAMPLE_WORKSPACE && EVIDENCE_DIR);
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
const engine = await chromium.launch();
try {
  for (const app of process.argv[2] ? [process.argv[2]] : ["wb", "hz"]) {
    const page = await engine.newPage({ viewport: { width: 1440, height: 950 } });
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(45_000);
    page.on("pageerror", (e) => console.log(e.message.slice(0, 80)));
    const button = (name) => page.getByRole("button", { name, exact: true }).first();
    const click = (name) => button(name).click();
    await enter(page, app);
    await click("Canvas");
    const board = page.locator(".cw-area").first();
    await board.waitFor();
    const items = board.locator("article[data-object]"),
      edges = board.locator(".cw-wire"),
      words = board.locator(".cw-words text").filter({ hasText: "informs" });
    await click("New");
    const title = "Links " + Date.now();
    await page.getByLabel("New notebook name").fill(title);
    await click("Create");
    await page.getByText("Double-click anywhere").waitFor();
    assert.equal(await items.count(), 0);
    for (const name of ["Discover", "Obstacle", "Review", "Publish"]) {
      await click("Note");
      await board.locator("[data-edit]").last().fill(name);
    }
    const drag = async (el, dx, dy, button = "left") => {
      const b = await el.boundingBox();
      const x = b.x + b.width / 2,
        y = b.y + b.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down({ button });
      await page.mouse.move(x + dx, y + dy, { steps: 8 });
      await page.mouse.up({ button });
    };
    const grip = (n) => items.nth(n).locator(".cw-grip");
    /** Puts a note's top left corner this far into the canvas. Alt leaves the alignment guides out. */
    const place = async (n, x, y) => {
      const at = await board.boundingBox(),
        now = await items.nth(n).boundingBox();
      await page.keyboard.down("Alt");
      await drag(grip(n), at.x + x - now.x, at.y + y - now.y);
      await page.keyboard.up("Alt");
    };
    const port = items.first().locator("[data-side=right]");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    // Out of the way first, then Discover, Obstacle and Publish in one row with Review below them.
    for (const [n, x, y] of [[0, 40, 130], [1, 330, 130], [3, 620, 130], [2, 40, 440]]) await place(n, x, y);
    await grip(0).click();
    await click("Pan");
    const source = items.first().locator(".cw-content");
    const initial = await source.boundingBox();
    await drag(source, 64, 32);
    assert.equal((await source.boundingBox()).x, initial.x + 64);
    await drag(source, -64, -32);
    await page.keyboard.press("Escape");
    assert.equal(await button("Pan").getAttribute("aria-pressed"), "false");
    await port.click();
    const choosing = page.getByRole("status").filter({ hasText: "connects to. Esc cancels." });
    await choosing.waitFor();
    await page.keyboard.press("Escape");
    await choosing.waitFor({ state: "hidden" });
    await grip(0).click();
    await port.dragTo(grip(3));
    const detour = await edges.first().getAttribute("d");
    assert(detour.split(" L").length > 2);
    await drag(grip(1), 0, 185);
    assert.equal((await edges.first().getAttribute("d")).split(" L").length, 2);
    await click("Undo");
    assert.equal(await edges.first().getAttribute("d"), detour);
    assert.equal(await edges.count(), 1);
    await grip(0).click();
    await port.dragTo(grip(2));
    assert.equal(await edges.count(), 2);
    await grip(0).click();
    await port.dragTo(grip(3));
    assert.equal(await edges.count(), 2);
    const field = page.getByLabel("Connection name", { exact: true });
    await page.keyboard.type("informs");
    await field.press("Enter");
    await words.click();
    assert.equal(await field.inputValue(), "informs");
    await page.screenshot({ path: EVIDENCE_DIR + "/" + app + "-after.png" });
    await page.keyboard.press("Delete");
    assert.equal(await edges.count(), 1);
    assert.equal(await items.count(), 4);
    await click("Undo");
    await words.click();
    await click("More about this connection");
    await page.getByRole("menuitem", { name: "Delete connection" }).click();
    assert.equal(await edges.count(), 1);
    await click("Undo");
    await click("Redo");
    assert.equal(await edges.count(), 1);
    await click("Undo");
    assert.equal(await edges.count(), 2);
    await words.click();
    await field.focus();
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace");
    assert.equal(await field.inputValue(), "inform");
    await page.keyboard.type("s");
    assert.equal(await edges.count(), 2);
    await page.keyboard.press("Escape");
    await grip(0).click();
    for (const zoom of ["Zoom in", "Zoom in", "Zoom out", "Zoom out", "Zoom out"]) {
      await click(zoom);
      await board.focus();
      const center = items.first().locator(".cw-content");
      await center.hover();
      const b = await items.first().boundingBox();
      await page.keyboard.down("Space");
      await drag(center, 22, 15);
      await page.keyboard.up("Space");
      const c = await items.first().boundingBox();
      assert(Math.abs(c.x - b.x - 22) < 1 && Math.abs(c.y - b.y - 15) < 1, JSON.stringify({ b, c }));
      await drag(center, -22, -15, "middle");
      const d = await items.first().boundingBox();
      assert(Math.abs(d.x - b.x) < 1 && Math.abs(d.y - b.y) < 1);
    }
    await page.getByText("Saved to database", { exact: true }).first().waitFor();
    await page.reload();
    await click("Canvas");
    await page.getByRole("combobox", { name: "Notebook", exact: true }).selectOption({ label: title });
    await words.waitFor();
    assert.equal(await edges.count(), 2);
    // A connection goes to the agent with the two notes it joins: select both and ask.
    await grip(0).click();
    await grip(3).click({ modifiers: ["Shift"] });
    await click("Ask about this");
    await page.getByRole("menuitem", { name: "How do these relate?" }).click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll("textarea,input,[contenteditable]")].some(
        (i) => (i.value || i.textContent).includes("informs") && (i.value || i.textContent).includes("Discover"),
      ),
    );
    console.log(app, "Freeform branches passed");
  }
} finally {
  await engine.close();
}
