// REQ-SRC-001..003 (Horizon 1.3.0): a paragraph this server observed, kept once, opened by its exact ids
// with a key that opens nothing else. The page is a scripted provider; E2E-browser covers a real one.
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bootApp, inv, seedWorkspaceOnly, waitUntil } from "./wb-helpers.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { captureReferenceText } from "../src/browser/captureReference.ts";
import type { CaptureReference } from "../src/browser/capture.ts";
import { BrowserService } from "../src/browser/service.ts";
import { captureDigest, captureRecordFrom, paragraphRefusal, recordOf, CAPTURE_FRESH_MS } from "../src/browser/capture.ts";
import type { BrowserProvider } from "../src/browser/provider.ts";

const me = { tenant: "local", actorId: "operator" };
type Page = { id: string; text: string; element: string; ageMs: number; url: string; same: boolean } | null;

async function session(page: { now: Page }, clock: { now: number; delay?: number } = { now: 1_000_000 }) {
  const provider = {
    id: "scripted",
    open: async () => ({ url: "http://page.test/", title: "Page" }),
    navigate: async (_: string, url: string) => ({ url, title: "Next" }),
    evaluate: async (_: string, expression: string) => { clock.now += clock.delay ?? 0; return expression.includes("take()") ? { selection: {}, paragraph: page.now } : page.now; },
    state: async () => ({ url: "http://page.test/", title: "Page" }),
    close: async () => undefined,
  } as unknown as BrowserProvider;
  const service = new BrowserService({ provider, now: () => clock.now });
  const { sessionId } = await service.open({ owner: me, url: "http://page.test/" } as never);
  return { service, sessionId, clock };
}
const paragraph = (text: string): NonNullable<Page> => ({ id: "selection-1", text, element: "p:nth-of-type(1)", ageMs: 0, url: "http://page.test/", same: true });

describe("observing a paragraph", () => {
  test("1 and 200 code points are kept as they are, 0 and 201 never", () => {
    expect(paragraphRefusal("a")).toBeUndefined();
    expect(paragraphRefusal("😀".repeat(200))).toBeUndefined();
    expect(paragraphRefusal("😀".repeat(201))).toBe("too_long");
    expect(paragraphRefusal("")).toBe("empty");
  });

  test("what is confirmed is what was observed; a changed, moved or old selection is refused", async () => {
    const page = { now: paragraph("The exact words.") as Page };
    const { service, sessionId, clock } = await session(page);
    const see = async () => {
      page.now = paragraph("The exact words.");
      const seen = (await service.captureSelection(sessionId, me)).paragraph;
      if (!("observation" in seen)) throw new Error(seen.refusal);
      return seen.observation;
    };
    const first = await see();
    expect((await service.confirmParagraph(sessionId, me, first.captureId)).text).toBe("The exact words.");

    page.now = { ...paragraph("The exact words."), same: false };
    await expect(service.confirmParagraph(sessionId, me, first.captureId)).rejects.toThrow("changed");
    page.now = paragraph("Other words, also a whole paragraph.");
    await expect(service.confirmParagraph(sessionId, me, first.captureId)).rejects.toThrow("changed");
    page.now = { ...paragraph("The exact words."), element: "p:nth-of-type(2)" };
    await expect(service.confirmParagraph(sessionId, me, first.captureId)).rejects.toThrow("changed");
    page.now = null; // the page was reloaded: the held element is gone
    await expect(service.confirmParagraph(sessionId, me, first.captureId)).rejects.toThrow("The page has changed");

    const second = await see();
    await expect(service.confirmParagraph(sessionId, me, first.captureId)).rejects.toThrow("no longer held");
    clock.now += CAPTURE_FRESH_MS;
    await service.confirmParagraph(sessionId, me, second.captureId);
    clock.now += 1;
    await expect(service.confirmParagraph(sessionId, me, second.captureId)).rejects.toThrow("5 minutes");

    // A slow answer from the page counts against the 5 minutes, it does not extend them.
    const slow = await see();
    clock.delay = CAPTURE_FRESH_MS + 1;
    await expect(service.confirmParagraph(sessionId, me, slow.captureId)).rejects.toThrow("5 minutes");
    clock.delay = 0;

    const third = await see();
    await service.navigate(sessionId, "human", "http://page.test/next");
    await expect(service.confirmParagraph(sessionId, me, third.captureId)).rejects.toThrow("The page has changed");
  });

  test("a selection already 5 minutes old, one without a paragraph and a stranger's session are refused", async () => {
    const page = { now: { ...paragraph("Old."), ageMs: CAPTURE_FRESH_MS + 1 } as Page };
    const { service, sessionId } = await session(page);
    expect((await service.captureSelection(sessionId, me)).paragraph).toEqual({ refusal: "expired" });
    // The same paragraph selected once more is another selection: it is observed again before it can be kept.
    page.now = paragraph("Twice.");
    const twice = (await service.captureSelection(sessionId, me)).paragraph;
    if ("refusal" in twice) throw new Error(twice.refusal);
    page.now = { ...paragraph("Twice."), id: "selection-2" };
    await expect(service.confirmParagraph(sessionId, me, twice.observation.captureId)).rejects.toThrow("changed");
    // The words are from another address than the one the browser is at now.
    page.now = { ...paragraph("Moved."), url: "http://page.test/#other" };
    expect((await service.captureSelection(sessionId, me)).paragraph).toEqual({ refusal: "navigated" });
    page.now = null;
    expect((await service.captureSelection(sessionId, me)).paragraph).toEqual({ refusal: "not_a_paragraph" });
    page.now = paragraph("Mine.");
    await expect(service.captureSelection(sessionId, { ...me, actorId: "someone" })).rejects.toThrow();
    await expect(service.captureSelection(sessionId, { ...me, tenant: "elsewhere" })).rejects.toThrow();
  });

  test("a record without an owner, or whose words do not match its digest, is no capture", () => {
    const record = recordOf({ captureId: "c", browserSessionId: "s", owner: me, navigation: 0, url: "http://page.test/", title: "", element: "p", text: "Words", observedAt: 0, selection: "s" });
    expect(captureRecordFrom(record)).toEqual(record);
    const { owner: _owner, ...legacy } = record;
    expect(captureRecordFrom(legacy)).toBeUndefined();
    expect(captureRecordFrom({ ...record, text: "Other" })).toBeUndefined();
    expect(captureRecordFrom({ ...record, text: "x".repeat(201), digest: captureDigest("x".repeat(201)) })).toBeUndefined();
  });
});

