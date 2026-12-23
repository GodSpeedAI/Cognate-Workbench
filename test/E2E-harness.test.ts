// U5 agent-harness UX in a real browser with the fake CLIs from test/fixtures/harness on PATH:
// Settings -> Agents lists them, a session is bound to the fake `claude` from the composer's Agent
// chip, a turn streams text + a tool call + an approval in the ApprovalBar, approve and deny both
// finish, and an auth failure shows the CLI's sign-in hint.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium, type Page, type Route } from "playwright-core";
import { bootHarnessApp, makeFakeHost, type FakeHost } from "./harness-helpers.ts";
import { aimockChatRequests, bootAimock, withTempHome } from "./helpers.ts";
import { waitUntil } from "./wb-helpers.ts";
import { shotsDir } from "./support/shots.ts";

type Booted = Awaited<ReturnType<typeof bootHarnessApp>>;

async function withHarnessPage(fn: (page: Page, ctx: Booted & { host: FakeHost }) => Promise<void>) {
  const host = await makeFakeHost();
  await withTempHome(async (home) => {
    const booted = await bootHarnessApp(home, host);
    const { app, client } = booted;
    await client.invoke("model.configure", { providerId: "mock", baseURL: "http://127.0.0.1:59993/v1", protocol: "openai-compatible", model: "mock-model-1", apiKey: "" } as never);
    await client.invoke("onboarding.dismiss", { step: "notice" } as never);
    await client.invoke("onboarding.dismiss", { step: "apikey" } as never);
    await client.invoke("workspace.select", { path: host.workspace } as never);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(app.url);
      try {
        await fn(page, { ...booted, host });
      } catch (error) {
        console.error("The box when it failed:", await page.locator("textarea").first().inputValue().catch(() => "gone"));
        console.error("The page when it failed:", (await page.locator("body").innerText().catch(() => "gone")).slice(-1500));
        throw error;
      }
    } finally {
      await browser.close();
      await client.close();
      await app.stop();
    }
  });
  await rm(host.dir, { recursive: true, force: true });
}

async function pickAgent(page: Page, name: string, mode?: string) {
  await page.getByRole("button", { name: /^Agent: / }).click();
  await page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
  if (mode) await page.getByRole("menuitemradio", { name: new RegExp(`^${mode}`) }).click();
  await page.keyboard.press("Escape");
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
  await composer.fill(text);
  await composer.press("Enter");
}

describe("J-HARNESS-detect E2E Settings -> Agents", () => {
  test("lists the native agent and the CLIs on PATH with version, path and approvals; missing CLIs get an install hint with a copy button", async () => {
    await withHarnessPage(async (page, { host }) => {
      await page.getByRole("button", { name: "Settings" }).first().click();
      await page.getByRole("tab", { name: "Agents" }).click();
      const list = page.getByRole("list", { name: "Agents" });
      await list.locator('[data-harness="native"]').waitFor();
      const claude = list.locator('[data-harness="claude"]');
      await claude.waitFor();
      expect(await claude.textContent()).toContain("Installed");
      expect(await claude.textContent()).toContain("claude 1.2.3 (fake)");
      expect(await claude.textContent()).toContain(join(host.binDir, "claude"));
      expect(await claude.textContent()).toContain("Tool calls ask you in Workbench");
      await list.locator('[data-harness="codex"]').getByText("Installed").waitFor();
      const kimi = list.locator('[data-harness="kimi"]');
      await kimi.getByText("Not installed").waitFor();
      await kimi.getByRole("link", { name: /^Install / }).waitFor();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await list.locator('[data-harness="claude"]').getByText("Installed").waitFor();
    });
  }, 90_000);
});

describe("J-HARNESS-session E2E bind a session to a CLI", () => {
  test("pick Claude Code on the hero composer, send; the sidebar and breadcrumb name it and the posture notice is shown", async () => {
    await withHarnessPage(async (page) => {
      await page.getByRole("button", { name: /^Agent: Cognate \(native\)/ }).waitFor();
      await pickAgent(page, "Claude Code", "Standard");
      const notice = page.getByRole("note").filter({ hasText: "Runs Claude Code on this computer" });
      await notice.waitFor();
      expect(await notice.textContent()).toContain("ask you here for approval");
      expect(await notice.textContent()).toContain("containment and evidence checks don't apply");
      await send(page, "hello there");
      await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
      await page.getByRole("tree", { name: "Sessions" }).getByLabel("Agent: Claude Code").first().waitFor();
      expect(await page.getByRole("navigation", { name: "Session hierarchy" }).textContent()).toContain("Claude Code");
      // Full access is a warning, not a quiet default.
      await pickAgent(page, "Claude Code", "Full access");
      await page.locator('[data-agent-notice="full"]').waitFor();
      expect(await page.locator('[data-agent-notice="full"]').textContent()).toMatch(/without asking you/);
    });
  }, 90_000);
});

