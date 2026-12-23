// The cards that ask for a decision: one answer per request, kept until the server waits for it, and never a wrong one.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { registerDom, releaseDom } from "./dom-env.ts";
import type { ToolEntry } from "../src/toolTimeline.ts";
import type { SendAnswer } from "../src/ui/useAnswer.ts";

let dom: typeof import("@testing-library/react/pure");
let ApprovalBar: typeof import("../src/ui/ApprovalBar.tsx").ApprovalBar;
let PlanReviewCard: typeof import("../src/ui/App.tsx").PlanReviewCard;
beforeAll(async () => {
  registerDom();
  dom = await import("@testing-library/react/pure");
  ({ ApprovalBar } = await import("../src/ui/ApprovalBar.tsx"));
  ({ PlanReviewCard } = await import("../src/ui/App.tsx"));
});
afterAll(async () => { await releaseDom(); });
afterEach(() => dom.cleanup());

const entry = (toolCallId: string) => ({ toolCallId, tool: "edit", args: { path: "a.txt" }, status: "running", approval: { status: "pending" } }) as unknown as ToolEntry;
const bar = (id: string, send?: SendAnswer) => <ApprovalBar key={id} entry={entry(id)} send={send} />;
const recorder = () => {
  const answers: boolean[] = [];
  return { answers, send: async (approved: boolean) => { answers.push(approved); } };
};

test("an answer given before the server waits for it is kept, and sent once", async () => {
  const view = dom.render(bar("one"));
  dom.fireEvent.click(view.getByText("Allow once"));
  dom.fireEvent.click(view.getByText("Reject"));
  const { answers, send } = recorder();
  await dom.act(async () => view.rerender(bar("one", send)));
  await dom.act(async () => view.rerender(bar("one", (approved) => send(approved))));
  expect(answers).toEqual([true]);
});

test("the next request is not answered by the last one", async () => {
  const { answers, send } = recorder();
  const view = dom.render(bar("one", send));
  await dom.act(async () => { dom.fireEvent.click(view.getByText("Allow once")); });
  await dom.act(async () => view.rerender(bar("two", send)));
  expect(answers).toEqual([true]);
  await dom.act(async () => { dom.fireEvent.click(view.getByText("Reject")); });
  expect(answers).toEqual([true, false]);
});

test("an answer that did not arrive is said, and can be given again", async () => {
  const { answers, send } = recorder();
  let broken = true;
  const flaky: SendAnswer = async (approved) => { if (broken) throw new Error("offline"); await send(approved); };
  const view = dom.render(bar("one", flaky));
  await dom.act(async () => { dom.fireEvent.click(view.getByText("Allow once")); });
  expect(view.getByRole("alert").textContent).toContain("offline");
  broken = false;
  await dom.act(async () => { dom.fireEvent.click(view.getByText("Reject")); });
  expect(answers).toEqual([false]);
  expect(view.queryByRole("alert")).toBeNull();
});

test("Enter on a button or a link of the plan card, or held down, does not approve the plan; Enter on the card does", async () => {
  const { answers, send } = recorder();
  const view = dom.render(<PlanReviewCard heading="Plan" markdown={"Do it, see [the guide](https://example.invalid)"} send={send} />);
  for (const name of ["View full plan", "Request changes"]) await dom.act(async () => { dom.fireEvent.keyDown(view.getByText(name), { key: "Enter" }); });
  await dom.act(async () => { dom.fireEvent.click(view.getByText("View full plan")); });
  await dom.act(async () => { dom.fireEvent.keyDown(view.getByText("the guide"), { key: "Enter" }); });
  await dom.act(async () => { dom.fireEvent.keyDown(view.getByRole("region"), { key: "Enter", repeat: true }); });
  expect(answers).toEqual([]);
  await dom.act(async () => { dom.fireEvent.keyDown(view.getByRole("region"), { key: "Enter" }); });
  expect(answers).toEqual([true]);
});
