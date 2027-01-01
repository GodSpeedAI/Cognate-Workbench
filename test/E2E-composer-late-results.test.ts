// Something that was asked for earlier and arrives late belongs where it was asked for, and never
// replaces what the person has typed since. Each request is held until the person has moved on.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_COMMAND_DIRS } from "../src/ui/composer/text.ts";
import { describe, expect, test } from "bun:test";
import { chromium, type Page, type Route } from "playwright-core";
import { bootHarnessApp, makeFakeHost } from "./harness-helpers.ts";
import { aimockChatRequests, bootAimock, bootApp, inv, seed, waitUntil, withTempHome } from "./wb-helpers.ts";

/** Hold the next request that carries `capability` until `release` is called. */
// It stays in place afterwards and passes everything on: a request made just as it is taken away never gets through.
async function hold(page: Page, capability: string) {
  let held: Route | undefined;
  const handler = async (route: Route) => {
    if (!held && route.request().postData()?.includes(capability)) held = route;
    else await route.fallback();
  };
  await page.route("**/*", handler);
  return {
    refuse: async () => {
      await held!.abort();
    },
    arrived: () => waitUntil(`${capability} requested`, async () => held !== undefined || undefined)
      .catch(async (error: Error) => { throw new Error(`${error.message}; the box has ${JSON.stringify(await page.locator("textarea").first().inputValue())}, the page ${JSON.stringify((await page.locator("body").innerText()).slice(-600))}`); }),
    release: async () => {
      await held!.continue();
    },
  };
}

