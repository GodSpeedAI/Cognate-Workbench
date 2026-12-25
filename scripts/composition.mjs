// Only against disposable test homes on loopback. Start both services first.
import { chromium } from "playwright";
import fs from "node:fs";
import assert from "node:assert/strict";
import { enter } from "./journey-host.mjs";
const { ATLAS, HZ_TTY_LOG, SAMPLE_WORKSPACE, AXE_PATH } = process.env;
assert(ATLAS && HZ_TTY_LOG && SAMPLE_WORKSPACE && AXE_PATH, "See composition test setup in scripts/composition.md");
const out = process.env.EVIDENCE_DIR ?? "composition-evidence";
fs.mkdirSync(out, { recursive: true });
const engine = await chromium.launch();
const browser = await engine.newContext({ viewport: { width: 1400, height: 900 } });
const start = performance.now();
async function visit(app) {
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(45_000);
  page.on("pageerror", (e) => {
    process.exitCode = 1;
    console.error(e.message.slice(0, 140));
  });
  await page.addInitScript({ path: AXE_PATH });
  await page.addInitScript(()=>{
    for(const type of ["pointerdown","keydown"])document.addEventListener(type,()=>{
      sessionStorage.setItem(type, String(1+Number(sessionStorage.getItem(type))))
    },true)
  })
  await enter(page, app);
  return page;
}
const apps = ["wb", "hz"];
// Every part works in a notebook of its own, so nothing that was there before is in the way or lost.
const stamp = String(Date.now()).slice(-6);
async function notebook(page, title) {
  await page.locator(".cw-lead").getByRole("button", { name: "New", exact: true }).click();
  await page.getByLabel("New notebook name").fill(title);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByText("Double-click anywhere to write.").first().waitFor();
}
async function pull(page, el, x, y, free = false) {
  const r = await el.boundingBox();
  const from = [r.x + r.width / 2, r.y + r.height / 2];
  if (free) await page.keyboard.down("Alt");
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(from[0] + x, from[1] + y, { steps: 10 });
  await page.mouse.up();
  if (free) await page.keyboard.up("Alt");
}
try {
  for (const app of apps) {
    const page = await visit(app);
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => btn(name).first().click();
    try {
      await click("Canvas");
      const board = page.locator(".cw-area").first();
      await board.waitFor();
      const title = `Choices ${app} ${stamp}`;
      await notebook(page, title);
      const text = page.locator(".cw [data-edit]"),
        notes = page.locator(".cw-area article[data-kind=Note]"),
        wire = page.locator(".cw-area .cw-wire");
      await click("Note");
      await text.first().fill("Discover material");
      await page.locator('.cw-port[data-side="right"]').last().waitFor();
      // Letting a port go over empty canvas writes the note it leads to.
      await pull(page, page.locator('.cw-port[data-side="right"]').last(), 80, 0);
      await notes.nth(1).waitFor();
      await text.last().fill("Explain the choice");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await pull(page, notes.last().locator(".cw-grip"), -12, 126);
      await notes.last().locator(".cw-grip").click();
      await pull(page, notes.last().locator('.cw-corner[data-x="1"][data-y="1"]'), 32, 26);
      await wire.first().evaluate(el=>{
        const point=el.getPointAtLength(el.getTotalLength()/2).matrixTransform(el.getScreenCTM());
        return {x:point.x,y:point.y};
      }).then(({x,y})=>page.mouse.click(x,y));
      await page.getByLabel("Connection name", { exact: true }).fill("informs");
      await click("More about this connection");
      await page.getByRole("menuitem", { name: "Mark as proposed" }).click();
      await click("Undo");
      await click("Redo");
      assert.equal(await wire.first().getAttribute("stroke-dasharray"), "6 5");
      const placement = await notes.last().getAttribute("style");
      await click("Fit everything");
      await page.waitForTimeout(250);
      await page.screenshot({ path: out + "/" + app + "-after.png" });
      await board.focus();
      await page.keyboard.press("Control+a");
      await click("Add to Flow");
      await page.locator(".cw-doc").waitFor();
      await page.locator(".cw-tail").click();
      await page.locator(".cw-row [contenteditable]:focus").waitFor();
      await page.keyboard.type("/");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");

      await page.keyboard.type("Findings");
      const rows = page.locator(".cw-row");
      const heading = rows.filter({ hasText: "Findings" });
      await heading.hover();
      const top = await rows.first().boundingBox();
      const handle = await heading.locator('.cw-gutter [title="Drag to move"]').boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2, top.y + 4, { steps: 10 });
      await page.mouse.up();
      assert.equal(await rows.first().getAttribute("data-kind"), "Heading");
      await page.screenshot({ path: out + "/" + app + "-flow.png" });
      await page.reload();
      await click("Canvas");
      // The notebook comes back in the view it was left in.
      await rows.first().waitFor();
      await click("Freeform");
      await page.locator(".cw-words text").filter({ hasText: "informs" }).first().waitFor();
      assert.equal(await notes.last().getAttribute("style"), placement);
      await click("Flow");
      await page.getByText("Findings", { exact: true }).first().waitFor();
      assert.equal(await rows.first().getAttribute("data-kind"), "Heading");
      await click("Split");
      const panes = page.locator(".cw");
      await panes.last().getByRole("button", { name: "Freeform", exact: true }).click();
      await panes.last().locator("article[data-kind=Note]").first().dblclick();
      const right = panes.last().locator("[data-edit]").first();
      await right.fill("Shared material");
      await panes.first().getByText("Shared material", { exact: true }).waitFor();
      await page.screenshot({ path: out + "/" + app + "-split.png" });
      await click("Close split");
      const scratch = `Scratch ${app} ${stamp}`;
      await notebook(page, scratch);
      await page.locator("select[aria-label=Notebook]").selectOption({ label: title });
      await page.getByText("Shared material", { exact: true }).first().waitFor();
      await click("Split");
      await page.getByLabel("Right notebook", {exact: true}).selectOption({label: scratch});
      await panes.last().getByRole("button", {name: "Freeform", exact: true}).click();
      await panes.last().getByRole("button", {name: "Text", exact: true}).click();
      await panes.last().locator("[data-edit]").first().fill("Separate draft");
      assert.equal(await panes.first().getByText("Separate draft").count(), 0);
      await page.getByLabel("Right notebook", {exact: true}).selectOption({label: "Same notebook"});
      await panes.last().getByText("Shared material", {exact: true}).waitFor();
      await page.getByLabel("Right notebook", {exact: true}).selectOption({label: scratch});
      await panes.last().getByText("Separate draft", {exact: true}).waitFor();
      await page.screenshot({path: out + "/" + app + "-documents.png"});
      await click("Close split");
      console.log(app, "passed", await page.evaluate(()=>({pointerdown:sessionStorage.pointerdown,keydown:sessionStorage.keydown})));
    } catch (e) {
      process.exitCode = 1;
      console.log(app, e.message.slice(0, 360));
      await page.screenshot({ path: out + "/" + app + "-err.png" });
    }
  }
  {
    const page = await visit("hz");
    const btn = (name) => page.getByRole("button", { name, exact: true }).first();
    const click = (name) => btn(name).click();
    const grip = (n) => page.locator(".cw-area .cw-grip").nth(n);
    const images = page.locator(".cw-area article[data-kind=Image]");
    const route = async () => {
      await click("More actions");
      await page.getByRole("menuitem", { name: "Add to route" }).click();
    };
    const atStart = async () => {
      await click("Present");
      await page.getByRole("status").filter({ hasText: /^1 of 5:/ }).waitFor();
    };
    try {
      await click("Canvas");
      const board = page.locator(".cw-area");
      await board.waitFor();
      await notebook(page, `Atlas ${stamp}`);
      await click("Zoom out");
      for (const [index, name] of [
        "H-04-today-setup-skipped",
        "H-05-case-opened",
        "H-06-note-saved",
        "H-08-conversation-view",
      ].entries()) {
        const chooser = page.waitForEvent("filechooser");
        await click("Image");
        await (await chooser).setFiles(ATLAS + "/" + name + ".png");
        await images.nth(index).waitFor();
        await page.waitForTimeout(400); // the view travels to what was added
        const r = await images.nth(index).boundingBox(),
          a = await board.boundingBox();
        const [x, y] = [[45, 80], [480, 80], [45, 320], [480, 320]][index];
        await pull(page, images.nth(index), a.x + x - r.x, a.y + y - r.y, true);
      }
      // A picture's caption is written in the document.
      await board.focus();
      await page.keyboard.press("Control+a");
      await click("Add to Flow");
      for (const [index, name] of ["setup skipped", "case opened", "note saved", "conversation view"].entries()) {
        const caption = page.locator(".cw-row[data-kind=Image]").nth(index).locator("[data-edit]");
        await caption.click();
        await page.locator(".cw-row[data-kind=Image]").nth(index).locator('[contenteditable][data-edit]').fill(name);
      }
      await click("Freeform");
      await board.focus();
      await page.keyboard.press("Escape");
      await click("Fit everything");
      await page.waitForTimeout(400);
      for (const [a, b, title] of [
        [0, 1, "Open case"],
        [1, 3, "Discuss"],
        [0, 2, "Save note"],
      ]) {
        await grip(a).click();
        await grip(a).locator("..").locator('.cw-port[data-side="right"]').dragTo(grip(b));
        // A new connection is already selected, ready to be named.
        await page.getByLabel("Connection name", { exact: true }).fill(title);
      }
      await board.focus();
      await page.keyboard.press("Control+a");
      await click("Frame");
      await page.locator("article[data-kind=Frame] [data-edit]").fill("Horizon • First session");
      await page.keyboard.press("Escape");
      await route();
      for (const n of [1, 2, 4, 3]) {
        await grip(n).click();
        await route();
      }
      await board.focus();
      await page.keyboard.press("Escape");
      await click("Fit everything");
      await page.screenshot({ path: out + "/native-atlas.png" });
      await atStart();
      await click("Next stop");
      await click("Next stop");
      await page.getByRole("status").filter({ hasText: /^3 of 5:/ }).waitFor();
      await click("Done");
      await click("Fit everything");
      await images.first().dblclick();
      await click("Close image");
      await page.reload();
      await click("Canvas");
      await atStart();
      await click("Done");
      await click("Fit everything");
      await click("Notebook actions");
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "Save a copy" }).click();
      const artifact = out + "/native-atlas.json";
      await (await download).saveAs(artifact);
      const picker = page.waitForEvent("filechooser");
      await click("Notebook actions");
      await page.getByRole("menuitem", { name: "Open a saved copy…" }).click();
      await (await picker).setFiles(artifact);
      await page.waitForFunction(() => document.querySelector("select[aria-label=Notebook]")?.value.startsWith("native-atlas"));
      await atStart();
      await click("Done");
      assert.equal(await page.locator(".cw-area .cw-wire").count(), 3);
      assert.match(await page.locator("select[aria-label=Notebook]").inputValue(), /native-atlas/);
      console.log("atlas persisted with its route, exported and restored as a new notebook");
    } catch (e) {
      process.exitCode = 1;
      console.log(e.message.slice(0, 360));
      await page.screenshot({ path: out + "/atlas-err.png" });
    }
  }
  for (const app of apps) {
    const page = await visit(app);
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => btn(name).first().click();
    try {
      await click("Canvas");
      await page.locator(".cw-area").waitFor();
      if (app === "wb") {
        await notebook(page, `Files ${stamp}`);
        await page.getByRole("tab", { name: "Files", exact: true }).first().click();
        await page.getByRole("tab", { name: "Explorer", exact: true }).first().click();

        for (const [path, x] of [
          ["README.md", 60],
          ["AGENTS.md", 385],
        ]) {
          const row = page.getByRole("treeitem").filter({ hasText: path }).first();

          await row.dragTo(page.locator(".cw-area"), { targetPosition: { x, y: 84 } });
          await page.locator(".cw-content").getByText(path).first().waitFor();
        }
        await page.locator(".cw-content").getByText("README.md").first().click();
        // A file card opens its file beside the canvas.
        await page.getByLabel("README.md, as it reads").first().waitFor();
        await page.screenshot({ path: out + "/wb-files.png" });
        await click("Settings");
        await page.locator("#settings-tab-appearance").click();
        await click("Light")
        // The choice is saved through SEA-Forge before it shows.
        await page.waitForFunction(() => document.documentElement.dataset.theme === "light", undefined, { timeout: 20000 });
        await click("Dark");
        await page.getByRole("button", {name: "Dark", exact: true, pressed: true}).waitFor();
        await page.keyboard.press("Escape");
      } else {
        await page.getByLabel("Appearance", { exact: true }).selectOption("light")
        assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme),"light")
        await page.getByLabel("Appearance", { exact: true }).selectOption("dark")
      }
      await page.waitForTimeout(700);
      await page.reload();
      await click("Canvas");
      await page.locator(".cw-area").waitFor();
      if (app === "wb")
        for (const file of ["README.md", "AGENTS.md"]) await page.locator(".cw-content").getByText(file).first().waitFor();
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
      await page.locator(".cw-area").click({ position: { x: 5, y: 5 } });
      await click("Fit everything");
      await page.screenshot({ path: out + "/" + app + "-dark.png" });
      const results = await page.evaluate(async () =>
        (await window.axe.run(".cw")).violations.map((v) => [v.id, v.nodes.length, v.nodes[0].target]),
      );
      console.log(app, "dark canvas axe violations", JSON.stringify(results));
      await click("Flow");
      await page.screenshot({ path: out + "/" + app + "-flow-dark.png" });
      if (app === "hz") await page.getByLabel("Appearance", { exact: true }).selectOption("system");
      else {
        await click("Settings");
        await page.locator("#settings-tab-appearance").click();
        await click("System");
        await page.getByRole("button", {name: "System", exact: true, pressed: true}).waitFor();
        await page.keyboard.press("Escape");
      }
      for (const theme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await page.waitForFunction(
          expected => getComputedStyle(document.documentElement).colorScheme === expected,
          theme,
          { timeout: 4000 }
        );
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), theme);
      }
    } catch (e) {
      process.exitCode = 1;
      console.log(app, e.message.slice(0, 400));
      await page.screenshot({ path: out + "/" + app + "-audit.png" });
    }
  }

  {
    const page = await engine.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(15_000);
    await enter(page, "wb");
    await page.getByRole("button", { name: "Canvas", exact: true }).click();
    await page.locator(".cw-area").waitFor();
    await notebook(page, `Load ${stamp}`);
    const times = [];
    for (let i = 0; i < 50; i++) {
      const begin = performance.now();
      // One note in five stands alone, a column further on; the rest are drawn out of the one before.
      const area = await page.locator(".cw-area").boundingBox();
      const bringTo = async (el, x, y) => {
        const r = await el.boundingBox();
        await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
        await page.mouse.wheel(r.x - area.x - x, r.y - area.y - y);
        await page.waitForTimeout(100);
      };
      const chosen = page.locator(".cw-area article[data-selected=true]");
      if (i % 5) {
        await bringTo(chosen, 250, 90);
        await pull(page, chosen.locator('.cw-port[data-side="bottom"]'), 0, 70);
      } else if (i) {
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await bringTo(page.locator(".cw-area article[data-kind=Note]").nth(i - 5), 40, 90);
        await page.mouse.dblclick(area.x + 40 + 320 + 112, area.y + 114);
      } else await page.getByRole("button", { name: "Note", exact: true }).click();
      await page.locator(".cw-area article[data-kind=Note]").nth(i).waitFor();
      await page.waitForTimeout(250); // the view travels to what was added
      await page
        .locator(".cw [data-edit]")
        .last()
        .fill("Sample " + i);
      times.push(performance.now() - begin);
    }
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Fit everything", exact: true }).click();
    const r = await page.locator(".cw-area").boundingBox();
    await page.mouse.move(r.x + 6, r.y + 6);
    await page.mouse.down();
    const frames = await page.evaluate(async () => {
      window.samples = [];
      function sample(t) {
        window.samples.push(t);
        if (window.samples.length < 240) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    await page.mouse.move(r.x + 100, r.y + 54, { steps: 60 });
    await page.mouse.up();
    const summary = await page.evaluate(() => ({
      nodes: document.querySelectorAll(".cw article[data-object]").length,
      edges: document.querySelectorAll(".cw .cw-wire").length,
      heap: performance.memory?.usedJSHeapSize,
      frames: window.samples.slice(1).map((t, i) => t - window.samples[i]),
    }));
    function stats(a) {
      a.sort((x, y) => x - y);
      return [a[Math.floor(a.length / 2)], a[Math.floor(a.length * 0.95)]];
    }
    console.log(JSON.stringify({ ...summary, frames: stats(summary.frames), clickAndFill: stats(times) }));
  }
  console.log("Total automated runtime ms", Math.round(performance.now() - start));
} finally {
  await engine.close();
}
