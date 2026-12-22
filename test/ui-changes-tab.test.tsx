// The Changes tab against a fake client: edit links, "Reviewed" tied to content, real failures.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { registerDom, releaseDom } from "./dom-env.ts";
import React from "react";
import { changeRequest, maySecret, patchRows } from "../src/ui/changes/changesModel.ts";

let act: typeof import("@testing-library/react/pure").act;
let cleanup: typeof import("@testing-library/react/pure").cleanup;
let fireEvent: typeof import("@testing-library/react/pure").fireEvent;
let render: typeof import("@testing-library/react/pure").render;
let Inspector: typeof import("../src/ui/shell/Inspector.tsx").Inspector;
let InspectorProvider: typeof import("../src/ui/shell/Inspector.tsx").InspectorProvider;
let useInspector: typeof import("../src/ui/shell/Inspector.tsx").useInspector;
let ChangesTab: typeof import("../src/ui/changes/ChangesTab.tsx").ChangesTab;
beforeAll(async () => {
  registerDom();
  window.innerWidth = 1400;
  ({ act, cleanup, fireEvent, render } = await import("@testing-library/react/pure"));
  ({ Inspector, InspectorProvider, useInspector } = await import("../src/ui/shell/Inspector.tsx"));
  ({ ChangesTab } = await import("../src/ui/changes/ChangesTab.tsx"));
});
afterAll(async () => { await releaseDom(); });
afterEach(async () => { await act(async () => { cleanup(); await Promise.resolve(); }); window.localStorage.clear(); });

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
function Opener() {
  const { openInspector } = useInspector();
  React.useEffect(() => { openInspector("changes"); }, [openInspector]);
  return null;
}

let fingerprint = "modified:1";
let invoke: (capability: string, input?: unknown) => Promise<unknown> = async (capability: string) => {
  if (capability === "workspace.git.status") {
    return { repository: true, directory: "/p", checkout: false, branch: "main", ahead: 0, behind: 0, lastSubject: "Start", truncated: false,
      files: [{ path: "src/a.ts", state: "modified", additions: 1, deletions: 1, binary: false, fingerprint }] };
  }
  if (capability === "workspace.git.diff") return { path: "src/a.ts", patch: "diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new\n", truncated: false, binary: false };
  if (capability === "workspace.git.push") return { ok: false, reason: "The remote has commits this branch does not.", message: "! [rejected]" };
  throw new Error(`invocation failed: ${JSON.stringify({ message: "nope" })}`);
};

function mount(openPath?: string) {
  const openRequest = openPath ? { summary: { file_path: openPath, additions: 1, deletions: 0, diffLines: ["+x"] }, turnNumber: 1 } : undefined;
  function Host() {
    const [request, setRequest] = React.useState(openRequest);
    const close = React.useCallback(() => setRequest(undefined), []);
    return (
      <ChangesTab invoke={invoke} workspaceId="w1" taskId={undefined} runSignal="" agentEdits={[]} openRequest={request}
        onCloseAgentEdit={close} onSelectEdit={() => undefined} onAsk={() => undefined} renderAgentEdit={() => <p>recorded edit</p>} />
    );
  }
  return render(<InspectorProvider><Opener /><Host /><Inspector sidebarWidth={280} /></InspectorProvider>);
}

