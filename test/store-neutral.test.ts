// CI runs the app on PostgreSQL and a developer's machine runs it on SQLite. A test that opens the SQLite file itself passes
// here and fails there. Read events with `storedEvents` (store-events.ts), or handle both stores.
import { expect, test } from "bun:test";
import { join } from "node:path";

test("a test that looks into the app's store handles both stores", async () => {
  const only = async (file: string) => { const text = await Bun.file(join(import.meta.dir, file)).text(); return /\bFROM events\b/.test(text) && !/COGNATE_POSTGRES_URL|from "postgres"/.test(text); };
  const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(import.meta.dir)].filter((f) => f !== "store-neutral.test.ts").sort();
  expect(files.length).toBeGreaterThan(50);
  const bad: string[] = [];
  for (const f of files) if (await only(f)) bad.push(f);
  expect(bad).toEqual([]);
});
