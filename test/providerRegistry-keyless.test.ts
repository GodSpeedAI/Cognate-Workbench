// J-CFG-model-provider: keyless routes and Azure auth, asserted at the wire through the real
// adapters (global fetch stubbed because the adapters resolve `fetch` when they are built).
import { afterEach, describe, expect, test } from "bun:test";
import { buildProvider, isKeylessRoute, type ModelConfig } from "../src/components/providerRegistry.ts";
import { modelConfigureComponent } from "../src/capabilities/modelConfigure.ts";
import { useProvider } from "../src/capabilities/providerSwitch.ts";
import { changeProviders, fetchWithoutRedirect, readProviderKey, writeProviderKey } from "../src/components/providerKey.ts";
import type { SecretStore } from "../src/secrets.ts";

const boundKey = (baseURL: string, key: string) => `wb-keys-v1 ${JSON.stringify({ [new URL(baseURL).origin]: key })}`;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function store(initial: Record<string, string> = {}): SecretStore {
  const m = new Map(Object.entries(initial));
  return { put: async (k, v) => void m.set(k, v), get: async (k) => m.get(k), delete: async (k) => void m.delete(k) };
}

async function wire(config: ModelConfig, secrets: SecretStore): Promise<{ readonly url: string; readonly headers: Headers; readonly error?: string }> {
  let seen: { url: string; headers: Headers } | undefined;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    seen = { url: typeof input === "string" ? input : String((input as URL | Request instanceof URL ? input : (input as Request).url)), headers: new Headers(init?.headers) };
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  let error: string | undefined;
  try { await buildProvider(config, secrets).generate({ messages: [{ role: "user", content: "x" }] }); } catch (e) { error = e instanceof Error ? e.message : String(e); }
  if (!seen) return { url: "", headers: new Headers(), ...(error ? { error } : {}) };
  return { ...seen, ...(error ? { error } : {}) };
}

const local = (protocol: ModelConfig["protocol"]): ModelConfig => ({ providerId: "loc", baseURL: "http://127.0.0.1:9999/v1/", protocol, model: "m" });

