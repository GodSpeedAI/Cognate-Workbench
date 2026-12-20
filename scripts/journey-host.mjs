// Shared entry for the browser journeys. Run only against disposable homes on loopback.
// The journeys need the whole stack, seeded: see scripts/composition.md, "The connected stack".
import { strict as assert } from "node:assert";
import fs from "node:fs";

const { WB_PORT = "3654", HZ_PORT = "4651", HZ_TTY_LOG, SAMPLE_WORKSPACE, JOURNEY_PARTIAL_STACK } = process.env;
export const sample = SAMPLE_WORKSPACE;
export const urlOf = (host) => (host === "wb" ? `http://127.0.0.1:${WB_PORT}` : `http://127.0.0.1:${HZ_PORT}/desk`);

/** The newest pairing code in Horizon's private terminal log. It works once, so restart Horizon between journeys. */
function pairingCode() {
  const codes = fs.readFileSync(HZ_TTY_LOG, "utf8").match(/[A-Z0-9]{4}-[A-Z0-9]{4}/g);
  assert(codes, "Run Horizon with a private terminal log");
  return codes.at(-1);
}

/** Opens a folder through the "Add workspace" dialog; one that is already listed becomes the current one again. */
export async function openWorkspace(page, path, contained = false) {
  await page.getByRole("button", { name: "Add workspace" }).first().click();
  const dialog = page.getByRole("dialog").filter({ hasText: "Add workspace" });
  await dialog.getByPlaceholder("/path/to/project").fill(path);
  if (contained) await dialog.getByRole("radio", { name: "Linux child containment" }).check();
  await dialog.getByRole("button", { name: /^(Choose|Add|Open)/ }).last().click();
  await dialog.waitFor({ state: "hidden", timeout: 20000 });
}

/** Opens the app as a person does, and refuses to test a product whose parts are not connected. */
export async function enter(page, host) {
  const opened = performance.now();
  await page.goto(urlOf(host));
  if (host === "wb") {
    const path = page.getByPlaceholder("/path/to/project");
    // The first page after a start, in a new browser, can take several seconds on a busy machine.
    await page.getByRole("button", { name: "Freeform & Flow", exact: true }).or(path).first().waitFor({ timeout: 30000 });
    console.log("wb ready ms", Math.round(performance.now() - opened));
    if (await path.isVisible()) {
      await path.fill(sample);
      await page.getByRole("button", { name: "Choose workspace", exact: true }).first().click();
    } else await openWorkspace(page, sample);
    return;
  }
  await page.locator("#pairing-code, .desk").first().waitFor();
  if (await page.locator("#pairing-code").isVisible()) {
    await page.locator("#pairing-code").fill(pairingCode());
    await page.locator("#pairing-code").press("Enter");
    await page.locator(".desk").waitFor();
  }
  if (JOURNEY_PARTIAL_STACK !== "1") {
    for (const part of ["Cases", "Records", "Agent work", "Reference library"])
      await page.getByText(new RegExp(`^${part}: connected`)).first().waitFor();
    assert.equal(await page.getByText(/not connected/i).count(), 0, "Every part must be connected");
  }
}

/** The input that opens a file of this device. Its pane is drawn once Device files was chosen. */
export async function deviceFile(page, path) {
  const input = page.getByLabel("Open text file");
  if ((await input.count()) === 0) await page.getByRole("tab", { name: /^Device files/ }).click();
  await input.setInputFiles(path);
}
/** Selects whole lines of a file in the Viewer and inserts them as an excerpt. The file may still be loading into the
 *  pane, which drops a selection, so it selects again until the button is offered. */
export async function insertLines(page, code, first, last, endOffset) {
  const insert = page.getByRole("button", { name: "Insert excerpt", exact: true }).first();
  for (let attempt = 0; attempt < 20; attempt++) {
    await code.evaluate((el, [from, to, end]) => {
      const lines = el.querySelectorAll(".cv-line");
      const range = document.createRange();
      range.setStart(lines[from].firstChild, 0);
      if (end === undefined) range.setEndAfter(lines[to]);
      else range.setEnd(lines[to].firstChild, end);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, [first, last, endOffset]);
    await page.waitForTimeout(300);
    if (await insert.isEnabled()) return insert.click();
  }
  throw new Error("selected text was never offered as an excerpt");
}
/** Seeds the open composition with a source excerpt, through the Viewer, when it has none. */
export async function ensureExcerpt(page) {
  const excerpt = page.locator("article[data-kind=Highlight]").first();
  await page.waitForTimeout(1500); // a saved composition loads after the board is drawn
  if (await excerpt.isVisible()) return;
  await page.getByRole("tab", { name: "Files", exact: true }).first().click();
  await deviceFile(page, sample + "/Harbour Walk.txt");
  const code = page.locator(".source-reader:visible .cv-code").first();
  await code.locator(".cv-line").nth(5).waitFor();
  await insertLines(page, code, 0, 5);
  await excerpt.waitFor();
  await page.getByText("Saved to database", { exact: true }).waitFor();
}
