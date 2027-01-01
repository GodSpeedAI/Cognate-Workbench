// SEA-Forge #308: questions of one kind must not stand in the list under one name.
import { expect, test } from "bun:test";
import { listNames, type Matter } from "../src/ui/experts/standing/words.ts";

const ask = (id: string, more: Partial<Matter> = {}): Matter => ({ id, kind: "step", at: "2026-01-01T00:00:00Z", step: "settle", asks: "settle", title: "Shelf A is empty", institution: "Store", facts: {}, choices: [], ...more }) as unknown as Matter;

test("a question nothing else is called like keeps its own words", () => {
  expect([...listNames([ask("a")]).values()]).toEqual(["Is the “settle” step finished?"]);
});

test("questions that would share a name are told apart by their work, then what is known, then the team, and last by number", () => {
  const byWork = listNames([ask("a"), ask("b", { title: "Shelf B is empty" })]);
  expect([...byWork.values()]).toEqual(["Is the “settle” step finished? (Shelf A is empty)", "Is the “settle” step finished? (Shelf B is empty)"]);

  const byFacts = listNames([ask("a", { facts: { aisle: 3, stock: 0 } }), ask("b", { facts: { aisle: 7, stock: 0 } })]);
  expect([...byFacts.values()]).toEqual(["Is the “settle” step finished? (aisle 3)", "Is the “settle” step finished? (aisle 7)"]);

  const byTeam = listNames([ask("a"), ask("b", { institution: "Depot" })]);
  expect([...byTeam.values()]).toEqual(["Is the “settle” step finished? (Store)", "Is the “settle” step finished? (Depot)"]);

  // Three that say the same in every way: numbered from the oldest, so every name is its own.
  const same = listNames([ask("late", { at: "2026-01-03T00:00:00Z" }), ask("early"), ask("middle", { at: "2026-01-02T00:00:00Z" })]);
  expect([same.get("early"), same.get("middle"), same.get("late")]).toEqual([1, 2, 3].map((n) => `Is the “settle” step finished? (${n} of 3)`));
});
