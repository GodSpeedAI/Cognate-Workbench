// What was written and not sent is kept by the tab, box by box.
import { expect, test } from "bun:test";
import { unsentWords } from "../src/ui/composer/unsent.ts";

function storage() {
  const held = new Map<string, string>();
  return { getItem: (k: string) => held.get(k) ?? null, setItem: (k: string, v: string) => void held.set(k, v), removeItem: (k: string) => void held.delete(k), key: (i: number) => [...held.keys()][i] ?? null, get length() { return held.size; } };
}

test("two pages of one workspace keep their own words, and a reload has both", () => {
  const place = storage();
  const words = unsentWords(() => place);
  words.keepBox("page:w", "A came back");
  words.keepBox("page:w#2", "B being typed");
  words.keepBox("page:other#1", "elsewhere");
  expect(words.gather("page:w")).toBe("A came back\nB being typed");
  expect(words.gather("page:w")).toBe("A came back\nB being typed");
  words.keepBox("page:w", "");
  expect(words.gather("page:w")).toBe("");
  expect(words.gather("page:other")).toBe("elsewhere");
});

test("a steer is not kept with the queue: it comes back from its record", () => {
  const place = storage();
  const words = unsentWords(() => place);
  const message = { id: "1", sessionId: "s", writtenFor: "native", text: "t", createdAt: 1 };
  words.keepQueue([message, { ...message, id: "2", steerId: "2", version: 1 }]);
  expect(words.queue()).toEqual([message]);
});

test("without storage nothing breaks", () => {
  const words = unsentWords(() => { throw new Error("refused"); });
  words.keepBox("a", "x");
  expect([words.box("a"), words.gather("a"), words.queue(), words.going()]).toEqual(["", "", [], []]);
});
