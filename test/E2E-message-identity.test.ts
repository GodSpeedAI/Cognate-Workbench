// A message keeps the identity it got when the person wrote it, in a real browser: a lost answer does not
// send it twice or call it unsent, a queued message keeps the agent it was written for, and a conversation
// whose history cannot be read shows nothing of another one and takes nothing.
import { mkdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium, type Page, type Route } from "playwright-core";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootHarnessApp, makeFakeHost, type FakeHost } from "./harness-helpers.ts";
import { aimockChatRequests, bootAimock, withTempHome } from "./helpers.ts";
import { waitUntil } from "./wb-helpers.ts";

type Booted = Awaited<ReturnType<typeof bootHarnessApp>>;
type Ctx = Booted & { readonly host: FakeHost; readonly workspaceId: string; readonly received: (text: string) => Promise<number>; readonly launches: () => Promise<number> };

/** The turns each session started with these words. */
async function sessionsGiven(app: Booted["app"], text: string): Promise<string[]> {
  const runs = await app.runtime.service.listRuns(LOCAL_OPERATOR, {});
  return runs.filter((r) => (r.agent === "agent.coding" || r.agent === "agent.harness") && (r.input as { message?: string }).message === text).map((r) => (r.input as { sessionId: string }).sessionId);
}

async function withPage(fn: (page: Page, ctx: Ctx) => Promise<void>) {
  const host = await makeFakeHost();
  const model = await bootAimock();
  await withTempHome(async (home) => {
    const booted = await bootHarnessApp(home, host);
    const { app, client } = booted;
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${model.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" } as never);
    await client.invoke("onboarding.dismiss", { step: "notice" } as never);
    await client.invoke("onboarding.dismiss", { step: "apikey" } as never);
    const { workspaceId } = (await client.invoke("workspace.select", { path: host.workspace } as never)) as unknown as { workspaceId: string };
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(app.url);
      await fn(page, {
        ...booted, host, workspaceId,
        // The turns whose last words from the person are these: what the native agent was asked to do.
        received: async (text) => (await aimockChatRequests(model.port)).filter((r) => {
          const last = (r.body.messages as { role: string; content: unknown }[]).filter((m) => m.role === "user").at(-1);
          return JSON.stringify(last?.content ?? "").includes(text);
        }).length,
        launches: async () => (await readFile(host.log, "utf8").catch(() => "")).split("\n").filter(Boolean).length,
      });
    } finally {
      await browser.close();
      await client.close();
      await app.stop();
    }
  });
  await model.stop();
  await rm(host.dir, { recursive: true, force: true });
}

const composerOf = (page: Page) => page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
async function send(page: Page, text: string, key = "Enter") {
  await composerOf(page).fill(text);
  await composerOf(page).press(key);
}
const finished = (page: Page, turns: number) => page.getByText(/^Took /).nth(turns - 1).waitFor({ timeout: 30_000 });
const startsAgent = (route: Route) => route.request().url().includes("StartRun") && (route.request().postData() ?? "").includes("agent.coding");

