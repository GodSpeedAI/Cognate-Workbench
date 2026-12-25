// A capability may carry an interface surface. It is on while the capability is, follows a hot reload, and can
// name only what this app lists.
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bootApp, enableCapabilityRuntime, registerBundle, waitForRow, wbRows, withTempHome } from "./wb-helpers.ts";
import { carriedSurfaces, proposedSurface, serveWorkbenchSurfaces } from "../src/surfaceCatalog.ts";
import { toolsForTurn, WORDS_ONLY } from "../src/agents/agentCoding.ts";

const CAP = "capability.bundle.focus";
const surface = (accent: string) => ({ name: "Focus", purpose: "Fewer things on screen", look: { accent }, hide: ["experts"] });
const manifest = (s: object) => ({ name: "Focus kit", purpose: "a calmer app", skills: [], surface: s });

test("a capability's surface is on while it is, follows a reload, and goes when it is turned off", async () => {
  await withTempHome(async (home) => {
    const dir = join(home, "authoring"); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "README.md"), "# Focus");
    const { app, client } = await bootApp(home);
    try {
      await enableCapabilityRuntime(app, client);
      const carried = async () => carriedSurfaces(await wbRows(app));
      // Rows follow events a moment later, so a change is waited for; a change that never comes still fails.
      const accents = async () => (await carried()).map((c) => JSON.parse(c.raw).look.accent as string);
      const settles = async (want: readonly string[]) => { for (const until = Date.now() + 10_000; Date.now() < until && JSON.stringify(await accents()) !== JSON.stringify(want);) await Bun.sleep(20); expect(await accents()).toEqual([...want]); };
      await registerBundle(app, client, { capabilityId: CAP, sourceDir: dir, manifest: manifest(surface("#a04000")) });
      expect(await carried()).toEqual([]);
      await client.invoke("capability.bundle.activate", { capabilityId: CAP });
      await waitForRow(app, `activation/${CAP}/user`);
      expect((await carried()).map((c) => [c.from, JSON.parse(c.raw).look.accent])).toEqual([["Focus kit", "#a04000"]]);
      await registerBundle(app, client, { capabilityId: CAP, sourceDir: dir, manifest: manifest(surface("#205090")) });
      // A newer version waits until it is turned on.
      expect(JSON.parse((await carried())[0]!.raw).look.accent).toBe("#a04000");
      await client.invoke("capability.bundle.activate", { capabilityId: CAP });
      await settles(["#205090"]);
      await client.invoke("capability.bundle.deactivate", { capabilityId: CAP });
      await settles([]);
      await expect(registerBundle(app, client, { capabilityId: CAP, sourceDir: dir, manifest: manifest({ ...surface("#205090"), hide: ["approvals"] }) })).rejects.toThrow(/surface refused/);
    } finally { await app.stop(); }
  });
}, 60_000);

test("a kept capability surface is off with its capability and in safe mode, and a person's own is not", async () => {
  await withTempHome(async (home) => {
    const { app } = await bootApp(home);
    try {
      const active = new Map<string, unknown>([
        [`bundle-version/${CAP}/1`, { name: "Focus kit", manifest: manifest(surface("#a04000")) }],
        [`activation/${CAP}/user`, { capabilityId: CAP, state: "active", version: "1" }],
      ]);
      const inactive = new Map([...active].filter(([k]) => !k.startsWith("activation/")));
      const owner = { tenant: "local", operator: "person" };
      const ask = (rows: ReadonlyMap<string, unknown>, safe: boolean, body?: object) => serveWorkbenchSurfaces(new Request("http://app/surfaces", body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}), app.runtime.store, owner, rows, safe);
      const states = async (rows: ReadonlyMap<string, unknown>, safe = false) => Object.fromEntries(((await (await ask(rows, safe)).json()) as { name: string; on: boolean }[]).map((k) => [k.name, k.on]));
      const [offer] = carriedSurfaces(active);
      expect((await ask(active, false, { op: "keep", raw: offer!.raw, version: 0 })).status).toBe(200);
      const own = JSON.stringify({ name: "Mine", purpose: "my own", look: { accent: "#205090" } });
      expect((await ask(active, false, { op: "keep", raw: own, version: 0 })).status).toBe(200);
      expect(await states(active)).toEqual({ Focus: true, Mine: true });
      expect(await states(inactive)).toEqual({ Focus: false, Mine: true });
      expect(await states(active, true)).toEqual({ Focus: false, Mine: true });
      expect((await ask(inactive, false, { op: "set", name: "Focus", on: true, version: 1 })).status).toBe(409);
      // A change to it is still the capability's.
      const changed = JSON.stringify({ ...JSON.parse(offer!.raw), purpose: "Changed by hand" });
      expect((await ask(active, false, { op: "keep", raw: changed, version: 1 })).status).toBe(200);
      expect(await states(inactive)).toEqual({ Focus: false, Mine: true });
    } finally { await app.stop(); }
  });
}, 60_000);

test("words that look like JSON stay words, and a turn that only answers has no tools", () => {
  const said = proposedSurface({ name: "Note", purpose: "[1,2]", panels: JSON.stringify([{ title: "{a}", place: "top", blocks: [{ kind: "text", text: "[1,2]" }] }]) });
  expect("surface" in said && JSON.parse(said.surface).panels[0].blocks[0].text).toBe("[1,2]");
  expect(toolsForTurn(WORDS_ONLY, undefined, "case-1")).toEqual([]);
  expect(toolsForTurn("minimal", undefined, "case-1").length).toBeGreaterThan(toolsForTurn("minimal", undefined, undefined).length);
});
