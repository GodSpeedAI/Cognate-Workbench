import { expect, test } from "bun:test";
import type { GovernanceAuthority, GovernanceDecision } from "@godspeedai/cognate-runtime-bun";
import { askedAs, effectNow, oneQuestionPerEffect, withinEffect } from "../src/capabilities/effectAuthority.ts";

function authority(answers: GovernanceDecision["disposition"][] = []) {
  const asked: { id: string; approval?: string }[] = [];
  const port = oneQuestionPerEffect({ decide: async (op, _world, approval) => { if (op.kind !== "capability") throw new Error("x"); asked.push({ id: op.request.capability.id, ...(approval ? { approval: approval.approvalId } : {}) }); return { disposition: answers.shift() ?? "allow", reason: `answer ${asked.length}` }; } } as GovernanceAuthority);
  return { asked, ask: (id: string, approvalId?: string) => port.decide({ kind: "capability", request: { capability: { id } } } as never, "world:w", approvalId ? { approvalId } : undefined) as Promise<GovernanceDecision> };
}

test("one effect is asked about once, by the name of the tool that runs, and its decision is used once", async () => {
  const a = authority();
  await askedAs("bash", async () => {
    const outer = await a.ask("expert.tool.invoke");
    await withinEffect(effectNow(), "bash", async () => {
      expect(await a.ask("tool.bash")).toBe(outer); expect(a.asked).toEqual([{ id: "tool.bash" }]);
      // Anything more the tool sets off is asked about for itself.
      await a.ask("tool.bash"); await a.ask("tool.edit"); await a.ask("expert.tool.invoke");
    });
  });
  expect(a.asked.map((x) => x.id)).toEqual(["tool.bash", "tool.bash", "tool.edit", "expert.tool.invoke"]);
});

test("a question that waits is asked again with the approval, and only its yes counts for the tool", async () => {
  const a = authority(["escalate", "allow"]);
  await askedAs("edit", async () => {
    expect((await a.ask("expert.tool.invoke")).disposition).toBe("escalate");
    expect(effectNow()!.decision).toBeUndefined();
    await a.ask("expert.tool.invoke", "apr-1");
    await withinEffect(effectNow(), "edit", async () => { expect((await a.ask("tool.edit")).disposition).toBe("allow"); });
  });
  expect(a.asked).toEqual([{ id: "tool.edit" }, { id: "tool.edit", approval: "apr-1" }]);
  const refused = authority(["deny", "deny"]);
  await askedAs("edit", async () => { await refused.ask("expert.tool.invoke"); await withinEffect(effectNow(), "edit", async () => { expect((await refused.ask("tool.edit")).disposition).toBe("deny"); }); });
  expect(refused.asked.length).toBe(2);
});

test("a decision does not reach another tool, another step, or a call that never named its tool", async () => {
  const a = authority();
  await askedAs("bash", async () => { await a.ask("expert.tool.invoke"); expect(() => withinEffect(effectNow(), "edit", async () => {})).toThrow("another tool"); });
  await Promise.all(["one", "two"].map(() => askedAs("bash", async () => { await a.ask("expert.tool.invoke"); await Bun.sleep(1); await withinEffect(effectNow(), "bash", () => a.ask("tool.bash")); })));
  expect(a.asked.length).toBe(3);
  await a.ask("expert.tool.invoke"); await withinEffect(undefined, "bash", () => a.ask("tool.bash"));
  expect(a.asked.slice(3).map((x) => x.id)).toEqual(["expert.tool.invoke", "tool.bash"]);
});