describe("E2E late results", () => {
  test("a new session, a session quote and a project command keep to their own draft", async () => {
    await withTempHome(async (home) => {
      const model = await bootAimock();
      const { app, client } = await bootApp(home);
      const browser = await chromium.launch();
      let dir = "";
      try {
        await seed(client, home, model.port);
        dir = await mkdtemp(join(tmpdir(), "cognate-late-"));
        await mkdir(join(dir, ".claude", "commands"), { recursive: true });
        await writeFile(join(dir, ".claude", "commands", "review.md"), "Please review $ARGUMENTS.\n");
        await writeFile(join(dir, "notes.txt"), "n\n");
        await writeFile(join(dir, ".claude", "commands", "plain.md"), "Do the plain thing.\n");
        await inv(client, "workspace.select", { path: dir });
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });

        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.goto(app.url);
        const composer = page.getByRole("textbox", { name: /Message or run a task/i });
        await composer.waitFor();
        await waitUntil("composer usable", async () => (await composer.isEnabled()) || undefined);
        const value = () => composer.inputValue();
        const becomes = (what: string, text: string) => waitUntil(what, async () => (await value()) === text || undefined)
          .catch(async (error: Error) => { throw new Error(`${error.message}; the box has ${JSON.stringify(await value())}, the page ${JSON.stringify((await page.locator("body").innerText()).slice(-600))}`); });
        await composer.fill("[[scenario:plain]]");
        await composer.press("Enter");
        await page.getByText("Here is what I found").first().waitFor();

        // Words typed while the new session is being made arrive in it.
        const creating = await hold(page, "session.create");
        await composer.fill("/new");
        // The Send button and the keyboard must treat the command alike.
        await page.getByRole("button", { name: "Send message" }).click();
        await creating.arrived();
        await composer.pressSequentially("typed meanwhile @note");
        await creating.release();
        await page.getByText("Start a session").first().waitFor();
        await becomes("words carried", "typed meanwhile @note");
        // And they are live there: the mention they end in is still being offered.
        await page.getByRole("option", { name: "notes.txt" }).waitFor();
        await composer.pressSequentially(" and after");
        expect(await value()).toBe("typed meanwhile @note and after");
        await composer.fill("[[scenario:plain]] second");
        await composer.press("Enter");
        await page.getByText("Here is what I found").first().waitFor();
        let sent = (await aimockChatRequests(model.port)).length;

        // A project command that loads late does not replace a newer draft.
        await composer.fill("/review notes");
        const loading = await hold(page, "workspace.files.list");
        await composer.press("Enter");
        await loading.arrived();
        await composer.pressSequentially("something else");
        await loading.release();
        await waitUntil("command handled", async () => (await value()).includes("/review notes") || (await value()).includes("Please review") || undefined);
        expect(await value()).toBe("Please review notes.\nsomething else");

        // A command that arrives while the next session is still being made stays where it was given.
        await composer.fill("/review later");
        const reading = await hold(page, "workspace.files.list");
        await composer.press("Enter");
        await reading.arrived();
        const making = await hold(page, "session.create");
        await composer.pressSequentially("/new");
        await page.keyboard.press("Enter");
        await making.arrived();
        await composer.pressSequentially("for the next one");
        // The last request of the command load: once the page has its answer, the text has been written.
        const read = page.waitForResponse((response) => response.request().postData()?.includes(PROJECT_COMMAND_DIRS.at(-1)!) ?? false);
        await reading.release();
        await (await read).finished();
        await page.evaluate(() => new Promise((done) => setTimeout(done)));
        await making.release();
        await page.getByText("Start a session").first().waitFor();
        await becomes("only what was typed since", "for the next one");
        const left = page.getByRole("complementary", { name: "Sidebar" });
        await left.getByText("[[scenario:plain]] second").click();
        await becomes("the command stayed", "Please review later.");

        // The session made just now is empty and would be reused, so it gets a message of its own.
        await composer.fill("");
        // Listed, it is the one opened here; otherwise another is made and the later /new finds this one empty.
        await left.getByRole("treeitem", { name: /New Session/ }).first().waitFor();
        await page.getByRole("button", { name: "New session", exact: true }).first().click();
        await page.getByText("Start a session").first().waitFor();
        await composer.fill("[[scenario:plain]] third");
        await composer.press("Enter");
        await page.getByText("Here is what I found").first().waitFor();
        sent = (await aimockChatRequests(model.port)).length;

        // A command given while a session is being made, and arriving after it, shows up there.
        await composer.fill("/new");
        const next = await hold(page, "session.create");
        await page.keyboard.press("Enter");
        await next.arrived();
        const slow = await hold(page, "workspace.files.list");
        await composer.pressSequentially("/review soon");
        await composer.press("Enter");
        await slow.arrived();
        await next.release();
        await page.getByText("Start a session").first().waitFor();
        await slow.release();
        await becomes("the command reached the new session", "Please review soon.");
        await composer.fill("");

        // Choosing a command keeps what already follows it.
        await composer.fill("/plain retain this");
        await composer.press("Home");
        for (let i = 0; i < "/plain".length; i++) await composer.press("ArrowRight");
        await page.getByRole("option", { name: /\/plain/ }).waitFor()
          .catch(async (error: Error) => { throw new Error(`${error.message}; the box has ${JSON.stringify(await composer.evaluate((t: HTMLTextAreaElement) => [t.value, t.selectionStart, document.activeElement === t]))}, the page ${JSON.stringify((await page.locator("body").innerText()).slice(-600))}`); });
        await composer.press("Enter");
        await becomes("suffix kept", "Do the plain thing.\n\nretain this");

        // Files found for an earlier query are not offered for a later one.
        await composer.fill("");
        await composer.pressSequentially("@note");
        const note = page.getByRole("option", { name: "notes.txt" });
        await note.waitFor();
        const searching = await hold(page, "workspace.files.search");
        await composer.pressSequentially("zz");
        await searching.arrived();
        expect(await note.count()).toBe(0);
        await searching.release();
        await composer.fill("");
        await left.getByText("[[scenario:plain]] second").click();
        // Until its history is here a conversation takes nothing, and the next request held is to be the quote's.
        await page.locator(".messages").getByText("[[scenario:plain]] second").first().waitFor();

        // A session quote that arrives after moving on goes to the session it was written in.
        await composer.fill("");
        await composer.pressSequentially("compare @scen");
        await page.getByRole("option", { name: /scenario:plain/ }).first().waitFor();
        await page.keyboard.press("Enter");
        const quoting = await hold(page, "session.history");
        await composer.press("Enter");
        await quoting.arrived();
        const sidebar = page.getByRole("complementary", { name: "Sidebar" });
        await sidebar.getByText("[[scenario:plain]]", { exact: true }).click();
        await page.getByText("Here is what I found").first().waitFor();
        await composer.pressSequentially("other draft");
        await quoting.release();
        await waitUntil("sent", async () => (await aimockChatRequests(model.port)).length > sent || undefined);
        expect(await value()).toBe("other draft");
        await sidebar.getByText("[[scenario:plain]] second").click();
        await becomes("nothing left behind", "");
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
        await browser.close();
        await client.close();
        await app.stop();
        await model.stop();
      }
    });
  }, 120_000);

  test("a message sent while the session is being made goes to it, and only to it", async () => {
    await withTempHome(async (home) => {
      const model = await bootAimock();
      const { app, client } = await bootApp(home);
      const browser = await chromium.launch();
      const dir = await mkdtemp(join(tmpdir(), "cognate-new-send-"));
      try {
        await seed(client, home, model.port);
        await inv(client, "workspace.select", { path: dir });
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.goto(app.url);
        const composer = page.getByRole("textbox", { name: /Message or run a task/i });
        await composer.waitFor();
        await waitUntil("composer usable", async () => (await composer.isEnabled()) || undefined);
        const sidebar = page.getByRole("complementary", { name: "Sidebar" });
        const carrying = async (text: string) => (await aimockChatRequests(model.port)).map((r) => JSON.stringify(r.body.messages)).filter((r) => r.includes(text));
        const answered = () => page.getByText("Here is what I found").first().waitFor();
        const create = async () => {
          const creating = await hold(page, "session.create");
          await composer.fill("/new");
          await composer.press("Enter");
          await creating.arrived();
          return creating;
        };

        await composer.fill("[[scenario:plain]] aye");
        await composer.press("Enter");
        await answered();
        const creating = await create();
        await composer.fill("[[scenario:plain]] bee");
        await composer.press("Enter");
        await waitUntil("box emptied", async () => (await composer.inputValue()) === "" || undefined);
        await creating.release();
        await answered();
        await waitUntil("sent", async () => (await carrying("] bee")).length > 0 || undefined);
        expect((await carrying("] bee")).every((row) => !row.includes("] aye"))).toBe(true);
        // Once: no request has it twice.
        expect((await carrying("] bee")).every((row) => row.split("] bee").length === 2)).toBe(true);
        expect(await page.getByText("[[scenario:plain]] bee", { exact: true }).locator("visible=true").count()).toBeGreaterThan(0);
        await sidebar.getByText("[[scenario:plain]] aye").click();
        // aye's own words, not an answer left on screen from bee.
        await page.locator(".messages").getByText("[[scenario:plain]] aye").waitFor();
        expect(await page.locator(".messages").getByText("[[scenario:plain]] bee").count()).toBe(0);

        // Where no session comes of it, the words are not sent anywhere.
        const refused = await create();
        await composer.fill("[[scenario:plain]] sea");
        await composer.press("Enter");
        await refused.refuse();
        await waitUntil("words returned", async () => (await composer.inputValue()) === "[[scenario:plain]] sea" || undefined);
        expect(await carrying("] sea")).toEqual([]);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
        await model.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }, 120_000);

  test("a follow-up waits for the session it was written in", async () => {
    await withTempHome(async (home) => {
      const model = await bootAimock();
      const { app, client } = await bootApp(home);
      const browser = await chromium.launch();
      const dir = await mkdtemp(join(tmpdir(), "cognate-queue-"));
      try {
        await seed(client, home, model.port);
        await inv(client, "workspace.select", { path: dir });
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.goto(app.url);
        const composer = page.getByRole("textbox", { name: /Message or run a task/i });
        await composer.waitFor();
        await waitUntil("composer usable", async () => (await composer.isEnabled()) || undefined);
        const sidebar = page.getByRole("complementary", { name: "Sidebar" });
        const asked = async (text: string) => (await aimockChatRequests(model.port)).filter((r) => JSON.stringify(r).includes(text)).length;

        await composer.fill("[[scenario:plain]] bee");
        await composer.press("Enter");
        await page.getByText("Here is what I found").first().waitFor();
        await page.getByRole("button", { name: /new session/i }).first().click();
        await page.getByText("Start a session").first().waitFor();
        await composer.fill("[[scenario:wp23-handoff-slow]] aye");
        await composer.press("Enter");
        const stop = page.getByRole("button", { name: /^Stop/ });
        await stop.waitFor();

        // One message parked, and one steered whose write is still on its way when the person leaves.
        await composer.fill("[[scenario:plain]] parked");
        await composer.press("Enter");
        await page.locator(".composer-queued-text").waitFor({ state: "attached" });
        const steering = await hold(page, "steer.put");
        await composer.fill("[[scenario:plain]] steered");
        await composer.press("Control+Enter");
        await steering.arrived();
        await sidebar.getByText("[[scenario:plain]] bee").click();
        await page.getByText("Here is what I found").first().waitFor();
        await steering.refuse();
        // Neither is shown here as waiting to be sent from this session.
        expect(await page.locator(".composer-queued-text").count()).toBe(0);
        // A turn of bee's own goes through, and nothing of aye's came with it.
        await composer.fill("[[scenario:plain]] more bee");
        await composer.press("Enter");
        await page.getByText("[[scenario:plain]] more bee").first().waitFor();
        expect(await page.getByText(/\] (parked|steered)/).count()).toBe(0);

        // Back where they were written, they are sent. The runs of one folder take turns.
        await sidebar.getByText("[[scenario:wp23-handoff-slow]] aye").click();
        await stop.click();
        // Whether the steered one got there is not known, so it is not sent on by itself: the person says so.
        await page.getByRole("button", { name: /send again/i }).first().click();
        const carrying = async () => (await aimockChatRequests(model.port)).map((r) => JSON.stringify(r.body.messages)).filter((r) => /\] (parked|steered)/.test(r));
        await waitUntil("both sent from aye", async () => {
          const rows = (await carrying()).join();
          return (rows.includes("] parked") && rows.includes("] steered")) || undefined;
        }, 60_000);
        // Each request carries its whole conversation: these were aye's, never bee's.
        expect((await carrying()).every((row) => row.includes("] aye") && !row.includes("] bee"))).toBe(true);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
        await model.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }, 120_000);

  // The message cannot be sent at all: its words go back to the new-session box, not to the one now open.
  test("a first message that fails late leaves the open session's draft alone", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      const browser = await chromium.launch();
      try {
        await client.invoke("workspace.select", { path: host.workspace } as never);
        for (const step of ["notice", "apikey"]) await client.invoke("onboarding.dismiss", { step } as never);
        const open = async () => {
          const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
          await page.goto(app.url);
          const composer = page.getByRole("textbox", { name: /Message or run a task/i });
          await composer.waitFor();
          const pick = async (name: string) => {
            await page.getByRole("button", { name: /^Agent: / }).click();
            await page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
            await page.keyboard.press("Escape");
          };
          await page.getByRole("button", { name: /^Agent: / }).waitFor();
          return { page, composer, pick };
        };
        const first = await open();
        await first.pick("OpenCode");
        await first.composer.fill("alpha words");
        await first.composer.press("Enter");
        await first.page.getByText("Looking at it.").first().waitFor();
        await first.page.close();

        const { page, composer, pick } = await open();
        await pick("Codex");
        await composer.pressSequentially("compare @alpha");
        await page.getByRole("option", { name: /alpha words/ }).waitFor();
        await page.keyboard.press("Enter");
        const quoting = await hold(page, "session.history");
        await composer.press("Enter");
        await quoting.arrived();
        await page.getByRole("tree", { name: "Sessions" }).getByText("alpha words").first().click();
        await page.getByText("Looking at it.").first().waitFor();
        await composer.pressSequentially("other draft");
        let refused = 0;
        await page.route("**/*", async (route) => {
          if (route.request().postData()?.includes("session.harness.bind")) {
            refused += 1;
            await route.abort();
          } else await route.fallback();
        });
        await quoting.release();
        await waitUntil("bind refused", async () => refused > 0 || undefined);
        await page.unroute("**/*");
        await page.getByRole("alert").first().waitFor(); // the failure has been handled
        expect(await composer.inputValue()).toBe("other draft");
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
      }
    });
    await rm(host.dir, { recursive: true, force: true });
  }, 120_000);

  test("what is written after a message that is still being prepared goes after it", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      const browser = await chromium.launch();
      try {
        await client.invoke("workspace.select", { path: host.workspace } as never);
        for (const step of ["notice", "apikey"]) await client.invoke("onboarding.dismiss", { step } as never);
        const open = async () => {
          const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
          await page.goto(app.url);
          const composer = page.getByRole("textbox", { name: /Message or run a task/i });
          await composer.waitFor();
          const pick = async (name: string) => {
            await page.getByRole("button", { name: /^Agent: / }).click();
            await page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
            await page.keyboard.press("Escape");
          };
          await page.getByRole("button", { name: /^Agent: / }).waitFor();
          return { page, composer, pick };
        };
        const first = await open();
        await first.pick("OpenCode");
        await first.composer.fill("alpha words");
        await first.composer.press("Enter");
        await first.page.getByText("Looking at it.").first().waitFor();
        await first.page.close();

        const { page, composer, pick } = await open();
        await pick("Codex");
        await composer.pressSequentially("compare @alpha");
        await page.getByRole("option", { name: /alpha words/ }).waitFor();
        await page.keyboard.press("Enter");
        const quoting = await hold(page, "session.history");
        await composer.press("Enter");
        await quoting.arrived();
        await composer.fill("the second message");
        await composer.press("Enter");
        await Bun.sleep(1000);
        expect(await page.getByText("the second message", { exact: true }).count()).toBe(0);
        await quoting.release();
        const second = page.getByText("the second message", { exact: true }).last();
        await second.waitFor();
        // A row is replaced when it moves from the queue into the conversation, so it may be gone when it is measured.
        const [firstAt, secondAt] = await waitUntil("both messages in place", async () => {
          const boxes = await Promise.all([page.getByText(/^compare /).last(), second].map((row) => row.boundingBox({ timeout: 1000 }).catch(() => null)));
          return boxes[0] && boxes[1] ? [boxes[0].y, boxes[1].y] as const : undefined;
        });
        expect(secondAt).toBeGreaterThan(firstAt);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
      }
    });
    await rm(host.dir, { recursive: true, force: true });
  }, 120_000);
});
