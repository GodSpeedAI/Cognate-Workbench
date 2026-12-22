// While it is not known what agents may do, or a conversation that was read only meets a server that runs agents
// without a sandbox, no way of sending reaches the model: the message waits, and says why. A message is sent only in
// the conversation it was written in, whatever is on screen when it goes.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR, startServer, type AppServer, type ServerOptions } from "../src/server.ts";
import { approvedGateG3, GATE_G3_INSTRUCTION, standInHandoffSource } from "./handoff-fixture.ts";
import { shotsDir } from "./support/shots.ts";

/** A model that answers when told to, or refuses the turn. Every request it is sent is kept. */
function controlledModel() {
  const sent: string[] = [];
  const whole: string[] = [];
  let gate = Promise.resolve();
  let release = () => {};
  let refuse = false;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.method !== "POST") return Response.json({ data: [{ id: "scripted" }] });
      const messages = ((await request.json()) as { messages: Array<{ role: string; content: unknown }> }).messages;
      whole.push(JSON.stringify(messages));
      sent.push(JSON.stringify(messages.filter((m) => m.role === "user").at(-1)?.content));
      await gate;
      if (refuse) return Response.json({ error: { message: "refused by the test model" } }, { status: 400 });
      const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return new Response(`${chunk({ content: "Done." }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    baseURL: `http://127.0.0.1:${server.port}/v1`,
    sentContaining: (text: string) => sent.filter((content) => content.includes(text)).length,
    /** The whole conversation of each request that carries `text`. */
    conversationsWith: (text: string) => whole.filter((messages) => messages.includes(text)),
    hold: () => { gate = new Promise((done) => (release = done)); },
    release: () => release(),
    refuse: (value: boolean) => { refuse = value; },
    stop: () => server.stop(true),
  };
}

const until = async (what: string, condition: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 45_000; !(await condition()); await Bun.sleep(200)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

async function withApp(options: Partial<ServerOptions>, run: (context: { page: Page; model: ReturnType<typeof controlledModel>; restart: (next: Partial<ServerOptions>) => Promise<void>; answers: (on: boolean) => void; stall: (marker: string) => (outcome: "fail" | "pass" | "lost") => void; unreadable: (marker: string) => void; aRunHasFailed: () => Promise<boolean> }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "wb-held-"));
  const project = join(root, "project");
  const home = join(root, "data");
  const model = controlledModel();
  let app: AppServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await mkdir(project);
    app = await startServer({ devAuth: true, port: 0, home, ...options });
    const port = Number(new URL(app.url).port);
    const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    await client.invoke("onboarding.dismiss", { step: "notice" });
    await client.invoke("onboarding.dismiss", { step: "apikey" });
    await client.invoke("model.configure", { providerId: "mock", baseURL: model.baseURL, protocol: "openai-compatible", model: "scripted", apiKey: "" });
    await client.invoke("workspace.select", { path: project });
    await client.close();
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    // A restart ends the browser's session; here the session outlives it, as behind a proxy that signs each request.
    let answering = true;
    let stalled: { marker: string; until: Promise<"fail" | "pass" | "lost"> } | undefined;
    let hidden: string | undefined;
    await page.route("**/cognate.v1.RuntimeService/**", async (route) => {
      const request = route.request();
      if (!answering && request.postData()?.includes("execution.containment.inspect")) return route.abort();
      if (hidden && request.postData()?.includes(hidden)) return route.abort();
      const headers = { ...request.headers(), authorization: `Bearer ${devToken(LOCAL_OPERATOR)}` };
      const outcome = stalled && `${request.url()} ${request.postData()}`.includes(stalled.marker) ? await stalled.until : "pass";
      if (outcome === "fail") return route.abort();
      // The server gets it and acts on it; the page never hears.
      if (outcome === "lost") { await route.fetch({ headers }); return route.abort(); }
      return route.continue({ headers });
    });
    await page.goto(app.url);
    await run({
      page,
      model,
      restart: async (next) => { await app!.stop(); app = await startServer({ devAuth: true, port, home, ...next }); },
      // Whether the page can learn what agents may do.
      answers: (on) => { answering = on; },
      // Requests carrying `marker` wait until the returned function says how they end.
      stall: (marker) => {
        let end = (_: "fail" | "pass" | "lost") => {};
        stalled = { marker, until: new Promise((done) => (end = done)) };
        return (outcome) => { stalled = undefined; end(outcome); };
      },
      // Every later request that names `marker` fails: a record that cannot be read.
      unreadable: (marker) => { hidden = marker; },
      // The model client retries a refusal, so the failure comes some seconds after the first answer.
      aRunHasFailed: async () => (await app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows.some((row) => (row.value as { lastStatus?: string }).lastStatus === "failed"),
    });
  } finally {
    model.release();
    await browser?.close();
    await app?.stop();
    model.stop();
    await rm(root, { recursive: true, force: true });
  }
}

