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
      const count = await highlight.count();
      const rows = page.locator(".cw-row[data-kind=Highlight]");
      await click("Flow");
      const initial = await rows.count();
      await click("Freeform");
      await click("Fit all");
      await shot("seed");
      await click("Open in Viewer");
      assert.match(await page.getByLabel("Full file").inputValue(), /Return walk/);
      await click("Close viewer");
      await click("+ Insert");
      await click("Highlight");
      await page.getByLabel("Highlight source file").setInputFiles(home + "/home/sample/Harbour Walk.txt");
      const ta = page.getByLabel("Full file");
      await ta.focus();
      await page.keyboard.press("Control+a");
      await click("Attach file and insert highlight");
      assert.equal(await highlight.count(), count + 1);
      const region = highlight.last().getByRole("region");
      const metric = () => region.evaluate((el) => [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight]);
      const before = await metric();
      assert(before[3] > before[2] && before[0] === before[1]);
      await region.evaluate((el) => {
        el.scrollTop = 100;
      });
      assert((await region.evaluate((el) => el.scrollTop)) > 0);
      const handle = highlight.last().locator(".cw-size");
      await handle.focus();
      for (let i = 0; i < 10; i++) await handle.press("ArrowLeft");
      const after = await metric();
      console.log(host, before, after);
      assert(after[0] < before[0] && after[3] > before[3] && after[0] === after[1]);
      await highlight.last().locator(".cw-grip").click();
      await click("Add to Flow");
      await page.locator(".cw-page").waitFor();
      await page.locator(".cw-row[data-kind=Highlight]").last().scrollIntoViewIfNeeded();
      await shot("flow");
      await click("+ Insert");
      await click("Highlight");
      await page.getByLabel("Highlight source file").setInputFiles(home + "/home/sample/Harbour Walk.txt");
      await ta.focus();
      const rect = await ta.boundingBox();
      await page.mouse.move(rect.x + 16, rect.y + 24);
      await page.mouse.down();
      await page.mouse.move(rect.x + 140, rect.y + 24, { steps: 10 });
      await page.mouse.up();
      assert((await ta.evaluate((el) => el.selectionEnd - el.selectionStart)) > 5);
      await click("Attach file and insert highlight");
      await page.getByText("Saved to database", { exact: true }).waitFor();
      await page.reload();
      await click("Freeform & Flow");
      await click("Flow");
      assert.equal(await page.locator(".cw-row[data-kind=Highlight]").count(), initial + 2);
      await page.locator(".cw-row[data-kind=Highlight]").last().getByRole("button", { name: "Open in Viewer" }).click();
      await ta.waitFor();
      assert.match(await ta.inputValue(), /Return walk/);
      await shot("viewer");
      await click("Close viewer");
      if (wb) {
        await click("Browse files");
        await page.locator(".ft-tab-tree").first().click();
        await page.getByRole("treeitem").filter({ hasText: "Harbour Walk.txt" }).first().click();
        await page.locator(".ft-viewer .cv-code").evaluate((el) => {
          const lines = el.querySelectorAll(".cv-line");
          const r = document.createRange();
          r.setStart(lines[3].firstChild, 0);
          r.setEnd(lines[4].firstChild, 18);
          getSelection().removeAllRanges();
          getSelection().addRange(r);
        });
        await click("Highlight selection");
        await page
          .locator(".cw-row[data-kind=Highlight]")
          .nth(initial + 2)
          .waitFor();
        await page.locator(".cw-excerpt strong").getByText("Harbour Walk.txt").count();
        await shot("files");
      }
      await page.getByText("Saved to database", { exact: true }).waitFor();
      const name = "Browser draft " + Date.now();
      const key = await page.evaluate((title) => {
        const root = Object.keys(localStorage)
          .find((k) => k.startsWith("astryx:composition:1:") && k.endsWith(":view"))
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
        await page.evaluate((k) => !!localStorage.getItem(k) && localStorage.getItem("migrated:" + k) === "1", key),
      );
      await page.reload();
      await click("Freeform & Flow");
      await picker.selectOption(name);
      console.log(host, "passed browser migration");
      console.log(host, "passed viewer, selection, persistence, reflow");
    } catch (e) {
      console.error(host, e.message.slice(0, 230));
      await shot("err");
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
