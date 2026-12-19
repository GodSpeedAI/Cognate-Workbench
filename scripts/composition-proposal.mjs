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
  await click("Freeform & Flow");
  const edits = page.locator(".cw [data-edit]");
  if (await edits.count()) {
    await page.locator(".cw-board").focus();
    await page.keyboard.press("Control+a");
    await click("Delete everywhere");
  }
  if (!(await edits.count())) {
    await click("Note");
    await edits.first().fill("Discover material");
    await page.locator('.cw-port[data-side="right"]').last().click();
    await click("New connected note");
    await edits.last().fill("Explain the choice");
  }
  const board = page.locator(".cw-board");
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
  assert.equal(await page.getByLabel("Proposed text").inputValue(), text);
  assert.equal(await page.locator(".cw-world").getAttribute("style"), before);
  assert.equal(await page.locator("article[data-selected=true]").count(), 2);
  await page.screenshot({ path: EVIDENCE_DIR + "/hz-review.png" });
  assert.equal(await page.getByRole("button", { name: "Replace selected text" }).count(), 0);
  await click("Reject");
  assert.deepEqual(await edits.allInnerTexts(), ["Discover material", "Explain the choice"]);
  await page.locator(".cw-grip").last().click();
  await click("Review agent text");
  assert.equal(await page.locator("article[data-selected=true]").count(), 1);
  await click("Replace selected text");
  await page.getByText("Adapted from openrouter_revision/revision").waitFor();
  assert.equal(await edits.last().innerText(), text);
  await click("Undo");
  assert.equal(await edits.last().innerText(), "Explain the choice");
  await click("Redo");
  await page.reload();
  await click("Freeform & Flow");
  await page.getByText("Adapted from openrouter_revision/revision").waitFor();
  assert.equal(await edits.last().innerText(), text);
  await click("+ Insert");
  await click(panel.title);
  await page.locator("article[data-kind=File]").waitFor();
  await page.screenshot({ path: EVIDENCE_DIR + "/hz-proposal-accepted.png" });
  console.log("Review, reject, accept, undo, redo, reload and panel insertion passed");
} finally {
  await browser.close();
}
