// Presentation tests for a run waiting on SEA-Forge (P02): the chat card, the continuation parsing
// and the sidebar label. Mirrors test/ui-ambiguous-step.test.tsx.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { describeApproval } from "../src/ui/ApprovalBar.tsx";
import { GovernanceApprovalCard, governanceApprovalOf, heldCalls } from "../src/ui/GovernanceApprovalCard.tsx";
import { SessionRowButton } from "../src/ui/App.tsx";
import type { SessionRow } from "../src/sidebarView.ts";

describe("GovernanceApprovalCard", () => {
  test("shows exactly what would run, and does not guess between calls", () => {
    const call = (toolCallId: string, tool: string, args: Record<string, unknown>, status: "running" | "success" = "running") => ({ toolCallId, tool, args, status });
    const card = (entries: ReturnType<typeof call>[], capability: string) =>
      renderToStaticMarkup(<GovernanceApprovalCard approvalId="a" capability={capability} calls={heldCalls(entries, capability)} busy={false} onDecide={() => {}} />);
    const bash = card([call("1", "bash", { command: "ls old" }, "success"), call("2", "read", { file_path: "r.ts" }), call("3", "bash", { command: "rm -rf build", cwd: "/w" })], "tool.bash");
    expect(bash).toContain("rm -rf build");
    expect(bash).toMatch(/<dt>cwd<\/dt><dd><pre[^>]*>\/w</);
    expect(bash).not.toContain("ls old");
    expect(bash).not.toContain("r.ts");
    expect(card([call("1", "edit", { file_path: "a.ts", old_string: "one", new_string: "two" })], "tool.edit")).toMatch(/a\.ts.*-one.*\+two/s);
    expect(card([call("1", "bash", { command: "first" }), call("2", "bash", { command: "second" })], "tool.bash")).toMatch(/not known which.*first.*second/s);
    // Nothing sent with a call stays unsaid, and an extra field never stands in for what runs.
    expect(card([call("1", "run_code", { code: "wipe()", command: "ls" })], "tool.run_code")).toMatch(/<dt>code<\/dt><dd><pre[^>]*>wipe\(\)<.*<dt>command<\/dt><dd><pre[^>]*>ls</s);
    const disguised = card([call("1", "run_code", { code: "a();\ndescription: b()" })], "tool.run_code");
    expect(disguised).not.toContain("<dt>description</dt>");
    expect(card([call("1", "edit", { file_path: "secret.ts", old_string: "a", new_string: "b", command: "ls" })], "tool.edit")).toMatch(/Change this file.*secret\.ts.*<dt>command<\/dt>/s);
    expect(describeApproval({ tool: "edit", args: { file_path: "secret.ts", command: "ls" } })).toMatchObject({ question: "Change this file?", subject: "secret.ts" });
    expect(card([call("1", "edit", { file_path: "a.ts", old_string: "x\n", new_string: "x", replace_all: true })], "tool.edit")).toMatch(/-x\n<.*>-\n<.*\+x\n.*<dt>replace_all<\/dt><dd><pre[^>]*>true/s);
    expect(card([], "tool.bash")).toContain("What the action will do is not known here");
  });
  test("says the action has not run, names the external authority and the approval, and offers both decisions", () => {
    const html = renderToStaticMarkup(<GovernanceApprovalCard approvalId="apr-op-1" capability="tool.edit" busy={false} onDecide={() => {}} />);
    expect(html).toContain("Action awaiting approval");
    expect(html).toContain("tool.edit");
    expect(html).toContain("SEA-Forge");
    expect(html).toContain("The action has not run");
    expect(html).toContain("apr-op-1");
    expect(html).toContain(">Approve<");
    expect(html).toContain(">Reject<");
  });

  test("disables both decisions while one is being recorded, and shows an error", () => {
    const html = renderToStaticMarkup(<GovernanceApprovalCard approvalId="apr-op-1" busy={true} error="SEA-Forge refused the resolution" onDecide={() => {}} />);
    expect(html.match(/disabled=""/g)?.length).toBe(2);
    expect(html).toContain("Recording…");
    expect(html).toContain('role="alert"');
    expect(html).toContain("SEA-Forge refused the resolution");
  });
});

describe("governanceApprovalOf", () => {
  test("reads the approval id from the condition and the capability from payload or condition", () => {
    expect(governanceApprovalOf({ condition: { kind: "governance_approval", approvalId: "apr-op-1" }, payload: { capability: "tool.bash" } }))
      .toEqual({ approvalId: "apr-op-1", capability: "tool.bash" });
    expect(governanceApprovalOf({ condition: { kind: "governance_approval", approvalId: "apr-op-2" } })).toEqual({ approvalId: "apr-op-2" });
    expect(governanceApprovalOf({ condition: { kind: "other" } })).toBeUndefined();
  });
});

describe("sidebar", () => {
  const base: SessionRow = { id: "s1", workspaceId: "w1", title: "Edit greeting", lastStatus: "waiting", updatedAt: new Date(0).toISOString() };
  const row = (session: SessionRow) => renderToStaticMarkup(<SessionRowButton session={session} active={false} planPending={false} onOpen={() => {}} onToggleArchive={() => {}} />);
  test("a SEA-Forge escalation reads as an approval wait, not as an unknown wait type", () => {
    const html = row({ ...base, waitingType: "governance-approval" });
    expect(html).toContain("Waiting for approval");
    expect(html).not.toContain("governance-approval");
  });
});