const composerOf = (page: Page) => page.getByRole("textbox", { name: /Message or run a task/ });
const type = async (page: Page, text: string) => {
  await composerOf(page).fill(text);
  await composerOf(page).press("Enter");
};
const queuedRows = (page: Page) => page.getByRole("list", { name: "Queued messages" }).getByRole("listitem");

test("while the answer is unknown, a queued message is neither sent nor steered, and a hand-off waits", async () => {
  await withApp({ handoffSource: standInHandoffSource([approvedGateG3()]) }, async ({ page, model, answers }) => {
    model.hold();
    await type(page, "first turn");
    await until("the first request", () => model.sentContaining("first turn") === 1);
    await type(page, "queued-words");
    await queuedRows(page).first().waitFor();

    // Opening the add-workspace dialog asks again, and this time there is no answer.
    answers(false);
    await page.getByRole("button", { name: "Add workspace" }).first().click();
    await page.keyboard.press("Escape");
    await page.getByText("Couldn't check what agents may do here.").waitFor();

    await page.getByRole("button", { name: /Steer queued message 1/ }).click();
    expect(await queuedRows(page).count()).toBe(1);
    model.release();
    await page.getByText("Done.").first().waitFor();
    await Bun.sleep(1500);
    expect(model.sentContaining("queued-words")).toBe(0);
    expect(await queuedRows(page).count()).toBe(1);
    await page.getByText("Held: checking what agents may do here.").waitFor();
    expect(await composerOf(page).getAttribute("placeholder")).toBe("Couldn't check what agents may do here.");
    await page.screenshot({ path: join(shotsDir("screenshots/containment"), "held-queue.png") });

    await page.getByRole("button", { name: /^Assignment:/ }).click();
    const handOff = page.getByRole("menuitem", { name: `Hand off ${GATE_G3_INSTRUCTION}` });
    await handOff.waitFor();
    expect(await handOff.isDisabled()).toBe(true);
    await page.keyboard.press("Escape");

    // Once the answer is back the message goes, once.
    answers(true);
    await page.getByRole("button", { name: "Check again" }).click();
    await until("the queued message", () => model.sentContaining("queued-words") === 1);
  });
}, 150_000);

test("retrying in a conversation that was read only sends nothing to a server without a sandbox", async () => {
  await withApp({}, async ({ page, model, restart }) => {
    model.refuse(true);
    await type(page, "retry-words");
    const retry = page.getByRole("button", { name: "Retry", exact: true }).last();
    await retry.waitFor();
    const before = model.sentContaining("retry-words");
    model.refuse(false);

    await restart({ executionPosture: "uncontained-local" });
    // The page notices the new server; if its first question went unanswered, the person asks again.
    await until("the new server's answer", async () => {
      const again = page.getByRole("button", { name: "Check again" }).first();
      if (await again.isVisible()) await again.click().catch(() => {});
      return (await page.locator(".access-readonly").count()) === 0;
    });
    await retry.click();
    await page.getByText(/Held: this conversation was read only/).waitFor();
    await type(page, "typed-words");
    await Bun.sleep(1500);
    expect(model.sentContaining("retry-words")).toBe(before);
    expect(model.sentContaining("typed-words")).toBe(0);
    expect(await queuedRows(page).count()).toBe(2);
  });
}, 150_000);

const conversation = (page: Page, first: string) => page.getByRole("button", { name: new RegExp(first) }).first();

