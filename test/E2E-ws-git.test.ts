// J-WS-git-deliver in a real browser: a file changed outside any agent is reviewed, committed and
// pushed to a bare remote from the inspector's Changes tab, and a change request reaches the composer.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { bootApp, gitIn, inv, waitUntil, withTempHome } from "./wb-helpers.ts";

describe("E2E workspace git", () => {
  test("change a file, review it, commit and push", async () => {
    await withTempHome(async (home) => {
      const base = await mkdtemp(join(tmpdir(), "cognate-e2e-git-"));
      const repo = join(base, "project");
      const bare = join(base, "remote.git");
      await mkdir(repo);
      await gitIn(base, ["init", "--bare", "--initial-branch=main", bare]);
      await gitIn(repo, ["init", "--initial-branch=main"]);
      await gitIn(repo, ["config", "user.name", "Person"]);
      await gitIn(repo, ["config", "user.email", "person@example.invalid"]);
      await gitIn(repo, ["config", "commit.gpgsign", "false"]);
      await writeFile(join(repo, "greeting.txt"), "hello\nworld\n");
      await gitIn(repo, ["add", "-A"]);
      await gitIn(repo, ["commit", "-m", "Start"]);
      await gitIn(repo, ["remote", "add", "origin", bare]);
      await gitIn(repo, ["push", "-u", "origin", "main"]);
      const { app, client } = await bootApp(home, { executionPosture: "contained" });
      const browser = await chromium.launch();
      try {
        await inv(client, "model.configure", { providerId: "mock", baseURL: "http://127.0.0.1:59999/v1", protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });
        await inv(client, "workspace.select", { path: repo });
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(app.url);
        const composer = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
        await composer.waitFor();

        // The person changes a file; returning to the tab picks it up.
        await writeFile(join(repo, "greeting.txt"), "hello\nthere\n");
        const inspector = page.getByRole("complementary", { name: "Inspector" });
        await page.getByRole("tab", { name: /Changes/ }).click();
        await inspector.getByRole("button", { name: /greeting\.txt/ }).click();
        const diff = inspector.getByRole("region", { name: "Changes to greeting.txt" });
        await diff.getByText("there", { exact: true }).waitFor();
        await expect(page.getByRole("tab", { name: /Changes/ }).textContent()).resolves.toContain("1");

        // Ask for a change about a line: it lands in the composer, unsent.
        await diff.getByRole("button", { name: "Select line 2" }).last().click();
        await diff.getByRole("button", { name: "Ask for a change" }).click();
        await diff.getByRole("textbox", { name: "What should change" }).fill("Say world again.");
        await diff.getByRole("button", { name: "Add to message" }).click();
        await waitUntil("composer holds the request", async () => {
          const text = await composer.inputValue().catch(async () => (await composer.textContent()) ?? "");
          return (text.includes("greeting.txt") && text.includes("line 2") && text.includes("Say world again.")) || undefined;
        });

        await diff.getByRole("checkbox", { name: "Reviewed" }).check();
        await inspector.getByText("1 of 1 reviewed").waitFor();
        const message = inspector.getByRole("textbox", { name: "Commit message" });
        await message.fill("Greet someone else");
        await message.press("Control+Enter");
        await inspector.getByRole("status").getByText(/Committed .*Greet someone else/).waitFor();
        await inspector.getByText("1 ahead, 0 behind origin/main").waitFor();
        await inspector.getByRole("button", { name: "Push" }).click();
        await inspector.getByRole("status").getByText(/Pushed [0-9a-f]{7} to origin\/main\./).waitFor();
        await inspector.getByText("0 ahead, 0 behind origin/main").waitFor();
        expect((await gitIn(bare, ["log", "-1", "--format=%s", "main"])).trim()).toBe("Greet someone else");

        // With another center view open, asking for a change brings the conversation back.
        await writeFile(join(repo, "greeting.txt"), "hello\nagain\n");
        await inspector.getByRole("button", { name: "Refresh" }).click();
        await page.getByRole("button", { name: "Workbench", exact: true }).first().click();
        await composer.waitFor({ state: "hidden" });
        await diff.getByText("again", { exact: true }).waitFor();
        await diff.getByRole("button", { name: "Ask for a change" }).click();
        await diff.getByRole("textbox", { name: "What should change" }).fill("Once more.");
        await diff.getByRole("button", { name: "Add to message" }).click();
        await composer.waitFor();
        await waitUntil("the draft keeps both requests", async () => {
          const text = await composer.inputValue().catch(async () => (await composer.textContent()) ?? "");
          return (text.includes("Say world again.") && text.includes("Once more.")) || undefined;
        });

        // Discard and undo.
        await writeFile(join(repo, "scratch.txt"), "draft\n");
        await inspector.getByRole("button", { name: "Refresh" }).click();
        await inspector.getByRole("button", { name: /scratch\.txt/ }).click();
        await inspector.getByRole("button", { name: "Discard" }).click();
        await inspector.getByRole("button", { name: "Undo" }).click();
        await inspector.getByRole("button", { name: /scratch\.txt/ }).waitFor();
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
        await rm(base, { recursive: true, force: true });
      }
    });
  }, 120_000);
});
