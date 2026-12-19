// The whole product, connected and seeded: cases, records, a real agent answer and the reference library in Horizon,
// and a real OpenCode answer in Workbench. Setup: scripts/composition.md, "The connected stack".
import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { enter } from "./journey-host.mjs";
const { EVIDENCE_DIR: out, REFERENCE_QUERY = "workload boundaries" } = process.env;
assert(out);
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
page.setDefaultTimeout(20000);
page.on("pageerror", (e) => {
  process.exitCode = 1;
  console.error("page error", e.message.slice(0, 120));
});
const shot = (name) => page.screenshot({ path: out + "/connected-" + name + ".png" });
const view = async (name) => {
  await page.getByRole("button", { name: new RegExp("^" + name) }).first().click();
  await page.getByRole("heading", { name, exact: true }).first().waitFor();
};
try {
  await enter(page, "hz"); // refuses to go on unless every part is connected
  await shot("desk");

  // Cases and records: the seeded ones are there.
  await view("Work");
  for (const title of ["Seed: triage inbox", "Seed: weekly release"])
    await page.getByRole("main").getByText(title).first().waitFor();

  // Reference library: a cited answer, inside the pane.
  await page.getByLabel(/Look up in the reference library/).fill(REFERENCE_QUERY);
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await page.getByText(/\d+ cited passages?/).first().waitFor();
  const panel = page.locator("[data-inspect-panel]");
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the answer fits its pane");
  await shot("library");

  // Agent: the step is added, started and given to an agent, with a preview first.
  const step = "Write a two sentence rollback note for release " + Date.now();
  await page.getByLabel("Composer mode", { exact: true }).selectOption("handoff");
  await page.getByRole("checkbox", { name: /Also give this step to an agent/ }).check();
  const box = page.locator("textarea:visible").last();
  await box.fill(step);
  await box.press("Enter");
  const preview = page.getByRole("region", { name: "Hand off preview" });
  await preview.getByText("Yes, an agent will also take it").waitFor();
  await page.locator("[data-confirm-handoff]").click();
  await view("Conversation");
  const row = page.locator("main li, main article").filter({ hasText: step }).last();
  for (const stage of [/Sent:?\s*Yes/, /Started:?\s*Yes/, /Given to an agent:?\s*Yes/])
    await row.getByText(stage).or(row.filter({ hasText: stage })).first().waitFor();
  await shot("handed-off");

  // A case change made from the desk is refused in Horizon's rulebook (case.task.complete; a paired phone with a passkey may
  // make it). The refusal says so, is kept in the conversation, and leaves the step open.
  await view("Decide");
  const done = page.getByRole("button", { name: /^Mark done/ });
  await page.locator("main article, main section, main li").filter({ hasText: step }).filter({ has: done }).last().getByRole("button", { name: /^Mark done/ }).click();
  await page.getByLabel(/^Your reason/).fill("I read the agent's answer and it does what the step asked.");
  await page.locator("[data-confirm]").click();
  await view("Conversation");
  await page.locator("main li, main article").filter({ hasText: "Marked done: " + step }).getByText(/refused at this release.*Nothing was changed/).first().waitFor();
  const spill = await page.locator(".cv-line").evaluateAll((els) => els.filter((el) => el.scrollHeight > el.getBoundingClientRect().height + 2).length);
  assert.equal(spill, 0, "every title fits its row");
  await shot("refused");

  // Workbench: the agent's own answer to that step is kept.
  await enter(page, "wb");
  await page.getByRole("button", { name: "Experts & Teams" }).first().click();
  await page.getByText("Horizon demo helper").first().click();
  await page.getByRole("button", { name: "Open solo conversation" }).click();
  await page.getByRole("button", { name: /^Conversation history:/ }).click();
  await page.getByRole("menuitemradio").filter({ hasText: step.slice(0, 60) }).first().click();
  const assignment = page.locator("li[id^=assignment-]").filter({ hasText: step }).first();
  await assignment.getByText("Handoff and evidence").click({ timeout: 240000 }); // a free model may need several slow calls
  const answer = await assignment.locator("details[open] > p").first().innerText();
  assert(answer.length > 40 && !/No output returned|The start was refused/.test(answer), "the agent returned an answer");
  await assignment.getByText("Returned artifacts, failures and follow-up").click();
  await assignment.getByText(/^Disposition result/).waitFor();
  // The page stays in its frame, and nothing in the conversation is cut off at the side.
  const beyond = await page.evaluate(() => [
    document.documentElement.scrollHeight - innerHeight,
    ...[...document.querySelectorAll(".experts-panel, .experts-conversation")].map((el) => el.scrollWidth - el.clientWidth),
  ]);
  assert(beyond.every((px) => px <= 2), "spills out of its frame by " + beyond);
  await shot("expert");
  console.log("connected journey passed");
} catch (e) {
  await shot("fail");
  console.error(e.message.slice(0, 500));
  process.exitCode = 1;
} finally {
  await browser.close();
}