describe("J-HARNESS-approval E2E approvals bridged into the ApprovalBar", () => {
  for (const approve of [true, false]) {
    test(`${approve ? "approve" : "deny"}: a tool call asks in the ApprovalBar and the turn completes`, async () => {
      await withHarnessPage(async (page) => {
        await pickAgent(page, "Claude Code", "Standard");
        await send(page, "please ask then edit hello.txt");
        await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
        await page.getByRole("button", { name: "Allow once" }).waitFor({ timeout: 20_000 });
        await page.screenshot({ path: join(shotsDir(".agents/reports/ui-production-readiness/evidence/after/u5"), "e2e-harness-approval.png") }).catch(() => undefined);
        await page.getByRole("button", { name: approve ? "Allow once" : "Reject" }).click();
        await page.getByText(approve ? "Done." : "Understood, not editing.").first().waitFor({ timeout: 20_000 });
        await page.getByRole("button", { name: "Allow once" }).waitFor({ state: "detached" });
      });
    }, 90_000);
  }

  test("AUTH_REQUIRED shows the CLI's sign-in hint", async () => {
    await withHarnessPage(async (page) => {
      await pickAgent(page, "Claude Code", "Standard");
      await send(page, "authfail please");
      await page.getByText("This turn failed").waitFor({ timeout: 20_000 });
      await page.locator('[data-harness-hint="sign-in"]').waitFor();
      expect(await page.locator('[data-harness-hint="sign-in"]').textContent()).toContain("Sign in to Claude Code");
      expect(await page.locator(".failure-code").textContent()).toBe("AUTH_REQUIRED");
    });
  }, 90_000);
});

