// Files and composer in a real browser: go to file, search, edit, delete and undo, `@` and `/`.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { aimockChatRequests, bootAimock, bootApp, inv, seed, waitUntil, withTempHome } from "./wb-helpers.ts";

describe("E2E files and composer", () => {
  test("find, open, edit, delete and point the agent at files with the keyboard", async () => {
    await withTempHome(async (home) => {
      const model = await bootAimock();
      const { app, client } = await bootApp(home);
      const browser = await chromium.launch();
      let created = "";
      try {
        await seed(client, home, model.port);
        // Outside the application home: the Workbench's own folder is not browseable.
        const workspaceDir = (created = await mkdtemp(join(tmpdir(), "cognate-e2e-files-")));
        await inv(client, "workspace.select", { path: workspaceDir });
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });
        await mkdir(join(workspaceDir, "src"), { recursive: true });
        await mkdir(join(workspaceDir, ".claude", "commands"), { recursive: true });
        await writeFile(join(workspaceDir, "src", "long file.ts"), Array.from({ length: 200 }, (_, i) => (i === 149 ? "const needle = 1;" : `// line ${i + 1}`)).join("\n"));
        await writeFile(join(workspaceDir, "notes.txt"), "old\n");
        await writeFile(join(workspaceDir, ".claude", "commands", "review.md"), "---\ndescription: Review a file\n---\nPlease review $ARGUMENTS carefully. hello\n");

        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(app.url);
        const composer = page.getByRole("textbox", { name: /Message or run a task/i });
        await composer.waitFor();
        await waitUntil("composer usable", async () => (await composer.isEnabled()) || undefined);
        const shot = async (name: string) => {
          if (process.env.UI_SHOTS) await page.screenshot({ path: join(process.env.UI_SHOTS, `${name}.png`) });
        };

        // A first session with an answer, to be mentioned later.
        await composer.fill("[[scenario:plain]]");
        await composer.press("Enter");
        await page.getByText("Here is what I found").or(page.getByText("Summary")).first().waitFor();

        // Go to file, then edit and save.
        await composer.focus();
        await page.keyboard.press("Control+p");
        const goTo = page.getByRole("dialog", { name: "Go to file" });
        await goTo.waitFor();
        await page.keyboard.type("notes");
        await goTo.getByRole("option", { name: /notes\.txt/ }).waitFor();
        await page.keyboard.press("Enter");
        const inspector = page.locator("#inspector");
        await inspector.getByRole("button", { name: "Edit", exact: true }).click();
        const editor = inspector.getByRole("textbox", { name: "Edit notes.txt" });
        await editor.fill("new text\n");
        await shot("editing");
        await editor.press("Control+s");
        await waitUntil("saved", async () => (await readFile(join(workspaceDir, "notes.txt"), "utf8")) === "new text\n" || undefined);

        // A change on disk is a conflict that keeps the typed text.
        await inspector.getByRole("button", { name: "Edit", exact: true }).click();
        await editor.fill("mine\n");
        await writeFile(join(workspaceDir, "notes.txt"), "theirs\n");
        await editor.press("Control+s");
        await inspector.getByText(/changed on disk since you opened it/).first().waitFor();
        expect(await editor.inputValue()).toBe("mine\n");
        await shot("conflict");
        await inspector.getByRole("button", { name: "Revert" }).click();

        // Delete from the tree, then undo.
        await inspector.getByText("Explorer", { exact: true }).click();
        const row = inspector.getByRole("treeitem", { name: /notes\.txt/ });
        await row.click({ button: "right" });
        await page.getByRole("menuitem", { name: /^Delete/ }).click();
        await page.getByRole("button", { name: /^Delete$/ }).click();
        await inspector.getByText("Moved notes.txt to the trash.").waitFor();
        await shot("deleted");
        await inspector.getByRole("button", { name: "Undo delete" }).click();
        await inspector.getByRole("treeitem", { name: /notes\.txt/ }).waitFor();
        expect(await readFile(join(workspaceDir, "notes.txt"), "utf8")).toBe("theirs\n");

        // Search in files opens at the line.
        await composer.focus();
        await page.keyboard.press("Control+Shift+F");
        const search = page.getByRole("dialog", { name: "Search in files" });
        await search.waitFor();
        await page.keyboard.type("needle");
        await search.getByRole("option", { name: /const needle/ }).waitFor();
        await shot("search");
        await page.keyboard.press("Enter");
        await inspector.locator(".cv-line.wb-line-hit").waitFor();
        expect(await inspector.locator(".cv-line.wb-line-hit").textContent()).toContain("const needle");

        // `/` list: Escape closes it, a project command expands for reading before it is sent.
        await composer.fill("");
        await composer.pressSequentially("/re");
        const commands = page.getByRole("listbox", { name: "Commands" });
        await commands.getByRole("option", { name: /\/review/ }).waitFor();
        await shot("commands");
        await page.keyboard.press("Escape");
        await commands.waitFor({ state: "detached" });
        expect(await composer.inputValue()).toBe("/re");
        await composer.fill("");
        await composer.pressSequentially("/rev");
        await commands.getByRole("option", { name: /\/review/ }).waitFor();
        await page.keyboard.press("Enter");
        expect(await composer.inputValue()).toBe("/review ");
        const before = (await aimockChatRequests(model.port)).length;
        await composer.pressSequentially("notes.txt");
        await composer.press("Enter");
        await waitUntil("expanded", async () => (await composer.inputValue()) === "Please review notes.txt carefully. hello" || undefined);
        expect((await aimockChatRequests(model.port)).length).toBe(before);

        // `/new` starts another session, from which the first one can be mentioned.
        await composer.fill("/new");
        await page.keyboard.press("Enter");
        await waitUntil("command run", async () => (await composer.inputValue()) === "" || undefined);

        // `@` list: Enter and Tab choose, neither sends; a composing keystroke does nothing.
        await composer.pressSequentially("hello @longf");
        const list = page.getByRole("listbox", { name: "Files and sessions" });
        await list.getByRole("option", { name: "src/long file.ts" }).waitFor();
        await composer.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })));
        expect(await composer.inputValue()).toBe("hello @longf");
        await page.keyboard.press("Enter");
        expect(await composer.inputValue()).toBe('hello @"src/long file.ts" ');
        await composer.pressSequentially("and @");
        await composer.pressSequentially("scenario");
        await list.getByRole("option", { name: /scenario:plain/ }).waitFor();
        await shot("mentions");
        await page.keyboard.press("Tab");
        expect(await composer.inputValue()).toContain("@[session: ");
        expect((await aimockChatRequests(model.port)).length).toBe(before);

        // The mention is sent with the other session's last answer.
        await composer.press("Enter");
        const sent = await waitUntil("request with the quote", async () => {
          const last = (await aimockChatRequests(model.port)).slice(before).at(-1);
          const user = last?.body.messages?.filter((m) => m.role === "user").at(-1)?.content;
          return JSON.stringify(user ?? "").includes("Quoted from session") ? JSON.stringify(user) : undefined;
        });
        expect(sent).toContain("src/long file.ts");
        expect(sent).toContain("> # Summary");
        await page.getByText(/Quoted from session/).first().waitFor();
        await shot("sent");

        // /help lists the commands; 900 px wide still fits the list.
        await composer.fill("/help");
        await page.keyboard.press("Enter");
        const help = page.getByRole("dialog", { name: "Commands and shortcuts" });
        await help.waitFor();
        await shot("help");
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width: 900, height: 800 });
        await composer.fill("");
        await composer.pressSequentially("/");
        await commands.waitFor();
        const box = (await commands.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(900);
        await shot("narrow");
        expect(errors).toEqual([]);
      } finally {
        if (created) await rm(created, { recursive: true, force: true });
        await browser.close();
        await client.close();
        await app.stop();
        await model.stop();
      }
    });
  }, 180_000);
});
