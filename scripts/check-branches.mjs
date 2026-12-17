// Run only against the disposable profiles in scripts/composition.md.
import { chromium } from "playwright";
import fs from "node:fs";
import assert from "node:assert/strict";
const { HZ_TTY_LOG, SAMPLE_WORKSPACE, EVIDENCE_DIR } = process.env;
assert(HZ_TTY_LOG && SAMPLE_WORKSPACE && EVIDENCE_DIR);
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
const engine = await chromium.launch();
try {
  for (const app of ["wb", "hz"]) {
    const page = await engine.newPage({ viewport: { width: 1440, height: 950 } });
    page.setDefaultTimeout(4000);
    page.on("pageerror", (e) => console.log(e.message.slice(0, 80)));
    const button = (name) => page.getByRole("button", { name, exact: true }).first();
    const click = (name) => button(name).click();
    await page.goto(
      "http://127.0.0.1:" + (app === "wb" ? process.env.WB_PORT || "3654" : (process.env.HZ_PORT || "4651") + "/desk"),
    );
    if (app === "hz") {
      await page.locator("#pairing-code").waitFor();
      await page
        .locator("input")
        .first()
        .fill(/[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(fs.readFileSync(HZ_TTY_LOG, "utf8"))[0]);
      await page.locator("input").first().press("Enter");
    } else {
      await page.locator(".cw-switch, input[placeholder='/path/to/project']").first().waitFor();
      if (await page.getByPlaceholder("/path/to/project").isVisible()) {
        await page.getByPlaceholder("/path/to/project").fill(SAMPLE_WORKSPACE);
        await click("Choose workspace");
      }
    }
    await click("Freeform & Flow");
    const board = page.locator(".cw-board").first();
    await board.waitFor();
    const items = board.locator("article"),
      edges = board.locator(".cw-edge");
    await click("New");
    const title = "Links " + Date.now();
    await page.getByLabel("New composition name").fill(title);
    await click("Create");
    await board.waitFor();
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
    const port = items.first().locator("[data-side=right]");
    await drag(grip(3), 250, -168);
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
    await page.getByLabel("Connect to", { exact: true }).waitFor();
    await click("Cancel");
    await port.dragTo(grip(3));
    const detour = await edges.first().getAttribute("d");
    assert(detour.split(" L").length > 2);
    await drag(grip(1), 0, 185);
    assert.equal((await edges.first().getAttribute("d")).split(" L").length, 2);
    await click("Undo");
    assert.equal(await edges.first().getAttribute("d"), detour);
    if (app === "hz") assert.equal(await button("Browse files").count(), 0);
    assert.equal(await edges.count(), 1);
    await port.dragTo(grip(2));
    assert.equal(await edges.count(), 2);
    await port.dragTo(grip(3));
    assert.equal(await edges.count(), 2);
    const field = page.getByLabel("Relationship", { exact: true });
    await page.keyboard.type("informs");
    await field.press("Enter");
    await board.locator("text").filter({ hasText: "informs" }).click();
    assert.equal(await field.inputValue(), "informs");
    await page.screenshot({ path: EVIDENCE_DIR + "/" + app + "-after.png" });
    await page.keyboard.press("Delete");
    assert.equal(await edges.count(), 1);
    assert.equal(await items.count(), 4);
    await click("Undo");
    await board.locator("text").filter({ hasText: "informs" }).click();
    await click("Delete branch");
    assert.equal(await edges.count(), 1);
    await click("Undo");
    await click("Redo");
    assert.equal(await edges.count(), 1);
    await click("Undo");
    assert.equal(await edges.count(), 2);
    await board.locator("text").filter({ hasText: "informs" }).click();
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
    await click("Freeform & Flow");
    await page.getByRole("combobox", { name: "Composition", exact: true }).selectOption({ label: title });
    await board.locator("text").filter({ hasText: "informs" }).waitFor();
    assert.equal(await edges.count(), 2);
    await board.locator("text").filter({ hasText: "informs" }).click();
    await page.locator(".cw").getByRole("button", { name: "Discuss", exact: true }).first().click();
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
