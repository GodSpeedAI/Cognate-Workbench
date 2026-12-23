// A scripted OpenAI-compatible model for agent journeys: the test decides each answer from the request it
// received, and keeps every request so it can look at what the model was told.
export interface SeenMessage {
  readonly role: string;
  readonly content: string | null;
  readonly tool_calls?: readonly { readonly id: string; readonly function: { readonly name: string } }[];
  readonly tool_call_id?: string;
}
export interface SeenRequest {
  readonly messages: readonly SeenMessage[];
  readonly tools?: readonly unknown[];
}
export interface Answer {
  readonly content?: string;
  readonly calls?: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
  readonly error?: { readonly status: number; readonly message: string };
  /** Never answer; the test cancels or stops the run. */
  readonly hang?: boolean;
}

export const textOf = (request: SeenRequest): string => request.messages.map((m) => m.content ?? "").join("\n");

export function scriptedModel(answer: (request: SeenRequest, index: number) => Answer) {
  const requests: SeenRequest[] = [];
  let callId = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await req.json()) as SeenRequest & { stream?: boolean };
      requests.push(body);
      const reply = answer(body, requests.length - 1);
      if (reply.hang) return new Promise<Response>(() => {});
      if (reply.error) return Response.json({ error: { message: reply.error.message } }, { status: reply.error.status });
      const toolCalls = (reply.calls ?? []).map((c, index) => ({ index, id: `call_${++callId}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      const finish = toolCalls.length ? "tool_calls" : "stop";
      const message = { role: "assistant", content: reply.content ?? "", ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
      if (!body.stream) return Response.json({ id: "c", object: "chat.completion", model: "scripted", choices: [{ index: 0, message, finish_reason: finish }] });
      const chunk = (delta: unknown, reason: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
      return new Response(chunk(message, null) + chunk({}, finish) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { baseURL: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}
