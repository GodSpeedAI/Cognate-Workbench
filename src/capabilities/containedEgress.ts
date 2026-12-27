// A single host-owned protocol: child requests cannot select routes, credentials, or prices.
// The reservation completes before any call to forward, including for concurrent requests.
import { createHash } from "node:crypto";
import { request as httpRequest, validateHeaderValue } from "node:http";
import { request as httpsRequest } from "node:https";

export interface EgressRequestAccounting {
  readonly inputTokens: number;
  readonly reservedOutputTokens: number;
  readonly requestBytes: number;
  readonly bodyDigest: string;
}
class UndispatchedEgressError extends Error {}

interface EgressProcessorOptions {
  readonly model: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxRequestBytes: number;
  readonly reserve: (request: EgressRequestAccounting) => Promise<void | (() => Promise<void>) | { settle: () => Promise<void>; release?: () => Promise<void> }>;
  readonly forward: (body: { readonly model: string; readonly messages: readonly { readonly role: string; readonly content: string }[]; readonly max_tokens: number; readonly stream: false }) => Promise<unknown>;
}

export function createEgressProcessor(options: EgressProcessorOptions): (line: string) => Promise<{ id: string; result: unknown }> {
  const { model, maxInputTokens, maxOutputTokens, maxRequestBytes, reserve, forward } = options;
  if (!model || !Number.isSafeInteger(maxInputTokens) || maxInputTokens < 1 || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || !Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1 || typeof reserve !== "function" || typeof forward !== "function") throw new Error("Invalid host egress configuration");
  return async line => {
    const bytes = Buffer.byteLength(line);
    if (bytes > maxRequestBytes) throw new Error("Egress request too large");
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { throw new Error("Malformed egress request"); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Malformed egress request");
    const request = raw as Record<string, unknown>;
    if (Object.keys(request).some(key => !["id", "messages", "max_tokens"].includes(key)) || typeof request.id !== "string" || request.id.length < 1 || request.id.length > 128 || !Number.isSafeInteger(request.max_tokens) || Number(request.max_tokens) < 1 || Number(request.max_tokens) > maxOutputTokens || !Array.isArray(request.messages)) throw new Error("Malformed egress request");
    const messages = request.messages.map((value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Malformed egress message");
      const message = value as Record<string, unknown>;
      if (Object.keys(message).some(key => key !== "role" && key !== "content") || !["system", "user", "assistant"].includes(String(message.role)) || typeof message.content !== "string") throw new Error("Malformed egress message");
      return { role: String(message.role), content: message.content };
    });
    const body = { model, messages, max_tokens: Number(request.max_tokens), stream: false as const };
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > maxRequestBytes) throw new Error("Egress request too large");
    // The operator-approved model's maxInputTokens bounds all input, including envelope overhead.
    // A byte-per-token ceiling with an extra envelope allowance rejects oversized requests before booking.
    if (Buffer.byteLength(encoded) + 256 > maxInputTokens) throw new Error("Egress input exceeds the approved token bound");
    const booked = await reserve({ inputTokens: maxInputTokens, reservedOutputTokens: body.max_tokens, requestBytes: Buffer.byteLength(encoded), bodyDigest: `sha256:${createHash("sha256").update(encoded).digest("hex")}` });
    const settle = typeof booked === "function" ? booked : booked?.settle;
    const release = typeof booked === "function" ? undefined : booked?.release;
    let result: unknown;
    try {
      result = await forward(body);
    } catch (error) {
      if (error instanceof UndispatchedEgressError) await release?.().catch(() => {});
      throw error;
    }
    if (settle) await settle();
    return { id: request.id, result };
  };
}

/** Direct transport: Node's request APIs neither honor proxy environment variables nor follow redirects. */
export function directModelRequest(destination: string, headers: Record<string, string>, body: string, limit: number, signal: AbortSignal): Promise<unknown> {
  const url = new URL(destination);
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers, signal, agent: false, rejectUnauthorized: true }, response => {
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) { response.destroy(); reject(new Error("Model request failed")); return; }
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > limit) { response.destroy(new Error("Model response too large")); return; } chunks.push(chunk); });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("Invalid model response")); } });
    });
    req.on("error", reject);
    req.end(body);
  });
}

import { randomUUID } from "node:crypto";
import { closeSync, fstatSync } from "node:fs";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { ModelEgressPolicy } from "./containedLaunch.ts";
import type { Release } from "./contextRelease.ts";
import type { EgressAdmission } from "./rlmAdmissionGuard.ts";
import { billingSpend, EXPERTS_BILLING_THREAD, isBillingState, parseBillingPrices, readSpendingCeilings, releaseEgressCall, reserveEgressCall, settleEgressCall } from "../experts/billing.ts";

export interface PreparedEgress {
  attach(fd: number, decisionRef: string, profileDigest: string): Promise<void>;
  close(): void | Promise<void>;
}