/** Conversation B with a finished turn, then conversation A with a turn the model has not answered yet. */
async function twoConversations(page: Page, model: ReturnType<typeof controlledModel>) {
  await type(page, "bravo turn");
  await page.getByText("Done.").first().waitFor();
  await page.getByRole("button", { name: "New Session" }).first().click();
  await page.getByText("Done.").first().waitFor({ state: "detached" });
  model.hold();
  await type(page, "alpha turn");
  await until("A's request", () => model.sentContaining("alpha turn") === 1);
}

const onlyInA = (model: ReturnType<typeof controlledModel>, text: string) => {
  for (const messages of model.conversationsWith(text)) {
    expect(messages).toContain("alpha turn");
    expect(messages).not.toContain("bravo turn");
  }
};

const openB = async (page: Page) => {
  await conversation(page, "bravo turn").click();
  await page.locator("p, div").getByText("bravo turn", { exact: true }).last().waitFor();
  await page.getByText("Done.").first().waitFor();
};

test("a steer that fails after the person has moved on stays in its own conversation", async () => {
  await withApp({}, async ({ page, model, stall }) => {
    await twoConversations(page, model);
    const end = stall("UpdateState");
    await composerOf(page).fill("steer-words");
    await composerOf(page).press("Control+Enter");
    await openB(page);
    end("fail");
    await Bun.sleep(1500);
    expect(model.sentContaining("steer-words")).toBe(0);
    expect(await queuedRows(page).count()).toBe(0);
    await conversation(page, "alpha turn").click();
    await Bun.sleep(1500);
    expect(await queuedRows(page).count()).toBe(0);
    model.release();
    await until("the steer to go, in A", () => model.sentContaining("steer-words") === 1);
    onlyInA(model, "steer-words");
  });
}, 150_000);

test("a steer the run never took up returns to its own conversation", async () => {
  await withApp({}, async ({ page, model }) => {
    await twoConversations(page, model);
    await composerOf(page).fill("steer-words");
    await composerOf(page).press("Control+Enter");
    await page.getByText("steer-words").first().waitFor();
    await openB(page);
    model.release();
    await Bun.sleep(2000);
    expect(await queuedRows(page).count()).toBe(0);
    onlyInA(model, "steer-words");
    await conversation(page, "alpha turn").click();
    await until("the steer to reach A", () => model.conversationsWith("steer-words").length > 0);
    onlyInA(model, "steer-words");
  });
}, 150_000);

test("a message queued in one conversation does not drain into another when the answer returns", async () => {
  await withApp({}, async ({ page, model, answers }) => {
    await twoConversations(page, model);
    await type(page, "queued-words");
    await queuedRows(page).first().waitFor();
    answers(false);
    await page.getByRole("button", { name: "Add workspace" }).first().click();
    await page.keyboard.press("Escape");
    await page.getByText("Couldn't check what agents may do here.").waitFor();
    model.release();
    await Bun.sleep(1500);

    await openB(page);
    answers(true);
    const again = page.getByRole("button", { name: "Check again" }).first();
    if (await again.isVisible()) await again.click().catch(() => {});
    await until("B to be ready", () => composerOf(page).isEditable());
    await Bun.sleep(1500);
    expect(model.sentContaining("queued-words")).toBe(0);
    // Nothing of A is listed here, so there is nothing to steer into this conversation.
    expect(await page.getByRole("button", { name: /Steer queued message/ }).count()).toBe(0);
    await conversation(page, "alpha turn").click();
    await until("the queued message to go, in A", () => model.sentContaining("queued-words") === 1);
    onlyInA(model, "queued-words");
  });
}, 150_000);

test("retrying a turn still on screen while another conversation is opening sends it where it was written", async () => {
  await withApp({}, async ({ page, model, stall }) => {
    await type(page, "bravo turn");
    await page.getByText("Done.").first().waitFor();
    await page.getByRole("button", { name: "New Session" }).first().click();
    await page.getByText("Done.").first().waitFor({ state: "detached" });
    model.refuse(true);
    await type(page, "alpha turn");
    const retry = page.getByRole("button", { name: "Retry", exact: true }).last();
    await retry.waitFor();
    const before = model.sentContaining("alpha turn");
    model.refuse(false);
    // B's history has not arrived, so A's failed turn and its Retry are still shown.
    const end = stall("session.history");
    await conversation(page, "bravo turn").click();
    await retry.click();
    await Bun.sleep(1500);
    end("pass");
    await page.getByText("Done.").first().waitFor();
    expect(model.sentContaining("alpha turn")).toBe(before);
    expect(await queuedRows(page).count()).toBe(0);
    await conversation(page, "alpha turn").click();
    await until("the retry to go, in A", () => model.sentContaining("alpha turn") === before + 1);
    onlyInA(model, "alpha turn");
  });
}, 150_000);

