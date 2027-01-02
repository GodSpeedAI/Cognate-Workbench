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
      // A page of an earlier test can still be calling the port this server was given.
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("not the model", { status: 404 });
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

async function withApp(options: Partial<ServerOptions>, run: (context: { page: Page; model: ReturnType<typeof controlledModel>; restart: (next: Partial<ServerOptions>) => Promise<void>; answers: (on: boolean) => void; stall: (marker: string) => ((outcome: "fail" | "pass" | "lost") => Promise<void>) & { held: () => Promise<void> }; slow: (marker: string) => void; aRunHasFailed: () => Promise<boolean> }) => Promise<void>) {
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
    let stalled: { marker: string; until: Promise<"fail" | "pass" | "lost">; held: () => void } | undefined;
    let slowed: string | undefined;
    await page.route("**/cognate.v1.RuntimeService/**", async (route) => {
      const request = route.request();
      if (!answering && request.postData()?.includes("execution.containment.inspect")) return route.abort();
      const headers = { ...request.headers(), authorization: `Bearer ${devToken(LOCAL_OPERATOR)}` };
      const named = `${request.url()} ${request.postData()}`;
      if (slowed && named.includes(slowed)) await Bun.sleep(1500);
      let outcome: "fail" | "pass" | "lost" = "pass";
      if (stalled && named.includes(stalled.marker)) {
        stalled.held();
        outcome = await stalled.until;
      }
      if (outcome === "fail") return route.abort();
      // The server gets it and acts on it; the page never hears.
      if (outcome === "lost") { await route.fetch({ headers }); return route.abort().catch(() => {}); }
      return route.continue({ headers });
    });
    await page.goto(app.url);
    await run({
      page,
      model,
      restart: async (next) => { await app!.stop(); app = await startServer({ devAuth: true, port, home, ...next }); },
      // Whether the page can learn what agents may do.
      answers: (on) => { answering = on; },
      // Requests carrying `marker` wait until the returned function says how they end. It first waits until one is held:
      // the page shows what it is sending before the request can be seen here.
      stall: (marker) => {
        let end = (_: "fail" | "pass" | "lost") => {};
        let held = false;
        stalled = { marker, until: new Promise((done) => (end = done)), held: () => { held = true; } };
        const arrived = () => until(`a request carrying ${marker}`, () => held);
        const finish = async (outcome: "fail" | "pass" | "lost") => {
          await arrived();
          stalled = undefined;
          end(outcome);
        };
        return Object.assign(finish, { held: arrived });
      },
      // Requests carrying `marker` take a while to get here.
      slow: (marker) => { slowed = marker; },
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
  // Words still in the box were not taken yet, and a person presses again. Words that are gone from it must turn up.
  await until(`"${text}" to be taken`, async () => {
    await composerOf(page).press("Enter");
    await Bun.sleep(500);
    return !(await composerOf(page).inputValue()).includes(text);
  });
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

    // Once the server answers again the message goes, once, without the person asking.
    answers(true);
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
    await until("both messages held", async () => (await queuedRows(page).count()) === 2);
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
    const end = stall("steer.put");
    await composerOf(page).fill("steer-words");
    await composerOf(page).press("Control+Enter");
    // The words are put only after the page has asked which agent they are for; moving before that gives them back
    // to the box instead (the next test). Here the person moves once the steer is on its way.
    await end.held();
    await openB(page);
    await end("fail");
    model.release();
    await Bun.sleep(1500);
    expect(await queuedRows(page).count()).toBe(0);
    expect(model.sentContaining("steer-words")).toBe(0);
    await conversation(page, "alpha turn").click();
    const doubtful = doubtfulList(page).filter({ hasText: "steer-words" });
    await doubtful.getByRole("button", { name: "Send again" }).click({ timeout: 20_000 });
    await until("the steer to go, in A", () => model.sentContaining("steer-words") === 1);
    onlyInA(model, "steer-words");
  });
}, 150_000);

