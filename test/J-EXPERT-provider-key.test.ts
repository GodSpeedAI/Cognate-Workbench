// An Expert signs in the way its provider is set up in Settings, and a saved key only reaches the
// address it was entered for. Real provider adapters against two local servers that record headers.
import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { bootApp, withTempHome } from "./helpers.ts";
import { fakeProvider } from "./providerFake.ts";

const KEY = "sk-first-KEY";

test("J-EXPERT-PROVIDER-KEY: an Expert's own route never carries the key to another address", async () => {
  await withTempHome(async (home) => {
    const first = fakeProvider({ acceptKey: KEY });
    const second = fakeProvider({ acceptKey: KEY });
    const { app, client } = await bootApp(home);
    const invoke = (id: string, input: unknown) => client.invoke(id as never, input as never);
    const at = (baseURL: string) => ({ providerId: "fake", baseURL, protocol: "openai-compatible", model: "m" });
    try {
      const workspace = join(home, "workspace");
      await mkdir(workspace, { recursive: true });
      const { workspaceId } = await invoke("workspace.select", { path: workspace }) as { workspaceId: string };
      await app.runtime.idle();
      const ask = async (baseURL: string | undefined, seen: readonly unknown[], extra = {}) => {
        const before = seen.length;
        await invoke("expert.save", { expertId: "builder", name: "Builder", specialization: "code", instructions: "Answer.", tools: [], route: baseURL ? { ...at(baseURL), ...extra } : null });
        await invoke("expert.converse", { expertId: "builder", workspaceId, message: "hi", requestId: crypto.randomUUID() });
        for (let i = 0; i < 400 && seen.length === before; i++) await Bun.sleep(50);
      };
      await invoke("model.configure", { ...at(first.baseURL), apiKey: KEY });
      await ask(first.baseURL, first.seen);
      expect(first.seen.at(-1)?.authorization).toBe(`Bearer ${KEY}`);

      await ask(second.baseURL, second.seen);
      expect(second.seen.length).toBeGreaterThan(0);
      await invoke("model.configure", { ...at(second.baseURL), auth: "none" });
      const moved = second.seen.length;
      await ask(undefined, second.seen);
      expect(second.seen.length).toBeGreaterThan(moved);
      expect(JSON.stringify(second.seen)).not.toContain(KEY);
      // Set to use no key at the key's own address: an Expert cannot ask for it anyway.
      await invoke("model.configure", { ...at(first.baseURL), auth: "none" });
      await ask(first.baseURL, first.seen, { auth: "bearer" });
      expect(first.seen.at(-1)?.authorization).toBeUndefined();
      // An Azure sign in that could never work is refused when the Expert is saved, not when it is used.
      await expect(ask(first.baseURL, first.seen, { auth: "api-key" })).rejects.toThrow(/API version/);
      await expect(invoke("model.configure", { ...at("http://someone:hidden@127.0.0.1:1/v1"), auth: "none" })).rejects.toThrow(/leave the name and password out/);
    } finally { await app.stop(); await first.stop(); await second.stop(); }
  });
}, 90_000);
