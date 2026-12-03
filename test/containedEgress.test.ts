import { expect, test } from "bun:test";
import { createEgressProcessor } from "../src/capabilities/containedEgress.ts";

test("forwards only host-selected model after reservation and records only digest and size", async () => {
  const reservations: any[] = []; const calls: any[] = [];
  const processor = createEgressProcessor({ model: "approved", maxInputTokens: 512, maxOutputTokens: 20, maxRequestBytes: 4096,
    reserve: async x => { reservations.push(x); },
    forward: async body => { calls.push(body); return { choices: [] }; },
  });
  const line = JSON.stringify({ id: "a", messages: [{ role: "user", content: "private" }], max_tokens: 7 });
  expect(await processor(line)).toEqual({ id: "a", result: { choices: [] } });
  expect(calls).toEqual([{ model: "approved", messages: [{ role: "user", content: "private" }], max_tokens: 7, stream: false }]);
  expect(reservations[0]).toMatchObject({ inputTokens: 512, reservedOutputTokens: 7, requestBytes: Buffer.byteLength(JSON.stringify(calls[0])), bodyDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) });
  expect(JSON.stringify(reservations)).not.toContain("private");
  await expect(processor(JSON.stringify({ id: "b", model: "other", messages: [], max_tokens: 1 }))).rejects.toThrow();
  expect(calls).toHaveLength(1);
});

test("an exhausted reservation causes no forward, even under concurrency", async () => {
  let count = 0; let forwarded = 0;
  const processor = createEgressProcessor({ model: "m", maxInputTokens: 512, maxOutputTokens: 10, maxRequestBytes: 1024,
    reserve: async () => { if (++count > 1) throw new Error("exhausted"); },
    forward: async () => { forwarded++; return {}; },
  });
  const line = JSON.stringify({ id: "a", messages: [], max_tokens: 1 });
  const result = await Promise.allSettled([processor(line), processor(line)]);
  expect(result.filter(x => x.status === "fulfilled")).toHaveLength(1);
  expect(forwarded).toBe(1);
});

test("preconnected child receives only host-routed metered model access", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const { ServiceError } = await import("@godspeedai/cognate-runtime-api");
  let version = 0; let state: unknown; const calls: { url: string; auth: string | null; body: any }[] = [];
  const service = {
    async readSharedState() { return { version, state: structuredClone(state) }; },
    async updateSharedState(_c: unknown, x: { expectedVersion: number; update: { snapshot: unknown } }) { if (x.expectedVersion !== version) throw new ServiceError("failed_precondition", "moved"); state = structuredClone(x.update.snapshot); version++; },
    async readProjection() { return { rows: [] }; },
  } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 4, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 513, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  const prepared = await prepareHostEgress({ policy, admission, runId: "child", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture-secret", fetch: (async (url, init) => { calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) }); return Response.json({ choices: [] }); }) as typeof fetch });
  const python = `import os,json\nf=os.fdopen(3,'r+b',buffering=0)\nr=json.dumps({'id':'a','messages':[{'role':'user','content':'hello'}],'max_tokens':1}).encode()+b'\\n'\nf.write(r); print(f.readline().decode().strip(),flush=True); f.write(r); print('EOF:'+str(f.readline()==b''),flush=True)`;
  const child = Bun.spawn(["/usr/bin/python3", "-c", python], { stdio: ["ignore", "pipe", "pipe", "socket-fd"] });
  try {
    await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output.split("\n")[0]!)).toMatchObject({ id: "a", result: { choices: [] } });
    expect(output).toContain("EOF:True");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: policy.destination, auth: "Bearer fixture-secret", body: { model: "m", max_tokens: 1, stream: false } });
    expect(Object.values((state as { reservations: Record<string, { status: string }> }).reservations)[0]!.status).toBe("settled");
    expect(JSON.stringify(state)).not.toContain("fixture-secret");
    expect(JSON.stringify(state)).not.toContain("hello");
  } finally { prepared.close(); child.kill(); }
});


test("refuses a request whose conservative input bound exceeds the approved context", async () => {
  let forwarded = 0;
  const processor = createEgressProcessor({ model: "m", maxInputTokens: 64, maxOutputTokens: 2, maxRequestBytes: 4096, reserve: async () => {}, forward: async () => { forwarded++; return {}; } });
  await expect(processor(JSON.stringify({ id: "a", messages: [{ role: "user", content: "x".repeat(100) }], max_tokens: 1 }))).rejects.toThrow();
  expect(forwarded).toBe(0);
});

