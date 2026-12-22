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
let InspectorTab: typeof import("../src/ui/shell/Inspector.tsx").InspectorTab;
let useInspector: typeof import("../src/ui/shell/Inspector.tsx").useInspector;
let ChangesTab: typeof import("../src/ui/changes/ChangesTab.tsx").ChangesTab;
beforeAll(async () => {
  registerDom();
  window.innerWidth = 1400;
  ({ act, cleanup, fireEvent, render } = await import("@testing-library/react/pure"));
  ({ Inspector, InspectorProvider, InspectorTab, useInspector } = await import("../src/ui/shell/Inspector.tsx"));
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

const HEAD = "1".repeat(40);
let fingerprint = "modified:1";
let invoke: (capability: string, input?: unknown) => Promise<unknown> = async (capability: string) => {
  if (capability === "workspace.git.status") {
    return { repository: true, directory: "/p", checkout: false, branch: "main", head: HEAD, ahead: 0, behind: 0, lastSubject: "Start", truncated: false,
      files: [{ path: "src/a.ts", state: "modified", additions: 1, deletions: 1, binary: false, fingerprint }] };
  }
  if (capability === "workspace.git.diff") return { path: "src/a.ts", fingerprint, patch: "diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new\n", truncated: false, binary: false };
  if (capability === "workspace.git.push") return { ok: false, reason: "The remote has commits this branch does not.", message: "! [rejected]" };
  throw new Error(`invocation failed: ${JSON.stringify({ message: "nope" })}`);
};

/** The real client refuses a value that JSON cannot carry. */
const checked = (capability: string, input: unknown) => {
  for (const [name, value] of Object.entries(input as object)) if (value === undefined) throw new Error(`${name} is undefined`);
  return invoke(capability, input);
};

function mount(openPath?: string, onAsk: (text: string) => void = () => undefined) {
  const openRequest = openPath ? { summary: { file_path: openPath, additions: 1, deletions: 0, diffLines: ["+x"] }, turnNumber: 1 } : undefined;
  function Host() {
    const [request, setRequest] = React.useState(openRequest);
    const close = React.useCallback(() => setRequest(undefined), []);
    const { openInspector } = useInspector();
    const [workspace, setWorkspace] = React.useState("w1");
    return (
      <>
        <button type="button" onClick={() => openInspector("context")}>other tab</button>
        <button type="button" onClick={() => openInspector("changes")}>changes tab</button>
        <button type="button" onClick={() => setWorkspace(workspace === "w1" ? "w2" : "w1")}>other workspace</button>
        <InspectorTab id="context" label="Context" order={1}><p>context</p></InspectorTab>
        <ChangesTab invoke={checked} workspaceId={workspace} taskId={undefined} runSignal="" agentEdits={[]} openRequest={request}
          onCloseAgentEdit={close} onSelectEdit={() => undefined} onAsk={onAsk} renderAgentEdit={() => <p>recorded edit</p>} />
      </>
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

  test("'Reviewed' in one workspace says nothing about another at the same path", async () => {
    window.localStorage.clear();
    fingerprint = "modified:1";
    const ui = mount();
    await flush();
    await act(async () => { fireEvent.click(ui.getByText("src/a.ts")); });
    await flush();
    await act(async () => { fireEvent.click(ui.getByLabelText("Reviewed")); });
    expect(ui.getByText("1 of 1 reviewed")).toBeTruthy();
    await act(async () => { fireEvent.click(ui.getByText("other workspace")); });
    await flush();
    expect(ui.getByText("0 of 1 reviewed")).toBeTruthy();
  });

  test("a diff that could not be read can be asked for again", async () => {
    const usual = invoke;
    let down = true;
    invoke = async (capability, input) => {
      if (capability === "workspace.git.diff" && down) throw new Error("git timed out");
      return usual(capability, input);
    };
    try {
      const ui = mount();
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("src/a.ts")); });
      await flush();
      expect(ui.getByText(/git timed out/)).toBeTruthy();
      down = false;
      await act(async () => { fireEvent.click(ui.getByText("Try again")); });
      await flush();
      expect(ui.queryByText(/git timed out/)).toBeNull();
      expect((ui.getByLabelText("Reviewed") as HTMLInputElement).disabled).toBe(false);
    } finally { invoke = usual; }
  });

  test("a repository that names programs is asked about, and the answer goes only with what the person starts", async () => {
    window.localStorage.clear();
    const usual = invoke;
    const sent: unknown[] = [];
    invoke = async (capability, input) => {
      sent.push((input as { programs?: string }).programs);
      if (sent.at(-1) !== "id1") return { repository: false, reason: "Programs.", directory: "", checkout: false, programs: { id: "id1", commands: ["filter.x.clean = evil"] } };
      return usual(capability, input);
    };
    try {
      const ui = mount();
      await flush();
      expect(ui.getByText("filter.x.clean = evil")).toBeTruthy();
      expect(sent.every(id => id === undefined)).toBe(true);
      await act(async () => { fireEvent.click(ui.getByText("Allow and show changes")); });
      await flush();
      expect(ui.getByText("src/a.ts")).toBeTruthy();
      // Coming back to the window is not the person asking: nothing runs, and the list says so.
      sent.length = 0;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await flush();
      expect(sent).toEqual([undefined]);
      expect(ui.getByText("src/a.ts")).toBeTruthy();
      expect(ui.getByText(/may be out of date/)).toBeTruthy();
      await act(async () => { fireEvent.click(ui.getByText("Refresh")); });
      await flush();
      expect(sent.at(-1)).toBe("id1");
      expect(ui.queryByText(/may be out of date/)).toBeNull();
      // Coming back to the tab shows the open diff again without reading it again.
      await act(async () => { fireEvent.click(ui.getByText("src/a.ts")); });
      await flush();
      sent.length = 0;
      await act(async () => { fireEvent.click(ui.getByText("other tab")); });
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("changes tab")); });
      await flush();
      expect(ui.getByText("new")).toBeTruthy();
      expect(sent.every(id => id === undefined)).toBe(true);

      // Neither does coming back while it is still being read: the first answer is shown.
      const reads: Array<() => void> = [];
      const quick = invoke;
      invoke = async (capability, input) => {
        if (capability === "workspace.git.diff") await new Promise<void>(done => { reads.push(done); });
        return quick(capability, input);
      };
      fingerprint = "modified:slow";
      await act(async () => { fireEvent.click(ui.getByText("Refresh")); });
      await flush();
      expect(reads).toHaveLength(1);
      await act(async () => { fireEvent.click(ui.getByText("other tab")); });
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("changes tab")); });
      await flush();
      expect(reads).toHaveLength(1);
      await act(async () => { reads[0]!(); });
      await flush();
      expect(ui.getByText("new")).toBeTruthy();
      fingerprint = "modified:1";
    } finally { invoke = usual; }
  });

  test("an act that ends after the person moved on does not run the other repository's programs", async () => {
    const usual = invoke;
    let finish = () => {};
    const held = new Promise<void>(resolve => { finish = resolve; });
    const sent: { capability: string; workspaceId: string; programs?: string }[] = [];
    invoke = async (capability, input) => {
      const asked = input as { workspaceId: string; programs?: string };
      sent.push({ capability, workspaceId: asked.workspaceId, ...(asked.programs ? { programs: asked.programs } : {}) });
      if (capability === "workspace.git.push") { await held; return usual(capability, input); }
      if (asked.workspaceId === "w2" && asked.programs !== "id2") return { repository: false, reason: "Programs.", directory: "", checkout: false, programs: { id: "id2", commands: ["filter.y.clean = evil"] } };
      return usual(capability, input);
    };
    try {
      const ui = mount();
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("other workspace")); });
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("Allow and show changes")); });
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("other workspace")); });
      await flush();
      await act(async () => { fireEvent.click(ui.getByRole("button", { name: /Push/ })); });
      await act(async () => { fireEvent.click(ui.getByText("other workspace")); });
      await flush();
      sent.length = 0;
      finish();
      await flush();
      expect(sent).toEqual([{ capability: "workspace.git.status", workspaceId: "w2" }]);
    } finally { finish(); invoke = usual; }
  });

  test("a request about a very large selection names its lines", () => {
    const rows = Array.from({ length: 200_000 }, (_, at) => ({ kind: "add" as const, text: "x", newNo: at + 1 }));
    expect(changeRequest("a", rows, "c")).toContain("lines 1-200000");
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
      sent.push([(input as { head?: string }).head, (input as { confirm?: string }).confirm]);
      return sent.length === 1
        ? { ok: false, reason: "Check where this will be pushed.", message: "", confirm: { host: "git.test", repository: "acme/widgets", branch: "main", url: "git@git.test:acme/widgets.git", key: "k1", commit: HEAD } }
        : { ok: true, remote: "origin", branch: "main", sha: HEAD, upstreamSet: false, message: "" };
    };
    try {
      const ui = mount();
      await flush();
      await act(async () => { fireEvent.click(ui.getByText("Push")); });
      await flush();
      expect(ui.getByRole("status").textContent).toContain("acme/widgets");
      await act(async () => { fireEvent.click(ui.getByText("Push to this destination")); });
      await flush();
      expect(ui.getByRole("status").textContent).toContain("Pushed 1111111 to origin/main.");
      expect(sent).toEqual([[HEAD, undefined], [HEAD, "k1"]]);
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
      const all = ui.getByLabelText("All files") as HTMLInputElement;
      expect([all.checked, all.indeterminate]).toEqual([false, true]);
      await act(async () => { fireEvent.click(box("app/.env")); });
      expect(ui.getByText("Commit 3 files")).toBeTruthy();
      expect([all.checked, all.indeterminate]).toEqual([true, false]);
    } finally {
      invoke = original;
    }
  });

  const change = (element: Element, value: string) => act(async () => { fireEvent.change(element, { target: { value } }); });
  const click = async (element: Element) => { await act(async () => { fireEvent.click(element); }); await flush(); };

  /** A repository of one file per workspace, with whatever `answer` overrides. */
  async function withRepository(answer: (capability: string, input: any) => unknown, run: (sent: any[]) => Promise<void>): Promise<void> {
    const original = invoke;
    const sent: any[] = [];
    invoke = async (capability: string, input?: unknown) => {
      sent.push({ capability, ...(input as object) });
      const own = await answer(capability, input);
      if (own !== undefined) return own;
      if (capability !== "workspace.git.status") return original(capability);
      const status = await original(capability) as { files: object[] };
      return { ...status, directory: `/p/${(input as { workspaceId: string }).workspaceId}` };
    };
    try { await run(sent); } finally { invoke = original; }
  }

  test("ticks, message and pull request form stay with their workspace across tab switches", async () => {
    fingerprint = "modified:1";
    await withRepository(() => undefined, async () => {
      const ui = mount();
      await flush();
      await click(ui.getByLabelText("Include src/a.ts"));
      await change(ui.getByLabelText("Commit message"), "half written");
      await click(ui.getByText("Create pull request"));
      await change(ui.getByLabelText("Pull request title"), "My title");
      const kept = () => [(ui.getByLabelText("Include src/a.ts") as HTMLInputElement).checked, (ui.getByLabelText("Commit message") as HTMLTextAreaElement).value, (ui.queryByLabelText("Pull request title") as HTMLInputElement | null)?.value];
      await click(ui.getByText("other tab"));
      await click(ui.getByText("changes tab"));
      expect(kept()).toEqual([false, "half written", "My title"]);
      await click(ui.getByText("other workspace"));
      expect(kept()).toEqual([true, "", undefined]);
      await click(ui.getByText("other workspace"));
      expect(kept()).toEqual([false, "half written", "My title"]);
    });
  });

  test("a pull request form belongs to the branch it was opened for", async () => {
    let branch = "main";
    await withRepository(capability => {
      if (capability === "workspace.git.status") {
        return { repository: true, directory: "/p", checkout: false, branch, head: HEAD, ahead: 0, behind: 0, lastSubject: "Start", truncated: false, files: [] };
      }
      return capability === "workspace.git.pullRequest" ? { ok: true, url: "https://git.test/1", existing: false } : undefined;
    }, async (sent) => {
      const ui = mount();
      await flush();
      await click(ui.getByText("Create pull request"));
      await change(ui.getByLabelText("Pull request title"), "For main");
      branch = "topic";
      await click(ui.getByText("Refresh"));
      await flush();
      expect(ui.getByText(/written for 'main'; 'topic' is checked out now/)).toBeTruthy();
      expect((ui.getByText("Create") as HTMLButtonElement).disabled).toBe(true);
      await click(ui.getByText("Use it for 'topic'"));
      await click(ui.getByText("Create"));
      await flush();
      expect(sent.find(call => call.capability === "workspace.git.pullRequest")).toMatchObject({ branch: "topic", title: "For main" });
    });
  });

  test("Undo stays after a failed undo and goes after a successful one", async () => {
    let restores = 0;
    await withRepository((capability, input) => {
      if (capability !== "workspace.git.discard") return undefined;
      if (!input.undo) return { ref: "refs/workbench/discarded/1", paths: ["src/a.ts"] };
      if (restores++ === 0) throw new Error("'src/a.ts' changed since you discarded it");
      return { ref: input.undo, paths: ["src/a.ts"] };
    }, async (sent) => {
      const ui = mount();
      await flush();
      await click(ui.getByText("src/a.ts"));
      await click(ui.getByText("Discard"));
      expect(sent.find(call => call.capability === "workspace.git.discard")!.files).toEqual([{ path: "src/a.ts", fingerprint }]);
      await click(ui.getByText("Undo"));
      expect(ui.getByRole("alert").textContent).toContain("changed since");
      await click(ui.getByText("Undo"));
      expect(ui.queryByText("Undo")).toBeNull();
    });
  });

  test("a message typed during a slow commit is kept", async () => {
    let finish: (value: unknown) => void = () => undefined;
    await withRepository(capability => capability === "workspace.git.commit" ? new Promise(resolve => { finish = resolve; }) : undefined, async (sent) => {
      const ui = mount();
      await flush();
      await change(ui.getByLabelText("Commit message"), "first");
      await click(ui.getByText("Commit 1 file"));
      expect(sent.find(call => call.capability === "workspace.git.commit")!.files).toEqual([{ path: "src/a.ts", fingerprint }]);
      await change(ui.getByLabelText("Commit message"), "next one");
      await act(async () => { finish({ ok: true, commit: "abc", subject: "first", output: "" }); });
      await flush();
      expect((ui.getByLabelText("Commit message") as HTMLTextAreaElement).value).toBe("next one");
    });
  });

  test("a patch of older content is not shown, and cannot be marked, committed or discarded", async () => {
    fingerprint = "modified:1";
    let answer: (() => void) | undefined;
    await withRepository(capability => capability === "workspace.git.diff" && fingerprint === "modified:2"
      ? new Promise(resolve => { answer = () => resolve({ path: "src/a.ts", fingerprint, patch: "@@ -1 +1 @@\n-old\n+newest\n", truncated: false, binary: false }); })
      : undefined, async () => {
      const ui = mount();
      await flush();
      await change(ui.getByLabelText("Commit message"), "m");
      await click(ui.getByText("src/a.ts"));
      fingerprint = "modified:2";
      await click(ui.getByText("Refresh"));
      const region = ui.getByRole("region", { name: "Changes to src/a.ts" });
      expect(region.textContent).not.toContain("new");
      expect((ui.getByLabelText("Reviewed") as HTMLInputElement).disabled).toBe(true);
      expect((ui.getByText("Discard") as HTMLButtonElement).disabled).toBe(true);
      expect((ui.getByText("Commit 1 file") as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { answer!(); });
      await flush();
      expect(region.textContent).toContain("newest");
      expect((ui.getByText("Commit 1 file") as HTMLButtonElement).disabled).toBe(false);
    });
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
