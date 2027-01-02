// What an independent judge found missing in the rules themselves. Pure: no app, no model.
import { expect, test } from "bun:test";
import { wider } from "../src/institutions/changes.ts";
import { offConcern } from "../src/institutions/concern.ts";
import { parseCondition } from "../src/institutions/conditions.ts";
import { formerActors, isAuthorizedStepDecider } from "../src/institutions/service.ts";
import type { Binding, Revision } from "../src/institutions/types.ts";
import { holds } from "./institution-fixtures.ts";

test("MAND-7: records for one limit do not support a concern that claims another", () => {
  const off = (shows: string, reason: string) => offConcern(parseCondition(shows)!, reason, "Prices", reason);
  // Whatever the sentence, the reason has to give the limit its records were measured against, once it gives numbers at all.
  for (const said of ["is above 100 again and again", "is above EUR 100", "is 100 or more", "passed 100", ", above 100, is high", ": above 100", "is now far too often above 100", "is over 1 000", "is over 1 million"]) expect(off("price > 5", `The price ${said}`)).toContain("Name that limit in the reason: 5");
  expect(off("price > 100", "The price is above 5")).toContain("Name that limit in the reason: 100");
  for (const other of ["too high in over 3 cases", "high for more than 2 days", "high for 3 or more days", "high at least 3 times", "above 100, up to 250 in places", "high since 2026-12-01"]) expect(off("price > 100", `The price is ${other}`)).toBeNull();
  for (const same of ["over 1.000", "over 1 000", "over 1,000", "over 1 thousand"]) expect(off("price > 1000", `The price is ${same}`)).toBeNull();
  expect(off("wait_minutes > 30", "The wait_minutes are more than 60 minutes")).toContain("Name that limit");
  expect(offConcern(parseCondition("stock < 5")!, "The stock is low", "Order at least 20 units", "")).toBeNull();
  const started = performance.now(); off("price > 5", `The price is ${"1".repeat(50_000)}x ${"1 ".repeat(50_000)}`); expect(performance.now() - started).toBeLessThan(1_000);
  for (const reason of ["The price is above 100", "price > 100", "The price was more than $100 in 3 cases", "The price is too high"]) expect(off("price > 100", reason)).toBeNull();
  expect(off("price > 1000", "The price is over 1,000")).toBeNull();
  expect(off("price < 2.5", "The price is below 2,5")).toBeNull();
});

test("BUR-2: taking one of two watches for the same event away is not a narrowing, as what is left says who decides", () => {
  const event = (when: string | null, type = "checks.held") => ({ kind: "event", source: "github", type, when }), terms = (...watches: unknown[]) => ({ watches, limits: { open: 1, perDay: 1, tokens: 1, payment: 0 } }) as never;
  expect(wider(terms(event(null), event("familiar = no")), terms(event("familiar = no")))).toEqual(["watches"]);
  // Listening to one event less, with the others as they were, asks for less.
  expect(wider(terms(event(null), event(null, "other")), terms(event(null)))).toEqual([]);
});

test("ORCH-3: who led before may not decide any more, also when they named the new lead themselves", () => {
  const ana: Binding = { ...holds("Lead", "person", "Ana"), actorId: "ana" }, kim = holds("Lead", "person", "Kim"), at = (revision: number, by: string, b: Binding) => ({ revision, by, at: "", bindings: [b], items: [] }) as Revision;
  const former = formerActors([at(1, "mara", ana), at(2, "ana", kim)], "Lead", kim);
  expect(former).toEqual(["ana"]);
  expect([isAuthorizedStepDecider(kim, "ana", former), isAuthorizedStepDecider(kim, "kim", former)]).toEqual([false, true]);
});
