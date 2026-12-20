import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { enter } from "./journey-host.mjs";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
page.setDefaultTimeout(12000);
const shot = (name) => page.screenshot({ path: process.env.EVIDENCE_DIR + "/picker-" + name + ".png" });
try {
  await enter(page, "wb");
  await page.locator(".model-chip").first().click();
  await page.getByRole("option", { name: /OpenCode/i }).click();
  const search = page.getByRole("searchbox", { name: "Search models" });
  await search.waitFor();
  await page.locator('[role=option][title="openrouter/openrouter/free"]').waitFor({ state: "attached", timeout: 50000 });
  const groups = await page
    .locator(".model-picker-section")
    .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  console.log("providers", groups.length, "options", await page.getByRole("option").count());
  assert.deepEqual(
    groups,
    groups.slice().sort((a, b) => a.localeCompare(b)),
  );
  assert(await search.evaluate((el) => document.activeElement === el));
  await shot("all");
  await search.fill("openrouter free");
  await shot("filtered");
  await search.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("role")), "option");
  await page.keyboard.press("Escape");
  assert.equal(await search.count(), 0);
  await page.locator(".model-chip").first().click();
  await search.fill("openrouter/openrouter/free");
  await search.press("Enter");
  await page.getByRole("button", { name: /OpenCode model, openrouter\/openrouter\/free/i }).waitFor();
  console.log("selected", await page.locator("textarea:visible,[contenteditable=true]:visible").count());
  await shot("chosen");
  if (process.env.TEST_FREE_OPENROUTER === "1") {
    const input = page.locator("textarea:visible,[contenteditable=true]:visible").first();
    await input.fill(
      "No tools. Give one short sign placement recommendation for a fictional ferry landing. Include the words Cedar Lane.",
    );
    // The first time, the agent cannot be attached. The words and the chosen agent stay, and sending again works.
    let refused = 0;
    await page.route(/./, async (route) => {
      if (!refused && ((route.request().postData() ?? "").includes("session.harness.bind") || route.request().url().includes("session.harness.bind"))) {
        refused++;
        return route.abort();
      }
      return route.fallback();
    });
    const words = await input.evaluate((el) => el.value ?? el.textContent);
    await input.press("Enter");
    for (const end = Date.now() + 30000; Date.now() < end; await page.waitForTimeout(100))
      if (refused && (await input.evaluate((el) => el.value ?? el.textContent)) === words) break;
    assert.equal(refused, 1, "the first attempt to attach the agent was refused");
    assert.equal(await input.evaluate((el) => el.value ?? el.textContent), words);
    await page.getByRole("button", { name: /OpenCode model, openrouter\/openrouter\/free/i }).waitFor();
    await shot("kept");
    await input.press("Enter");
    const ended = () =>
      page.waitForFunction(
        () =>
          document.body.innerText.split(/Cedar\s*Lane/i).length > 2 ||
          document.body.innerText.includes("This turn failed"),
        undefined,
        { timeout: 65000 },
      );
    await ended();
    assert.equal(await page.getByText("Failed to fetch").count(), 0, "the refusal is gone once the agent is attached");
    // OpenCode's own server is sometimes not up yet. The turn then says so, and the person presses Retry.
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    for (let tries = 0; tries < 3 && (await retry.isVisible()); tries++) {
      console.log("retry:", (await page.locator(".failure-card, [role=alert]").first().innerText().catch(() => "")).slice(0, 160));
      await retry.click();
      await page.getByText("This turn failed").first().waitFor({ state: "hidden" }).catch(() => undefined);
      await ended();
    }
    console.log(
      "Cedar Lane occurrences",
      await page.evaluate(() => document.body.innerText.split(/Cedar\s*Lane/i).length - 1),
    );
    await shot("reply");
    assert(await page.evaluate(() => document.body.innerText.split(/Cedar\s*Lane/i).length > 2));
  }
} catch (e) {
  await shot("err");
  console.error(e.message.slice(0, 250));
  process.exitCode = 1;
} finally {
  await browser.close();
}
