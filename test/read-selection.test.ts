import { expect, test } from "bun:test";
import { READ_AFTER_MS, readSelection } from "../src/ui/browser/readSelection.ts";

const at = (capturedAt: string | null) => ({ selection: capturedAt === null ? null : { capturedAt } });
const reads = (...answers: (string | null)[]) => {
  let n = 0;
  return { read: async () => at(answers[Math.min(n++, answers.length - 1)]!), count: () => n };
};
const now = async () => {};

test("a click that arrives late is waited for; the selection from before it is not taken for it", async () => {
  const late = reads(null, "old", "old", "new");
  expect(await readSelection(late.read, "old", () => true, now)).toEqual(at("new"));
  expect(late.count()).toBe(4);
});

test("a click that selects nothing ends, and a later click takes the place of an earlier one", async () => {
  const none = reads("old");
  expect(await readSelection(none.read, "old", () => true, now)).toBeNull();
  expect(none.count()).toBe(READ_AFTER_MS.length);
  let latest = true;
  const replaced = { read: async () => { latest = false; return at("new"); } };
  expect(await readSelection(replaced.read, null, () => latest, now)).toBeNull();
});

test("a failed reading is passed on", async () => {
  await expect(readSelection(async () => { throw new Error("closed"); }, null, () => true, now)).rejects.toThrow("closed");
});
