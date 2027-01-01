// FED-2: what SEA-Forge is asked to allow names the whole request, the resources it asks for included: two requests that differ only
// in those are two requests to it.
import { expect, test } from "bun:test";
import { sha256 } from "../src/institutions/manifest.ts";
import { handmade, host } from "./cell-helpers.ts";
import { go } from "./standing-helpers.ts";

test("J-CELL-REQUEST: the digest the working side's SEA-Forge allows covers the claims and uses that were sent", async () => {
  await host(async ({ plant, book, invite }) => {
    await go(plant, "resource.set", { resource: "van", amount: 10, why: "vans" });
    const asker = await handmade("a").join((await invite({ uses: [{ resource: "van", amount: 2 }] })).code);
    for (const [requestId, asks] of Object.entries({ r1: { claims: [{ resource: "van", amount: 1 }] }, r2: { uses: [{ resource: "van", amount: 2 }] } })) {
      expect(await asker.ask(requestId, asks)).toMatchObject({ ok: true });
      const sent = { requestId, text: `Fill ${requestId}`, facts: { shelf: requestId }, doneWhen: [], chain: [], ...asks };
      const decided = book.allowed("cell.work.accept").at(-1)!.claims.request;
      expect(decided).toBe(sha256(sent));
      expect(decided).not.toBe(sha256({ ...sent, claims: undefined, uses: undefined }));
    }
  });
}, 60_000);
