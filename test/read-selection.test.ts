import { expect, test } from "bun:test";
import { READ_AFTER_MS, selectionReader } from "../src/ui/browser/readSelection.ts";

/** A page whose selection is gone once it was read, as the real one's is. `at` says before which reading a selection arrives. */
function page(at: Record<number, string>) {
  const seen: string[] = [];
  let reads = 0;
  let inPage: string | null = null;
  const hooks: Record<number, () => void> = {};
  const reader = selectionReader({
    read: async () => {
      reads += 1;
      inPage = at[reads] ?? inPage;
      const taken = inPage;
      inPage = null;
      hooks[reads]?.();
      return { selection: taken === null ? null : { name: taken } };
    },
    show: (answer) => void seen.push(answer.selection!.name),
    none: (clicked) => void seen.push(clicked ? "none: say so" : "none"),
    failed: (error) => void seen.push(error.message),
    wait: () => Bun.sleep(0),
  });
  return { reader, seen, hooks, count: () => reads, settle: () => Bun.sleep(60) };
}

test("a click that arrives late is waited for", async () => {
  const p = page({ 4: "A" });
  p.reader.gesture(true);
  await p.settle();
  expect([p.seen, p.count()]).toEqual([["A"], 4]);
});

test("two clicks at once: neither reading is thrown away, and the later one is shown last", async () => {
  const p = page({ 1: "A", 3: "B" });
  p.hooks[1] = () => p.reader.gesture(true); // while A is being read
  p.reader.gesture(true);
  await p.settle();
  expect(p.seen).toEqual(["A", "B"]);
});

test("a click that selects nothing ends and is said; an arrow key at the edge ends quietly; the next one starts anew", async () => {
  const p = page({ [READ_AFTER_MS.length * 2 + 1]: "C" });
  p.reader.gesture(true);
  await p.settle();
  p.reader.gesture(false);
  await p.settle();
  p.reader.gesture(true);
  await p.settle();
  expect(p.seen).toEqual(["none: say so", "none", "C"]);
});

test("what comes after leaving the page is not shown", async () => {
  const p = page({ 2: "A" });
  p.hooks[2] = () => p.reader.stop();
  p.reader.gesture(true);
  await p.settle();
  expect(p.seen).toEqual([]);
});

test("a failed reading is said and ends", async () => {
  const seen: string[] = [];
  selectionReader({ read: async () => { throw new Error("closed"); }, show: () => {}, none: () => {}, failed: (error) => void seen.push(error.message), wait: async () => {} }).gesture(true);
  await Bun.sleep(10);
  expect(seen).toEqual(["closed"]);
});
