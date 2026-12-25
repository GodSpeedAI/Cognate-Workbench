// Run against disposable seeded instances only. Uses a single-use test pairing terminal.
import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { deviceFile, enter, ensureExcerpt, sample, insertLines } from "./journey-host.mjs";
const out = process.env.EVIDENCE_DIR;
assert(sample && out);
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  for (const host of process.argv[2] ? [process.argv[2]] : ["hz", "wb"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(20000);
    page.setDefaultNavigationTimeout(45_000);
    const wb = host === "wb";
    const button = (name) => page.getByRole("button", { name, exact: true }).first();
    const click = (name) => button(name).click();
    const shot = (name) => page.screenshot({ path: out + "/" + host + "-" + name + ".png" });
    let url;
    page.on("response", (r) => {
      if (r.url().includes("/notebooks")) {
        url = r.url();
        if (!r.ok()) console.log(host, "notebooks", r.status());
      }
    });
    page.on("pageerror", (e) => console.log(host, e.name, e.message.slice(0, 80)));
    try {
      await enter(page, host);
      if (!wb) {
        const mode = page.getByLabel("Composer mode", { exact: true });
        await mode.selectOption("find");
        assert.equal(await mode.inputValue(), "find");
        assert.equal(await mode.locator("option").count(), 4);
        await mode.selectOption("write");
      }
      await button("Canvas").waitFor();
      await shot("start");
      await click("Canvas");
      await page.locator(".cw-area").waitFor();
      const highlight = page.locator("article[data-kind=Highlight]");
      await ensureExcerpt(page);
      await highlight.first().waitFor();
      const tab = (name) => page.getByRole("tab", { name, exact: true }).first();
      const viewer = page.locator(".source-reader:visible").first();
      await click("Open source");
      await viewer.locator("mark").first().waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 0);
      await shot("alongside");
      await tab("Context").click();
      await page.keyboard.press("ArrowRight");
      // The Changes tab names how many there are.
      assert.equal(await page.getByRole("tab", { name: /^Changes( \(\d+\))?$/ }).first().getAttribute("aria-selected"), "true");
      await tab(wb ? "Details" : "Inspector").click();
      await tab("Config").click();
      await tab("Files").click();
      await viewer.locator("mark").first().waitFor();
      const handle = page.getByRole("separator", { name: "Resize inspector" });
      const size = await handle.getAttribute("aria-valuenow");
      await handle.press("ArrowLeft");
      assert.notEqual(await handle.getAttribute("aria-valuenow"), size);
      await click("Maximize pane");
      await click("Restore pane");
      await click("Hide inspector");
      await click(wb ? "Toggle inspector" : "Show inspector");
      await viewer.locator("mark").first().waitFor();
      await click("New");
      const name = "Study " + Date.now();
      await page.getByLabel("New notebook name").fill(name);
      await click("Create");
      await deviceFile(page, sample + "/Harbour Walk.txt");
      await page.getByText("Read only", { exact: true }).first().waitFor();
      const region = viewer.locator(".cv-code");
      await insertLines(page, region, 3, 13, 25);
      await highlight.first().waitFor();
      const excerpt = highlight.first().locator("blockquote");
      const measure = () =>
        excerpt.evaluate((el) => [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight]);
      const before = await measure();
      const grip = highlight.first().locator(".cw-grip");
      const box = await grip.boundingBox();
      await page.mouse.move(box.x + 20, box.y + 12);
      await page.mouse.down();
      await page.mouse.move(box.x + 90, box.y + 75, { steps: 8 });
      await page.mouse.up();
      // A selected excerpt is resized by its corners. Alt leaves the alignment guides out.
      const resize = async (dx, dy) => {
        await grip.click();
        const at = await highlight.first().locator('.cw-corner[data-x="1"][data-y="1"]').boundingBox();
        const x = at.x + at.width / 2,
          y = at.y + at.height / 2;
        await page.keyboard.down("Alt");
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 8 });
        await page.mouse.up();
        await page.keyboard.up("Alt");
      };
      await resize(-70, -40);
      const after = await measure();
      console.log(host, before, after);
      assert(after[3] > before[3] && after[0] === after[1] && after[2] < before[2]);
      await excerpt.hover();
      await page.mouse.wheel(0, 100);
      await page.waitForFunction((el) => el.scrollTop > 0, await excerpt.elementHandle());
      await resize(0, 90);
      assert((await measure())[2] > before[2]);
      // Letting a port go over empty canvas writes the note it leads to.
      const port = await highlight.first().locator('.cw-port[data-side="right"]').boundingBox();
      const items = page.locator(".cw-area article[data-object]"),
        had = await items.count();
      await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
      await page.mouse.down();
      await page.mouse.move(port.x + 120, port.y + port.height / 2, { steps: 8 });
      await page.mouse.up();
      await items.nth(had).waitFor();
      assert.equal(await page.locator(".cw-area .cw-wire").count(), 1);
      await page.keyboard.press("Escape");
      await grip.click({ modifiers: ["Shift"] });
      await click("Frame selection");
      await page.locator(".cw-area article[data-kind=Frame]").waitFor();
      await page.keyboard.press("Escape");
      await page.locator(".cw-area").focus();
      await page.keyboard.press("Shift+Digit2");
      await page.getByText("Saved to database", { exact: true }).waitFor();
      await shot("board");
      await click("Open source");
      await viewer.locator("mark").first().waitFor();
      await click("Flow");
      await insertLines(page, region, 0, 10);
      await page.locator(".cw-row[data-kind=Highlight]").first().waitFor();
      await click("Open source");
      await viewer.locator("mark").first().waitFor();
      await click("Collapse excerpt");
      await click("Expand excerpt");
      const excerpts = page.locator(".cw-row[data-kind=Highlight]"),
        order = () => page.locator(".cw-row").evaluateAll((rows) => rows.map((r) => r.dataset.row).join());
      const chosen = () => excerpts.last().locator("figcaption span").first().click();
      const copies = await excerpts.count();
      await chosen();
      await click("More actions");
      await page.getByRole("menuitem", { name: "Duplicate" }).click();
      await excerpts.nth(copies).waitFor();
      await chosen();
      const unmoved = await order();
      await page.keyboard.press("Alt+ArrowUp");
      assert.notEqual(await order(), unmoved);
      await click("Undo");
      await click("Redo");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(350);
      await shot("dark");
      await page.getByText("Saved to database", { exact: true }).waitFor();
      await page.reload();
      await click("Canvas");
      await page.getByRole("combobox", { name: "Notebook", exact: true }).selectOption(name);
      // The notebook comes back in the view it was left in, then both views hold the excerpt.
      await page.locator(".cw-row[data-kind=Highlight]").first().waitFor();
      await click("Freeform");
      await highlight.first().waitFor();
      await click("Open source");
      await viewer.locator("mark").first().waitFor();
      await click("Flow");
      await page.locator(".cw-row[data-kind=Highlight]").first().waitFor();
      await shot("restore");
      if (wb) {
        await tab("Explorer").click();
        await page.getByRole("treeitem").filter({ hasText: "Harbour Walk.txt" }).first().click();
        await viewer.locator(".cv-code").waitFor();
        const fileSearch = page.getByRole("searchbox", { name: "Find in file" });
        await fileSearch.fill("Cedar Lane");
        await click("Add to canvas");
        await fileSearch.fill("");
        const target = page
          .locator(".cw-row[data-kind=Highlight]")
          .filter({ hasText: "Cedar Lane" })
          .filter({ has: page.getByText("Cedar Lane", { exact: true }) })
          .first();
        await target.getByRole("button", { name: "Open source" }).click();

        await viewer.locator("mark").first().waitFor();
        assert.equal(await viewer.locator("mark").first().textContent(), "Cedar Lane");
        await shot("workspace");
        await viewer.getByRole("button", { name: "Discuss", exact: true }).click();
        const field = page.locator("textarea:visible,[contenteditable=true]:visible").last();
        const draft = () => field.evaluate((el) => el.value ?? el.innerText);
        assert.match(await draft(), /sha256:[a-f0-9]{64}/);
        assert.match(await draft(), /Cedar Lane/);
        await click("Conversation");
        assert.match(await draft(), /sha256:/);
        await click("Canvas");
        assert.equal((await draft()).split("sha256:").length, 2);
      }
      await page.getByText("Saved to database", { exact: true }).waitFor();
      {
        const name = "Browser draft " + Date.now();
        const key = await page.evaluate((title) => {
          const root = Object.keys(localStorage)
            .find((k) => k.startsWith("astryx:composition:1:") && k.endsWith(":view") && !k.includes(":book/"))
            .slice(0, -5);
          const key = root + ":book/" + encodeURIComponent(title);
          localStorage.setItem(key, JSON.stringify({ version: 1, items: [], links: [], order: [], route: [] }));
          return key;
        }, name);
        await page.reload();
        await click("Canvas");
        const picker = page.getByRole("combobox", { name: "Notebook", exact: true });
        await picker.selectOption(name);
        assert(
          // The browser copy stays as a backup; the marker names the revision that moved and where it went.
          await page.evaluate((k) => {
            const marker = JSON.parse(localStorage.getItem("migrated:" + k) ?? "null");
            return !!localStorage.getItem(k) && !!marker?.revision && marker.destination === k;
          }, key),
        );
        await page.reload();
        await click("Canvas");
        await picker.selectOption(name);
      }
      console.log(host, "journey passed");
    } catch (e) {
      console.error(host, e.message.slice(0, 340));
      await shot("fail");
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
