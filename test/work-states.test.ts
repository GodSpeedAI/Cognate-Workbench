// EVID-3: proposed, allowed, done, settled and accepted are five separate things. Deterministic: no services.
import { describe, expect, test } from "bun:test";

import { caseAcceptanceState, casePermissionState, caseSettlementState, isCaseSettled, returnedNote } from "../src/domain/workStates.ts";
import { parseCondition } from "../src/institutions/conditions.ts";
import { offConcern } from "../src/institutions/concern.ts";
import type { InstitutionCase, Manifest } from "../src/institutions/types.ts";

const step = (id: string, kind: string, reviews: string | null = null) => ({ id, kind, reviews });
const manifest = { interactions: [step("work", "work"), step("review", "review", "work"), step("settle", "settlement")] } as unknown as Manifest;

describe("EVID-3: no state is ever read from another", () => {
  test("every combination of done, settled, accepted and proposed or allowed is representable and read back as itself", () => {
    const seen = new Set<string>();
    for (const status of ["running", "done"] as const)
      for (const settle of ["pending", "done", "failed"] as const)
        for (const review of ["pending", "done", "failed"] as const)
          for (const record of ["proposed", "active"] as const) {
            const c = { status, steps: { work: { status: "done" }, review: { status: review }, settle: { status: settle } } } as unknown as InstitutionCase;
            const settlement = caseSettlementState(manifest, c), accepted = caseAcceptanceState(manifest, c), permission = casePermissionState({ status: record }, c);
            // Each answer follows its own input alone.
            expect(accepted).toBe(review === "done" ? "accepted" : review === "failed" ? "rejected" : "pending");
            expect(permission).toBe(record === "proposed" ? "proposed" : "allowed");
            expect(settlement).toBe(settle === "failed" ? "rejected" : status !== "done" ? "pending" : settle === "done" ? "settled" : "none");
            expect(isCaseSettled(manifest, c)).toBe(status === "done" && settle === "done");
            seen.add([status, settlement, accepted, permission].join());
          }
    // Done but not settled, accepted but not settled, allowed but not done, proposed and not allowed.
    for (const combination of ["done,none,accepted,allowed", "done,settled,pending,allowed", "running,pending,accepted,allowed", "done,rejected,accepted,proposed"]) expect(seen).toContain(combination);
  });

  test("a step done by another team is called settled only when that case is settled", () => {
    for (const s of [undefined, "none", "pending", "rejected"] as const) {
      expect(returnedNote(s)).toStartWith("Done by the team that holds it");
      expect(returnedNote(s)).not.toEndWith("; settled");
    }
    expect(returnedNote("settled")).toEndWith("; settled");
  });
});

describe("MAND-7: the comparison has to bear on what is claimed", () => {
  const off = (shows: string, reason: string) => offConcern(parseCondition(shows)!, reason, "", reason);
  test("value and direction", () => {
    expect(off("dirt = no", "Recurring dirt")).toContain("opposite");
    expect(off("dirt = yes", "There is no dirt anywhere")).toContain("opposite");
    expect(off("dirt != yes", "It keeps getting dirty")).toContain("opposite");
    expect(off("case_late = false", "Cases are late")).toContain("opposite");
    expect(off("price > 50", "Prices are too low")).toContain("direction");
    expect(off("case_tokens < 10", "Spending is too high")).toContain("direction");
    expect(off("shelf = A", "Shelf B is the trouble")).toContain("value");
    for (const [shows, reason] of [["dirt = yes", "It keeps getting dirty"], ["dirt = no", "The floor is dirt-free"], ["price > 50", "Watch the price"], ["shelf = A", "Shelf A is often empty"], ["case_late = true", "Cases are late"]] as const) expect(off(shows, reason)).toBeNull();
  });
});