test("a steer whose writer moves on before it is put goes back to its own box, unsent", async () => {
  await withApp({}, async ({ page, model, stall }) => {
    await twoConversations(page, model);
    const resolved = stall("session.harness.resolve");
    await composerOf(page).fill("steer-words");
    await composerOf(page).press("Control+Enter");
    await openB(page);
    await resolved("pass");
    await conversation(page, "alpha turn").click();
    await until("the words back in A's box", async () => (await composerOf(page).inputValue()) === "steer-words");
    model.release();
    await Bun.sleep(1500);
    expect(model.sentContaining("steer-words")).toBe(0);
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

test("a turn cannot be retried into another conversation that is still opening, and is retried where it was written", async () => {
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
    // B's history has not arrived: A's failed turn and its Retry are not shown in its place.
    const end = stall("session.history");
    await conversation(page, "bravo turn").click();
    await retry.waitFor({ state: "detached" });
    await end("pass");
    await page.getByText("Done.").first().waitFor();
    expect(model.sentContaining("alpha turn")).toBe(before);
    expect(await queuedRows(page).count()).toBe(0);
    await conversation(page, "alpha turn").click();
    await retry.click();
    await until("the retry to go, in A", () => model.sentContaining("alpha turn") === before + 1);
    onlyInA(model, "alpha turn");
  });
}, 150_000);

test("a message sent while the conversation is still loading goes once it is there, in order, also after a failed load", async () => {
  await withApp({}, async ({ page, model, stall }) => {
    await type(page, "bravo turn");
    await page.getByText("Done.").first().waitFor();
    await page.getByRole("button", { name: "New Session" }).first().click();
    await page.getByText("Done.").first().waitFor({ state: "detached" });
    await type(page, "charlie turn");
    await page.getByText("Done.").first().waitFor();
    const waiting = queuedRows(page);

    const arrives = stall("session.history");
    await conversation(page, "bravo turn").click();
    await type(page, "early-one");
    await type(page, "early-two");
    await until("both to wait", async () => (await waiting.count()) === 2);
    expect(await composerOf(page).inputValue()).toBe("");
    expect(model.sentContaining("early-")).toBe(0);
    await arrives("pass");
    await until("both to be answered", async () => (await page.getByText("Done.").count()) >= 3 && model.sentContaining("early-two") >= 1);
    expect(await waiting.count()).toBe(0);
    expect(await page.locator(".messages").getByText("early-one", { exact: true }).count()).toBe(1);
    expect(await page.locator(".messages").getByText("early-two", { exact: true }).count()).toBe(1);
    // Each turn ended once on the page, one after the other.
    await Bun.sleep(1000);
    expect(await page.getByText("Done.").count()).toBe(3);

    // It does not load: they stay in the queue, and go when it does.
    const fails = stall("session.history");
    await conversation(page, "charlie turn").click();
    await type(page, "early-three");
    await type(page, "early-four");
    await until("both to wait", async () => (await waiting.count()) === 2);
    await fails("fail");
    await page.getByRole("button", { name: "Try again" }).waitFor();
    expect(await waiting.count()).toBe(2);
    expect(model.sentContaining("early-three") + model.sentContaining("early-four")).toBe(0);
    await page.getByRole("button", { name: "Try again" }).click();
    await until("both to be sent", async () => model.sentContaining("early-four") === 1);
    expect(model.sentContaining("early-three")).toBe(1);
    const said = (await page.locator(".message-user").allInnerTexts()).join();
    expect(said.indexOf("early-three")).toBeGreaterThan(-1);
    expect(said.indexOf("early-four")).toBeGreaterThan(said.indexOf("early-three"));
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
    const end = stall("steer.put");
    await steer(page, "steer-words", /steering · sending to the running agent/);
    await end("lost");
    await Bun.sleep(1500);
    model.release();
    await until("the run to take the steer up", () => model.sentContaining("steer-words") === 1);
    await Bun.sleep(3000);
    expect(model.sentContaining("steer-words")).toBe(1);
    expect(await queuedRows(page).count()).toBe(0);
  });
}, 150_000);

const doubtfulList = (page: Page) => page.getByRole("list", { name: "Messages that may not have arrived" }).getByRole("listitem");

// The write and its acknowledgement: what is shown goes by the server's record, not by the answer to the request.
for (const late of [false, true]) {
  const how = late ? ", the request slow to leave" : "";

  test(`a steer the server never got is in doubt while its run goes on, and Send again gives it once${how}`, async () => {
    await withApp({}, async ({ page, model, stall, slow }) => {
      await twoConversations(page, model);
      if (late) slow("steer.put");
      const end = stall("steer.put");
      await steer(page, "steer-words", /steering · sending to the running agent/);
      await end("fail");
      expect(await page.getByText(/steering · sent to the running agent/).count()).toBe(0);
      const doubtful = doubtfulList(page).filter({ hasText: "steer-words" });
      await doubtful.getByText("It is not known whether the agent got this").waitFor({ timeout: 20_000 });
      await doubtful.getByRole("button", { name: "Send again" }).click();
      await page.getByText(/steering · sent to the running agent/).waitFor();
      model.release();
      await page.getByText("steering · applied at the next step.").waitFor();
      await Bun.sleep(3000);
      expect(model.sentContaining("steer-words")).toBe(1);
      expect(await queuedRows(page).count()).toBe(0);
      expect(await doubtfulList(page).count()).toBe(0);
    });
  }, 150_000);

  test(`a steer whose acknowledgement was lost is seen on the record and given once${how}`, async () => {
    await withApp({}, async ({ page, model, stall, slow }) => {
      await twoConversations(page, model);
      if (late) slow("steer.put");
      const end = stall("steer.put");
      await steer(page, "steer-words", /steering · sending to the running agent/);
      await end("lost");
      await page.getByText(/steering · sent to the running agent/).waitFor();
      model.release();
      await page.getByText("steering · applied at the next step.").waitFor();
      await Bun.sleep(3000);
      expect(model.sentContaining("steer-words")).toBe(1);
      expect(await doubtfulList(page).count()).toBe(0);
      expect(await queuedRows(page).count()).toBe(0);
    });
  }, 150_000);
}

for (const when of ["before", "during"] as const) {
  test(`a write that failed ${when} a reload is not lost: the words are still there to send`, async () => {
    await withApp({}, async ({ page, model, stall }) => {
      await twoConversations(page, model);
      const end = stall("steer.put");
      await steer(page, "steer-words", /steering · sending to the running agent/);
      if (when === "before") await end("fail");
      await page.reload();
      if (when === "during") await end("fail");
      await conversation(page, "alpha turn").click();
      const doubtful = doubtfulList(page).filter({ hasText: "steer-words" });
      await doubtful.getByRole("button", { name: "Send again" }).click({ timeout: 20_000 });
      model.release();
      await until("the steer to reach the model", () => model.sentContaining("steer-words") === 1);
      await doubtful.waitFor({ state: "detached" });
      await Bun.sleep(2000);
      expect(model.sentContaining("steer-words")).toBe(1);
    });
  }, 150_000);
}

/** A second tab with a copy of this one's storage, as a duplicated tab has. */
async function duplicate(page: Page) {
  const [second] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => void window.open(location.href))]);
  const held: { readonly marker: string; readonly gate: Promise<void> }[] = [];
  await second.route("**/cognate.v1.RuntimeService/**", async (route) => {
    const request = route.request();
    for (const { marker, gate } of held) if (request.postData()?.includes(marker)) await gate;
    await route.continue({ headers: { ...request.headers(), authorization: `Bearer ${devToken(LOCAL_OPERATOR)}` } });
  });
  await second.reload();
  return {
    tab: second,
    /** Its requests naming `marker` wait until the returned function is called. */
    hold: (marker: string) => {
      let open = () => {};
      held.push({ marker, gate: new Promise<void>((done) => (open = done)) });
      return () => open();
    },
  };
}

