// An agent's change, governed end to end in the running product: a person opens a contained workspace, declares a SWE_SEED
// contract, asks a real model for an edit, and approves it; SEA-Forge settles it on RealityTrace's evidence.
// Setup: scripts/composition.md, "The connected stack".
import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { enter, openWorkspace } from "./journey-host.mjs";
const { EVIDENCE_DIR: out, SETTLED_DIR = path.join(process.env.SAMPLE_WORKSPACE, "..", "settled-" + Date.now()) } = process.env;
assert(out);
const contract = `id = "greeting"
version = "1.0.0"
run_id = "greeting"
target_type = "repository"
target_path = "."
purpose = "the greeting says Howdy"
eval_classes = ["ProcessCompliance"]
pass_condition = "all required checks pass"
outputs = []

[[checks]]
id = "howdy"
eval_class = "ProcessCompliance"
check_type = "command_check"
rule = "grep -q Howdy greeting.txt"
`;
fs.mkdirSync(SETTLED_DIR, { recursive: true });
const write = (name, text) => fs.writeFileSync(path.join(SETTLED_DIR, name), text);
write("greeting.txt", "Hello from the ferry landing\n");
write("contract.toml", contract);
const git = (...args) => execFileSync("git", ["-c", "user.name=journey", "-c", "user.email=journey@example.invalid", ...args], { cwd: SETTLED_DIR });
git("init", "-q");
git("add", "-A");
git("commit", "-qm", "start");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(20000);
const shot = (name) => page.screenshot({ path: out + "/settled-" + name + ".png" });
try {
  await enter(page, "wb");
  await openWorkspace(page, SETTLED_DIR, true);

  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByText("Governance & evidence").first().click();
  const proof = page.getByRole("form", { name: "Declare proof" });
  await proof.getByLabel("Spec path (relative to the workspace)").fill("contract.toml");
  await proof.getByLabel("SHA-256").fill(createHash("sha256").update(contract).digest("hex"));
  await proof.getByLabel("Check id").fill("howdy");
  await proof.getByRole("button", { name: "Declare proof" }).click();
  await page.getByText("SWE_SEED contract declared.").waitFor();
  await shot("contract");
  await page.getByRole("button", { name: /^Close( settings)?$/i }).first().click();

  // A real model does the work; the change waits for the person, and nothing has been written yet.
  const box = page.locator("textarea:visible,[contenteditable=true]:visible").first();
  await box.fill("Change the word Hello to Howdy in the file greeting.txt, using your edit tool. Change nothing else. Then say it is done.");
  await box.press("Enter");
  const waiting = page.getByRole("region", { name: "Action awaiting SEA-Forge approval" });
  // SEA-Forge settles the change on RealityTrace's record of the contract's own check. The model may look around first, and
  // the person answers each of its requests until the edit itself is settled.
  const record = page.locator("div, section, article").filter({ hasText: /capability: ?tool\.edit/ }).filter({ hasText: /final: ?/ }).last();
  const settled = record.getByText(/^status: ?settled$/);
  let changed = false;
  for (let request = 0; !(await settled.isVisible()); request++) {
    assert(request < 6, "the model asked for six things and edited nothing");
    await waiting.or(settled).first().waitFor({ timeout: 400000 }); // a free model can take 40 s for each reply
    if (!(await waiting.isVisible())) continue;
    const asked = await waiting.innerText();
    if (/tool\.edit/.test(asked)) {
      if (!changed) assert.match(fs.readFileSync(path.join(SETTLED_DIR, "greeting.txt"), "utf8"), /^Hello/, "nothing is written before the person agrees");
      changed = true;
      await shot("waiting");
    }
    await waiting.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByText(asked.match(/apr-[\w-]+/)[0]).first().waitFor({ state: "hidden" });
  }
  assert(changed, "the edit waited for the person");
  assert.equal(fs.readFileSync(path.join(SETTLED_DIR, "greeting.txt"), "utf8"), "Howdy from the ferry landing\n");
  for (const field of [/^final: ?true$/, /^proof exited: ?0$/]) await record.getByText(field).first().waitFor();
  await shot("settled");
  console.log("settled journey passed");
} catch (e) {
  await shot("fail");
  console.error(e.message.slice(0, 600));
  process.exitCode = 1;
} finally {
  await browser.close();
}
