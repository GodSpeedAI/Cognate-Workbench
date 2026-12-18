// Run against disposable seeded instances only. Uses a single-use test pairing terminal.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import fs from "node:fs";
const home = process.env.TEST_PREVIEW,
  out = process.env.EVIDENCE_DIR;
assert(home?.endsWith("/highlight-test/cw-preview") && out);
fs.mkdirSync(out, { recursive: true });
const sample = home + "/home/sample";
assert(!fs.lstatSync(sample).isSymbolicLink());
for (const [rel, body] of [
  ["docs/README.md", "Documentation\n"],
  ["src/nested/README.md", "Nested readme\n"],
  ...Array.from({ length: 350 }, (_, i) => ["many/sample-" + (i + 1) + ".txt", ""]),
]) {
  const path = sample + "/" + rel;
  fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  assert(fs.realpathSync(path.slice(0, path.lastIndexOf("/"))).startsWith(fs.realpathSync(sample) + "/"));
  if (!fs.existsSync(path)) fs.writeFileSync(path, body, { flag: "wx" });
}
const browser = await chromium.launch();
try {
  for (const host of ["hz", "wb"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(8500);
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
      await click("New");
      await page.getByLabel("New composition name").fill("File study " + Date.now());
      await click("Create");
      await tab("Files").click();
      const explorer = tab("Explorer");
      const row = (name) =>
        page
          .getByRole("treeitem")
          .filter({ has: page.getByText(name, { exact: true }) })
          .first();
      const docs = page.locator(".gxp-tab-main");
      const menu = (name) => page.getByRole("menuitem", { name, exact: true });
      await row("docs").waitFor();
      assert.equal(await page.locator(".gxp-tabs [role=tab]").first().innerText(), "Explorer");
      async function audit(label) {
        if (!process.env.AXE_JS) return;
        await page.evaluate(fs.readFileSync(process.env.AXE_JS, "utf8"));
        console.log(
          host,
          label,
          await page.evaluate(async () =>
            (await window.axe.run(document.querySelector(".gxp"))).violations.map((v) => [
              v.id,
              v.nodes.length,
              v.nodes[0].target.join(","),
            ]),
          ),
        );
      }
      await shot("root");
      await audit("light");
      const tree = page.getByRole("tree", { name: "Workspace files" });
      await tree.focus();
      await tree.press("Home");
      await tree.press("ArrowRight");
      await tree.press("Shift+F10");
      await page.getByRole("menu").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "hidden" });
      await row("src").click();
      await row("nested").click();
      await row("README.md").waitFor();
      await shot("expanded");
      await row("README.md").click();
      await viewer.getByText("Nested readme", { exact: true }).waitFor();
      await shot("document");
      await audit("document");
      await explorer.click();
      await row("docs").click();
      await page.locator('[role=treeitem][id$="::docs/README.md"]').click();
      await viewer.getByText("Documentation", { exact: true }).waitFor();
      assert.equal(await docs.count(), 2);
      await tab("Config").click();
      await tab("Files").click();
      await viewer.getByText("Documentation", { exact: true }).waitFor();
      await page.waitForTimeout(250);
      assert(
        await docs.nth(1).evaluate((el) => {
          const r = el.getBoundingClientRect(),
            p = el.closest(".gxp-doc-tabs").getBoundingClientRect();
          return r.left >= p.left - 1 && r.right <= p.right + 1;
        }),
      );
      await shot("duplicates");
      await explorer.click();
      await row("AGENTS.md").click({ button: "right" });
      await menu("Copy Relative Path").waitFor();
      await shot("menu");
      await page.keyboard.press("Escape");
      await row("AGENTS.md").click();
      await viewer.waitFor();
      await explorer.click();
      await row("Harbour Walk.txt").click();
      await viewer.waitFor();
      await page.waitForTimeout(250);
      const resize = page.getByRole("separator", { name: "Resize inspector" });
      await resize.press("Home");
      await page.waitForTimeout(300);
      await shot("overflow");
      assert(
        await docs.last().evaluate((el) => {
          const r = el.getBoundingClientRect(),
            p = el.closest(".gxp-doc-tabs").getBoundingClientRect();
          return r.left >= p.left - 1 && r.right <= p.right + 1;
        }),
      );
      await resize.press("ArrowLeft");
      await page.getByRole("searchbox", { name: "Find in file" }).fill("Cedar Lane");
      await click("Insert excerpt");
      const added = highlight.filter({ has: page.getByText("Cedar Lane", { exact: true }) }).last();
      await added.waitFor();
      await explorer.click();
      await added.getByRole("button", { name: "Open in Viewer" }).click();
      await viewer.locator("mark").filter({ hasText: "Cedar Lane" }).first().waitFor();
      assert.equal(await docs.count(), 4);
      await shot("anchored");
      await explorer.click();
      const begin = Date.now();
      await row("many").click();
      await row("sample-1.txt").waitFor();
      console.log(
        host,
        "350 file first row ms",
        Date.now() - begin,
        "DOM rows",
        await page.locator(".gxp [role=treeitem]").count(),
      );
      await page.getByRole("tree", { name: "Workspace files" }).evaluate((el) => (el.scrollTop = el.scrollHeight));
      await row("sample-350.txt").click();
      await viewer.waitFor();
      await explorer.click();
      await row("sample-350.txt").waitFor();
      await shot("restored");
      await docs.last().click({ button: "right" });
      await menu("Close All").click();
      assert.equal(await docs.count(), 0);
      await click("Collapse all folders");
      await row("AGENTS.md").dragTo(page.locator(".cw-board").first(), { targetPosition: { x: 55, y: 75 } });
      const ref = page
        .locator("article[data-kind=File]")
        .getByRole("button", { name: "AGENTS.md", exact: true })
        .last();
      await ref.click();
      await viewer.waitFor();
      await shot("file-reference");
      await page.getByLabel("Close AGENTS.md", { exact: true }).click();
      if (!wb) {
        const name = "proof-" + Date.now() + ".md";
        const path = home + "/home/sample/" + name;
        await page.getByRole("treeitem").first().click({ button: "right" });
        await page
          .getByRole("menuitem", { name: /New File/i })
          .first()
          .click();
        const input = page.getByLabel("New file name");
        await input.fill(name);
        await input.press("Enter");
        await viewer.waitFor();
        await click("Edit");
        const editor = page.getByLabel("Edit " + name);
        await editor.fill("First revision");
        await click("Reader");
        await click("Edit");
        assert.equal(await editor.inputValue(), "First revision");
        await click("Save");
        await viewer.waitFor();
        assert.equal(fs.readFileSync(path, "utf8"), "First revision");
        await click("Edit");
        await editor.fill("Unsaved revision");
        await tab("Context").click();
        await tab("Files").click();
        assert.equal(await editor.inputValue(), "Unsaved revision");
        await page.getByLabel("Close " + name, { exact: true }).click();
        await page.getByText(/Save or revert the affected drafts/).waitFor();
        fs.writeFileSync(path, "External change");
        await click("Save");
        await page.getByRole("alert").filter({ hasText: "File changed on disk" }).waitFor();
        assert.equal(fs.readFileSync(path, "utf8"), "External change");
        await shot("conflict");
        await click("Revert");
        await click("Reload file");
        await viewer.getByText("External change", { exact: true }).waitFor();
        await explorer.click();
        await row(name).click({ button: "right" });
        await menu("Rename").click();
        const rename = page.getByLabel("Rename resource");
        await rename.fill("renamed-" + name);
        await rename.press("Enter");
        await row("renamed-" + name).click({ button: "right" });
        await menu("Delete").click();
        await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
        await page.getByText("Deleted renamed-" + name).waitFor();
        assert(!fs.existsSync(home + "/home/sample/renamed-" + name));
      }
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(450);
      await shot("dark");
      await audit("dark");
      console.log(host, "Explorer passed");
    } catch (e) {
      await shot("failure");
      throw e;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