const steer = async (page: Page, text: string, line = /steering · sent to the running agent/) => {
  await composerOf(page).fill(text);
  await composerOf(page).press("Control+Enter");
  await page.getByText(line).first().waitFor();
};

/** The text is steered into A, which the person then leaves; `ends` settles A's run while B is on screen. */
async function steerAndLeave(page: Page, model: ReturnType<typeof controlledModel>) {
  await twoConversations(page, model);
  await steer(page, "steer-words");
  await Bun.sleep(500);
  await openB(page);
}

/** Back in A, long enough for anything that would be sent again to have gone. */
async function backInA(page: Page) {
  await conversation(page, "alpha turn").click();
  await page.locator("p, div").getByText("alpha turn", { exact: true }).last().waitFor();
  await Bun.sleep(3000);
}

for (const reload of [false, true]) {
  const how = reload ? ", across a reload" : "";

  test(`a steer the run took up while the person was elsewhere is not sent again${how}`, async () => {
    await withApp({}, async ({ page, model }) => {
      await steerAndLeave(page, model);
      if (reload) await page.reload();
      model.release();
      await until("the run to take the steer up", () => model.sentContaining("steer-words") === 1);
      await Bun.sleep(1500);
      await backInA(page);
      expect(model.sentContaining("steer-words")).toBe(1);
      expect(await queuedRows(page).count()).toBe(0);
      await page.getByText("steering · applied at the next step.").waitFor();
    });
  }, 150_000);

  test(`a steer the run ended without goes once, in its own conversation${how}`, async () => {
    await withApp({}, async ({ page, model, aRunHasFailed }) => {
      await steerAndLeave(page, model);
      if (reload) await page.reload();
      model.refuse(true);
      model.release();
      await until("A's run to fail", aRunHasFailed);
      model.refuse(false);
      expect(model.sentContaining("steer-words")).toBe(0);
      await backInA(page);
      await until("the steer to go", () => model.sentContaining("steer-words") >= 1);
      await Bun.sleep(2000);
      expect(model.sentContaining("steer-words")).toBe(1);
      onlyInA(model, "steer-words");
    });
  }, 150_000);
}

test("a steer whose write was accepted but not acknowledged is not sent again", async () => {
  await withApp({}, async ({ page, model, stall }) => {
    await twoConversations(page, model);
    const end = stall("UpdateState");
    await steer(page, "steer-words", /steering · sending to the running agent/);
    end("lost");
    await Bun.sleep(1500);
    model.release();
    await until("the run to take the steer up", () => model.sentContaining("steer-words") === 1);
    await Bun.sleep(3000);
    expect(model.sentContaining("steer-words")).toBe(1);
    expect(await queuedRows(page).count()).toBe(0);
  });
}, 150_000);

test("when the run's record cannot be read, only the person sends a steer again", async () => {
  await withApp({}, async ({ page, model, unreadable, aRunHasFailed }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    await composerOf(page).fill("other-words");
    await composerOf(page).press("Control+Enter");
    await page.getByText("other-words").first().waitFor();
    await Bun.sleep(500);
    const runId = await page.evaluate(() => (JSON.parse(sessionStorage.getItem("cognate.steers") ?? "[]") as Array<{ runId: string }>)[0]!.runId);
    await openB(page);
    // Reloaded while the run is still going, the page has only the record to go by, and it cannot read it.
    unreadable(runId);
    await page.reload();
    model.refuse(true);
    model.release();
    await until("A's run to fail", aRunHasFailed);
    model.refuse(false);
    await backInA(page);
    const doubtful = page.getByRole("list", { name: "Messages that may not have arrived" }).getByRole("listitem");
    await doubtful.filter({ hasText: "steer-words" }).getByText("It is not known whether the agent got this").waitFor({ timeout: 20_000 });
    await doubtful.filter({ hasText: "other-words" }).waitFor();
    await Bun.sleep(3000);
    expect(model.sentContaining("steer-words") + model.sentContaining("other-words")).toBe(0);
    expect(await queuedRows(page).count()).toBe(0);
    await page.screenshot({ path: join(shotsDir("screenshots/containment"), "doubtful-steer.png") });

    await doubtful.filter({ hasText: "other-words" }).getByRole("button", { name: "Discard" }).click();
    await doubtful.filter({ hasText: "steer-words" }).getByRole("button", { name: "Send again" }).click();
    await until("the steer to go", () => model.sentContaining("steer-words") === 1);
    await Bun.sleep(2000);
    expect(model.sentContaining("steer-words")).toBe(1);
    expect(model.sentContaining("other-words")).toBe(0);
    expect(await doubtful.count()).toBe(0);
    onlyInA(model, "steer-words");
  });
}, 150_000);

