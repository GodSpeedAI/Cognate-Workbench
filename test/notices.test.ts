import { expect, test } from "bun:test";
import { noticesFor } from "../src/ui/notices.ts";

const seen = (status: string) => new Map([["a", status]]);
const kinds = (was: string, now: string) => noticesFor(seen(was), [{ id: "a", title: "Fix parser", lastStatus: now }]).map((n) => n.kind);

test("a session that starts waiting, finishes or fails is news", () => {
  expect(kinds("running", "waiting")).toEqual(["needs-you"]);
  expect(kinds("running", "completed")).toEqual(["finished"]);
  expect(kinds("waiting", "failed")).toEqual(["failed"]);
});
test("no change, a stop by the person, a new session and an archived one are not", () => {
  expect(kinds("completed", "completed")).toEqual([]);
  expect(kinds("running", "cancelled")).toEqual([]);
  expect(noticesFor(new Map(), [{ id: "b", lastStatus: "waiting" }])).toEqual([]);
  expect(noticesFor(seen("running"), [{ id: "a", lastStatus: "completed", archived: true }])).toEqual([]);
});