/** A steer in A that no run has taken: A's run fails before its next step, while `page` is looking at B. */
async function unusedSteer(page: Page, model: ReturnType<typeof controlledModel>, aRunHasFailed: () => Promise<boolean>) {
  model.refuse(true);
  model.release();
  await until("A's run to fail", aRunHasFailed);
  model.refuse(false);
}

test("a steer that came back while another conversation was open is still there after a reload", async () => {
  await withApp({}, async ({ page, model, aRunHasFailed }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    await openB(page);
    await unusedSteer(page, model, aRunHasFailed);
    await Bun.sleep(3000);
    await page.reload();
    await backInA(page);
    await until("the steer to go, in A", () => model.sentContaining("steer-words") === 1);
    onlyInA(model, "steer-words");
  });
}, 150_000);

test("a window that did not send a steer shows one no run took, and sends it only when asked", async () => {
  await withApp({}, async ({ page, model, aRunHasFailed }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    await openB(page);
    await unusedSteer(page, model, aRunHasFailed);
    const context = await page.context().browser()!.newContext();
    const other = await context.newPage();
    await other.route("**/cognate.v1.RuntimeService/**", (route) => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${devToken(LOCAL_OPERATOR)}` } }));
    await other.goto(page.url());
    await conversation(other, "alpha turn").click();
    const listed = doubtfulList(other).filter({ hasText: "steer-words" });
    await listed.getByText("Not given to the agent").waitFor({ timeout: 20_000 });
    await Bun.sleep(2000);
    expect(model.sentContaining("steer-words")).toBe(0);
    await listed.getByRole("button", { name: "Send again" }).click();
    await until("the steer to go, in A", () => model.sentContaining("steer-words") === 1);
    onlyInA(model, "steer-words");
    await context.close();
  });
}, 150_000);

test("two tabs that both recover an unused steer give it to the model once", async () => {
  await withApp({}, async ({ page, model, aRunHasFailed }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    await openB(page);
    const other = await duplicate(page);
    await unusedSteer(page, model, aRunHasFailed);
    model.hold();
    for (const tab of [page, other.tab]) await conversation(tab, "alpha turn").click();
    await until("the steer to go", () => model.sentContaining("steer-words") >= 1);
    await Bun.sleep(4000);
    model.release();
    await Bun.sleep(4000);
    expect(model.sentContaining("steer-words")).toBe(1);
    onlyInA(model, "steer-words");
    for (const tab of [page, other.tab]) expect(await queuedRows(tab).count()).toBe(0);
  });
}, 180_000);

for (const first of ["turn", "hand"] as const) {
  test(`a steer recovered in one tab and steered by hand in another reaches the model once (${first === "turn" ? "the turn first" : "the hand first"})`, async () => {
    await withApp({}, async ({ page, model, aRunHasFailed }) => {
      await twoConversations(page, model);
      await steer(page, "steer-words");
      await openB(page);
      const other = await duplicate(page);
      // Queued in the other tab ahead of the steer, so that a run is going there while the steer still waits.
      await conversation(other.tab, "alpha turn").click();
      await other.tab.locator("p, div").getByText("alpha turn", { exact: true }).last().waitFor();
      await type(other.tab, "gamma turn");
      await queuedRows(other.tab).first().waitFor();
      const startGamma = other.hold("gamma turn");
      await unusedSteer(page, model, aRunHasFailed);
      await until("the other tab to have the steer queued", async () => (await queuedRows(other.tab).filter({ hasText: "steer-words" }).count()) === 1);
      // This tab has not heard of anything since: its copy of the queue is what it was.
      const stale = first === "turn" ? other.hold("steer.list") : undefined;
      if (first === "turn") {
        await conversation(page, "alpha turn").click();
        await until("the turn from the first tab", () => model.sentContaining("steer-words") === 1);
        await Bun.sleep(1500);
      }
      model.hold();
      startGamma();
      await until("gamma's request", () => model.sentContaining("gamma turn") === 1);
      await other.tab.getByRole("button", { name: /Steer queued message 1/ }).click();
      if (first === "hand") {
        await other.tab.getByText(/steering · sent to the running agent/).last().waitFor();
        await conversation(page, "alpha turn").click();
        await Bun.sleep(3000);
      } else await Bun.sleep(1500);
      model.release();
      stale?.();
      await Bun.sleep(6000);
      expect(model.sentContaining("steer-words")).toBe(1);
      expect(await queuedRows(other.tab).count()).toBe(0);
    });
  }, 180_000);
}

test("a steer turn the model refuses is shown as failed and is not sent again by itself", async () => {
  await withApp({}, async ({ page, model, aRunHasFailed }) => {
    await twoConversations(page, model);
    await steer(page, "steer-words");
    await openB(page);
    await unusedSteer(page, model, aRunHasFailed);
    model.refuse(true);
    await conversation(page, "alpha turn").click();
    await until("the steer to be tried", () => model.sentContaining("steer-words") >= 1);
    // The model client retries a refusal itself; after that, nothing more.
    await Bun.sleep(15_000);
    const tried = model.sentContaining("steer-words");
    await Bun.sleep(5000);
    expect(model.sentContaining("steer-words")).toBe(tried);
    expect(await queuedRows(page).count()).toBe(0);
  });
}, 150_000);

test("a reload brings back the queue and what was typed, each in its own conversation, and sends the queue once", async () => {
  await withApp({}, async ({ page, model }) => {
    await twoConversations(page, model);
    await type(page, "queued-words");
    await queuedRows(page).first().waitFor();
    await composerOf(page).fill("typed-in-A");
    await openB(page);
    await composerOf(page).fill("typed-in-B");
    await page.reload();
    await until("B's words", async () => (await composerOf(page).inputValue()) === "typed-in-B");
    expect(await queuedRows(page).count()).toBe(0);
    await conversation(page, "alpha turn").click();
    await queuedRows(page).first().waitFor();
    await until("A's words", async () => (await composerOf(page).inputValue()) === "typed-in-A");
    // The turn it waits for still runs.
    await Bun.sleep(1500);
    expect(model.sentContaining("queued-words")).toBe(0);
    model.release();
    await until("the queued message to go", () => model.sentContaining("queued-words") === 1);
    onlyInA(model, "queued-words");
    await page.reload();
    await Bun.sleep(3000);
    expect(model.sentContaining("queued-words")).toBe(1);
    expect(await queuedRows(page).count()).toBe(0);
    expect(await composerOf(page).inputValue()).toBe("typed-in-A");
  });
}, 150_000);

for (const outcome of ["fail", "lost"] as const) {
  test(`a page reloaded while its message was on the way ${outcome === "fail" ? "gives the words back" : "finds the turn it started"}`, async () => {
    await withApp({}, async ({ page, model, stall }) => {
      await twoConversations(page, model);
      model.release();
      await openB(page);
      const end = stall("on-its-way");
      await type(page, "on-its-way");
      await end(outcome);
      await page.reload();
      if (outcome === "lost") {
        await until("the turn", () => model.sentContaining("on-its-way") === 1);
        await Bun.sleep(3000);
        expect(await composerOf(page).inputValue()).toBe("");
      } else await until("the words", async () => (await composerOf(page).inputValue()) === "on-its-way");
      expect(model.sentContaining("on-its-way")).toBe(outcome === "lost" ? 1 : 0);
    });
  }, 150_000);
}

test("a fork from before a message has its words back in the box, goes on from the turns before it, and leaves the first conversation alone", async () => {
  await withApp({}, async ({ page, model }) => {
    await type(page, "first turn");
    await until("the first answer", async () => (await page.getByText("Done.").count()) === 1);
    await type(page, "second turn");
    await until("the second answer", async () => (await page.getByText("Done.").count()) === 2);
    // Its own button: it is there once the turn has ended, and until then the last one on the page is the first message's.
    const second = page.locator(".message-user", { hasText: "second turn" });
    await second.hover();
    await second.getByRole("button", { name: "Fork from before this message" }).click();
    await until("the words", async () => (await composerOf(page).inputValue()) === "second turn");
    await until("one turn", async () => (await page.locator(".message-user").count()) === 1);
    await composerOf(page).fill("");
    await type(page, "another way");
    await until("the fork's answer", async () => (await page.getByText("Done.").count()) === 2);
    const [asked] = model.conversationsWith("another way");
    expect(asked).toContain("first turn");
    expect(asked).not.toContain("second turn");
    // A reload reads the same fork from the server.
    await page.reload();
    await until("the fork again", async () => (await page.locator(".message-user").allInnerTexts()).join().includes("another way"));
    expect(await page.locator(".message-user").count()).toBe(2);
    await page.getByRole("button", { name: /^first turn(?!.*fork)/ }).first().click();
    await until("the first conversation", async () => (await page.locator(".message-user").allInnerTexts()).join().includes("second turn"));
    expect((await page.locator(".message-user").allInnerTexts()).join()).not.toContain("another way");
  });
}, 90_000);

/** Requests that name `capability` never get an answer, as if the connection hung. */
const hang = (page: Page, capability: string) => page.route("**/*", async (route) => { if (!route.request().postData()?.includes(capability)) await route.fallback(); });

test("words sent while their session is still being made, or while they are being prepared, are in the box after a reload", async () => {
  await withApp({}, async ({ page, model }) => {
    await type(page, "first turn");
    await page.getByText("Done.").first().waitFor();
    const id = await page.evaluate(() => Object.entries({ ...localStorage }).find(([key]) => key.startsWith("cognate.lastSession."))?.[1] as string);
    await page.getByRole("button", { name: "New Session" }).first().click();
    await page.getByText("Done.").first().waitFor({ state: "detached" });
    await type(page, "second turn");
    await page.getByText("Done.").first().waitFor();
    await hang(page, "session.history");
    const quoting = `see @[session: first turn (${id.slice(-8)})]`;
    await type(page, quoting);
    await until("the box to be used up", async () => (await composerOf(page).inputValue()) === "");
    await page.unroute("**/*");
    await page.reload();
    await until("the words being prepared", async () => (await composerOf(page).inputValue()) === quoting);
    await composerOf(page).fill("");
    await hang(page, "session.create");
    await page.getByRole("button", { name: "New Session" }).first().click();
    await type(page, "early words");
    await until("the box to be used up again", async () => (await composerOf(page).inputValue()) === "");
    await page.unroute("**/*");
    await page.reload();
    await page.getByText("Done.").first().waitFor();
    await page.getByRole("button", { name: "New Session" }).first().click();
    await until("the early words", async () => (await composerOf(page).inputValue()) === "early words");
    expect(model.sentContaining("early words")).toBe(0);
  });
}, 90_000);
