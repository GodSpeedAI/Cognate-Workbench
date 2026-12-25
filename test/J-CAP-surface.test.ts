// A capability may carry an interface surface. It is on while the capability is, follows a hot reload, and can
// name only what this app lists.
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bootApp, enableCapabilityRuntime, registerBundle, waitForRow, wbRows, withTempHome } from "./wb-helpers.ts";
import { carriedSurfaces } from "../src/surfaceCatalog.ts";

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