test("interruption after dispatch leaves conservative spend reserved and unavailable", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const { reserveEgressCall } = await import("../src/experts/billing.ts");
  let version = 0; let state: unknown; let dispatched!: () => void;
  const dispatchedPromise = new Promise<void>(resolve => { dispatched = resolve; });
  const service = { async readSharedState() { return { version, state: structuredClone(state) }; }, async readProjection() { return { rows: [] }; }, async updateSharedState(_c: unknown, x: { update: { snapshot: unknown } }) { state = structuredClone(x.update.snapshot); version++; } } as never;
  const caller = { actor: { id: "s", kind: "system" as const }, tenant: "t" };
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 4, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "uncertain", limitUsd: 513, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  const prepared = await prepareHostEgress({ policy, admission, runId: "r", active: () => true, service, caller, credential: async () => "fixture", fetch: (async (_url, init) => { dispatched(); await new Promise<void>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("interrupted")), { once: true })); return Response.json({}); }) as typeof fetch });
  const script = `import os,json\nf=os.fdopen(3,'r+b',buffering=0); f.write(json.dumps({'id':'a','messages':[],'max_tokens':1}).encode()+b'\\n'); f.readline()`;
  const child = Bun.spawn(["/usr/bin/python3", "-c", script], { stdio: ["ignore", "ignore", "pipe", "socket-fd"] });
  try {
    await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
    await dispatchedPromise;
    prepared.close(); await child.exited;
    const first = Object.values((state as { reservations: Record<string, { status: string }> }).reservations)[0]!;
    expect(first.status).toBe("reserved");
    await expect(reserveEgressCall(service, caller, { id: "rlm-egress:uncertain:second", operation: "uncertain", lineage: "descendant", root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, maxRequests: 4, maxTotalBytes: 4096 }, runId: "r2", limitUsd: 513, profileDigest: `sha256:${"a".repeat(64)}`, decisionRef: "01ARZ3NDEKTSV4RRFFQ69G5FAV", destination: policy.destination, bodyDigest: `sha256:${"b".repeat(64)}`, model: "m", prices: policy.prices, inputTokens: 512, reservedOutputTokens: 1, requestBytes: 1, maxRequests: 4, maxTotalBytes: 4096 })).rejects.toThrow();
  } finally { prepared.close(); child.kill(); }
});

test("preflight rejects policy bounds exceeding the frozen context or output budget", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 10, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 2048, maxResponseBytes: 1024 };
  const base = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 521, maxOutputTokens: 10, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "none" as const } };
  const service = { async readSharedState() { return { version: 0 }; }, async readProjection() { return { rows: [] }; } } as never;
  const options = { policy, admission: base, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" as const }, tenant: "t" }, credential: async () => undefined };
  await expect(prepareHostEgress(options)).rejects.toThrow();
  await expect(prepareHostEgress({ ...options, admission: { ...base, contextTokens: 522, maxOutputTokens: 9 } })).rejects.toThrow();
  const valid = await prepareHostEgress({ ...options, admission: { ...base, contextTokens: 522 } });
  valid.close();
});

test("preflight fails closed when a global ceiling has unknown prior spend", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 10, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 2048, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 522, maxOutputTokens: 10, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "none" as const } };
  const unknown = { id: "old", kind: "expert-model", model: "m", inputTokens: 1, reservedOutputTokens: 1, createdAt: "2026-01-01T00:00:00Z", prices: null, status: "reserved", sessionId: null };
  const service = { async readSharedState() { return { version: 1, state: { schema: 1, reservations: { old: unknown } } }; }, async readProjection() { return { rows: [{ key: "current", value: { spending: { globalUsd: 10 } } }] }; } } as never;
  await expect(prepareHostEgress({ policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined })).rejects.toThrow(/global spend/);
});