describe("Changes tab", () => {
  test("an edit link opens that file's real diff", async () => {
    const ui = mount("/p/src/a.ts");
    await flush();
    await flush();
    expect(ui.getByRole("region", { name: "Changes to src/a.ts" }).textContent).toContain("new");
    expect(ui.queryByText("recorded edit")).toBeNull();
  });

  test("an edit to a file with no changes shows what the agent reported", async () => {
    const ui = mount("gone.ts");
    await flush();
    expect(ui.getByText("recorded edit")).toBeTruthy();
  });

  test("'Reviewed' lasts only while the content is the same", async () => {
    fingerprint = "modified:1";
    const ui = mount();
    await flush();
    await act(async () => { fireEvent.click(ui.getByText("src/a.ts")); });
    await flush();
    await act(async () => { fireEvent.click(ui.getByLabelText("Reviewed")); });
    expect(ui.getByText("1 of 1 reviewed")).toBeTruthy();
    fingerprint = "modified:2";
    await act(async () => { fireEvent.click(ui.getByText("Refresh")); });
    await flush();
    expect(ui.getByText("0 of 1 reviewed")).toBeTruthy();
  });

  test("a rejected push shows the reason and Git's words", async () => {
    const ui = mount();
    await flush();
    await act(async () => { fireEvent.click(ui.getByText("Push")); });
    await flush();
    expect(ui.getByRole("alert").textContent).toContain("The remote has commits this branch does not.");
    expect(ui.getByRole("alert").textContent).toContain("[rejected]");
  });

  test("a sandboxed push shows its destination and sends the confirmation back", async () => {
    const sent: unknown[] = [];
    const original = invoke;
    invoke = async (capability: string, input?: unknown) => {
      if (capability !== "workspace.git.push") return original(capability);
      sent.push((input as { confirm?: string }).confirm);
      return sent.length === 1
        ? { ok: false, reason: "Check where this will be pushed.", message: "", confirm: { host: "git.test", repository: "acme/widgets", branch: "main", url: "git@git.test:acme/widgets.git", key: "k1" } }
        : { ok: true, remote: "origin", branch: "main", upstreamSet: false, message: "" };
    };
    try {
      const ui = mount();
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("Push")); });
      await flush();
      expect(ui.getByRole("status").textContent).toContain("acme/widgets");
      await act(async () => { fireEvent.click(ui.getByText("Push to this destination")); });
      await flush();
      expect(sent).toEqual([undefined, "k1"]);
      expect(ui.getByRole("status").textContent).toContain("Pushed to origin/main.");
    } finally {
      invoke = original;
    }
  });

  test("a new file that may hold a secret is listed unticked, also after 'All files'", async () => {
    const original = invoke;
    const file = (path: string, state: string) => ({ path, state, additions: 1, deletions: 0, binary: false, fingerprint: path });
    invoke = async (capability: string) => capability === "workspace.git.status"
      ? { repository: true, directory: "/p", checkout: false, branch: "main", ahead: 0, behind: 0, lastSubject: "s", truncated: false,
          files: [file("app/.env", "untracked"), file("a.ts", "modified"), file(".env.example", "untracked")] }
      : original(capability);
    try {
      const ui = mount();
      await flush();
      const box = (path: string) => ui.getByLabelText(`Include ${path}`) as HTMLInputElement;
      expect([box("app/.env").checked, box("a.ts").checked, box(".env.example").checked]).toEqual([false, true, true]);
      expect(ui.getByText("May hold a secret")).toBeTruthy();
      expect(ui.getByText("Commit 2 files")).toBeTruthy();
      await act(async () => { fireEvent.click(ui.getByLabelText("All files")); });
      await act(async () => { fireEvent.click(ui.getByLabelText("All files")); });
      expect(box("app/.env").checked).toBe(false);
      await act(async () => { fireEvent.click(box("app/.env")); });
      expect(ui.getByText("Commit 3 files")).toBeTruthy();
    } finally {
      invoke = original;
    }
  });

  test("secret-looking names", () => {
    for (const path of [".env", "a/.env.local", "x.pem", "tls.key", "id_rsa", "id_ed25519.pub", "credentials-prod.json", "c.p12", "c.PFX"]) expect([path, maySecret(path)]).toEqual([path, true]);
    for (const path of [".env.example", ".env.sample", "a/.env.template", "environment.ts", "keys.ts", "credentials.md"]) expect([path, maySecret(path)]).toEqual([path, false]);
  });

  test("diff rows carry both line numbers, and a request names path and lines", () => {
    const rows = patchRows("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -3,2 +3,2 @@\n keep\n--- dashes\n+new\n");
    expect(rows.slice(1)).toEqual([
      { kind: "ctx", oldNo: 3, newNo: 3, text: "keep" }, { kind: "del", oldNo: 4, text: "-- dashes" }, { kind: "add", newNo: 4, text: "new" },
    ]);
    const request = changeRequest("a", rows.flatMap(row => row.kind === "hunk" ? [] : [row]), " fix ");
    expect(request).toStartWith("In `a` (lines 3-4):");
    expect(request).toEndWith("fix");
  });
});
