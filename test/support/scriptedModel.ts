// An OpenAI-compatible model that does what the test says: one scripted tool call per request, then a closing line.
// It keeps the tool results it was sent back, which is what the agent actually saw.
export type Step = { readonly tool: string; readonly args: Record<string, unknown> } | { readonly say: string };

export function scriptedModel(steps: readonly Step[]) {
  const results: string[] = [];
  const seen = new Set<string>();
  let next = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method !== "POST") return Response.json({ data: [{ id: "scripted" }] });
      const body = (await request.json()) as { readonly messages?: readonly { readonly role: string; readonly content?: unknown; readonly tool_call_id?: string }[] };
      for (const message of body.messages ?? []) {
        if (message.role !== "tool" || seen.has(message.tool_call_id ?? "")) continue;
        seen.add(message.tool_call_id ?? "");
        results.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      }
      const step = steps[next] ?? { say: "Nothing more to do." };
      next++;
      const delta = "say" in step
        ? { role: "assistant", content: step.say }
        : { role: "assistant", tool_calls: [{ index: 0, id: `call-${next}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] };
      const chunk = (d: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`;
      return new Response(`${chunk(delta, null)}${chunk({}, "say" in step ? "stop" : "tool_calls")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { baseURL: `http://127.0.0.1:${server.port}/v1`, results, stop: () => server.stop(true) };
}