test("preflight refuses an unusable credential without exposing it", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 10, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 2048, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 522, maxOutputTokens: 10, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  const service = { async readSharedState() { throw new Error("must not reach ledger"); } } as never;
  try { await prepareHostEgress({ policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture\nsecret" }); throw new Error("expected refusal"); }
  catch (error) { expect(String(error)).toContain("unusable"); expect(String(error)).not.toContain("fixture"); }
});

test("a rejected FD attachment closes the descriptor exactly once", async () => {
  const { openSync, fstatSync, closeSync } = await import("node:fs");
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const policy = { destination: "http://127.0.0.1:12345/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 1, maxRequestBytes: 1024, maxTotalBytes: 1024, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "http://127.0.0.1:12345/v1", protocol: "openai-compatible" as const, model: "m" } };
  const service = { async readSharedState() { return { version: 0 }; }, async readProjection() { return { rows: [] }; } } as never;
  const prepared = await prepareHostEgress({ policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined });
  const fd = openSync("/dev/null", "r");
  await expect(prepared.attach(fd, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`)).rejects.toThrow();
  expect(() => fstatSync(fd)).toThrow();
  const replacement = openSync("/dev/null", "r");
  try { expect(replacement).toBe(fd); prepared.close(); prepared.close(); expect(() => fstatSync(replacement)).not.toThrow(); }
  finally { closeSync(replacement); }
});

test("lease termination aborts a dispatched egress request and retains its reservation", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const { currentLease, runInContainedLease } = await import("../src/capabilities/containedRunContext.ts");
  let version = 0; let state: unknown; let dispatch!: () => void; let interrupted = false;
  const dispatched = new Promise<void>(resolve => { dispatch = resolve; });
  const service = { async readSharedState() { return { version, state: structuredClone(state) }; }, async readProjection() { return { rows: [] }; }, async updateSharedState(_c: unknown, x: { update: { snapshot: unknown } }) { state = structuredClone(x.update.snapshot); version++; } } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 4, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "lease", limitUsd: 513, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  const child = Bun.spawn(["/usr/bin/python3", "-c", `import os,json\nf=os.fdopen(3,'r+b',buffering=0); f.write(json.dumps({'id':'a','messages':[],'max_tokens':1}).encode()+b'\\n'); f.readline()`], { stdio: ["ignore", "ignore", "pipe", "socket-fd"] });
  let prepared: Awaited<ReturnType<typeof prepareHostEgress>> | undefined;
  try {
    await runInContainedLease({ runId: "r", reach: "host-socket", egress: admission }, async () => {
      const lease = currentLease()!;
      prepared = await prepareHostEgress({ policy, admission, runId: "r", active: () => lease.active, signal: lease.signal, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture", fetch: (async (_url, init) => { dispatch(); await new Promise<void>((_resolve, reject) => init!.signal!.addEventListener("abort", () => { interrupted = true; reject(new Error("aborted")); }, { once: true })); return Response.json({}); }) as typeof fetch });
      await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
      await dispatched;
    });
    expect(interrupted).toBe(true);
    expect(Object.values((state as { reservations: Record<string, { status: string }> }).reservations)[0]!.status).toBe("reserved");
  } finally { prepared?.close(); child.kill(); }
});

test("a late transport response after lease expiry cannot settle the reservation", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const { currentLease, runInContainedLease } = await import("../src/capabilities/containedRunContext.ts");
  let version = 0; let state: unknown; let dispatch!: () => void; let release!: () => void; const late = new Promise<void>(resolve => { release = resolve; });
  const dispatched = new Promise<void>(resolve => { dispatch = resolve; });
  const service = { async readSharedState() { return { version, state: structuredClone(state) }; }, async readProjection() { return { rows: [] }; }, async updateSharedState(_c: unknown, x: { update: { snapshot: unknown } }) { state = structuredClone(x.update.snapshot); version++; } } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 4, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "lease", limitUsd: 513, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  const child = Bun.spawn(["/usr/bin/python3", "-c", `import os,json\nf=os.fdopen(3,'r+b',buffering=0); f.write(json.dumps({'id':'a','messages':[],'max_tokens':1}).encode()+b'\\n'); f.readline()`], { stdio: ["ignore", "ignore", "pipe", "socket-fd"] });
  let prepared: Awaited<ReturnType<typeof prepareHostEgress>> | undefined;
  try {
    await runInContainedLease({ runId: "r", reach: "host-socket", egress: admission }, async () => {
      const lease = currentLease()!;
      prepared = await prepareHostEgress({ policy, admission, runId: "r", active: () => lease.active, signal: lease.signal, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture", fetch: (async () => { dispatch(); await late; return Response.json({}); }) as unknown as typeof fetch });
      await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
      await dispatched;
    });
    release();
    await Bun.sleep(20);
    expect(Object.values((state as { reservations: Record<string, { status: string }> }).reservations)[0]!.status).toBe("reserved");
  } finally { prepared?.close(); child.kill(); }
});
