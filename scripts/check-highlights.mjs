// Run against disposable seeded instances only. Uses a single-use test pairing terminal.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import fs from "node:fs";
const home = process.env.TEST_PREVIEW,
  out = process.env.EVIDENCE_DIR;
assert(home?.endsWith("/highlight-test/cw-preview") && out);
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  for (const host of ["hz", "wb"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(20000);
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
      await page.goto(wb ? "http://127.0.0.1:3656" : "http://127.0.0.1:4654/desk");
      if (!wb) {
        const code = execFileSync("tmux", ["capture-pane", "-pt", "verify-cw-horizon", "-S", "-"], {
          encoding: "utf8",
        }).match(/[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
        assert(code);
        await page.locator("#pairing-code").fill(code);
        await page.locator("#pairing-code").press("Enter");
        const mode = page.getByLabel("Composer mode", { exact: true });
        await mode.selectOption("find");
        assert.equal(await mode.inputValue(), "find");
        assert.equal(await mode.locator("option").count(), 4);
        await mode.selectOption("write");
      }
      await button("Freeform & Flow").waitFor();
      await shot("start");
      await click("Freeform & Flow");
      await page.locator(".cw-board").waitFor();
      const highlight = page.locator("article[data-kind=Highlight]");
      await highlight.first().waitFor();
      const tab = (name) => page.getByRole("tab", { name, exact: true }).first();
      const viewer = page.locator(".source-reader:visible").first();
      await click("Open in Viewer");
      await viewer.locator("mark").first().waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 0);
      await shot("alongside");
      await tab("Context").click();
      await page.keyboard.press("ArrowRight");
      assert.equal(await tab("Changes").getAttribute("aria-selected"), "true");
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
      await click(wb ? "Browse files" : "Show inspector");
      await viewer.locator("mark").first().waitFor();
      await click("New");
      const name = "Study " + Date.now();
      await page.getByLabel("New composition name").fill(name);
      await click("Create");
      await page.getByLabel("Open text file").setInputFiles(home + "/home/sample/Harbour Walk.txt");
      await page.getByText("Read only", { exact: true }).first().waitFor();
      const region = viewer.locator(".cv-code");
      await region.evaluate((el) => {
        const ls = el.querySelectorAll(".cv-line");
        const range = document.createRange();
        range.setStart(ls[3].firstChild, 0);
        range.setEnd(ls[13].firstChild, 25);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await click("Insert excerpt");
      await highlight.first().waitFor();
      const excerpt = highlight.first().locator("[role=region]");
      const measure = () =>
        excerpt.evaluate((el) => [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight]);
      const before = await measure();
      const grip = highlight.first().locator(".cw-grip");
      const box = await grip.boundingBox();
      await page.mouse.move(box.x + 20, box.y + 12);
      await page.mouse.down();
      await page.mouse.move(box.x + 90, box.y + 75, { steps: 8 });
      await page.mouse.up();
      const resize = highlight.first().locator(".cw-size");
      await resize.focus();
      for (let i = 0; i < 7; i++) await resize.press("ArrowLeft");
      for (let i = 0; i < 4; i++) await resize.press("ArrowUp");
      const after = await measure();
      console.log(host, before, after);
      assert(after[3] > before[3] && after[0] === after[1] && after[2] < before[2]);
      await excerpt.hover();
      await page.mouse.wheel(0, 100);
      await page.waitForTimeout(100);
      assert(await excerpt.evaluate((el) => el.scrollTop > 0));
      for (let i = 0; i < 8; i++) await resize.press("ArrowDown");
      assert((await measure())[2] > before[2]);
      await page.locator('.cw-port[data-side="right"]').last().click();
      await click("New connected note");
      await grip.click({ modifiers: ["Shift"] });
      await click("Frame");
      await click("Fit selection");
      await page.getByText("Saved to database", { exact: true }).waitFor();
      await shot("board");
      await click("Open in Viewer");
      await viewer.locator("mark").first().waitFor();
      await click("Flow");
      await region.evaluate((el) => {
        const ls = el.querySelectorAll(".cv-line");
        const range = document.createRange();
        range.setStart(ls[0].firstChild, 0);
        range.setEndAfter(ls[10]);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await click("Insert excerpt");
      await page.locator(".cw-row[data-kind=Highlight]").first().waitFor();
      await click("Open in Viewer");
      await viewer.locator("mark").first().waitFor();
      await click("Collapse excerpt");
      await click("Expand excerpt");
      await click("Duplicate");
      const moves = page.locator(".cw-row[data-kind=Highlight] button[draggable]");
      await moves.last().click();
      await moves.last().press("ArrowUp");
      await click("Undo");
      await click("Redo");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(350);
      await shot("dark");
      await page.getByText("Saved to database", { exact: true }).waitFor();
      await page.reload();
      await click("Freeform & Flow");
      await page.getByRole("combobox", { name: "Composition", exact: true }).selectOption(name);
      await highlight.first().waitFor();
      await click("Open in Viewer");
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
        await click("Insert excerpt");
        await fileSearch.fill("");
        const target = page
          .locator(".cw-row[data-kind=Highlight]")
          .filter({ hasText: "Cedar Lane" })
          .filter({ has: page.getByText("Cedar Lane", { exact: true }) })
          .first();
        await target.getByRole("button", { name: "Open in Viewer" }).click();

        await viewer.locator("mark").first().waitFor();
        assert.equal(await viewer.locator("mark").first().textContent(), "Cedar Lane");
        await shot("workspace");
        await viewer.getByRole("button", { name: "Discuss", exact: true }).click();
        const field = page.locator("textarea:visible,[contenteditable=true]:visible").last();
        const draft = () => field.evaluate((el) => el.value ?? el.innerText);
        assert.match(await draft(), /sha256:[a-f0-9]{64}/);
        assert.match(await draft(), /Cedar Lane/);
        await click("Back to conversation");
        assert.match(await draft(), /sha256:/);
        await click("Freeform & Flow");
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
        await click("Freeform & Flow");
        const picker = page.getByRole("combobox", { name: "Composition", exact: true });
        await picker.selectOption(name);
        assert(
          // The browser copy stays as a backup; the marker names the revision that moved and where it went.
          await page.evaluate((k) => {
            const marker = JSON.parse(localStorage.getItem("migrated:" + k) ?? "null");
            return !!localStorage.getItem(k) && !!marker?.revision && marker.destination === k;
          }, key),
        );
        await page.reload();
        await click("Freeform & Flow");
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