describe("J-CFG-model-provider keyless routes", () => {
  test("isKeylessRoute: loopback by default, explicit none, never when bearer/api-key is chosen", () => {
    expect(isKeylessRoute({ baseURL: "http://localhost:11434/v1" })).toBe(true);
    expect(isKeylessRoute({ baseURL: "http://127.0.0.1:1/v1" })).toBe(true);
    expect(isKeylessRoute({ baseURL: "http://[::1]:1/v1" })).toBe(true);
    expect(isKeylessRoute({ baseURL: "https://api.openai.com/v1" })).toBe(false);
    expect(isKeylessRoute({ baseURL: "https://api.openai.com/v1", auth: "none" })).toBe(true);
    expect(isKeylessRoute({ baseURL: "http://127.0.0.1:1/v1", auth: "bearer" })).toBe(false);
  });

  for (const protocol of ["openai-compatible", "openai-responses", "anthropic-messages"] as const) {
    test(`${protocol}: a local route with no stored key sends no credential and does not fail on the empty key`, async () => {
      const r = await wire(local(protocol), store());
      expect(r.error ?? "").not.toMatch(/Credential unavailable/);
      expect(r.headers.get("authorization")).toBeNull();
      expect(r.headers.get("x-api-key")).toBeNull();
      expect(r.url).not.toContain("//v1");
    });

    test(`${protocol}: a stored key on a local route is still sent`, async () => {
      const r = await wire(local(protocol), store({ "model-provider:loc": boundKey("http://127.0.0.1:9999", "sk-local") }));
      const header = protocol === "anthropic-messages" ? r.headers.get("x-api-key") : r.headers.get("authorization");
      expect(header).toBe(protocol === "anthropic-messages" ? "sk-local" : "Bearer sk-local");
    });

    test(`${protocol}: a remote route with no key still fails closed`, async () => {
      const r = await wire({ ...local(protocol), baseURL: "https://remote.example.invalid/v1" }, store());
      if (protocol === "openai-compatible") expect(r.headers.get("authorization")).toBe("Bearer");
      else expect(r.error ?? "").toMatch(/Credential unavailable/);
    });

    test(`${protocol}: auth none sends nothing even to a remote host`, async () => {
      const r = await wire({ ...local(protocol), baseURL: "https://gateway.example.invalid/v1", auth: "none" }, store({ "model-provider:loc": "ignored" }));
      expect(r.headers.get("authorization")).toBeNull();
      expect(r.headers.get("x-api-key")).toBeNull();
    });
  }

  for (const protocol of ["openai-compatible", "openai-responses", "anthropic-messages"] as const) {
    test(`${protocol}: a saved key is not sent to another address, whatever the route says about signing in`, async () => {
      for (const auth of [undefined, "bearer"] as const) {
        const r = await wire({ ...local(protocol), baseURL: "http://localhost:9999/v1", ...(auth ? { auth } : {}) }, store({ "model-provider:loc": boundKey("http://127.0.0.1:9999/v1", "sk-local") }));
        expect(JSON.stringify([...r.headers])).not.toContain("sk-local");
      }
    });
  }

  test("a key saved before addresses were stored is used for no address, and the next one entered replaces it", async () => {
    const secrets = store({ "model-provider:old": "sk-old" });
    const route = { providerId: "old", baseURL: "https://a.invalid/v1" };
    expect(await readProviderKey(secrets, route)).toBe("");
    await writeProviderKey(secrets, route, "sk-new");
    expect(await secrets.get("model-provider:old")).toBe(boundKey(route.baseURL, "sk-new"));
  });

  test("a configure that cannot be recorded leaves the key and the provider that worked", async () => {
    const secrets = store();
    const working = { providerId: "p", baseURL: "https://a.invalid/v1", protocol: "openai-compatible" as const, model: "m" };
    await writeProviderKey(secrets, working, "sk-works");
    let current: ModelConfig | undefined = working;
    const registry = { get current() { return current; }, swap: async (c: ModelConfig) => { current = c; }, clear: async () => { current = undefined; } };
    let configure!: (input: unknown, ctx: unknown) => Promise<unknown>;
    const service = { startRun: async () => ({ runId: "r" }), getRun: async () => ({ status: "failed" }), events: async function* () { yield { position: 1, eventType: "run.started" }; } };
    modelConfigureComponent({ registry: registry as never, secrets, getService: () => service as never, systemCaller: { actor: { id: "system", kind: "system" }, tenant: "local" } as never })
      .activate({ provide: (_: unknown, handler: typeof configure) => { configure = handler; }, effects: { register() {} } } as never);
    const operator = { actor: { id: "operator", kind: "user" }, tenant: "local" };
    await expect(configure({ ...working, model: "other", apiKey: "sk-typo" }, operator)).rejects.toThrow(/not saved/);
    expect(await readProviderKey(secrets, working)).toBe("sk-works");
    expect(current).toBe(working);
    // Switching to another stored provider that cannot be recorded leaves the one in use as well.
    await expect(useProvider({ registry: registry as never, secrets, getService: () => service as never, systemCaller: {} as never }, { ...working, providerId: "q" })).rejects.toThrow(/not saved/);
    expect(current).toBe(working);
    // Slow, and finished just before it could be cancelled: it is recorded, so nothing is undone. No view can be read.
    let cancelled = false;
    Object.assign(service, { getRun: async () => ({ status: cancelled ? "completed" : "running" }), cancelRun: async () => { cancelled = true; }, readProjection: async () => { throw new Error("busy"); } });
    await configure({ ...working, model: "other", apiKey: "sk-second" }, operator);
    expect(await readProviderKey(secrets, working)).toBe("sk-second");
    expect(current).toMatchObject({ model: "other" });
    for (const baseURL of ["https:///user:hidden@a.invalid/v1", "https://user@a.invalid", "file:///etc/passwd", "nonsense"]) {
      await expect(configure({ ...working, baseURL }, operator)).rejects.toThrow(/base ?URL/);
    }
  }, 15_000);

  test("two providers changed at the same time are changed one after the other: both keys are kept", async () => {
    const m = store();
    const slow: SecretStore = { ...m, get: async (k) => { const v = await m.get(k); await Bun.sleep(5); return v; } };
    const at = (baseURL: string) => ({ providerId: "p", baseURL });
    await Promise.all(["a", "b", "c"].map((n) => changeProviders(() => writeProviderKey(slow, at(`https://${n}.invalid`), `sk-${n}`))));
    expect(await Promise.all(["a", "b", "c"].map((n) => readProviderKey(slow, at(`https://${n}.invalid`))))).toEqual(["sk-a", "sk-b", "sk-c"]);
  });

  test("a key for a new address leaves the key of the one in use alone; removing one leaves the other", async () => {
    const secrets = store();
    const a = { providerId: "p", baseURL: "https://a.invalid/v1" }, b = { providerId: "p", baseURL: "https://b.invalid" };
    await writeProviderKey(secrets, a, "sk-a");
    await writeProviderKey(secrets, b, "sk-b");
    expect([await readProviderKey(secrets, a), await readProviderKey(secrets, b)]).toEqual(["sk-a", "sk-b"]);
    await writeProviderKey(secrets, b, undefined);
    expect([await readProviderKey(secrets, a), await readProviderKey(secrets, b)]).toEqual(["sk-a", ""]);
  });

  test("a redirect is not followed with a key, and the error names both addresses but not the key", async () => {
    const seen: string[] = [];
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => { seen.push(JSON.stringify([...r.headers])); return new Response("{}"); } });
    const first = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${other.port}/v1` } }) });
    try {
      const baseURL = `http://127.0.0.1:${first.port}/v1`;
      for (const protocol of ["openai-compatible", "openai-responses", "anthropic-messages"] as const) {
        const failed = await buildProvider({ providerId: "loc", baseURL, protocol, model: "m", auth: "bearer" }, store({ "model-provider:loc": boundKey(baseURL, "sk-local") }))
          .generate({ messages: [{ role: "user", content: "x" }] }).then(() => "", (e: Error) => e.message);
        expect(failed).not.toBe("");
        expect(failed).not.toContain("sk-local");
      }
      const failed = await fetchWithoutRedirect(baseURL, { headers: { "x-api-key": "sk-local" } }).then(() => "", (e: Error) => e.message);
      expect(failed).toContain(`127.0.0.1:${other.port}`);
      expect(seen).toEqual([]);
    } finally { await first.stop(true); await other.stop(true); }
  });

  test("a redirect within the same address is followed, with the same request", async () => {
    const seen: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (r) => {
      const { pathname } = new URL(r.url);
      if (pathname === "/v1/x") return new Response(null, { status: 307, headers: { location: "/v1/x/" } });
      if (pathname === "/loop") return new Response(null, { status: 302, headers: { location: "/loop" } });
      seen.push(`${r.method} ${await r.text()} ${r.headers.get("x-api-key")}`);
      return new Response("done");
    } });
    try {
      const at = `http://127.0.0.1:${server.port}`;
      expect(await (await fetchWithoutRedirect(`${at}/v1/x`, { method: "POST", body: "hello", headers: { "x-api-key": "k" } })).text()).toBe("done");
      expect(seen).toEqual(["POST hello k"]);
      await expect(fetchWithoutRedirect(`${at}/loop`)).rejects.toThrow(/sends requests on/);
    } finally { await server.stop(true); }
  });

  test("Azure OpenAI: api-key header, api-version query, no Authorization", async () => {
    const r = await wire(
      { providerId: "az", baseURL: "https://res.openai.azure.com/openai/deployments/gpt4", protocol: "openai-completions", model: "gpt4", auth: "api-key", apiVersion: "2024-10-21" },
      store({ "model-provider:az": boundKey("https://res.openai.azure.com", "azure-key") }),
    );
    expect(r.url).toBe("https://res.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-10-21");
    expect(r.headers.get("api-key")).toBe("azure-key");
    expect(r.headers.get("authorization")).toBeNull();
  });
});
