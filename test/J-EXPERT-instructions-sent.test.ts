/** What an Expert is told about itself has to reach the model, whatever way of speaking its connection uses. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { buildProvider, type ModelConfig } from "../src/components/providerRegistry.ts";
import type { SecretStore } from "../src/secrets.ts";

const secrets: SecretStore = { async get() { return "k"; }, async put() {}, async delete() {} };
const TOLD = "You are Ada. Your part in this Team: write the finding.";
let server: ReturnType<typeof Bun.serve>, sent: Record<string, any> = {};
beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    sent = (await req.json()) as Record<string, any>;
    const path = new URL(req.url).pathname;
    if (sent.stream) return new Response(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (path.endsWith("/responses")) return Response.json({ status: "completed", model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    if (path.endsWith("/messages")) return Response.json({ id: "1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    return Response.json({ model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  } });
});
afterAll(() => server.stop(true));
const provider = (protocol: ModelConfig["protocol"], more: Partial<ModelConfig> = {}) => buildProvider({ providerId: "p", baseURL: `http://127.0.0.1:${server.port}/v1`, protocol, model: "m", ...more }, secrets);
const times = () => JSON.stringify(sent).split(TOLD).length - 1;
const request = { instructions: TOLD, messages: [{ role: "user" as const, content: "Do your part." }] };

for (const [protocol, more] of [["openai-compatible", {}], ["openai-completions", {}], ["openai-compatible", { auth: "none" }], ["openai-compatible", { auth: "api-key", apiVersion: "2024-10-21" }]] as const)
  test(`${protocol} ${JSON.stringify(more)} sends them once, first`, async () => {
    await provider(protocol, more).generate(request);
    expect(sent.messages[0]).toEqual({ role: "system", content: TOLD });
    expect(sent.messages).toHaveLength(2); expect(times()).toBe(1);
  });
test("a streamed answer is asked for with them too", async () => {
  for await (const _ of provider("openai-compatible").stream(request)) { /* read it out */ }
  expect(sent.messages[0]).toEqual({ role: "system", content: TOLD }); expect(times()).toBe(1);
});
test("they come before a system message that is there already", async () => {
  await provider("openai-compatible").generate({ ...request, messages: [{ role: "system", content: "House rules." }, ...request.messages] });
  expect(sent.messages.slice(0, 2)).toEqual([{ role: "system", content: TOLD }, { role: "system", content: "House rules." }]);
});
test("anthropic-messages and openai-responses send them once, each in its own place", async () => {
  await provider("anthropic-messages").generate(request);
  expect(JSON.stringify(sent.system)).toContain(TOLD); expect(times()).toBe(1);
  await provider("openai-responses").generate(request);
  expect(sent.instructions).toBe(TOLD); expect(times()).toBe(1);
});
test("a request without any is sent as it was", async () => {
  await provider("openai-compatible").generate({ messages: request.messages });
  expect(sent.messages).toEqual([{ role: "user", content: "Do your part." }]);
});