const PAGE = `<!doctype html><title>Source</title><body style="margin:0"><p id="one" style="margin:0;padding:20px;height:80px;width:600px">The first
  paragraph, <b>whole</b>.</p><p id="two">Another complete paragraph.</p><script>
  // The page rewrites its own paragraph when the test asks for other words.
  setInterval(async () => { const words = await (await fetch("/words")).text(); const p = document.querySelector("#one"); if (words && p.textContent !== words) p.textContent = words; }, 50);
</script></body>`;
const click = (socket: WebSocket) => {
  for (const [eventType, more] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]] as const) {
    socket.send(JSON.stringify({ type: "input_mouse", eventType, x: 60, y: 60, ...more }));
  }
};

describe("keeping a paragraph and opening it with the capture key", () => {
  test("a real page: kept once, opened exactly, by nobody else, and after a restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "wb-capture-"));
    const home = join(root, "workbench");
    await mkdir(home, { recursive: true });
    let words = "";
    const site = Bun.serve({ port: 0, fetch: (request) => request.url.endsWith("/words") ? new Response(words) : new Response(PAGE, { headers: { "content-type": "text/html" } }) });
    let booted = await bootApp(home);
    try {
      const { client, app } = booted;
      const { workspaceId } = await seedWorkspaceOnly(client, home);
      const { sessionId } = (await inv(client, "browser.open", { url: `http://127.0.0.1:${site.port}/a`, workspaceId })) as unknown as { sessionId: string };
      await inv(client, "browser.inspect", { sessionId, enable: true });
      const socket = new WebSocket(`${app.url.replace("http://", "ws://")}/browser/stream?session=${sessionId}`);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      socket.send(JSON.stringify({ type: "auth", token: app.operatorSessionToken }));
      let seen: { captureId: string; text: string } | undefined;
      for (let attempt = 0; attempt < 20 && !seen; attempt++) {
        await Bun.sleep(300);
        click(socket);
        await Bun.sleep(300);
        seen = ((await inv(client, "browser.inspect", { sessionId, capture: true })) as unknown as { paragraph?: { captureId: string; text: string } }).paragraph;
      }
      expect(seen?.text).toBe("The first paragraph, whole.");

      // The client names an observation. Words, address or element of its own are refused, not ignored.
      const mine = { sessionId, captureId: seen!.captureId };
      // Rewritten and put back is still changed. Selecting again is a new observation.
      const say = async (next: string) => { words = next; await Bun.sleep(400); };
      await say("Something else.");
      await say("The first paragraph, whole.");
      await expect(inv(client, "browser.keepCapture", mine)).rejects.toThrow("has changed since you selected it");
      seen = undefined;
      for (let attempt = 0; attempt < 20 && !seen; attempt++) {
        click(socket);
        await Bun.sleep(300);
        seen = ((await inv(client, "browser.inspect", { sessionId, capture: true })) as unknown as { paragraph?: { captureId: string; text: string } }).paragraph;
      }
      mine.captureId = seen!.captureId;
      for (const extra of [{ text: "Mine" }, { url: "http://elsewhere.test/" }, { element: "p#two" }]) {
        await expect(inv(client, "browser.keepCapture", { ...mine, ...extra })).rejects.toThrow("sessionId and captureId only");
      }
      await expect(inv(client, "browser.keepCapture", { sessionId, captureId: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow("no longer held");
      const kept = (await inv(client, "browser.keepCapture", mine)) as unknown as CaptureReference;
      expect(await inv(client, "browser.keepCapture", mine) as unknown).toEqual(kept);
      expect(captureReferenceText(kept)).not.toContain("paragraph");

      // A signed-in client cannot write a capture of its own through the recording agent.
      const forged = { captureId: "forged", browserSessionId: "s", owner: me, navigation: 0, url: "http://page.test/", title: "", element: "p", text: "Forged", digest: captureDigest("Forged"), observedAt: "2026-01-01T00:00:00Z" };
      const run = await client.startRun("agent.config", { kind: "browser.captured", capture: forged } as never);
      const status = await waitUntil("the forged run to end", async () => {
        const view = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId: run.runId });
        return view.status === "failed" || view.status === "completed" ? view.status : undefined;
      });
      expect(status).toBe("failed");

      // Two connections at once: the key left in the file is the one that works.
      await Promise.all([inv(client, "identity.connectHorizon", { ttlHours: 24 }), inv(client, "identity.connectHorizon", { ttlHours: 24 })]);
      const keyPath = join(root, "secrets", "workbench-capture.key");
      const key = (await readFile(keyPath, "utf8")).trim();
      const connection = (await readFile(join(root, "secrets", "workbench.key"), "utf8")).trim();
      const exact = { runId: kept.runId, browserSessionId: kept.browserSessionId, captureId: kept.captureId, digest: kept.digest };
      const open = (token: string, body: unknown = exact, url = booted.app.url) => fetch(new URL("/capture/read", url), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

      const answer = await open(key);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ ...exact, text: "The first paragraph, whole.", url: `http://127.0.0.1:${site.port}/a`, title: "Source", observedAt: kept.observedAt });

      // Any other id or digest, and any other kind of key, opens nothing.
      for (const field of ["runId", "browserSessionId", "captureId"] as const) expect((await open(key, { ...exact, [field]: "other" })).status).toBe(404);
      expect((await open(key, { ...exact, digest: captureDigest("Other") })).status).toBe(404);
      expect((await open(key, { ...exact, extra: 1 })).status).toBe(400);
      for (const token of ["", connection, app.operatorSessionToken, `${key}x`]) expect((await open(token)).status).toBe(401);

      // The capture key opens no other door: every Workbench operation and stream asks for a session.
      for (const method of ["StartRun", "Invoke", "GetRun", "Events", "ReadProjection", "ListRuns", "GetArtifact"]) {
        const refused = await fetch(new URL(`/cognate.v1.RuntimeService/${method}`, app.url), { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}" });
        expect(refused.ok).toBe(false);
      }

      // Restart: the live page and the observation are gone, the kept capture is not.
      socket.close();
      await booted.app.stop();
      booted = await bootApp(home);
      expect(((await (await open(key, exact, booted.app.url)).json()) as { text: string }).text).toBe("The first paragraph, whole.");

      // A new connection replaces the key; ending the connection ends its capture key too.
      await inv(booted.client, "identity.connectHorizon", { ttlHours: 24 });
      expect((await open(key, exact, booted.app.url)).status).toBe(401);
      const renewed = (await readFile(keyPath, "utf8")).trim();
      expect((await open(renewed, exact, booted.app.url)).status).toBe(200);
      const { sessionId: connectionId } = JSON.parse(await readFile(join(root, "secrets", "workbench.key.json"), "utf8")) as { sessionId: string };
      await inv(booted.client, "identity.session.revoke", { sessionId: connectionId, cause: "test" });
      expect((await open(renewed, exact, booted.app.url)).status).toBe(401);
    } finally {
      await booted.app.stop();
      await site.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
