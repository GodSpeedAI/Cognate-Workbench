// In a real browser: rewind the files to a message, undo the rewind, then delete the conversation and
// find it again under "Recently deleted".
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { bootAimock } from "./helpers.ts";
import { bootApp, gitIn, inv, waitUntil, withTempHome } from "./wb-helpers.ts";

describe("E2E rewind files and delete a conversation", () => {
  test("rewind, undo, delete, restore", async () => {
    await withTempHome(async (home) => {
      const base = await mkdtemp(join(tmpdir(), "cognate-e2e-rewind-"));
      const repo = join(base, "project");
      await mkdir(repo);
      await gitIn(repo, ["init", "--initial-branch=main"]);
      await gitIn(repo, ["config", "user.name", "Person"]);
      await gitIn(repo, ["config", "user.email", "person@example.invalid"]);
      await gitIn(repo, ["config", "commit.gpgsign", "false"]);
      await writeFile(join(repo, "greeting.txt"), "hello\n");
      await gitIn(repo, ["add", "-A"]);
      await gitIn(repo, ["commit", "-m", "Start"]);
      const aimock = await bootAimock();
      const { app, client } = await bootApp(home, { executionPosture: "contained" });
      const browser = await chromium.launch();
      const greeting = () => readFile(join(repo, "greeting.txt"), "utf8").catch(() => ""); // absent for a moment while it is replaced
      try {
        await inv(client, "model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });
        await inv(client, "workspace.select", { path: repo });
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(app.url);
        const composer = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
        await composer.fill("[[scenario:plain]] say hello");
        await composer.press("Enter");
        const rewind = page.getByRole("button", { name: "Rewind files to this message" });
        await rewind.waitFor({ state: "attached" });
        await waitUntil("the turn is over", async () => (await page.getByRole("button", { name: /^Stop/ }).count()) === 0 || undefined);
        await writeFile(join(repo, "greeting.txt"), "goodbye\n");

        await rewind.click({ force: true });
        await page.getByRole("dialog").getByRole("button", { name: "Rewind files", exact: true }).click();
        await page.getByText("Files rewound").waitFor();
        expect(await greeting()).toBe("hello\n");
        // Work saved since the rewind is not discarded without asking again.
        const later = join(repo, "later.txt");
        await writeFile(later, "later\n");
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await page.getByRole("button", { name: "Undo anyway", exact: true }).waitFor();
        expect(await readFile(later, "utf8")).toBe("later\n");
        await page.getByRole("button", { name: "Undo anyway", exact: true }).click();
        await waitUntil("the rewind is undone", async () => (await greeting()) === "goodbye\n" || undefined);

        await page.getByRole("button", { name: /^Session actions for .*say hello/ }).click({ force: true });
        await page.getByRole("menuitem", { name: /^Delete / }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Delete conversation", exact: true }).click();
        await page.getByText("Conversation deleted").waitFor();
        await waitUntil("it left the list", async () => (await page.getByRole("button", { name: /^\[\[scenario:plain\]\] say hello/ }).count()) === 0 || undefined);
        // It is under "Recently deleted", and can be brought back.
        await page.getByRole("button", { name: /View options/ }).click();
        await page.getByRole("menuitemradio", { name: "Recently deleted" }).click();
        await page.getByRole("button", { name: /^Session actions for .*say hello/ }).click({ force: true });
        await page.getByRole("menuitem", { name: /^Restore deleted / }).click();
        await waitUntil("restored, it is no longer among the deleted", async () => (await page.getByRole("button", { name: /^Session actions for .*say hello/ }).count()) === 0 || undefined);
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
        await aimock.stop();
        await rm(base, { recursive: true, force: true });
      }
    });
  }, 150_000);
});
