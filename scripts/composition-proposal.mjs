// Use only with a disposable Horizon desk and a JSONL response to the synthetic two-note prompt.
import { chromium } from "playwright";
import fs from "node:fs";
import assert from "node:assert/strict";
const { EVIDENCE_DIR, OPENCODE_RESPONSE, HORIZON_AGENT_KEY_FILE, HZ_TTY_LOG, TEST_PROFILE } = process.env;
assert(EVIDENCE_DIR && OPENCODE_RESPONSE && HORIZON_AGENT_KEY_FILE && HZ_TTY_LOG && TEST_PROFILE);
const response = fs
  .readFileSync(OPENCODE_RESPONSE, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find((event) => event.type === "text");
const text = response?.part?.text;
assert(typeof text === "string" && text.length > 0 && text.length < 500);
const app = "http://127.0.0.1:4652";
const browser = await chromium.launchPersistentContext(TEST_PROFILE, {
  headless: true,
  viewport: { width: 1440, height: 960 },
});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const click = (name) => page.getByRole("button", { name, exact: true }).first().click();
  await page.goto(app + "/desk");
  await page.locator("#pairing-code,.desk").first().waitFor();
  if (await page.locator("#pairing-code").isVisible()) {
    const code = /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(fs.readFileSync(HZ_TTY_LOG, "utf8"));
    assert(code);
    await page.locator("input").first().fill(code[0]);
    await page.locator("input").first().press("Enter");
  }
  await click("Canvas");
  const board = page.locator(".cw-area").first();
  await board.waitFor();
  const notes = page.locator(".cw-area article[data-kind=Note]"),
    words = notes.locator(".cw-content"),
    edits = page.locator(".cw [data-edit]");
  // A fresh test profile starts with an empty notebook. The Delete key takes what is there off the canvas.
  if (await notes.count()) {
    await board.focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Delete");
  }
  if (!(await notes.count())) {
    await click("Note");
    await edits.first().fill("Discover material");
    const port = await page.locator('.cw-port[data-side="right"]').last().boundingBox();
    await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
    await page.mouse.down();
    await page.mouse.move(port.x + 100, port.y + port.height / 2, { steps: 8 });
    await page.mouse.up();
    await notes.nth(1).waitFor();
    await edits.last().fill("Explain the choice");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
  await board.focus();
  await page.keyboard.press("Control+a");
  const before = await page.locator(".cw-world").getAttribute("style");
  const panel = {
    id: "openrouter_revision",
    title: "OpenCode • suggested wording",
    blocks: [{ type: "callout", id: "revision", tone: "info", text }],
  };
  async function publish(authorized) {
    const res = await fetch(app + "/agent/panels", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-horizon-agent-name": "OpenCode sample",
        ...(authorized ? { authorization: "Bearer " + fs.readFileSync(HORIZON_AGENT_KEY_FILE, "utf8").trim() } : {}),
      },
      body: JSON.stringify({ request_id: crypto.randomUUID(), tool: "show_surface", surface: panel }),
    });
    console.log(authorized ? "Agent" : "Anonymous", res.status);
    assert(authorized ? res.ok : [401, 403].includes(res.status));
  }
  await publish(false);
  await publish(true);
  await click("Review agent text");
  assert.equal((await page.getByLabel("Agent reply text").innerText()).trim(), text.trim());
  assert.equal(await page.locator(".cw-world").getAttribute("style"), before);
  assert.equal(await page.locator("article[data-selected=true]").count(), 2);
  await page.screenshot({ path: EVIDENCE_DIR + "/hz-review.png" });
  assert.equal(await page.getByRole("button", { name: "Replace selected" }).count(), 0);
  await click("Reject");
  assert.deepEqual(await words.allInnerTexts(), ["Discover material", "Explain the choice"]);
  await page.locator(".cw-grip").last().click();
  await click("Review agent text");
  assert.equal(await page.locator("article[data-selected=true]").count(), 1);
  await click("Replace selected");
  await page.getByText("Adapted from openrouter_revision/revision").waitFor();
  assert.equal(await words.last().innerText(), text);
  await click("Undo");
  assert.equal(await words.last().innerText(), "Explain the choice");
  await click("Redo");
  await page.reload();
  await click("Canvas");
  await page.getByText("Adapted from openrouter_revision/revision").waitFor();
  assert.equal(await words.last().innerText(), text);
  await click("Add something else");
  await page.getByRole("menuitem", { name: panel.title }).click();
  await page.locator("article[data-kind=File]").waitFor();
  await page.screenshot({ path: EVIDENCE_DIR + "/hz-proposal-accepted.png" });
  console.log("Review, reject, accept, undo, redo, reload and panel insertion passed");
} finally {
  await browser.close();
}
