// Only against disposable test homes on loopback. Start both services first.
import { chromium } from "playwright";
import fs from "node:fs";
import assert from "node:assert/strict";
const { ATLAS, HZ_TTY_LOG, SAMPLE_WORKSPACE, AXE_PATH } = process.env;
assert(ATLAS && HZ_TTY_LOG && SAMPLE_WORKSPACE && AXE_PATH, "See composition test setup in scripts/composition.md");
const out = process.env.EVIDENCE_DIR ?? "composition-evidence";
fs.mkdirSync(out, { recursive: true });
const engine = await chromium.launch();
const browser = await engine.newContext({ viewport: { width: 1400, height: 900 } });
const start = performance.now();
async function visit(path) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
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
  await page.goto("http://127.0.0.1:" + path);
  if (path.endsWith("desk")) {
    await page.locator("#pairing-code, .desk").first().waitFor();
    if (await page.locator("#pairing-code").isVisible()) {
      const code = /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(fs.readFileSync(HZ_TTY_LOG, "utf8"));
      assert(code, "Run Horizon with a private terminal log");
      await page.locator("input").first().fill(code[0]);
      await page.locator("input").first().press("Enter");
      await page.locator(".desk").waitFor();
    }
  }
  return page;
}
const apps = [
  ["wb", "3654"],
  ["hz", "4651/desk"],
];
try {
  for (const [app, path] of apps) {
    const page = await visit(path);
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => btn(name).first().click();
    try {
      if (app === "wb") await page.locator(".cw-switch, input[placeholder='/path/to/project']").first().waitFor();

      if (app === "wb" && (await page.getByPlaceholder("/path/to/project").isVisible())) {
        await page.getByPlaceholder("/path/to/project").fill(SAMPLE_WORKSPACE);
        await click("Choose workspace");
      }
      await click("Freeform & Flow");
      const board = page.locator(".cw-board");
      await board.waitFor();
      const text = page.locator(".cw [data-edit]");
      if (!(await text.count())) {
        await click("Note");
        await text.first().fill("Discover material");
        await page.locator('.cw-port[data-side="right"]').last().click();
        await click("New connected note");
        await text.last().fill("Explain the choice");
      }
      const drag = async (el, x, y) => {
        const rect = await el.boundingBox();
        await page.mouse.move(rect.x + 14, rect.y + 14);
        await page.mouse.down();
        await page.mouse.move(rect.x + 14 + x, rect.y + 14 + y, { steps: 10 });
        await page.mouse.up();
      };
      await drag(page.locator(".cw-grip").last(), -12, 126);
      await drag(page.locator(".cw-size").last(), 32, 26);
      await page.locator(".cw-links g").first().evaluate(el=>{
        const path=el.querySelector("path");
        const point=path.getPointAtLength(path.getTotalLength()/2).matrixTransform(path.getScreenCTM());
        return {x:point.x,y:point.y};
      }).then(({x,y})=>page.mouse.click(x,y));
      await page.getByLabel("Relationship", { exact: true }).fill("informs");
      await click("Dashed");
      await click("Undo");
      await click("Redo");
      assert.equal(await page.locator(".cw-links .cw-edge").first().getAttribute("stroke-dasharray"), "6 4");
      const placement = await page.locator("article[data-kind=Note]").last().getAttribute("style");
      await click("Fit all");
      await page.waitForTimeout(250);
      await page.screenshot({ path: out + "/" + app + "-after.png" });
      await board.focus();
      await page.keyboard.press("Control+a");
      await click("Add to Flow");
      await page.locator(".cw-page").waitFor();
      await click("Paragraph");
      await page.locator(".cw-row[data-selected=true] [contenteditable]").waitFor();
      await page.keyboard.type("/");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");

      await page.keyboard.type("Findings");
      const rows = page.locator(".cw-row");
      await page.getByRole("button", {name: "Move Findings"}).dragTo(rows.first());
      assert.equal(await rows.first().getAttribute("data-kind"), "Heading");
      await page.screenshot({ path: out + "/" + app + "-flow.png" });
      await page.reload();
      await click("Freeform & Flow");
      await page
        .locator(".cw-links text")
        .getByText("informs", { exact: true })
        .or(page.locator(".cw-links text").filter({ hasText: "informs" }))
        .first()
        .waitFor();
      assert.equal(await page.locator("article[data-kind=Note]").last().getAttribute("style"), placement);
      await click("Flow");
      await page.getByText("Findings", { exact: true }).first().waitFor();
      assert.equal(await rows.first().getAttribute("data-kind"), "Heading");
      await click("Split");
      const panes = page.locator(".cw");
      await panes.last().getByRole("button", { name: "Freeform", exact: true }).click();
      const right = panes.last().locator("[data-edit]").first();
      await right.fill("Shared material");
      await panes.first().getByText("Shared material", { exact: true }).waitFor();
      await page.screenshot({ path: out + "/" + app + "-split.png" });
      await click("Close split");
      await page.locator(".cw-library").getByRole("button", { name: "New", exact: true }).click();
      await page.getByLabel("New composition name").fill("Scratch");
      await click("Create");
      await page.getByText("Add a note or drop an image here").waitFor();
      await page.locator("select[aria-label=Composition]").selectOption({ label: "Notebook" });
      await page.getByText("Shared material", { exact: true }).first().waitFor();
      await click("Split");
      await page.getByLabel("Right composition", {exact: true}).selectOption({label: "Scratch"});
      await panes.last().getByRole("button", {name: "Paragraph", exact: true}).click();
      await panes.last().locator("[data-edit]").first().fill("Separate draft");
      assert.equal(await panes.first().getByText("Separate draft").count(), 0);
      await page.getByLabel("Right composition", {exact: true}).selectOption({label: "Same composition"});
      await panes.last().getByText("Shared material", {exact: true}).waitFor();
      await page.getByLabel("Right composition", {exact: true}).selectOption({label: "Scratch"});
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
    const page = await visit(apps[1][1]);
    const btn = (name) => page.getByRole("button", { name, exact: true }).first();
    const click = (name) => btn(name).click();
    const grip = (n) => page.locator(".cw-grip").nth(n);
    const drag = async (el, x, y) => {
      const r = await el.boundingBox();
      await page.mouse.move(r.x + 14, r.y + 14);
      await page.mouse.down();
      await page.mouse.move(r.x + 14 + x, r.y + 14 + y, { steps: 10 });
      await page.mouse.up();
    };
    try {
      await click("Freeform & Flow");
      const board = page.locator(".cw-board");
      await board.focus();
      await page.keyboard.press("Control+a");
      if (await btn("Delete everywhere").isVisible()) await click("Delete everywhere");
      await board.click({ position: { x: 12, y: 12 } });
      await click("Zoom out");
      for (const [index, name] of [
        "H-04-today-setup-skipped",
        "H-05-case-opened",
        "H-06-note-saved",
        "H-08-conversation-view",
      ].entries()) {
        await click("+ Insert");
        const chooser = page.waitForEvent("filechooser");
        await click("Image");
        await (await chooser).setFiles(ATLAS + "/" + name + ".png");
        await grip(index).waitFor();
        await page.locator(".cw-content [data-edit]").nth(index).fill(name.slice(5).replaceAll("-", " "));
      }
      await board.click({ position: { x: 12, y: 12 } });
      await click("Fit all");
      for (const [n, x, y] of [
        [0, 45, 80],
        [1, 480, 80],
        [2, 45, 320],
        [3, 480, 320],
      ]) {
        const r = await grip(n).boundingBox(),
          a = await board.boundingBox();
        await drag(grip(n), a.x + x - r.x, a.y + y - r.y);
      }
      for (const [a, b, title] of [
        [0, 1, "Open case"],
        [1, 3, "Discuss"],
        [0, 2, "Save note"],
      ]) {
        await grip(a).click();
        await grip(a).locator("..").locator('.cw-port[data-side="right"]').dragTo(grip(b));
        await page.getByLabel("Links", { exact: true }).selectOption({
          index:
            1 +
            [
              [0, 1],
              [1, 3],
              [0, 2],
            ].findIndex((x) => x[1] === b),
        });
        await page.getByLabel("Relationship", { exact: true }).fill(title);
      }
      await board.focus();
      await page.keyboard.press("Control+a");
      await click("Frame");
      await page.locator("article[data-kind=Frame] [data-edit]").fill("Horizon • First session");
      await click("+ Route");
      for (const n of [1, 2, 4, 3]) {
        await grip(n).click();
        await click("+ Route");
      }
      await board.click({ position: { x: 10, y: 10 } });
      await click("Fit all");
      await page.screenshot({ path: out + "/native-atlas.png" });
      await page.getByRole("button", { name: /Next stop/ }).click();
      await page.getByRole("button", { name: /Next stop/ }).click();
      await page.locator(".cw-photo").first().click();
      await click("Close image");
      await page.reload();
      await click("Freeform & Flow");
      await page.getByRole("button", { name: /Next stop 0\/5/ }).waitFor();
      await grip(0).click()
      await click("Add to Flow")
      await page.locator(".cw-map").waitFor()
      await page.locator(".cw-row[data-kind=Heading] [data-edit]").fill("Horizon • First session");
      await page.locator(".cw-map").click()
      await page.locator(".cw-board").waitFor()
      await click("Keys");
      const download = page.waitForEvent("download");
      await page.getByText("Download local copy").click();
      const artifact = out + "/native-atlas.json";
      await (await download).saveAs(artifact);
      const picker = page.waitForEvent("filechooser");
      await click("Restore copy");
      await (await picker).setFiles(artifact);
      await page.getByRole("button", { name: /Next stop 0\/5/ }).waitFor();
      assert.equal(await page.locator(".cw-links .cw-edge").count(), 3);
      assert.match(await page.locator("select[aria-label=Composition]").inputValue(), /native-atlas/);
      console.log("atlas persisted, frame reopened from Flow, exported and restored as a new composition");
    } catch (e) {
      process.exitCode = 1;
      console.log(e.message.slice(0, 360));
      await page.screenshot({ path: out + "/atlas-err.png" });
    }
  }
  for (const [app, path] of apps) {
    const page = await visit(path);
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const click = (name) => btn(name).first().click();
    try {
      await click("Freeform & Flow");
      if (app === "wb") {
        await page.locator(".cw-board").focus();
        await page.keyboard.press("Control+a");
        await click("Delete everywhere");
        await click("Browse files");
        await page.getByRole("tab",{name:"Explorer",exact:true}).first().click();
        await page.waitForTimeout(500);

        for (const [path, x] of [
          ["README.md", 60],
          ["AGENTS.md", 385],
        ]) {
          const row = page.getByRole("treeitem").filter({ hasText: path }).first();

          await row.dragTo(page.locator(".cw-board"), { targetPosition: { x, y: 84 } });
          await page.locator(".cw-content").getByText(path).first().waitFor();
        }
        await page.locator(".cw-content").getByText("README.md").first().click();
        await page.getByLabel("Contents of README.md").first().waitFor();
        await page.screenshot({ path: out + "/wb-files.png" });
        await click("Settings");
        await page.locator("#settings-tab-appearance").click();
        await click("Light")
      await page.waitForFunction(()=>document.documentElement.dataset.theme==="light")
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
      await click("Freeform & Flow");
      await page.locator(".cw-board").waitFor();
      if (app === "wb")
        for (const file of ["README.md", "AGENTS.md"]) await page.locator(".cw-content").getByText(file).first().waitFor();
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
      await page.locator(".cw-board").click({ position: { x: 5, y: 5 } });
      await click("Fit all");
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
    await page.goto("http://127.0.0.1:3654");
    await page.getByRole("button", { name: "Freeform & Flow" }).click({ timeout: 5000 });
    const times = [];
    for (let i = 0; i < 50; i++) {
      const begin = performance.now();
      if(i%5) await page.locator('.cw-port[data-side="right"]').last().press("Enter");
      await page
        .getByRole("button", { name: i % 5 === 0 ? "Note" : "New connected note", exact: true })
        .first()
        .click();
      await page
        .locator(".cw [data-edit]")
        .last()
        .fill("Sample " + i);
      times.push(performance.now() - begin);
    }
    await page.keyboard.press("Escape");
    await page.getByText("Fit all", { exact: true }).click();
    const r = await page.locator(".cw-board").boundingBox();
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
      nodes: document.querySelectorAll(".cw article").length,
      edges: document.querySelectorAll(".cw-links .cw-edge").length,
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
