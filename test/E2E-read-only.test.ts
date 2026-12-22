// In a real browser: what a person chooses belongs to their session.
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { bootApp, withTempHome } from "./helpers.ts";
import { scriptedModel } from "./scripted-model.ts";

test("choosing Read Only during a turn stops the next command", async () => {
  await withTempHome(async (home) => {
    const root = `${home}-ws`;
    await mkdir(root, { recursive: true });
    // The first command takes long enough for the person to change their mind while it runs.
    const calls = [{ name: "bash", args: { command: "sleep 6" } }, { name: "bash", args: { command: "echo x > made.txt" } }];
    const model = scriptedModel((r) => {
      const next = calls[r.messages.filter((m) => m.role === "tool").length];
      return next ? { calls: [next] } : { content: "All finished." };
    });
    const { app, client } = await bootApp(home);
    await client.invoke("model.configure", { providerId: "scripted", baseURL: model.baseURL, protocol: "openai-compatible", model: "scripted-1", apiKey: "" });
    await client.invoke("workspace.select", { path: root } as never);
    for (const step of ["notice", "apikey"]) await client.invoke("onboarding.dismiss", { step } as never);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
      await page.goto(app.url);
      const composer = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
      await composer.fill("go");
      await composer.press("Enter");
      await page.getByText("sleep 6").first().waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: /^Access mode/ }).click();
      await page.getByRole("menuitemradio", { name: /^Read Only/ }).click();
      await page.getByText("All finished.").waitFor({ timeout: 20_000 });
      expect(await readFile(join(root, "made.txt"), "utf8").catch(() => undefined)).toBeUndefined();
      expect(model.requests.at(-1)!.messages.filter((m) => m.role === "tool").at(-1)!.content).toContain("chose Read Only");
    } finally {
      await browser.close();
      await client.close();
      await app.stop();
      model.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
}, 90_000);

test("a compaction focus typed for one session is not offered to another", async () => {
  await withTempHome(async (home) => {
    const root = `${home}-ws`;
    await mkdir(root, { recursive: true });
    const model = scriptedModel(() => ({ content: "Answered." }));
    const { app, client } = await bootApp(home);
    await client.invoke("model.configure", { providerId: "scripted", baseURL: model.baseURL, protocol: "openai-compatible", model: "scripted-1", apiKey: "" });
    await client.invoke("workspace.select", { path: root } as never);
    for (const step of ["notice", "apikey"]) await client.invoke("onboarding.dismiss", { step } as never);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
      await page.goto(app.url);
      const composer = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
      const say = async (text: string) => {
        await composer.fill(text);
        await composer.press("Enter");
        await page.getByText(text).first().waitFor({ timeout: 20_000 });
        await page.getByText("Answered.").first().waitFor({ timeout: 20_000 });
      };
      const focus = page.getByRole("textbox", { name: /Keep in focus/ });
      await say("first session");
      await page.getByRole("button", { name: /New (session|chat|task)/i }).first().click();
      await say("second session");
      await page.getByRole("tab", { name: /Context/ }).click();
      await focus.fill("ONLY-FOR-THE-SECOND");
      await page.getByText("first session").first().click();
      await focus.waitFor({ timeout: 20_000 });
      // The other session takes a moment to be drawn; typed text that travels with it would stay.
      for (let tries = 0; tries < 100 && (await focus.inputValue()) !== ""; tries++) await Bun.sleep(100);
      expect(await focus.inputValue()).toBe("");
    } finally {
      await browser.close();
      await client.close();
      await app.stop();
      model.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
}, 90_000);
