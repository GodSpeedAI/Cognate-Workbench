// First launch in a real browser. The standalone first-run onboarding modal is gone (#148): first-run setup
// (identity, provider/harness, project) is the one wizard in Horizon /desk. Workbench itself opens straight
// to its work surface; with no provider it shows the friendly empty state that leads to the provider form.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { bootAimock, bootApp, withTempHome } from "./helpers.ts";
import { shotsDir } from "./support/shots.ts";

const SHOTS = shotsDir(".agents/reports/ui-production-readiness/evidence/after/t2");
const shot = async (page: Page, name: string) => {
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

describe("J-A-first-use E2E first launch without a first-run modal", () => {
  test("a fresh launch shows no first-run dialog; the empty state opens the provider form", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(app.url);
        await page.getByText("No model provider connected").waitFor();
        // The removed modal's headings never appear, and nothing blocks the page.
        expect(await page.getByRole("dialog").count()).toBe(0);
        expect(await page.getByText("Welcome to Cognate Console").count()).toBe(0);
        expect(await page.getByText(/Unable to create default workspace/).count()).toBe(0);
        await shot(page, "09-empty-state");
        await page.getByRole("button", { name: "Connect a model provider" }).click();
        await page.getByRole("heading", { name: "Add model provider" }).waitFor();
        await page.getByRole("radiogroup", { name: "Provider" }).waitFor();
        await shot(page, "10-settings-wizard");
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
      }
    });
  }, 90_000);

  test("composer model picker lists the model and Manage providers opens Settings", async () => {
    const mock = await bootAimock();
    try {
      await withTempHome(async (home) => {
        const project = join(home, "p");
        await mkdir(project);
        const { app, client } = await bootApp(home);
        await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${mock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" } as never);
        await client.invoke("workspace.select", { path: project });
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
          await page.goto(app.url);
          await page.getByRole("button", { name: /^Model mock-model-1/ }).click();
          const pop = page.getByRole("dialog", { name: "Switch model" });
          await pop.getByRole("option", { name: "mock-model-1", selected: true }).waitFor();
          await shot(page, "11-model-picker");
          await page.keyboard.press("Escape");
          await pop.waitFor({ state: "detached" });
          // palette action "Switch model" opens the same popover
          await page.keyboard.press("Control+k");
          await page.keyboard.type("Switch model");
          await page.keyboard.press("Enter");
          await pop.waitFor();
          await page.keyboard.press("Escape");
          await pop.waitFor({ state: "detached" });
          await page.getByRole("button", { name: /^Model mock-model-1/ }).click();
          await pop.getByRole("button", { name: "Manage providers…" }).click();
          await page.getByRole("tab", { name: "Providers", selected: true }).waitFor();
        } finally {
          await browser.close();
          await client.close();
          await app.stop();
        }
      });
    } finally {
      await mock.stop();
    }
  }, 90_000);
});
