// A rule that only a test calls proves nothing about the product: the product may decide the same thing elsewhere, and differently.
import { expect, test } from "bun:test";

/** These hold no rule of their own, each for the reason given. */
const READERS: Readonly<Record<string, string>> = {
  reconstructInterTeamState: "shows that the records alone say who asked whom for what; the product keeps no such list",
  selfSettled: "the words of selfSettledDetail, which the product uses",
  conduct: "the product's conductor without its surroundings",
};

test("every function the institutions export is used by the product, not only by tests", async () => {
  const text = new Map<string, string>();
  for (const f of await Array.fromAsync(new Bun.Glob("src/**/*.{ts,tsx}").scan("."))) text.set(f.replaceAll("\\", "/"), (await Bun.file(f).text()).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ""));
  const all = [...text.values()].join("\n"), unused: string[] = [];
  for (const [f, source] of text) if (f.startsWith("src/institutions/")) for (const [, name] of source.matchAll(/^export (?:async )?(?:function|const|class) ([\w$]+)/gm)) {
    if (all.match(new RegExp(`(?<![\\w$])${name!.replace(/\$/g, "\\$")}(?![\\w$])`, "g"))!.length < 2 && !READERS[name!]) unused.push(`${f}: ${name}`);
  }
  expect(text.size).toBeGreaterThan(100);
  expect(unused).toEqual([]);
});