/** All configuration and credentials come from the host; no child-supplied route reaches fetch. */
export async function prepareHostEgress(input: {
  readonly policy: ModelEgressPolicy;
  readonly admission: EgressAdmission;
  readonly runId: string;
  readonly active: () => boolean;
  readonly signal?: AbortSignal;
  readonly service: RuntimeService;
  readonly caller: Caller;
  readonly credential: (route: { readonly providerId: string; readonly baseURL: string }) => Promise<string | null | undefined>;
  readonly fetch?: typeof fetch;
  /** Asked before each request leaves. */
  readonly release: Release;
}): Promise<PreparedEgress> {
  const policy = structuredClone(input.policy);
  const route = input.admission.route;
  if (typeof policy.model !== "string" || policy.model.length < 1 || policy.model.length > 300) throw new Error("Invalid egress model");
  if (!parseBillingPrices(policy.prices)) throw new Error("Egress prices are unavailable");
  const integers = [policy.maxInputTokens, policy.maxOutputTokens, policy.maxRequests, policy.maxRequestBytes, policy.maxTotalBytes, policy.maxResponseBytes];
  if (integers.some(n => !Number.isSafeInteger(n) || n < 1) || policy.maxRequestBytes > 1_048_576 || policy.maxResponseBytes > 4_194_304 || policy.maxRequests > 1024) throw new Error("Invalid egress limits");
  let destination: URL;
  try { destination = new URL(policy.destination); } catch { throw new Error("Invalid egress destination"); }
  if (destination.href !== policy.destination || destination.username || destination.password || destination.search || destination.hash || (destination.protocol !== "https:" && !(destination.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(destination.hostname)))) throw new Error("Invalid egress destination");
  const expected = `${route.baseURL.trim().replace(/\/+$/, "")}/chat/completions`;
  if (!["openai-compatible", "openai-completions"].includes(route.protocol) || ![undefined, "bearer", "none"].includes(route.auth) || expected !== policy.destination || route.model !== policy.model || input.admission.prices.inputUsdPerMillion !== policy.prices.inputUsdPerMillion || input.admission.prices.outputUsdPerMillion !== policy.prices.outputUsdPerMillion || !Number.isSafeInteger(input.admission.contextTokens) || !Number.isSafeInteger(input.admission.maxOutputTokens) || input.admission.maxOutputTokens! < policy.maxOutputTokens || input.admission.contextTokens! - policy.maxOutputTokens < policy.maxInputTokens) throw new Error("Egress policy differs from the frozen admission");
  if (!input.admission.root || !/^sha256:[a-f0-9]{64}$/.test(input.admission.root.key) || !input.admission.root.lineage || !Number.isFinite(input.admission.root.limitUsd) || input.admission.root.limitUsd <= 0 || !Number.isFinite(input.admission.limitUsd) || input.admission.limitUsd <= 0 || !input.admission.operation || !input.active()) throw new Error("Egress admission is unavailable");
  const localKeyless = route.auth === undefined && destination.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(destination.hostname);
  const credential = route.auth === "none" || localKeyless ? "" : await input.credential(route);
  if (route.auth !== "none" && !localKeyless && !credential) throw new Error("Egress credential unavailable");
  if (credential && (credential.length > 8192 || /[\r\n]/.test(credential))) throw new Error("Egress credential is unusable");
  if (credential) { try { validateHeaderValue("authorization", `Bearer ${credential}`); } catch { throw new Error("Egress credential is unusable"); } }
  const ledger = await input.service.readSharedState(input.caller, { threadId: EXPERTS_BILLING_THREAD });
  if (ledger.version !== 0 && !isBillingState(ledger.state)) throw new Error("Egress billing ledger is unavailable");
  const ceilings = await readSpendingCeilings(input.service, input.caller);
  if (ceilings?.globalUsd !== undefined && ledger.version !== 0 && isBillingState(ledger.state) && billingSpend(ledger.state).unknownPriceCount > 0) throw new Error("Egress billing cannot establish global spend");
  if (ceilings?.sessionUsd !== undefined && input.admission.sessionId && ledger.version !== 0 && isBillingState(ledger.state) && billingSpend(ledger.state).unknownSessionCount.has(input.admission.sessionId)) throw new Error("Egress billing cannot establish session spend");
  if (!input.active()) throw new Error("Egress admission ended");
  let closed = false;
  let socket: Bun.Socket | undefined;
  let socketClosed!: () => void;
  const closedSocket = new Promise<void>(resolve => { socketClosed = resolve; });
  const abort = new AbortController();
  let attachment: Promise<void> | undefined;
  const revoke = (): void => {
    if (closed) return;
    closed = true;
    abort.abort();
    socket?.end();
    input.signal?.removeEventListener("abort", revoke);
  };
  input.signal?.addEventListener("abort", revoke, { once: true });
  if (input.signal?.aborted) revoke();
  return {
    attach(fd, decisionRef, profileDigest) {
      if (attachment) throw new Error("Egress attachment already started");
      attachment = (async () => {
      const identity = fstatSync(fd, { bigint: true });
      const closeIfOwned = (): void => { try { const current = fstatSync(fd, { bigint: true }); if (current.dev === identity.dev && current.ino === identity.ino && current.mode === identity.mode) closeSync(fd); } catch { /* already closed */ } };
      if (closed || !input.active()) { closeIfOwned(); throw new Error("Egress admission ended"); }
      const processor = createEgressProcessor({ model: policy.model, maxInputTokens: policy.maxInputTokens, maxOutputTokens: policy.maxOutputTokens, maxRequestBytes: policy.maxRequestBytes,
        reserve: async request => {
          if (closed || !input.active()) throw new Error("Egress admission ended");
          const id = `rlm-egress:${input.admission.operation}:${randomUUID()}`;
          await reserveEgressCall(input.service, input.caller, { id, operation: input.admission.operation, lineage: input.admission.root.lineage, root: { key: input.admission.root.key, limitUsd: input.admission.root.limitUsd, maxRequests: policy.maxRequests, maxTotalBytes: policy.maxTotalBytes }, ...(input.admission.sessionId ? { sessionId: input.admission.sessionId } : {}), runId: input.runId, limitUsd: input.admission.limitUsd, prices: policy.prices, model: policy.model, destination: policy.destination, profileDigest, decisionRef, maxRequests: policy.maxRequests, maxTotalBytes: policy.maxTotalBytes, ...request }, await readSpendingCeilings(input.service, input.caller));
          const release = async () => { await releaseEgressCall(input.service, input.caller, id, "host-proven no-dispatch: egress admission ended before dispatch"); };
          if (closed || !input.active()) {
            await release().catch(() => {});
            throw new Error("Egress admission ended");
          }
          return {
            settle: async () => { await settleEgressCall(input.service, input.caller, id); },
            release,
          };
        },
        forward: async body => {
          await input.release({ providerId: route.providerId, baseURL: route.baseURL, model: policy.model }, body, { material: "workspace", actor: input.caller.actor, tenant: input.caller.tenant, runId: input.runId })
            .catch((error: unknown) => { throw new UndispatchedEgressError(error instanceof Error ? error.message : String(error)); });
          if (closed || !input.active()) throw new UndispatchedEgressError("Egress admission ended");
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (credential) headers.authorization = `Bearer ${credential}`;
          if (!input.fetch) {
            const result = await directModelRequest(policy.destination, headers, JSON.stringify(body), policy.maxResponseBytes, abort.signal);
            if (closed || !input.active()) throw new Error("Egress admission ended");
            return result;
          }
          const response = await input.fetch(policy.destination, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: abort.signal });
          if (closed || !input.active()) throw new Error("Egress admission ended");
          if (!response.ok || !response.body) throw new Error("Model request failed");
          const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
          try {
            for (;;) { const part = await reader.read(); if (part.done) break; length += part.value.byteLength; if (length > policy.maxResponseBytes) throw new Error("Model response too large"); chunks.push(part.value); }
          } finally { reader.releaseLock(); }
          if (closed || !input.active()) throw new Error("Egress admission ended");
          return JSON.parse(Buffer.concat(chunks).toString("utf8"));
        },
      });
      const UTF8 = new TextDecoder("utf-8", { fatal: true });
      const maxQueue = Math.min(policy.maxRequests, 16);
      const fail = (s: Bun.Socket): void => { revoke(); s.end(); };
      let pending = Buffer.alloc(0); let inFlight = 0;
      // Bun 1.4 declares FdSocketOptions but omits its connect overload; the runtime supports it.
      const connectFd = Bun.connect as unknown as (options: Bun.FdSocketOptions) => Promise<Bun.Socket>;
      try { socket = await connectFd({ fd, socket: {
        data(s, data) {
          if (closed) return;
          const chunk = Buffer.from(data);
          let offset = 0;
          while (offset < chunk.length && !closed) {
            const nl = chunk.indexOf(10, offset);
            if (nl < 0) {
              if (pending.length + (chunk.length - offset) > policy.maxRequestBytes) { fail(s); return; }
              pending = pending.length === 0 ? chunk.subarray(offset) : Buffer.concat([pending, chunk.subarray(offset)]);
              return;
            }
            const piece = chunk.subarray(offset, nl);
            offset = nl + 1;
            if (pending.length + piece.length > policy.maxRequestBytes) { fail(s); return; }
            const line = pending.length === 0 ? piece : Buffer.concat([pending, piece]);
            pending = Buffer.alloc(0);
            if (++inFlight > maxQueue) { fail(s); return; }
            let text: string;
            try { text = UTF8.decode(line); } catch { inFlight--; fail(s); return; }
            void processor(text).then(result => {
              if (closed) return;
              try {
                const bytes = Buffer.from(`${JSON.stringify(result)}\n`);
                if (bytes.byteLength > policy.maxResponseBytes || s.write(bytes) !== bytes.length) fail(s);
              } catch { fail(s); }
            }, () => { fail(s); }).finally(() => { inFlight--; });
          }
        },
        error(s) { fail(s); },
        close() { revoke(); socketClosed(); },
      } }); } catch (error) { closeIfOwned(); throw error; }
      if (closed || !input.active()) { revoke(); socket.end(); throw new Error("Egress admission ended"); }
      })();
      return attachment;
    },
    close() {
      revoke();
      return attachment?.then(async () => { if (socket) await closedSocket; }, async () => { if (socket) await closedSocket; });
    },
  };
}
