import { expect, test } from "bun:test";
import { historyOptions } from "../src/ui/experts/ExpertsTeamsPanel.tsx";

test("the open conversation is named by its title when the loaded history does not list it", () => {
  const open = { id: "conversation:assign:case_1:step_1", title: "Add the report" };
  expect(historyOptions(open, []).find((o) => o.value === open.id)?.label).toBe("Add the report");
  expect(historyOptions(open, [{ ...open, messageCount: 2 }]).filter((o) => o.value === open.id)).toHaveLength(1);
});
