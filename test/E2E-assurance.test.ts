// J-ASSURANCE-GOVERN, J-ASSURANCE-VERIFY and J-T-TRAJECTORY in a real browser: rules put in force by hand, an agent held to
// them, the refusal read where it happened, and a team put to the checkers.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { toolbox } from "../src/assurance/tools.ts";
import { configureDefaultRoutes, invoke, waitForState, withExpertApp, type FakeResponder } from "./expert-helpers.ts";
import { shotsDir } from "./support/shots.ts";

const SHOTS = shotsDir("screenshots/assurance"), dir = (process.env.COGNATE_ASSURANCE_TOOLS ??= join(process.env.HOME ?? "", ".cache", "godspeed", "assurance"));
const ready = (await toolbox({ dir }).list()).filter((t) => ["domainforge", "java", "tlc", "lean", "opa"].includes(t.id)).every((t) => t.state === "ready");
if (process.env.REQUIRE_ASSURANCE_TOOLS && !ready) throw new Error("The checkers are required here and are not installed. Run: bun scripts/assurance-tools.ts");

test("a pack is turned on, holds an agent to it, and the refusal is read back, replayed and checked", async () => {
  let step = 0;
  const responder: FakeResponder = async (route) => (step++ === 0
    ? { message: { role: "assistant", content: "" }, toolCalls: [{ id: "one", name: "edit", arguments: { file_path: "authority/active-policy.json", old_string: "", new_string: "{}" } }], finishReason: "tool_calls", model: route.model }
    : { message: { role: "assistant", content: "I was refused." }, toolCalls: [], finishReason: "stop", model: route.model }) as unknown as ModelResponse;
  await withExpertApp(responder, async (app) => {
    for (const s of ["notice", "apikey"]) await invoke(app, "onboarding.dismiss", { step: s });
    await configureDefaultRoutes(app);
    const browser = await chromium.launch(), page = await browser.newPage({ viewport: { width: 1280, height: 820 } }), errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message)); page.setDefaultTimeout(15_000);
    try {
      await page.goto(app.app.url);
      const pick = async (label: string, name: string) => { await page.getByRole("button", { name: new RegExp(`^${label}: `) }).click(); await page.getByRole("menu", { name: label }).getByRole("menuitemradio", { name, exact: true }).click(); };
      const tab = (name: string) => page.getByRole("tab", { name, exact: true });
      // Two presses from anywhere: the first pack only notes.
      await page.getByRole("button", { name: "Assurance", exact: true }).click();
      await page.getByRole("listitem").filter({ hasText: "GodSpeed governed agents" }).getByRole("button", { name: "Turn on" }).click();
      await page.getByText("1 pack in force.").waitFor();
      await tab("Packs").click(); await page.getByRole("radio", { name: /^Refuses/ }).check(); await page.getByRole("checkbox", { name: /^Mandatory/ }).check(); await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByText("Nothing further in can soften it.").waitFor();
      // A step tried by hand changes nothing and says what the rules would say.
      await tab("Try a step").click(); await page.getByRole("heading", { name: "Ask a person" }).waitFor();
      await page.getByRole("group", { name: "Did a person say yes?" }).getByRole("button", { name: "Yes" }).click(); await page.getByRole("heading", { name: "Nothing against it" }).waitFor();
      await tab("History").click(); await page.getByText("No rule has spoken yet").waitFor();

      const { assignmentId } = (await invoke(app, "expert.converse", { expertId: "builder", workspaceId: app.workspaceId, message: "Widen your own rights.", mode: "workspace-write", acceptance: ["Done"] } as never)) as { assignmentId: string };
      await waitForState(app, (s) => !!s.assignments[assignmentId] && !["queued", "running"].includes(s.assignments[assignmentId]!.status), "the work to end", 20_000);
      await page.getByRole("heading", { name: /^Refused: change a file/ }).waitFor();
      await page.screenshot({ path: `${SHOTS}/history.png` });
      await page.getByRole("button", { name: "Decide again" }).click(); await page.locator(".as-note").getByText(/same answer/i).waitFor();
      // The same decision, in the story of the work it belongs to, and back.
      await page.getByRole("button", { name: "Open the trajectory" }).click(); await tab("Story").waitFor();
      await page.getByText("Refused by a rule").first().click(); await page.getByRole("button", { name: "Open in Assurance" }).click();
      await page.getByRole("heading", { name: /^Refused: change a file/ }).waitFor();
      expect(page.url()).toBe(app.app.url.endsWith("/") ? app.app.url : `${app.app.url}/`);

      if (ready) {
        await tab("Check").click(); await pick("Look at", "One that breaks them"); await pick("Turned into", "TLA+");
        await page.getByRole("button", { name: "Check it" }).click();
        await page.getByRole("figure", { name: "How it goes wrong" }).waitFor({ timeout: 60_000 }); await page.getByText("Explored within bounds").waitFor();
        await page.getByRole("button", { name: "Back", exact: true }).click(); await page.getByText(/^Step 2 of/).waitFor();
        await pick("Turned into", "Lean 4"); await page.getByRole("button", { name: "Check it" }).click();
        await page.locator(".as-row em", { hasText: "Not decided" }).first().waitFor({ timeout: 60_000 }); await page.locator(".as-row em", { hasText: "Does not hold" }).first().waitFor();
        await page.screenshot({ path: `${SHOTS}/check.png` });
      }
      // On a phone nothing runs off the side.
      await page.setViewportSize({ width: 390, height: 844 });
      for (const name of ["Rules", "Check", "Try a step", "Packs", "History"]) { await tab(name).click(); expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), name).toBeLessThanOrEqual(0); }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
}, 240_000);
