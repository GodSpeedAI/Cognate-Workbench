// Two servers started from one checkout at the same time: each page signs in to its own server.
import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { bootApp, withTempHome } from "./helpers.ts";

test("each server serves the page with its own session, and leaves no session on disk", async () => {
  await withTempHome((a) => withTempHome(async (b) => {
    const booted = await Promise.all([bootApp(a), bootApp(b)]);
    try {
      const tokens = booted.map(({ app }) => (app as unknown as { operatorSessionToken: string }).operatorSessionToken);
      const pages = await Promise.all(booted.map(async ({ app }) => (await fetch(new URL("/app.js", app.url))).text()));
      expect(pages.map((page) => tokens.map((token) => page.includes(token)))).toEqual([[true, false], [false, true]]);
      const dir = join(import.meta.dir, "..", ".generated");
      for (const name of await readdir(dir)) {
        const text = await readFile(join(dir, name), "utf8").catch(() => ""); // another server's, gone meanwhile
        expect(tokens.some((token) => text.includes(token))).toBe(false);
      }
    } finally { await Promise.all(booted.map(({ app }) => app.stop())); }
  }));
}, 60_000);
