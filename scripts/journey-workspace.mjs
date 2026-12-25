// The integrated journey: a source is read, quoted, claimed, checked, modelled, registered, judged, written up and
// found again. Each result is read from the page after RealityTrace, DomainForge or SEA-Forge answered; nothing is
// simulated. Run it as scripts/composition.md, "The integrated journey", says.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { enter, sample } from "./journey-host.mjs";

const { CHROMIUM, EVIDENCE_DIR, JOURNEY_GATE = "1" } = process.env;
// A fresh name each time: SEA-Forge registers the same bytes once, so an unchanged model would be a repeat.
const stamp = String(Date.now()).slice(-6), LEDGER = `Ledger ${stamp}`;
const KEPT = "keeps one attestation for every stage change", SECOND = "an attestation is never rewritten";
fs.mkdirSync(join(sample, "journey"), { recursive: true });
fs.writeFileSync(join(sample, "journey", "attestation.md"), `# How stages are attested\n\nThe ledger ${KEPT}.\nOnce written, ${SECOND}.\n`);

const browser = await chromium.launch(CHROMIUM ? { executablePath: CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(15_000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const button = (name) => page.getByRole("button", { name, exact: true });
const note = (text) => page.getByRole("article", { name: `Note: ${text}`, exact: true });
const side = page.locator(".cw-side");
const said = async (at) => (await at.innerText()).replace(/\s+/g, " ").trim();

let count = 0;
async function step(name, run) {
  count++;
  const from = performance.now();
  const seen = await run().catch(async (error) => {
    if (EVIDENCE_DIR) await page.screenshot({ path: join(EVIDENCE_DIR, "workspace-failed.png") });
    throw new Error(`Step ${count}, ${name}: ${error.message}`, { cause: error });
  });
  console.log("ok", count, name, `${Math.round(performance.now() - from)} ms`, seen ?? "");
  if (EVIDENCE_DIR) await page.screenshot({ path: join(EVIDENCE_DIR, `workspace-${String(count).padStart(2, "0")}.png`) });
}

/** Selects these words on the rendered page, as a person's drag would leave them. */
async function select(words) {
  await page.evaluate((text) => {
    const walker = document.createTreeWalker(document.querySelector(".gxp-page"), NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && !node.data.includes(text));
    const range = document.createRange(), at = node.data.indexOf(text);
    range.setStart(node, at);
    range.setEnd(node, at + text.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, words);
  await page.locator(".gxp-pick").waitFor();
}

/** Somewhere on the canvas with nothing on it. */
const room = () =>
  page.evaluate(() => {
    const area = document.querySelector(".cw-area").getBoundingClientRect();
    const taken = [...document.querySelectorAll("[data-object], .cw-float, .cw-dock, .cw-zoom")].map((n) => n.getBoundingClientRect());
    for (let y = area.top + 24; y < area.bottom - 230; y += 20) {
      for (let x = area.left + 150; x < area.right - 170; x += 20) {
        if (!taken.some((o) => o.left < x + 150 && o.right > x - 130 && o.top < y + 140 && o.bottom > y - 40)) return [x, y];
      }
    }
    return null;
  });

/** Writes a note where nothing is. A person who sees no room zooms out. */
async function write(text) {
  let at = await room();
  for (let tries = 0; !at && tries < 4; tries++) {
    await button("Zoom out").click();
    await page.waitForTimeout(300);
    at = await room();
  }
  assert(at, "no room on the canvas");
  await page.mouse.dblclick(...at);
  await page.keyboard.type(text);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
}
const more = async (item) => {
  await button("More actions").click();
  await page.getByRole("menuitem", { name: item }).click();
};

try {
  await enter(page, "wb");
  await step("a new notebook", async () => {
    await button("Canvas").click();
    await page.locator(".cw-lead").getByRole("button", { name: "New", exact: true }).click();
    await page.getByLabel("New notebook name").fill(`Attestation ${stamp}`);
    await page.keyboard.press("Enter");
    await page.getByText("Double-click anywhere").waitFor();
  });
  await step("a document of the workspace, read as a page", async () => {
    if (!(await page.locator(".gxp").first().isVisible())) await page.getByRole("tab", { name: "Files" }).click();
    const file = page.getByText("attestation.md", { exact: true }).first();
    if (!(await file.isVisible())) await page.getByText("journey", { exact: true }).first().click();
    await file.click();
    await page.locator(".gxp-page h1", { hasText: "How stages are attested" }).waitFor();
  });
  await step("two passages on the canvas, each with its source", async () => {
    for (const words of [KEPT, SECOND]) {
      await select(words);
      await button("Add to canvas").click();
      await page.locator("[data-object]", { hasText: words }).waitFor();
    }
    assert.equal(await page.locator("[data-object]", { hasText: "attestation.md" }).count(), 2);
  });
  await step("a claim, checked by RealityTrace against the file", async () => {
    await write("Every stage change is attested");
    await note("Every stage change is attested").click({ position: { x: 20, y: 14 } });
    await page.getByRole("button", { name: /Label as/ }).click();
    await page.getByRole("menuitemradio", { name: "Claim" }).click();
    await button("Check").first().click();
    await page.locator(".cw-form textarea").fill(KEPT);
    await page.locator(".cw-form").getByRole("button", { name: "Check", exact: true }).click();
    const finding = page.locator(".cw-finding", { hasText: "The words are there" });
    await finding.waitFor();
    const words = await said(finding);
    await side.getByRole("button", { name: /^Close/ }).click();
    return words;
  });
  await step("two ideas connected, and made a formal model", async () => {
    await write("Artifact");
    await write(LEDGER);
    await page.keyboard.press("Escape");
    await note("Artifact").click({ position: { x: 20, y: 14 } });
    await more("Connect to…");
    await note(LEDGER).click({ position: { x: 30, y: 20 } });
    await page.getByLabel("Connection name").fill("recorded in");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await note("Artifact").click({ position: { x: 20, y: 14 } });
    await note(LEDGER).click({ position: { x: 20, y: 14 }, modifiers: ["Shift"] });
    await more("Make a model");
    const verdict = page.locator('[data-object][data-kind="Model"]').last().getByText(/^Valid/);
    await verdict.waitFor();
    return said(verdict);
  });
  await step("the model registered in SEA-Forge's ledger", async () => {
    await button("Artifacts").click();
    await side.locator(".cw-list").first().getByRole("button", { name: /model/i }).first().click();
    await side.getByLabel("Rights profile").fill("internal-use@1");
    await side.getByRole("button", { name: "Register", exact: true }).click();
    await page.locator(".cw-artifact").last().getByText("Cognitive").waitFor({ timeout: 30_000 });
    return said(page.locator(".cw-artifact").last());
  });
  if (JOURNEY_GATE === "1") {
    await step("its stage changed by a gate that ran DomainForge", async () => {
      await side.getByRole("button", { name: "Submit as intellectual work" }).click();
      const answer = side.locator('.cw-form [role="status"], .cw-form [role="alert"]').first();
      await answer.waitFor({ timeout: 60_000 });
      const words = await said(answer);
      assert.match(words, /intellectual/i);
      return words;
    });
  }
  let blocks = 0;
  await step("all of it carried into the document", async () => {
    await button("Close panel").click();
    await button("Fit everything").click();
    await page.keyboard.press("Escape");
    await page.locator(".cw-area").focus();
    await page.keyboard.press("Control+a");
    await button("Add to Flow").click();
    await page.locator("[data-row]").first().waitFor();
    blocks = await page.locator("[data-row]").count();
    assert(blocks >= 7, `only ${blocks} blocks`);
    await page.getByText("Saved to database").waitFor();
    return `${blocks} blocks`;
  });
  await step("closed, reopened, and all still there", async () => {
    await page.reload();
    const canvas = button("Canvas");
    await canvas.waitFor({ timeout: 30_000 });
    if (!(await page.locator(".cw-lead").isVisible())) await canvas.click();
    await page.locator("[data-row]").nth(blocks - 1).waitFor();
    assert.equal(await page.locator("[data-row]").count(), blocks);
    assert.match(await page.locator(".cw-lead").innerText(), new RegExp(stamp));
  });
  assert.deepEqual(errors, []);
  console.log(`The integrated journey passed: ${count} steps.`);
} finally {
  await browser.close();
}
