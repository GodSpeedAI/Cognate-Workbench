// In a real browser: a message sent right after changing the agent runs on the new agent, a failure
// is told once, and the conversation stays at its end unless the person scrolls up.
import { rm } from "node:fs/promises";
import { expect, test } from "bun:test";
import { chromium, type Route } from "playwright-core";
import { bootHarnessApp, makeFakeHost } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";
import { turnShown } from "./support/turn-shown.ts";

test("agent change, failure and scrolling", async () => {
  const host = await makeFakeHost();
  await withTempHome(async (home) => {
    const { app, client } = await bootHarnessApp(home, host);
    await client.invoke("workspace.select", { path: host.workspace } as never);
    for (const step of ["notice", "apikey"]) await client.invoke("onboarding.dismiss", { step } as never);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 640 } });
      await page.goto(app.url);
      const pick = async (name: string) => {
        await page.getByRole("button", { name: /^Agent: / }).click();
        await page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
        await page.keyboard.press("Escape");
      };
      const send = async (text: string) => {
        const composer = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
        await composer.fill(text);
        await composer.press("Enter");
      };
      const fromEnd = () => page.locator(".messages").evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);
      await pick("OpenCode");
      await send(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n\n"));
      await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
      await page.getByText(/^Took /).first().waitFor({ timeout: 20_000 });
      expect(await fromEnd()).toBeLessThan(5);

      // A part that grows, and a scroll event that comes late, are not the person scrolling away.
      const grown = await page.locator(".messages").evaluate(async (e) => {
        const frames = async () => { for (let i = 0; i < 3; i += 1) await new Promise((done) => requestAnimationFrame(done)); };
        const part = e.lastElementChild as HTMLElement;
        const from: number[] = [];
        part.style.paddingBottom = "300px";
        await frames();
        from.push(e.scrollHeight - e.scrollTop - e.clientHeight);
        part.style.paddingBottom = "600px";
        e.dispatchEvent(new Event("scroll"));
        await frames();
        from.push(e.scrollHeight - e.scrollTop - e.clientHeight);
        part.style.paddingBottom = "";
        await frames();
        return from;
      });
      expect(Math.max(...grown)).toBeLessThan(5);

      await page.locator(".messages").evaluate((e) => { e.scrollTop = 0; });
      await page.getByRole("button", { name: "Jump to latest" }).click();
      expect(await fromEnd()).toBeLessThan(5);

      // An approval in a short window: the details scroll and the buttons stay in view.
      await page.setViewportSize({ width: 1200, height: 420 });
      await send("please ask then edit hello.txt");
      const allow = page.getByRole("button", { name: "Allow once" });
      await allow.waitFor({ timeout: 20_000 });
      const box = (await allow.boundingBox())!;
      expect(box.y).toBeGreaterThan(0);
      expect(box.y + box.height).toBeLessThanOrEqual(420);
      await allow.click();
      await turnShown(app, page, "Done.");
      await page.setViewportSize({ width: 1200, height: 640 });

      // Unsent words wait in their own session.
      const box2 = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
      await box2.fill("half a thought");
      await page.getByRole("button", { name: /new session/i }).first().click();
      await page.waitForFunction(() => ![...document.querySelectorAll("textarea")].some((t) => t.value === "half a thought"));
      await page.getByRole("tree", { name: "Sessions" }).getByText(/^line 0/).first().click();
      await page.waitForFunction(() => [...document.querySelectorAll("textarea")].some((t) => t.value === "half a thought"));

      // A session whose history is still coming keeps its composer: an open menu stays open.
      await page.getByRole("button", { name: /new session/i }).first().click();
      await page.getByText("Looking at it.").first().waitFor({ state: "detached" });
      const slow = async (route: Route) => {
        if (route.request().postData()?.includes("session.history")) await Bun.sleep(1500);
        await route.fallback();
      };
      await page.route("**/*", slow);
      await page.getByRole("tree", { name: "Sessions" }).getByText(/^line 0/).first().click();
      await page.getByRole("button", { name: /^Agent: / }).click();
      await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
      expect(await page.getByRole("menu", { name: "Agent" }).count()).toBe(1);
      await page.keyboard.press("Escape");
      await page.unroute("**/*", slow);

      let held = 0;
      await page.route("**/*", async (route) => {
        if (route.request().postDataBuffer()?.includes("session.harness.bind")) { held += 1; await Bun.sleep(1500); }
        await route.continue();
      });
      await pick("Codex");
      expect(await page.getByRole("button", { name: /^Agent: Codex/ }).count()).toBe(1);
      await send("authfail please");
      await page.getByText("This turn failed").waitFor({ timeout: 20_000 });
      expect(held).toBeGreaterThan(0);
      expect(await page.locator(".failure-block").textContent()).toContain("Codex");
      expect(await page.locator(".conversation-group").count()).toBe(0);
      expect(await fromEnd()).toBeLessThan(5);
    } finally {
      await browser.close();
      await client.close();
      await app.stop();
    }
  });
  await rm(host.dir, { recursive: true, force: true });
}, 90_000);
