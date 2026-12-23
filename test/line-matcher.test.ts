import { describe, expect, test } from "bun:test";
import { lineMatcher, MatchTimeout } from "../src/capabilities/lineMatcher.ts";

const later = () => Date.now() + 20_000;
const engines: [string, string | null][] = [["worker", null]];
const rg = Bun.which("rg");
if (rg) engines.push(["ripgrep", rg]);

for (const [name, engine] of engines) {
  describe(`line matcher with ${name}`, () => {
    test("says which lines match and where, counted in the string's own units", async () => {
      const matcher = lineMatcher("need(le)?", true, engine);
      try {
        expect(await matcher.match(["none", "NEEDLE", "", `é😀${"x".repeat(400)}needle needle`, "n"], later())).toEqual([
          { index: 1, column: 1 },
          { index: 3, column: 404 },
        ]);
        expect(await matcher.match(["none"], later())).toEqual([]);
        const empty = lineMatcher("^$", false, engine);
        try {
          expect(await empty.match(["a", ""], later())).toEqual([{ index: 1, column: 1 }]);
          expect(await empty.match(["a"], later())).toEqual([]);
        } finally {
          empty.close();
        }
      } finally {
        matcher.close();
      }
    });

    test("closing ends a running match, and nothing runs afterwards", async () => {
      const matcher = lineMatcher("(a+)+$", false, engine);
      const running = matcher.match(Array.from({ length: engine ? 200_000 : 1 }, () => `${"a".repeat(engine ? 200 : 40)}b`), later());
      const ended = running.then(() => "finished", (error: Error) => error.name);
      await Bun.sleep(5);
      const from = Date.now();
      matcher.close();
      expect(await ended).toBe("MatcherClosed");
      expect(Date.now() - from).toBeLessThan(3000);
      await expect(matcher.match(["a"], later())).rejects.toThrow();
    });
  });
}

test("a match that backtracks is ended at its time limit", async () => {
  const matcher = lineMatcher("(a+)+$", false, null);
  try {
    await expect(matcher.match([`${"a".repeat(40)}b`], Date.now() + 300)).rejects.toBeInstanceOf(MatchTimeout);
  } finally {
    matcher.close();
  }
});

for (const [name, rg] of [["ripgrep", Bun.which("rg")], ["the worker", null]] as const) {
  test(`${name} looks for no more matching lines than asked`, async () => {
    const matcher = lineMatcher("^", false, rg);
    try {
      const found = await matcher.match(Array.from({ length: 100_000 }, () => ""), Date.now() + 10_000, 2);
      expect(found).toEqual([{ index: 0, column: 1 }, { index: 1, column: 1 }]);
    } finally {
      matcher.close();
    }
  });
}
