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
  const prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "child", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture-secret", fetch: (async (url, init) => { calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) }); return Response.json({ choices: [] }); }) as typeof fetch });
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
  const prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller, credential: async () => "fixture", fetch: (async (_url, init) => { dispatched(); await new Promise<void>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("interrupted")), { once: true })); return Response.json({}); }) as typeof fetch });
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
  const options = { release: async () => {}, policy, admission: base, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" as const }, tenant: "t" }, credential: async () => undefined };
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
  await expect(prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined })).rejects.toThrow(/global spend/);
});

test("preflight refuses an unusable credential without exposing it", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 10, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 2048, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 522, maxOutputTokens: 10, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  const service = { async readSharedState() { throw new Error("must not reach ledger"); } } as never;
  try { await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture\nsecret" }); throw new Error("expected refusal"); }
  catch (error) { expect(String(error)).toContain("unusable"); expect(String(error)).not.toContain("fixture"); }
});

test("a rejected FD attachment closes the descriptor exactly once", async () => {
  const { openSync, fstatSync, closeSync } = await import("node:fs");
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const policy = { destination: "http://127.0.0.1:12345/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 1, maxRequestBytes: 1024, maxTotalBytes: 1024, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "http://127.0.0.1:12345/v1", protocol: "openai-compatible" as const, model: "m" } };
  const service = { async readSharedState() { return { version: 0 }; }, async readProjection() { return { rows: [] }; } } as never;
  const prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined });
  const fd = openSync("/dev/null", "r");
  await expect(prepared.attach(fd, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`)).rejects.toThrow();
  expect(() => fstatSync(fd)).toThrow();
  // Take the freed number again. A new descriptor gets the lowest free one, and others may have come free below it meanwhile.
  const opened = [openSync("/dev/null", "r")];
  while (opened.at(-1)! < fd) opened.push(openSync("/dev/null", "r"));
  const replacement = opened.at(-1)!;
  try { expect(replacement).toBe(fd); prepared.close(); prepared.close(); expect(() => fstatSync(replacement)).not.toThrow(); }
  finally { for (const o of opened) closeSync(o); }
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
      prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => lease.active, signal: lease.signal, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture", fetch: (async (_url, init) => { dispatch(); await new Promise<void>((_resolve, reject) => init!.signal!.addEventListener("abort", () => { interrupted = true; reject(new Error("aborted")); }, { once: true })); return Response.json({}); }) as typeof fetch });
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
      prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => lease.active, signal: lease.signal, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => "fixture", fetch: (async () => { dispatch(); await late; return Response.json({}); }) as unknown as typeof fetch });
      await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
      await dispatched;
    });
    release();
    await Bun.sleep(20);
    expect(Object.values((state as { reservations: Record<string, { status: string }> }).reservations)[0]!.status).toBe("reserved");
  } finally { prepared?.close(); child.kill(); }
});

test("cancellation during reservation CAS releases the undispatched row and restores capacity", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  const { reserveEgressCall } = await import("../src/experts/billing.ts");
  let version = 0; let state: unknown; let active = true; let fetched = 0;
  let committed!: () => void; const casCommitted = new Promise<void>(resolve => { committed = resolve; });
  const service = {
    async readSharedState() { return { version, state: structuredClone(state) }; },
    async readProjection() { return { rows: [] }; },
    async updateSharedState(_c: unknown, x: { update: { snapshot: unknown } }) {
      state = structuredClone(x.update.snapshot); version++;
      if (active) { active = false; committed(); } // cancellation lands during the reservation CAS before dispatch
    },
  } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 1, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "undispatched", limitUsd: 513, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "none" as const } };
  const child = Bun.spawn(["/usr/bin/python3", "-c", `import os,json\nf=os.fdopen(3,'r+b',buffering=0); f.write(json.dumps({'id':'a','messages':[],'max_tokens':1}).encode()+b'\\n'); f.readline()`], { stdio: ["ignore", "ignore", "pipe", "socket-fd"] });
  let prepared: Awaited<ReturnType<typeof prepareHostEgress>> | undefined;
  try {
    prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => active, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined, fetch: (async () => { fetched++; return Response.json({}); }) as unknown as typeof fetch });
    await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
    await casCommitted;
    await Bun.sleep(30);
    expect(fetched).toBe(0);
    const rows = Object.values((state as { reservations: Record<string, { status: string; costUsd: number | null; cause: string | null }> }).reservations);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("released");
    expect(rows[0]!.costUsd).toBe(0);
    expect(rows[0]!.cause).toContain("no-dispatch");
    await expect(reserveEgressCall(service, { actor: { id: "s", kind: "system" }, tenant: "t" } as never, { id: "rlm-egress:undispatched:retry", operation: "undispatched", lineage: "root:1", root: { key: admission.root.key, limitUsd: admission.root.limitUsd, maxRequests: 1, maxTotalBytes: 4096 }, runId: "r2", limitUsd: 513, profileDigest: `sha256:${"a".repeat(64)}`, decisionRef: "01ARZ3NDEKTSV4RRFFQ69G5FAV", destination: policy.destination, bodyDigest: `sha256:${"b".repeat(64)}`, model: "m", prices: policy.prices, inputTokens: 512, reservedOutputTokens: 1, requestBytes: 10, maxRequests: 1, maxTotalBytes: 4096 })).resolves.toBeDefined();
  } finally { prepared?.close(); child.kill(); }
});

test("coalesced valid requests in one chunk are split and admitted independently", async () => {
  const { ServiceError } = await import("@godspeedai/cognate-runtime-api");
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  let version = 0; let state: unknown; let fetches = 0;
  const service = { async readSharedState() { return { version, state: structuredClone(state) }; }, async readProjection() { return { rows: [] }; }, async updateSharedState(_c: unknown, x: { expectedVersion: number; update: { snapshot: unknown } }) { if (x.expectedVersion !== version) throw new ServiceError("failed_precondition", "conflict"); state = structuredClone(x.update.snapshot); version++; } } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 4, maxRequestBytes: 120, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "coalesced", limitUsd: 10, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "none" as const } };
  const lines = [1, 2, 3].map(i => JSON.stringify({ id: `r-${i}`, messages: [{ role: "user", content: "x".repeat(30) }], max_tokens: 1 })).join("\n") + "\n";
  expect(Buffer.byteLength(lines)).toBeGreaterThan(policy.maxRequestBytes * 2 + 2);
  const child = Bun.spawn(["/usr/bin/python3", "-c", `import os,sys\nf=os.fdopen(3,'r+b',buffering=0)\nf.write(sys.argv[1].encode())\nfor _ in range(3): print(f.readline().decode(), end='', flush=True)`, lines], { stdio: ["ignore", "pipe", "pipe", "socket-fd"] });
  let prepared: Awaited<ReturnType<typeof prepareHostEgress>> | undefined;
  try {
    prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined, fetch: (async () => { fetches++; return Response.json({ ok: true }); }) as unknown as typeof fetch });
    await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
    const stdout = await new Response(child.stdout).text();
    const replies = stdout.trim().split("\n").map(line => JSON.parse(line));
    expect(replies).toHaveLength(3);
    expect(fetches).toBe(3);
  } finally { prepared?.close(); child.kill(); }
});

test("terminal framing refusal revokes synchronously before queued forwards dispatch", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  let version = 0; let state: unknown; let fetches = 0; let reads = 0;
  let releaseSettings!: () => void; const settingsPending = new Promise<void>(resolve => { releaseSettings = resolve; });
  const service = {
    async readSharedState() { return { version, state: structuredClone(state) }; },
    async readProjection() { if (++reads > 1) await settingsPending; return { rows: [] }; },
    async updateSharedState(_c: unknown, x: { update: { snapshot: unknown } }) { state = structuredClone(x.update.snapshot); version++; },
  } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 4, maxRequestBytes: 90, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "sync-revoke", limitUsd: 10, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "none" as const } };
  const payload = JSON.stringify({ id: "first", messages: [], max_tokens: 1 }) + "\n" + "x".repeat(95) + "\n";
  const child = Bun.spawn(["/usr/bin/python3", "-c", `import os,sys\nf=os.fdopen(3,'r+b',buffering=0)\nf.write(sys.argv[1].encode())\nf.readline()`, payload], { stdio: ["ignore", "ignore", "pipe", "socket-fd"] });
  let prepared: Awaited<ReturnType<typeof prepareHostEgress>> | undefined;
  try {
    prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined, fetch: (async () => { fetches++; return Response.json({ ok: true }); }) as unknown as typeof fetch });
    await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
    await Bun.sleep(20);
    releaseSettings();
    await Bun.sleep(30);
    expect(fetches).toBe(0);
  } finally { prepared?.close(); child.kill(); }
});

test("response byte limit applies to the complete encoded child reply frame", async () => {
  const { prepareHostEgress } = await import("../src/capabilities/containedEgress.ts");
  let version = 0; let state: unknown;
  const service = { async readSharedState() { return { version, state: structuredClone(state) }; }, async readProjection() { return { rows: [] }; }, async updateSharedState(_c: unknown, x: { update: { snapshot: unknown } }) { state = structuredClone(x.update.snapshot); version++; } } as never;
  const policy = { destination: "https://approved.example/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 512, maxOutputTokens: 1, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 64 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "reply-limit", limitUsd: 10, contextTokens: 513, maxOutputTokens: 1, prices: policy.prices, route: { providerId: "p", baseURL: "https://approved.example/v1", protocol: "openai-compatible" as const, model: "m", auth: "none" as const } };
  const child = Bun.spawn(["/usr/bin/python3", "-c", `import os,json\nf=os.fdopen(3,'r+b',buffering=0)\nf.write(json.dumps({'id':'req-1234567890','messages':[],'max_tokens':1}).encode()+b'\\n')\nprint(repr(f.readline()), flush=True)`], { stdio: ["ignore", "pipe", "pipe", "socket-fd"] });
  let prepared: Awaited<ReturnType<typeof prepareHostEgress>> | undefined;
  try {
    prepared = await prepareHostEgress({ release: async () => {}, policy, admission, runId: "r", active: () => true, service, caller: { actor: { id: "s", kind: "system" }, tenant: "t" }, credential: async () => undefined, fetch: (async () => new Response(JSON.stringify({ x: "a".repeat(45) }))) as unknown as typeof fetch });
    await prepared.attach(child.stdio[3] as number, "01ARZ3NDEKTSV4RRFFQ69G5FAV", `sha256:${"a".repeat(64)}`);
    const out = (await new Response(child.stdout).text()).trim();
    expect(out).toBe("b''");
  } finally { prepared?.close(); child.kill(); }
});
