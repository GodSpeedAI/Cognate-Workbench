import { describe, expect, test } from "bun:test";
import { institutionDetailState, institutionStatusLabel, orderInstitutions } from "../src/ui/experts/InstitutionsView.tsx";

describe("InstitutionsView roster helpers (#316)", () => {
  test("sorts active and proposed institutions before retired ones while preserving relative order", () => {
    const items = [
      { institutionId: "inst-retired-1", title: "GodSpeed AI operations", status: "retired" },
      { institutionId: "inst-active-1", title: "GodSpeed AI product", status: "active" },
      { institutionId: "inst-proposed-1", title: "GodSpeed AI research", status: "proposed" },
      { institutionId: "inst-active-2", title: "GodSpeed AI operations", status: "active" },
      { institutionId: "inst-retired-2", title: "Old team", status: "retired" },
    ];
    expect(orderInstitutions(items).map((i) => i.institutionId)).toEqual([
      "inst-active-1",
      "inst-proposed-1",
      "inst-active-2",
      "inst-retired-1",
      "inst-retired-2",
    ]);
  });

  test("disambiguates duplicate titles with a short id suffix and leaves unique titles unchanged", () => {
    const items = [
      { institutionId: "inst-abc123", title: "GodSpeed AI operations", status: "active" },
      { institutionId: "inst-xyz789", title: "GodSpeed AI operations", status: "retired" },
      { institutionId: "inst-only01", title: "GodSpeed AI product", status: "active" },
    ];
    expect(institutionStatusLabel(items[0]!, items)).toBe("Active · #abc123");
    expect(institutionStatusLabel(items[1]!, items)).toBe("Retired · #xyz789");
    expect(institutionStatusLabel(items[2]!, items)).toBe("Active");
  });

  test("reports failed instead of staying stuck on loading when institution.read rejects", () => {
    expect(institutionDetailState(false, false)).toBe("loading");
    expect(institutionDetailState(false, true)).toBe("failed");
    expect(institutionDetailState(true, true)).toBe("ready");
    expect(institutionDetailState(true, false)).toBe("ready");
  });
});
