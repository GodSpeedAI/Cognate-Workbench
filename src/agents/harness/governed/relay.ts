// The host end of the model relay: the only way anything but a patch leaves the sandbox. Every frame
// is hostile input. Only chat completions and the model list are served; the request is rebuilt from an
// allowlist of fields, the model is the operator's, the credential is added here, and tokens are
// reserved and settled in the billing ledger before and after dispatch.
import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { readSpendingCeilings, releaseModelCall, reserveModelCall, settleModelCall, type BillingPrices, type BillingUsage } from "../../../experts/billing.ts";
import { frameWriter } from "./frames.ts";
import { SANDBOX_MODEL } from "./launch.ts";

/** The operator's configured model route. */
export interface RelayRoute {
  readonly providerId: string;
  readonly baseURL: string;
  readonly protocol: string;
  readonly model: string;
  readonly auth?: "bearer" | "none" | "api-key" | undefined;
  readonly prices?: BillingPrices | undefined;
}

export interface RelayBilling {
  reserve(input: { readonly inputTokens: number; readonly outputTokens: number }): Promise<{ settle(usage: BillingUsage): Promise<void>; release(): Promise<void> }>;
}

export interface RelayLimits {
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly requestsPerTurn: number;
  readonly concurrent: number;
  readonly outputTokens: number;
  readonly idleMs: number;
}
export const RELAY_LIMITS: RelayLimits = { requestBytes: 4 * 1024 * 1024, responseBytes: 16 * 1024 * 1024, requestsPerTurn: 200, concurrent: 8, outputTokens: 16_000, idleMs: 5 * 60_000 };

const BODY_FIELDS = ["messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "stream", "response_format", "reasoning_effort"] as const;
const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export class RelayRefusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Rebuild the upstream body. Anything that could make the provider reach elsewhere is refused. */
export function upstreamBody(raw: unknown, route: RelayRoute, limits: RelayLimits): Record<string, unknown> {
  const body = record(raw);
  if (body.model !== SANDBOX_MODEL && body.model !== route.model) throw new RelayRefusal(403, "That model is not allowed. Workbench decides which model the sandbox uses.");
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new RelayRefusal(400, "messages are required");
  for (const message of body.messages) {
    const content = record(message).content;
    if (content === undefined || content === null || typeof content === "string") continue;
    if (!Array.isArray(content)) throw new RelayRefusal(400, "unsupported message content");
    for (const part of content) {
      const p = record(part);
      if (p.type === "text" && typeof p.text === "string") continue;
      // A remote image URL would make the provider fetch an address the sandbox chose.
      if (p.type === "image_url" && typeof record(p.image_url).url === "string" && (record(p.image_url).url as string).startsWith("data:")) continue;
      throw new RelayRefusal(400, "unsupported message content");
    }
  }
  // Provider-hosted tools (web search and the like) are network access; only plain functions pass.
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some((t) => record(t).type !== "function"))) throw new RelayRefusal(400, "only function tools are allowed");
  const out: Record<string, unknown> = { model: route.model };
  for (const field of BODY_FIELDS) if (body[field] !== undefined) out[field] = body[field];
  const asked = Number(body.max_tokens ?? body.max_completion_tokens ?? limits.outputTokens);
  const cap = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, limits.outputTokens) : limits.outputTokens;
  out[body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens"] = cap;
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

/** Node's request APIs ignore proxy variables and never follow redirects. */
function send(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal, idleMs: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const open = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = open(url, { method: "POST", headers, signal, agent: false }, resolve);
    req.setTimeout(idleMs, () => req.destroy(new Error("The model provider stopped answering.")));
    req.on("error", reject);
    req.end(body);
  });
}

export function ledgerBilling(service: RuntimeService, caller: Caller, identity: { readonly runId: string; readonly sessionId: string }, route: RelayRoute): RelayBilling {
  return {
    async reserve({ inputTokens, outputTokens }) {
      const id = `harness-model:${identity.runId}:${randomUUID()}`;
      await reserveModelCall(service, caller, { id, kind: "session-model", runId: identity.runId, assignmentId: null, attempt: null, sessionId: identity.sessionId, model: route.model, inputTokens, reservedOutputTokens: outputTokens, prices: route.prices ?? null }, await readSpendingCeilings(service, caller));
      return {
        settle: async (usage) => { await settleModelCall(service, caller, id, usage, "governed harness model request"); },
        release: async () => { await releaseModelCall(service, caller, id, "host-proven no-dispatch: the request never left the host"); },
      };
    },
  };
}