describe("J-HARNESS-session E2E a message waiting for a new session keeps to its agent", () => {
  const composerOf = (page: Page) => page.getByRole("textbox", { name: /Message or run a task|describe your task/i });
  /** The native agent's model, so that what reaches it can be counted. */
  async function nativeModel({ client }: Booted) {
    const model = await bootAimock();
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${model.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" } as never);
    return { model, received: async (text: string) => (await aimockChatRequests(model.port)).filter((r) => JSON.stringify(r.body.messages).includes(text)).length };
  }
  const launches = async (host: FakeHost) => (await readFile(host.log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;

  test("when the agent cannot be bound, neither agent receives it and it is back in the box", async () => {
    await withHarnessPage(async (page, ctx) => {
      const { model, received } = await nativeModel(ctx);
      try {
        await pickAgent(page, "Claude Code", "Standard");
        await send(page, "hello there");
        await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
        await page.getByText(/^Took /).first().waitFor({ timeout: 20_000 });
        const before = await launches(ctx.host);
        let creating: Route | undefined;
        await page.route("**/*", async (route) => {
          const body = route.request().postData() ?? "";
          if (body.includes("session.harness.bind")) return route.abort();
          if (!creating && body.includes("session.create")) creating = route;
          else await route.fallback();
        });
        await send(page, "/new");
        await waitUntil("creating", async () => creating !== undefined || undefined);
        await send(page, "for the new one");
        await creating!.continue();
        await page.getByText(/Your message was not sent/).first().waitFor({ timeout: 20_000 });
        expect(await composerOf(page).inputValue()).toBe("for the new one");
        expect(await received("for the new one")).toBe(0);
        expect(await launches(ctx.host)).toBe(before);
      } finally {
        await model.stop();
      }
    });
  }, 120_000);

  test("a binding the page has not heard of is taken from the session's record", async () => {
    await withHarnessPage(async (page, ctx) => {
      const { model, received } = await nativeModel(ctx);
      try {
        // This page never gets the bindings it would normally be told of.
        await page.route("**/*", (route) => (route.request().postData()?.includes("session-harness-bindings") ? route.abort() : route.fallback()));
        await page.reload();
        await composerOf(page).waitFor();
        const { workspaceId } = (await ctx.client.invoke("workspace.select", { path: ctx.host.workspace } as never)) as unknown as { workspaceId: string };
        const { sessionId } = (await ctx.client.invoke("session.create", { workspaceId, requestId: crypto.randomUUID() } as never)) as unknown as { sessionId: string };
        await ctx.client.invoke("session.harness.bind", { sessionId, harnessId: "claude" } as never);
        // The empty session just made is the one "New session" opens, once the page lists it. The first row is the workspace.
        await page.getByRole("tree", { name: "Sessions" }).getByRole("treeitem", { name: /New Session/ }).first().waitFor();
        await page.getByRole("button", { name: "New session", exact: true }).first().click();
        await send(page, "hello there");
        await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
        expect(await received("hello there")).toBe(0);
        expect(await launches(ctx.host)).toBeGreaterThan(0);
      } finally {
        await model.stop();
      }
    });
  }, 120_000);

  test("a new session keeps the agent just used, though the page has not heard of its binding", async () => {
    await withHarnessPage(async (page, ctx) => {
      const { model, received } = await nativeModel(ctx);
      try {
        await page.route("**/*", (route) => (route.request().postData()?.includes("session-harness-bindings") ? route.abort() : route.fallback()));
        await page.reload();
        await composerOf(page).waitFor();
        await pickAgent(page, "Claude Code", "Standard");
        await send(page, "hello there");
        await page.getByText(/^Took /).first().waitFor({ timeout: 20_000 });
        const before = await launches(ctx.host);
        await send(page, "/new");
        await send(page, "for the new one");
        await page.locator(".messages").getByText("for the new one").first().waitFor({ timeout: 20_000 });
        await waitUntil("the CLI to start", async () => (await launches(ctx.host)) > before || undefined, 20_000);
        expect(await received("for the new one")).toBe(0);
      } finally {
        await model.stop();
      }
    });
  }, 120_000);

  test("a message after a change of agent goes to the new one, however late the page's list follows", async () => {
    await withHarnessPage(async (page) => {
      await pickAgent(page, "Claude Code", "Standard");
      await send(page, "hello there");
      await page.getByText(/^Took /).first().waitFor({ timeout: 20_000 });
      await page.route("**/*", (route) => (route.request().postData()?.includes("session-harness-bindings") ? route.abort() : route.fallback()));
      await pickAgent(page, "Codex");
      await Bun.sleep(2500);
      const turn = page.waitForRequest((request) => request.url().includes("StartRun") && (request.postData() ?? "").includes("for codex"), { timeout: 20_000 });
      await send(page, "for codex");
      expect((await turn).postData()).toMatch(/writtenFor[^a-z]+codex/);
      expect(await page.getByText(/Your message was not sent/).count()).toBe(0);
    });
  }, 120_000);

  test("a change of agent that arrives before the turn does is refused and the words go back", async () => {
    await withHarnessPage(async (page, ctx) => {
      const { model, received } = await nativeModel(ctx);
      try {
        await pickAgent(page, "Claude Code", "Standard");
        await send(page, "hello there");
        await page.getByText(/^Took /).first().waitFor({ timeout: 20_000 });
        const before = await launches(ctx.host);
        let creating: Route | undefined;
        let turn: Route | undefined;
        await page.route("**/*", async (route) => {
          const body = route.request().postData() ?? "";
          if (!creating && body.includes("session.create")) creating = route;
          else if (!turn && route.request().url().includes("StartRun") && body.includes("agent.harness")) turn = route;
          else await route.fallback();
        });
        await send(page, "/new");
        await waitUntil("creating", async () => creating !== undefined || undefined);
        await send(page, "for claude only");
        await creating!.continue();
        await waitUntil("turn", async () => turn !== undefined || undefined);
        const sessionId = /session:([0-9a-zA-Z_-]+)/.exec(turn!.request().postData()!)![1]!;
        await ctx.client.invoke("session.harness.bind", { sessionId, harnessId: "codex" } as never);
        await turn!.continue();
        await page.getByText(/Your message was not sent/).first().waitFor({ timeout: 20_000 });
        await waitUntil("back", async () => (await composerOf(page).inputValue()) === "for claude only" || undefined);
        expect(await page.locator(".messages").getByText("for claude only").count()).toBe(0);
        expect(await received("for claude only")).toBe(0);
        expect(await launches(ctx.host)).toBe(before);
      } finally {
        await model.stop();
      }
    });
  }, 120_000);

  test("a waiting message that fails to start does not hold up the one behind it", async () => {
    await withHarnessPage(async (page, ctx) => {
      const { model } = await nativeModel(ctx);
      try {
        await pickAgent(page, "Claude Code", "Standard");
        await send(page, "hello there");
        await page.getByText(/^Took /).first().waitFor({ timeout: 20_000 });
        let creating: Route | undefined;
        let failed = false;
        await page.route("**/*", async (route) => {
          const body = route.request().postData() ?? "";
          if (!creating && body.includes("session.create")) creating = route;
          else if (!failed && route.request().url().includes("StartRun") && body.includes("agent.harness")) {
            failed = true;
            await route.abort();
          } else await route.fallback();
        });
        await send(page, "/new");
        await waitUntil("creating", async () => creating !== undefined || undefined);
        await send(page, "waits first");
        await send(page, "waits second");
        await creating!.continue();
        await waitUntil("first back", async () => (await composerOf(page).inputValue()) === "waits first" || undefined);
        await page.getByText("Looking at it.").first().waitFor({ timeout: 20_000 });
        expect(await page.locator(".messages").getByText("waits second").count()).toBe(1);
        expect(await page.locator(".messages").getByText("waits first").count()).toBe(0);
      } finally {
        await model.stop();
      }
    });
  }, 120_000);
});