const doubtfulList = (page: Page) => page.getByRole("list", { name: "Messages that may not have arrived" }).getByRole("listitem");

for (const landed of [false, true]) {
  test(`a steer the server never acknowledged is in doubt while its run goes on, and Send again gives it once (${landed ? "it had arrived" : "it had not"})`, async () => {
    await withApp({}, async ({ page, model, stall }) => {
      await twoConversations(page, model);
      const end = stall("UpdateState");
      await steer(page, "steer-words", /steering · sending to the running agent/);
      end(landed ? "lost" : "fail");
      expect(await page.getByText(/steering · sent to the running agent/).count()).toBe(0);
      const doubtful = doubtfulList(page).filter({ hasText: "steer-words" });
      await doubtful.getByText("It is not known whether the agent got this").waitFor({ timeout: 20_000 });
      await doubtful.getByRole("button", { name: "Send again" }).click();
      await page.getByText(/steering · sent to the running agent/).waitFor();
      model.release();
      await until("the steer to reach the model", () => model.sentContaining("steer-words") >= 1);
      await page.getByText("steering · applied at the next step.").waitFor();
      await Bun.sleep(3000);
      expect(model.sentContaining("steer-words")).toBe(1);
      const [request] = model.conversationsWith("steer-words");
      expect(request!.split("] steer-words").length - 1).toBeLessThanOrEqual(1);
      expect(request!.split("steer-words").length - 1).toBe(1);
      expect(await queuedRows(page).count()).toBe(0);
      expect(await doubtfulList(page).count()).toBe(0);
    });
  }, 150_000);
}

test("a steer that had arrived is not given again when its record could not be read", async () => {
  await withApp({}, async ({ page, model, unreadable }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    const runId = await page.evaluate(() => (JSON.parse(sessionStorage.getItem("cognate.steers") ?? "[]") as Array<{ runId: string }>)[0]!.runId);
    await openB(page);
    unreadable(runId);
    await page.reload();
    model.release();
    await until("the run to take the steer up", () => model.sentContaining("steer-words") === 1);
    await backInA(page);
    const doubtful = doubtfulList(page).filter({ hasText: "steer-words" });
    await doubtful.getByRole("button", { name: "Send again" }).click({ timeout: 20_000 });
    await page.getByText("The agent already got this message, so it was not given again.").waitFor();
    expect(model.sentContaining("steer-words")).toBe(1);
  });
}, 150_000);

test("two tabs that both recover an unused steer give it to the model once", async () => {
  await withApp({}, async ({ page, model, aRunHasFailed }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    await openB(page);
    // A duplicated tab starts with a copy of this one's storage.
    const [second] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => void window.open(location.href))]);
    await second.route("**/cognate.v1.RuntimeService/**", (route) => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${devToken(LOCAL_OPERATOR)}` } }));
    await second.reload();
    expect(await second.evaluate(() => sessionStorage.getItem("cognate.steers"))).toContain("steer-words");
    model.refuse(true);
    model.release();
    await until("A's run to fail", aRunHasFailed);
    model.refuse(false);
    model.hold();
    for (const tab of [page, second]) await conversation(tab, "alpha turn").click();
    await until("the steer to go", () => model.sentContaining("steer-words") >= 1);
    await Bun.sleep(4000);
    model.release();
    await Bun.sleep(4000);
    expect(model.sentContaining("steer-words")).toBe(1);
    onlyInA(model, "steer-words");
  });
}, 180_000);