export interface RelayOptions {
  readonly fd: number;
  readonly route: RelayRoute;
  readonly credential: () => Promise<string | null | undefined>;
  readonly billing: RelayBilling;
  /** Asked before each request leaves. */
  readonly release: (route: RelayRoute, content: unknown) => Promise<void>;
  readonly limits?: Partial<RelayLimits>;
  /** The turn cannot go on (budget spent, limit reached): shown to the person. */
  readonly onFatal: (message: string) => void;
}

export async function serveRelay(options: RelayOptions): Promise<{ close(): Promise<void> }> {
  const limits = { ...RELAY_LIMITS, ...options.limits };
  const { route } = options;
  if (!["openai-compatible", "openai-completions"].includes(route.protocol) || route.auth === "api-key") throw new Error("A governed agent needs an OpenAI-compatible model route with a bearer key or no key. Choose one in model settings.");
  const url = new URL(`${route.baseURL.trim().replace(/\/+$/, "")}/chat/completions`);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) throw new Error("The configured model address is not usable for a governed agent (https, or http on this machine).");
  const credential = route.auth === "none" ? "" : (await options.credential()) ?? "";
  if (!credential && route.auth !== "none" && !loopback) throw new Error("No credential is stored for the configured model provider.");

  const abort = new AbortController();
  const inflight = new Map<string, AbortController>();
  const settling = new Set<Promise<void>>();
  let requests = 0;
  let closed = false;
  let socket: Bun.Socket | undefined;
  let buffered: Buffer[] = [];
  let bufferedBytes = 0;
  const writer = frameWriter({ write: (data) => (socket && !closed ? socket.write(data) : data.length) }, 4 * limits.responseBytes, () => { options.onFatal("The agent stopped reading model responses."); close(); });

  const refuse = (id: string, status: number, message: string): void => {
    writer.send({ id, status, type: "application/json" });
    writer.send({ id, data: Buffer.from(JSON.stringify({ error: { message, type: "workbench_refused" } })).toString("base64"), end: true });
  };

  const forward = async (id: string, path: string, method: string, encoded: string, controller: AbortController): Promise<void> => {
    if (method === "GET" && path === "/v1/models") {
      writer.send({ id, status: 200, type: "application/json" });
      writer.send({ id, data: Buffer.from(JSON.stringify({ object: "list", data: [{ id: SANDBOX_MODEL, object: "model" }] })).toString("base64"), end: true });
      return;
    }
    if (method !== "POST" || path !== "/v1/chat/completions") return refuse(id, 404, "Workbench serves only chat completions and the model list.");
    let body: Record<string, unknown>;
    try {
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.length > limits.requestBytes) throw new RelayRefusal(413, "The request is larger than Workbench forwards.");
      let parsed: unknown;
      try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new RelayRefusal(400, "The request is not JSON."); }
      body = upstreamBody(parsed, route, limits);
    } catch (error) {
      return refuse(id, error instanceof RelayRefusal ? error.status : 400, error instanceof Error ? error.message : "refused");
    }
    if (++requests > limits.requestsPerTurn) {
      options.onFatal(`The turn made more than ${limits.requestsPerTurn} model requests and was stopped.`);
      return refuse(id, 400, "Request limit reached.");
    }
    try { await options.release(route, body); } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.onFatal(message);
      return refuse(id, 403, message);
    }
    if (closed || controller.signal.aborted) return;
    const payload = JSON.stringify(body);
    // A token is at least one byte, so the byte count bounds the input tokens from above.
    const reservedInput = Buffer.byteLength(payload);
    const reservedOutput = Number(body.max_tokens ?? body.max_completion_tokens);
    let booking: Awaited<ReturnType<RelayBilling["reserve"]>>;
    try {
      booking = await options.billing.reserve({ inputTokens: reservedInput, outputTokens: reservedOutput });
    } catch (error) {
      const message = `Model budget: ${error instanceof Error ? error.message : String(error)}`;
      options.onFatal(message);
      return refuse(id, 400, message);
    }
    const conservative: BillingUsage = { inputTokens: reservedInput, outputTokens: reservedOutput, source: "unreported" };
    if (closed || controller.signal.aborted) return void (await booking.release().catch(() => {}));
    let usage: BillingUsage | undefined;
    try {
      const response = await send(url, { "content-type": "application/json", ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, payload, controller.signal, limits.idleMs);
      const status = response.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        response.destroy();
        // The provider's error text is not forwarded: it can echo request headers.
        refuse(id, status >= 400 ? status : 502, `The model provider answered ${status}.`);
      } else {
        const type = response.headers["content-type"]?.includes("event-stream") ? "text/event-stream" : "application/json";
        writer.send({ id, status, type });
        let size = 0;
        let tail = "";
        const note = (text: string): void => {
          let reported: unknown;
          try { reported = record(JSON.parse(text)).usage; } catch { return; }
          const u = record(reported);
          if (Number.isSafeInteger(u.prompt_tokens) && Number.isSafeInteger(u.completion_tokens) && Number(u.prompt_tokens) >= 0 && Number(u.completion_tokens) >= 0) usage = { inputTokens: Number(u.prompt_tokens), outputTokens: Number(u.completion_tokens), source: "provider" };
        };
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > limits.responseBytes) { response.destroy(); throw new Error("The model response was larger than Workbench forwards."); }
          tail += chunk.toString("utf8");
          if (type === "text/event-stream") {
            const lines = tail.split("\n");
            tail = lines.pop()!;
            for (const line of lines) if (line.startsWith("data:")) note(line.slice(5));
          }
          writer.send({ id, data: chunk.toString("base64") });
        }
        if (type === "application/json") note(tail);
        writer.send({ id, end: true });
      }
    } catch (error) {
      writer.send({ id, status: 502, type: "application/json" });
      writer.send({ id, end: true, error: error instanceof Error ? error.message : "model request failed" });
    } finally {
      await booking.settle(usage ?? conservative).catch((error) => options.onFatal(`Model usage could not be recorded: ${error instanceof Error ? error.message : String(error)}`));
    }
  };

  const onLine = (line: Buffer): void => {
    let frame: Record<string, unknown>;
    try { frame = record(JSON.parse(line.toString("utf8"))); } catch { return; }
    const id = typeof frame.id === "string" && frame.id.length <= 64 ? frame.id : undefined;
    if (!id) return;
    if (frame.cancel) { inflight.get(id)?.abort(); return; }
    if (inflight.has(id)) return;
    if (inflight.size >= limits.concurrent) return refuse(id, 429, "Too many requests at once.");
    const controller = new AbortController();
    abort.signal.addEventListener("abort", () => controller.abort(), { once: true });
    inflight.set(id, controller);
    const work = forward(id, String(frame.path), String(frame.method), typeof frame.body === "string" ? frame.body : "", controller)
      .catch(() => {})
      .finally(() => { inflight.delete(id); settling.delete(work); });
    settling.add(work);
  };

  // The shim accepts bodies to 8 MiB; base64 adds a third. Longer lines did not come through it.
  const lineLimit = Math.ceil(Math.max(limits.requestBytes, 8 * 1024 * 1024) * 1.4) + 1024;
  socket = await (Bun.connect as unknown as (o: Bun.FdSocketOptions) => Promise<Bun.Socket>)({
    fd: options.fd,
    socket: {
      data(_s, data) {
        let rest = Buffer.from(data);
        for (let at = rest.indexOf(10); at >= 0; at = rest.indexOf(10)) {
          if (bufferedBytes + at > lineLimit) return void (options.onFatal("The agent sent an oversized model request."), close());
          onLine(Buffer.concat([...buffered, rest.subarray(0, at)]));
          buffered = [];
          bufferedBytes = 0;
          rest = rest.subarray(at + 1);
        }
        bufferedBytes += rest.length;
        if (bufferedBytes > lineLimit) return void (options.onFatal("The agent sent an oversized model request."), close());
        if (rest.length) buffered.push(Buffer.from(rest));
      },
      drain() { writer.drain(); },
      close() { closed = true; abort.abort(); },
      error() { closed = true; abort.abort(); },
    },
  });

  function close(): void {
    closed = true;
    abort.abort();
    socket?.end();
  }
  return {
    async close() {
      close();
      await Promise.all([...settling]);
    },
  };
}
