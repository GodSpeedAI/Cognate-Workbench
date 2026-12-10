// Governed settlement in Conversation (#219): operation-scope settlement surfaces rendered
// in-stream through the shared contract, replacing the retired bottom-of-chat list. Each
// operation's outcome, the proof's exit code, and why an operation was not settled.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationTimeline } from "../src/ui/ConversationTimeline.tsx";
import type { ConversationRecord } from "../src/workbench/conversationProjection.ts";

const rec = (over: Partial<ConversationRecord> & { readonly eventId: string }): ConversationRecord => ({
  id: over.eventId,
  eventType: "workbench.settlement.recorded",
  cls: "decision",
  salience: [],
  standingClass: "authoritative",
  sessionId: "s1",
  summary: "settlement",
  ...over,
});

describe("Conversation settlement surfaces", () => {
  test("renders nothing when there are no records", () => {
    expect(renderToStaticMarkup(<ConversationTimeline records={[]} />)).toBe("");
  });

  test("names each outcome, exit code and verified digest from the surface keyValues", () => {
    const html = renderToStaticMarkup(<ConversationTimeline records={[
      rec({ eventId: "e1", operationId: "op-1", status: "settled", capability: "tool.edit", exitCode: 0, targetDigest: "sha256:abc123" }),
      rec({ eventId: "e2", operationId: "op-2", status: "rejected", capability: "tool.edit", exitCode: 1, targetDigest: "sha256:def456" }),
    ]} />);
    expect(html).toContain("workbench:operation:op-1");
    expect(html).toContain("settled");
    expect(html).toContain("rejected");
    expect(html).toContain("proof exited");
    expect(html).toContain("sha256:abc123");
    expect(html).toContain("sha256:def456");
  });

  test("says why an operation was not settled", () => {
    const html = renderToStaticMarkup(<ConversationTimeline records={[
      rec({ eventId: "e3", operationId: "op-3", status: "not-attempted", final: true, reason: "no proof was declared for this workspace before the run started" }),
    ]} />);
    expect(html).toContain("not-attempted");
    expect(html).toContain("no proof was declared");
  });

  test("SEA criterion basis renders the criterion line with attempt and observation ids", () => {
    const html = renderToStaticMarkup(<ConversationTimeline records={[
      rec({ eventId: "e4", operationId: "op-4", status: "settled", summary: "Criterion settled", attemptId: "att-4", observationId: "obs-4" }),
    ]} taskRow={undefined} />);
    expect(html).toContain("workbench:operation:op-4");
    expect(html).toContain("att-4");
    expect(html).toContain("obs-4");
  });
});
