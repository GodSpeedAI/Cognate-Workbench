// Settings -> Agents, the earlier file versions: a removal says which files it did not delete and why they
// are still there, and a file left by an unfinished removal can be put back.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { applyPatch } from "../src/agents/harness/governed/apply.ts";
import { syncCopy } from "../src/agents/harness/governed/copy.ts";
import { computePatch } from "../src/agents/harness/governed/patch.ts";
import { bootHarnessApp, makeFakeHost } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

/** An applied change set of two files, then one original changed, and one file an interrupted removal left. */
async function seed(store: string, root: string) {
  const session = join(store, "a".repeat(32));
  const copy = join(session, "copy");
  await mkdir(copy, { recursive: true });
  await writeFile(join(root, "kept-one.txt"), "first\n");
  await writeFile(join(root, "kept-two.txt"), "second\n");
  const synced = await syncCopy(root, copy, {});
  for (const name of ["kept-one.txt", "kept-two.txt"]) await writeFile(join(copy, name), "agent\n");
  const { patch } = (await computePatch({ root, copy, snapshot: synced.snapshot, readOnly: [], repositories: synced.listing.repositories, store: join(session, "patches"), identity: { runId: "r", sessionId: "s", workspaceId: "w" } }))!;
  const dir = join(session, "patches", patch.id);
  await applyPatch(dir, patch);
  const changed = join(dir, "recovery/kept-two.txt");
  await writeFile(changed, "an edit made afterwards\n");
  const id = "11111111-2222-3333-4444-555555555555";
  await mkdir(join(store, ".removing", id), { recursive: true });
  await writeFile(join(store, ".removing", id, "left.txt"), "left behind\n");
  await writeFile(join(store, ".removing", `${id}.json`), JSON.stringify({ from: join(root, "left.txt"), names: [join(store, ".removing", id, "left.txt")] }));
  // And one on a drive that is not there.
  const away = "22222222-2222-3333-4444-555555555555";
  await writeFile(join(store, ".removing", `${away}.json`), JSON.stringify({ from: join(root, "away.txt"), names: [join(root, `.wb-removing-${away}`, "away.txt")] }));
  return { record: join(store, ".removing", `${away}.json`), changed, original: join(dir, "recovery/kept-one.txt"), left: join(root, "left.txt") };
}

describe("E2E earlier file versions", () => {
  test("a removal names what it did not delete, a stranded file goes back, a missing one is dismissed", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      const browser = await chromium.launch();
      try {
        await client.invoke("model.configure", { providerId: "mock", baseURL: "http://127.0.0.1:59993/v1", protocol: "openai-compatible", model: "mock-model-1", apiKey: "" } as never);
        for (const step of ["notice", "apikey"]) await client.invoke("onboarding.dismiss", { step } as never);
        await client.invoke("workspace.select", { path: host.workspace } as never);
        const seeded = await seed(`${home}-agent-sandboxes`, host.workspace);
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.goto(app.url);
        // The link a reply carries (test/harness-recovery.test.ts renders it).
        await page.evaluate(() => document.body.insertAdjacentHTML("afterbegin", '<a href="#earlier-versions" style="position:fixed;z-index:9999;top:0;left:0">kept versions</a>'));
        await page.getByRole("link", { name: "kept versions" }).click();
        await page.getByRole("region", { name: "Earlier file versions" }).getByRole("heading").waitFor({ timeout: 20_000 });
        await page.waitForFunction(() => location.hash === "" && document.querySelector('[aria-label="Earlier file versions"]')!.getBoundingClientRect().top < innerHeight);
        const section = page.getByRole("region", { name: "Earlier file versions" });
        await section.getByRole("button", { name: /^Remove earlier versions/ }).click();
        await section.getByRole("button", { name: /for good$/ }).click();
        const said = section.getByRole("alert");
        await said.getByText("Not deleted").waitFor({ timeout: 20_000 });
        expect(await said.textContent()).toContain(seeded.changed);
        expect(readFileSync(seeded.changed, "utf8")).toBe("an edit made afterwards\n");
        expect(existsSync(seeded.original)).toBe(false);
        await section.scrollIntoViewIfNeeded();
        if (process.env.WB_SHOTS) await page.screenshot({ path: join(process.env.WB_SHOTS, "7-not-deleted.png") });
        await section.getByRole("button", { name: "Put back" }).click();
        await section.getByRole("button", { name: "Put back" }).waitFor({ state: "detached" });
        expect(readFileSync(seeded.left, "utf8")).toBe("left behind\n");
        await section.getByText("cannot be found now").waitFor();
        await section.getByRole("button", { name: "Dismiss…" }).click();
        await section.getByRole("button", { name: "Stop listing this file" }).click();
        await section.getByText("cannot be found now").waitFor({ state: "detached" });
        expect(existsSync(seeded.record)).toBe(false);
      } finally {
        await browser.close();
        await client.close();
        await app.stop();
        await rm(`${home}-agent-sandboxes`, { recursive: true, force: true });
      }
    });
    await rm(host.dir, { recursive: true, force: true });
  }, 120_000);
});
