// A connection test and a model lookup can send a saved key to a path the caller chooses.
// They are for a person: an agent, or anything inside a run, is refused before a key is read.
import { expect, test } from "bun:test";
import { providerManageComponent } from "../src/capabilities/providerManage.ts";
import { providerSwitchComponent } from "../src/capabilities/providerSwitch.ts";

for (const [id, component] of [["model.catalog", providerManageComponent], ["provider.test", providerSwitchComponent]] as const) {
  test(`${id} is refused for an agent and inside a run, and reads nothing`, async () => {
    const touched: string[] = [];
    const untouched = (name: string) => new Proxy({}, { get: () => { touched.push(name); throw new Error(`${name} was used`); } });
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    component({ registry: untouched("registry"), secrets: untouched("secrets"), getService: () => { touched.push("service"); throw new Error("service was used"); } } as never)
      .activate({ provide: (c: { id: string }, h: (input: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(c.id, h) } as never);
    const input = { providerId: "p", protocol: "openai-compatible", baseURL: "https://api.example.invalid/elsewhere" };
    for (const ctx of [{ actor: { id: "a", kind: "agent" } }, { actor: { id: "u", kind: "user" }, runId: "r1" }]) {
      await expect(handlers.get(id)!(input, ctx)).rejects.toThrow("only a direct human operator");
    }
    expect(touched).toEqual([]);
  });
}