describe("E2E a message keeps its identity", () => {
  test("a start whose answer is lost is found again, not called unsent, and nothing passes it meanwhile", async () => {
    await withPage(async (page, ctx) => {
      await send(page, "first words");
      await finished(page, 1);
      let lost = false;
      let answering = false;
      await page.route("**/*", async (route) => {
        const body = route.request().postData() ?? "";
        if (body.includes("session.turn.find") && !answering) return route.abort();
        if (!lost && startsAgent(route)) {
          lost = true;
          await route.fetch(); // the server takes it; the page never hears
          return route.abort();
        }
        await route.fallback();
      });
      await send(page, "lost on the way");
      await page.getByText(/not known whether your message was sent/).waitFor({ timeout: 20_000 });
      await send(page, "written meanwhile");
      await Bun.sleep(2_000);
      expect(await ctx.received("written meanwhile")).toBe(0);
      expect(await composerOf(page).inputValue()).toBe("");
      answering = true;
      await waitUntil("the next one sent", async () => (await ctx.received("written meanwhile")) === 1 || undefined, 30_000);
      await finished(page, 3);
      expect((await sessionsGiven(ctx.app, "lost on the way")).length).toBe(1);
      expect(await composerOf(page).inputValue()).toBe("");
      expect(await page.locator(".messages").getByText("lost on the way", { exact: true }).count()).toBe(1);
    });
  }, 120_000);

  test("words the server says started nothing go again as a new message, and the old one can never start", async () => {
    await withPage(async (page, ctx) => {
      await send(page, "first words");
      await finished(page, 1);
      let dropping = 0;
      await page.route("**/*", (route) => (dropping > 0 && startsAgent(route) ? (dropping--, route.abort()) : route.fallback()));
      const ids = async () => (await ctx.app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" })).map((r) => (r.input as { message: string; messageId: string }));
      const sent: string[] = [];
      page.on("request", (request) => {
        const id = /messageId\W+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/.exec(request.postData() ?? "")?.[1];
        if (id && request.url().includes("StartRun")) sent.push(id);
      });
      dropping = 1;
      await send(page, "never arrived");
      await page.getByText(/Your message was not sent/).waitFor({ timeout: 20_000 });
      expect(await composerOf(page).inputValue()).toBe("never arrived");
      await composerOf(page).press("Enter");
      await waitUntil("sent", async () => (await ids()).some((i) => i.message === "never arrived") || undefined, 20_000);
      expect(sent.length).toBe(2);
      expect(sent[1]).not.toBe(sent[0]!);
      const { sessionId, workspaceId } = (await ctx.app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" }))[0]!.input as { sessionId: string; workspaceId: string };
      const late = ctx.client.startRun("agent.coding", { sessionId, workspaceId, message: "never arrived", writtenFor: "native", messageId: sent[0]! } as never, { idempotencyKey: sent[0]!, correlationId: `session:${sessionId}` });
      await expect(late).rejects.toThrow(/Your message was not sent/);
      await finished(page, 2);
      dropping = 1;
      await send(page, "to be edited");
      await page.getByText(/Your message was not sent/).waitFor({ timeout: 20_000 });
      await waitUntil("back", async () => (await composerOf(page).inputValue()) === "to be edited" || undefined);
      await send(page, "to be edited, and edited");
      await waitUntil("sent", async () => (await ids()).some((i) => i.message === "to be edited, and edited") || undefined, 20_000);
      expect(sent.length).toBe(4);
      expect(sent[3]).not.toBe(sent[2]!);
    });
  }, 120_000);

  test("a message queued for the native agent never reaches a CLI, also from a page that was not told of any binding", async () => {
    await withPage(async (page, ctx) => {
      await page.route("**/*", (route) => (route.request().postData()?.includes("session-harness-bindings") ? route.abort() : route.fallback()));
      await page.reload();
      await composerOf(page).waitFor();
      await send(page, "first words");
      await finished(page, 1);
      const [run] = await ctx.app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" });
      const sessionId = (run!.input as { sessionId: string }).sessionId;
      await send(page, "[[scenario:interrupt]]");
      await page.getByText("Working on a long task").waitFor({ timeout: 20_000 });
      await send(page, "queued for the native agent"); // Enter queues, by default
      await page.getByText(/^Queued —/).first().waitFor({ state: "attached" });
      await page.getByRole("button", { name: "New session", exact: true }).first().click();
      await waitUntil("the run over", async () => (await ctx.app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" })).every((r) => r.status !== "running") || undefined, 60_000);
      await ctx.client.invoke("session.harness.bind", { sessionId, harnessId: "claude" } as never);
      const before = await ctx.launches();
      await page.getByRole("tree", { name: "Sessions" }).getByText(/first words/).first().click();
      await page.getByText(/this session now uses Claude Code/).waitFor({ timeout: 30_000 });
      await waitUntil("back", async () => (await composerOf(page).inputValue()) === "queued for the native agent" || undefined);
      expect(await ctx.launches()).toBe(before);
      expect(await ctx.received("queued for the native agent")).toBe(0);
    });
  }, 150_000);

  test("what is written while a new session is being made goes to it and never to the one left behind", async () => {
    await withPage(async (page, ctx) => {
      await send(page, "words of the old one");
      await finished(page, 1);
      const [old] = await sessionsGiven(ctx.app, "words of the old one");
      let held: Route | undefined;
      await page.route("**/*", async (route) => {
        if (!held && route.request().postData()?.includes("session.create")) held = route;
        else await route.fallback();
      });
      await composerOf(page).fill("unsent in the old one");
      await page.getByRole("button", { name: /^New session/i }).first().click();
      await waitUntil("creating", async () => held !== undefined || undefined);
      // The page is the new session's already: its own empty conversation and box.
      expect(await page.locator(".messages").getByText("words of the old one").count()).toBe(0);
      expect(await composerOf(page).inputValue()).toBe("");
      await send(page, "for the new one");
      await Bun.sleep(1_000);
      expect(await sessionsGiven(ctx.app, "for the new one")).toEqual([]);
      await held!.continue();
      await waitUntil("sent", async () => (await sessionsGiven(ctx.app, "for the new one")).length === 1 || undefined, 30_000);
      expect((await sessionsGiven(ctx.app, "for the new one"))[0]).not.toBe(old);
      await finished(page, 1);
      await page.getByRole("tree", { name: "Sessions" }).getByText(/words of the old one/).first().click();
      await page.locator(".messages").getByText("words of the old one", { exact: true }).waitFor();
      expect(await composerOf(page).inputValue()).toBe("unsent in the old one");
    });
  }, 120_000);

  test("when the new session cannot be made the words stay in its box, and Try again sends nothing anywhere else", async () => {
    await withPage(async (page, ctx) => {
      await send(page, "words of the old one");
      await finished(page, 1);
      const [old] = await sessionsGiven(ctx.app, "words of the old one");
      let failing = true;
      let held: Route | undefined;
      await page.route("**/*", async (route) => {
        if (!failing || !route.request().postData()?.includes("session.create")) return route.fallback();
        if (!held) held = route;
        else await route.abort();
      });
      await page.getByRole("button", { name: /^New session/i }).first().click();
      await waitUntil("creating", async () => held !== undefined || undefined);
      await send(page, "for the new one");
      await held!.abort();
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 20_000 });
      await waitUntil("back", async () => (await composerOf(page).inputValue()) === "for the new one" || undefined);
      await composerOf(page).press("Enter");
      await Bun.sleep(1_000);
      expect(await composerOf(page).inputValue()).toBe("for the new one");
      expect(await page.locator(".messages").getByText("words of the old one").count()).toBe(0);
      expect(await sessionsGiven(ctx.app, "for the new one")).toEqual([]);
      failing = false;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByRole("button", { name: "Try again" }).waitFor({ state: "detached", timeout: 20_000 });
      await composerOf(page).press("Enter");
      await waitUntil("sent", async () => (await sessionsGiven(ctx.app, "for the new one")).length === 1 || undefined, 30_000);
      expect((await sessionsGiven(ctx.app, "for the new one"))[0]).not.toBe(old);
      expect(await sessionsGiven(ctx.app, "words of the old one")).toEqual([old!]);
    });
  }, 120_000);

  test("a new session that could not be made in one workspace leaves nothing on the next one's page", async () => {
    await withPage(async (page, ctx) => {
      const other = join(ctx.host.dir, "other-project");
      await mkdir(other);
      await ctx.client.invoke("workspace.select", { path: other } as never);
      await ctx.client.invoke("workspace.select", { path: ctx.host.workspace } as never);
      await page.reload();
      await composerOf(page).waitFor();
      let failing = true;
      await page.route("**/*", (route) => (failing && route.request().postData()?.includes("session.create") ? route.abort() : route.fallback()));
      await page.getByRole("button", { name: "New session", exact: true }).first().click();
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 20_000 });
      await composerOf(page).fill("confidential words of the first");
      failing = false;
      await page.getByRole("button", { name: "New session in other-project" }).dispatchEvent("click"); // shown on hover only
      await page.getByRole("button", { name: "Try again" }).waitFor({ state: "detached", timeout: 20_000 });
      await Bun.sleep(1_000);
      expect(await composerOf(page).inputValue()).toBe("");
      await page.getByRole("button", { name: `New session in ${basename(ctx.host.workspace)}` }).dispatchEvent("click");
      await waitUntil("its own page again", async () => (await composerOf(page).inputValue()) === "confidential words of the first" || undefined);
    });
  }, 120_000);

  test("a first message still creating its session does not take the page of a session asked for after it", async () => {
    await withPage(async (page, ctx) => {
      const held: Route[] = [];
      await page.route("**/*", async (route) => {
        if (held.length < 2 && route.request().postData()?.includes("session.create")) held.push(route);
        else await route.fallback();
      });
      await send(page, "the first hero message");
      await waitUntil("creating", async () => held.length === 1 || undefined);
      await page.getByRole("button", { name: "New session", exact: true }).first().click();
      await waitUntil("creating another", async () => held.length === 2 || undefined, 10_000);
      await composerOf(page).fill("typed on the new page");
      await held[0]!.continue();
      await waitUntil("the first one sent", async () => (await sessionsGiven(ctx.app, "the first hero message")).length === 1 || undefined, 30_000);
      await Bun.sleep(1_000);
      expect(await composerOf(page).inputValue()).toBe("typed on the new page");
      expect(await page.locator(".messages").getByText("the first hero message").count()).toBe(0);
      await held[1]!.continue();
      await Bun.sleep(1_000);
      expect(await composerOf(page).inputValue()).toBe("typed on the new page");
      await composerOf(page).press("Enter");
      await waitUntil("sent", async () => (await sessionsGiven(ctx.app, "typed on the new page")).length === 1 || undefined, 30_000);
      expect((await sessionsGiven(ctx.app, "typed on the new page"))[0]).not.toBe((await sessionsGiven(ctx.app, "the first hero message"))[0]);
    });
  }, 120_000);

  test("a second message sent while the first one's session is being made waits for its turn", async () => {
    await withPage(async (page, ctx) => {
      let held: Route | undefined;
      await page.route("**/*", async (route) => {
        if (!held && route.request().postData()?.includes("session.create")) held = route;
        else await route.fallback();
      });
      await send(page, "[[scenario:interrupt]]");
      await waitUntil("creating", async () => held !== undefined || undefined);
      await send(page, "the second one");
      await Bun.sleep(1_000);
      expect(await sessionsGiven(ctx.app, "the second one")).toEqual([]);
      await held!.continue();
      await page.getByText("Working on a long task").waitFor({ timeout: 20_000 });
      await Bun.sleep(1_000);
      expect(await sessionsGiven(ctx.app, "the second one")).toEqual([]);
      await waitUntil("sent", async () => (await sessionsGiven(ctx.app, "the second one")).length === 1 || undefined, 60_000);
      expect(await sessionsGiven(ctx.app, "the second one")).toEqual(await sessionsGiven(ctx.app, "[[scenario:interrupt]]"));
      const runs = await ctx.app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" });
      expect(runs.length).toBe(2);
    });
  }, 150_000);

  test("a conversation whose history cannot be read shows nothing of another one and takes nothing", async () => {
    await withPage(async (page, ctx) => {
      await send(page, "words of the first");
      await finished(page, 1);
      await page.getByRole("button", { name: "New session", exact: true }).first().click();
      await page.locator(".messages").getByText("words of the first", { exact: true }).waitFor({ state: "detached" });
      await send(page, "words of the second");
      await finished(page, 1);
      let failing = true;
      await page.route("**/*", (route) => (failing && route.request().postData()?.includes("session.history") ? route.abort() : route.fallback()));
      await page.getByRole("tree", { name: "Sessions" }).getByText(/words of the first/).first().click();
      await page.getByText(/This conversation could not be loaded/).waitFor({ timeout: 20_000 });
      expect(await page.locator(".messages").getByText("words of the second", { exact: true }).count()).toBe(0);
      await send(page, "into the unknown");
      await Bun.sleep(1_000);
      expect(await composerOf(page).inputValue()).toBe("into the unknown");
      expect(await ctx.received("into the unknown")).toBe(0);
      failing = false;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.locator(".messages").getByText("words of the first", { exact: true }).waitFor({ timeout: 20_000 });
      await composerOf(page).press("Enter");
      await waitUntil("sent", async () => (await ctx.received("into the unknown")) === 1 || undefined, 30_000);
    });
  }, 120_000);
});
