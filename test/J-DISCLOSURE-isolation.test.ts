// Horizon #83 (Steps 1 & 2): governed single-call disclosure outside any run + provider-payload isolation proof.
// Proves at the actual HTTP provider payload and stored event log that:
//   1. Capture credentials (wbc1.) cannot access /disclosure/recipients or /disclosure/ask.
//   2. Recipient drift or confirmation mismatch is refused with 0 provider calls.
//   3. A confirmed call resolves captures server-side by CaptureKey, calls the exact named provider/model,
//      returns the answer only to the caller, and writes a word-free `workbench.disclosure.recorded` entry.
//   4. A subsequent ordinary `agent.coding` turn carries NONE of the capture text, excerpt text, question,
//      or answer in the actual next HTTP request payload sent to the provider or in session history.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { captureDigest, recordCapture, recordOf } from "../src/browser/capture.ts";
import { DISCLOSURE_EVENT, disclosureConfirmationDigest } from "../src/disclosure/route.ts";
import { allEvents, bootApp, inv, LOCAL_OPERATOR, seedWorkspaceOnly, waitForCompletion, withTempHome } from "./wb-helpers.ts";

const SYSTEM = { actor: { id: "system", kind: "system" as const }, tenant: "local" };

function startRecordingProvider(canaryAnswer: string) {
  const requests: Array<{ path: string; body: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      requests.push({ path: url.pathname, body });
      const parsed = JSON.parse(body || "{}") as { model?: string; stream?: boolean };
      const isDisclosure = body.includes("CANARY_QUESTION_83");
      const content = isDisclosure ? canaryAnswer : "Ordinary turn reply without secrets.";
      const model = parsed.model ?? "mock-model-1";
      if (parsed.stream) {
        const sse =
          `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8 } })}\n\n` +
          `data: [DONE]\n\n`;
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}

describe("J-DISCLOSURE: governed single-call disclosure & provider-payload isolation (#83)", () => {
  test("refuses capture tokens, refuses recipient drift, dispatches to exact recipient, and keeps all words out of later provider payloads", async () => {
    await withTempHome(async (home) => {
      const CANARY_CAPTURE = "CANARY_CAPTURE_83_QUARTZ_991";
      const CANARY_EXCERPT = "CANARY_EXCERPT_83_OBSIDIAN_442";
      const CANARY_QUESTION = "CANARY_QUESTION_83_COMPARE_773";
      const CANARY_ANSWER = "CANARY_ANSWER_83_TITANIUM_512";

      const provider = startRecordingProvider(CANARY_ANSWER);
      const { app, client } = await bootApp(home);
      const base = app.url;
      try {
        await inv(client, "onboarding.dismiss", { step: "notice" });
        await inv(client, "onboarding.dismiss", { step: "apikey" });
        const { workspaceId } = await seedWorkspaceOnly(client, home);

        await client.invoke("model.configure", {
          providerId: "mock-disclosure",
          baseURL: `${provider.origin}/v1`,
          protocol: "openai-compatible",
          model: "mock-model-1",
          apiKey: "",
        });

        // Pair Horizon credentials: workbench.key (wbs1. session) + workbench-capture.key (wbc1. capture-only).
        await inv(client, "identity.connectHorizon", {});
        const secretsDir = join(dirname(home), "secrets");
        const sessionToken = (await readFile(join(secretsDir, "workbench.key"), "utf8")).trim();
        const captureToken = (await readFile(join(secretsDir, "workbench-capture.key"), "utf8")).trim();
        expect(sessionToken.startsWith("wbs1.")).toBe(true);
        expect(captureToken.startsWith("wbc1.")).toBe(true);

        // 1. Capture token (wbc1.) MUST be refused on disclosure endpoints (REQ-SRC-003).
        const capRecip = await fetch(`${base}/disclosure/recipients`, {
          headers: { authorization: `Bearer ${captureToken}` },
        });
        expect(capRecip.status).toBe(401);
        const capAsk = await fetch(`${base}/disclosure/ask`, {
          method: "POST",
          headers: { authorization: `Bearer ${captureToken}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(capAsk.status).toBe(401);

        // 2. Session token (wbs1.) lists permitted callable recipients without secrets.
        const recipRes = await fetch(`${base}/disclosure/recipients`, {
          headers: { authorization: `Bearer ${sessionToken}` },
        });
        expect(recipRes.status).toBe(200);
        const { recipients } = (await recipRes.json()) as {
          recipients: Array<{ providerId: string; model: string; baseURLOrigin: string; isCurrent: boolean }>;
        };
        const target = recipients.find((r) => r.providerId === "mock-disclosure");
        expect(target).toBeTruthy();
        expect(target?.model).toBe("mock-model-1");
        expect(target?.baseURLOrigin).toBe(provider.origin);

        // Record a real Workbench browser capture with unique canary text.
        const captureRef = await recordCapture(
          app.runtime.service,
          SYSTEM,
          recordOf({
            captureId: `cap-${randomUUID()}`,
            browserSessionId: "bs-83",
            owner: { tenant: LOCAL_OPERATOR.tenant, actorId: LOCAL_OPERATOR.actor.id },
            navigation: 1,
            url: "https://example.test/source",
            title: "Source Doc",
            element: "p:nth-of-type(1)",
            text: CANARY_CAPTURE,
            observedAt: Date.now(),
            selection: "sel-1",
          }),
        );
        const captureKey = {
          runId: captureRef.runId,
          browserSessionId: captureRef.browserSessionId,
          captureId: captureRef.captureId,
          digest: captureRef.digest,
        };

        const excerptItem = {
          kind: "excerpt" as const,
          label: "Desk Note A",
          ref: "note-83",
          rev: 1,
          digest: captureDigest(CANARY_EXCERPT),
          text: CANARY_EXCERPT,
        };
        const captureItem = {
          kind: "capture" as const,
          label: "Pinned Source",
          key: captureKey,
        };

        expect(provider.requests.length).toBe(0);

        // 3. Confirmation digest mismatch -> 409, zero model calls.
        const badDigestRes = await fetch(`${base}/disclosure/ask`, {
          method: "POST",
          headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            requestId: `req-bad-${randomUUID()}`,
            mode: "check_connection",
            question: CANARY_QUESTION,
            recipient: { providerId: "mock-disclosure", model: "mock-model-1", baseURLOrigin: provider.origin },
            items: [captureItem, excerptItem],
            confirmation: { confirmedAt: new Date().toISOString(), digest: `sha256:${"0".repeat(64)}` },
          }),
        });
        expect(badDigestRes.status).toBe(409);
        expect(((await badDigestRes.json()) as { error: string }).error).toBe("confirmation_mismatch");
        expect(provider.requests.length).toBe(0);

        // 4. Recipient drift (confirmed for mock-model-2, but stored route resolves mock-model-1) -> 409, zero model calls.
        const driftReqId = `req-drift-${randomUUID()}`;
        const driftedRecipient = { providerId: "mock-disclosure", model: "mock-model-2", baseURLOrigin: provider.origin };
        const driftDigest = disclosureConfirmationDigest({
          requestId: driftReqId,
          mode: "check_connection",
          question: CANARY_QUESTION,
          recipient: driftedRecipient,
          items: [captureItem, excerptItem],
        });
        const driftRes = await fetch(`${base}/disclosure/ask`, {
          method: "POST",
          headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            requestId: driftReqId,
            mode: "check_connection",
            question: CANARY_QUESTION,
            recipient: driftedRecipient,
            items: [captureItem, excerptItem],
            confirmation: { confirmedAt: new Date().toISOString(), digest: driftDigest },
          }),
        });
        expect(driftRes.status).toBe(409);
        expect(((await driftRes.json()) as { error: string }).error).toBe("recipient_changed");
        expect(provider.requests.length).toBe(0);

        // 5. Valid confirmed disclosure call dispatches to exact recipient with server-resolved capture text.
        const askReqId = `req-ok-${randomUUID()}`;
        const recipient = { providerId: "mock-disclosure", model: "mock-model-1", baseURLOrigin: provider.origin };
        const digest = disclosureConfirmationDigest({
          requestId: askReqId,
          mode: "check_connection",
          question: CANARY_QUESTION,
          recipient,
          items: [captureItem, excerptItem],
        });
        const okRes = await fetch(`${base}/disclosure/ask`, {
          method: "POST",
          headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            requestId: askReqId,
            mode: "check_connection",
            question: CANARY_QUESTION,
            recipient,
            items: [captureItem, excerptItem],
            confirmation: { confirmedAt: new Date().toISOString(), digest },
          }),
        });
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("cache-control")).toContain("no-store");
        const okBody = (await okRes.json()) as { requestId: string; providerId: string; model: string; answer: string };
        expect(okBody.requestId).toBe(askReqId);
        expect(okBody.providerId).toBe("mock-disclosure");
        expect(okBody.answer).toBe(CANARY_ANSWER);

        expect(provider.requests.length).toBe(1);
        const disclosureBody = provider.requests[0]!.body;
        expect(disclosureBody).toContain(CANARY_CAPTURE);
        expect(disclosureBody).toContain(CANARY_EXCERPT);
        expect(disclosureBody).toContain(CANARY_QUESTION);

        // 5b. Replaying the same requestId is refused with 409 BEFORE calling the provider again.
        const replayRes = await fetch(`${base}/disclosure/ask`, {
          method: "POST",
          headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            requestId: askReqId,
            mode: "check_connection",
            question: CANARY_QUESTION,
            recipient,
            items: [captureItem, excerptItem],
            confirmation: { confirmedAt: new Date().toISOString(), digest },
          }),
        });
        expect(replayRes.status).toBe(409);
        expect((await replayRes.json()) as { error: string }).toEqual({ error: "request_already_used" });
        expect(provider.requests.length).toBe(1);

        // 6. Verify the recorded disclosure activity event is completely word-free.
        const events = await allEvents(app);
        const discEvents = events.filter((e) => e.eventType === DISCLOSURE_EVENT);
        expect(discEvents.length).toBe(1);
        const discEventStr = JSON.stringify(discEvents[0]);
        expect(discEventStr).toContain(askReqId);
        expect(discEventStr).toContain(captureRef.captureId);
        expect(discEventStr).not.toContain(CANARY_CAPTURE);
        expect(discEventStr).not.toContain(CANARY_EXCERPT);
        expect(discEventStr).not.toContain(CANARY_QUESTION);
        expect(discEventStr).not.toContain(CANARY_ANSWER);

        // No stored event outside the original browser.captured recording run may hold the capture, excerpt, question, or answer.
        const nonCaptureEventsStr = JSON.stringify(events.filter((e) => e.runId !== captureRef.runId));
        expect(nonCaptureEventsStr).not.toContain(CANARY_CAPTURE);
        expect(nonCaptureEventsStr).not.toContain(CANARY_EXCERPT);
        expect(nonCaptureEventsStr).not.toContain(CANARY_QUESTION);
        expect(nonCaptureEventsStr).not.toContain(CANARY_ANSWER);

        // 7. Provider-payload isolation proof: run an ordinary agent.coding turn and inspect the ACTUAL next HTTP payload.
        const sessionId = randomUUID();
        const ordinaryRun = await client.startRun(
          "agent.coding",
          { sessionId, workspaceId, message: "Say hello in one sentence." } as never,
          { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` },
        );
        await waitForCompletion(app, ordinaryRun.runId);

        expect(provider.requests.length).toBeGreaterThan(1);
        const subsequentPayloads = provider.requests
          .slice(1)
          .map((r) => r.body)
          .join("\n");
        expect(subsequentPayloads).not.toContain(CANARY_CAPTURE);
        expect(subsequentPayloads).not.toContain(CANARY_EXCERPT);
        expect(subsequentPayloads).not.toContain(CANARY_QUESTION);
        expect(subsequentPayloads).not.toContain(CANARY_ANSWER);

        // Also check session.history({ forModel: true }) holds zero leaked words.
        const history = await inv(client, "session.history", { sessionId, forModel: true });
        const historyStr = JSON.stringify(history);
        expect(historyStr).not.toContain(CANARY_CAPTURE);
        expect(historyStr).not.toContain(CANARY_EXCERPT);
        expect(historyStr).not.toContain(CANARY_QUESTION);
        expect(historyStr).not.toContain(CANARY_ANSWER);

        // 8. Non-loopback cleartext HTTP routes are excluded from recipient discovery.
        await inv(client, "model.configure", {
          providerId: "insecure-remote",
          displayName: "Insecure Remote",
          baseURL: "http://provider.example:8080/v1",
          protocol: "openai-compatible",
          model: "insecure-model",
          apiKey: "",
        });
        const recAfterInsecure = await fetch(`${base}/disclosure/recipients`, {
          headers: { authorization: `Bearer ${sessionToken}` },
        });
        expect(recAfterInsecure.status).toBe(200);
        const recAfterBody = (await recAfterInsecure.json()) as { recipients: Array<{ providerId: string }> };
        expect(recAfterBody.recipients.some((r) => r.providerId === "insecure-remote")).toBe(false);
      } finally {
        await app.stop();
        provider.stop();
      }
    });
  });
});
