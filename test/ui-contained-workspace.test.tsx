import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { registerDom, releaseDom } from "./dom-env.ts";
import React from "react";

// react-dom probes `window` when first imported; importing it before the DOM exists disables its input
// events for every ui-* file that later shares this process. So everything DOM-bound loads after register().
let act: typeof import("@testing-library/react/pure").act;
let cleanup: typeof import("@testing-library/react/pure").cleanup;
let fireEvent: typeof import("@testing-library/react/pure").fireEvent;
let render: typeof import("@testing-library/react/pure").render;
let waitFor: typeof import("@testing-library/react/pure").waitFor;
let LocalWorkspaceForm: typeof import("../src/ui/App.tsx").LocalWorkspaceForm;
let readOnlyState: typeof import("../src/ui/containment/access.tsx").readOnlyState;
let workspacePosture: typeof import("../src/ui/App.tsx").workspacePosture;
let selectWorkspaceForExecution: typeof import("../src/ui/App.tsx").selectWorkspaceForExecution;

beforeAll(async () => {
  registerDom();
  ({ act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react/pure"));
  ({ LocalWorkspaceForm, selectWorkspaceForExecution, workspacePosture } = await import("../src/ui/App.tsx"));
  ({ readOnlyState } = await import("../src/ui/containment/access.tsx"));
});
afterEach(async () => {
  await act(async () => {
    cleanup();
    await Promise.resolve();
  });
});
afterAll(async () => {
  await act(async () => {
    cleanup();
    await Promise.resolve();
  });
  await releaseDom();
});

describe("contained workspace picker", () => {
  test("contained posture preselects the sandbox once the host reports it available", async () => {
    const calls: Array<[string, unknown]> = [];
    const invoke = async (capability: string, input: unknown) => {
      calls.push([capability, input]);
      return capability === "execution.containment.inspect"
        ? { executionPosture: "contained", configured: true, platformSupported: true, limits: { timeoutMs: 30_000, maxOutputBytes: 1_048_576 } }
        : {};
    };
    const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);

    await waitFor(() => expect((ui.getByLabelText("Run commands and edit files, inside a sandbox") as HTMLInputElement).checked).toBe(true));
    expect(calls).toContainEqual(["execution.containment.inspect", {}]);
    const local = ui.getByLabelText("Read only for agents") as HTMLInputElement;
    expect(local.checked).toBe(false);

    // The operator's explicit choice wins and is not overridden.
    await act(async () => { fireEvent.click(local); });
    expect(local.checked).toBe(true);
    expect((ui.getByLabelText("Run commands and edit files, inside a sandbox") as HTMLInputElement).checked).toBe(false);
  });

  test("uncontained-local posture keeps local preselected, says so plainly, and selects through workspace.select", async () => {
    const calls: Array<[string, unknown]> = [];
    const invoke = async (capability: string, input: unknown) => {
      calls.push([capability, input]);
      return capability === "execution.containment.inspect"
        ? { executionPosture: "uncontained-local", configured: true, platformSupported: true }
        : {};
    };
    const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);

    await waitFor(() => expect(ui.getByLabelText("Run commands and edit files, inside a sandbox").hasAttribute("disabled")).toBe(false));
    const local = ui.getByLabelText("Local · uncontained — agents run commands and write files on this computer as you") as HTMLInputElement;
    expect(local.checked).toBe(true);

    await selectWorkspaceForExecution(invoke, "/work/project", "local", { executionPosture: "uncontained-local", configured: true, platformSupported: true });
    expect(calls).toContainEqual(["workspace.select", { path: "/work/project" }]);
    expect(calls.some(([capability]) => capability === "workspace.contained.select")).toBe(false);
  });

  test("without host containment the picker stays on local, labelled read only for agents", async () => {
    const invoke = async (capability: string) => capability === "execution.containment.inspect"
      ? { executionPosture: "contained", configured: false, platformSupported: true, reason: "Host containment setup is missing." }
      : {};
    const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);

    await waitFor(() => expect((ui.getByLabelText("Run commands and edit files, inside a sandbox") as HTMLInputElement).disabled).toBe(true));
    expect((ui.getByLabelText("Read only for agents") as HTMLInputElement).checked).toBe(true);
  });

  test("shows safe availability facts and disables containment with the host reason", async () => {
    const invoke = async (capability: string) => capability === "execution.containment.inspect"
      ? { configured: false, platformSupported: true, reason: "Host containment setup is missing." }
      : {};
    const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);

    await waitFor(() => expect((ui.getByLabelText("Run commands and edit files, inside a sandbox") as HTMLInputElement).disabled).toBe(true));
    // Plain words in the form, with the way to set it up.
    expect(ui.getByRole("status").textContent).toContain("Sandboxed editing isn't set up on this computer yet.");
    expect(ui.getByRole("button", { name: "Let agents edit safely" })).toBeTruthy();
  });

  test("uses only the path-only contained capability and never falls back on preflight failure", async () => {
    const calls: Array<[string, unknown]> = [];
    const invoke = async (capability: string, input: unknown) => {
      calls.push([capability, input]);
      if (capability === "workspace.contained.select") throw new Error("Contained workspace preflight failed.");
      return {};
    };

    await expect(selectWorkspaceForExecution(invoke, "/work/contained", "contained", {
      configured: true,
      platformSupported: true,
    })).rejects.toThrow("Contained workspace preflight failed.");
    expect(calls).toEqual([["workspace.contained.select", { path: "/work/contained" }]]);
  });

  test("describes child-only containment and its limits without claiming host isolation", async () => {
    const invoke = async (capability: string) => capability === "execution.containment.inspect"
      ? { configured: true, platformSupported: true, limits: { timeoutMs: 30_000, maxOutputBytes: 1_048_576 } }
      : {};
    const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);

    await waitFor(() => expect(ui.getByRole("status").textContent).toContain("checked when you open the folder"));
    expect(ui.getByRole("status").textContent).toContain("no network");
    expect(ui.getByRole("status").textContent).toContain("stopped after 30 seconds or 1.0 MiB");
    expect(ui.getByRole("status").textContent).toContain("Workbench app itself is not sandboxed");
  });

  test("never names where commands run before the list of worlds has said so", () => {
    expect(workspacePosture("contained-1", undefined, "/work").short).toBe("Unknown");
    expect(workspacePosture("contained-1", { kind: "linux-bubblewrap" }, "/work").short).toBe("Contained");
    expect(workspacePosture("ssh-1", { kind: "ssh" }, "/work").short).toBe("SSH");
    expect(workspacePosture("local", undefined, "/work").short).toBe("Local");
  });

  test("until the server has answered, nothing is called read only and nothing can be opened", async () => {
    for (const invoke of [
      () => new Promise<unknown>(() => {}),
      async () => { throw new Error("offline"); },
    ]) {
      const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);
      await act(async () => { fireEvent.change(ui.getByLabelText("Workspace directory path"), { target: { value: "/work" } }); });
      expect(ui.queryByLabelText("Read only for agents")).toBeNull();
      expect((ui.getByRole("button", { name: "Open" }) as HTMLButtonElement).disabled).toBe(true);
      cleanup();
    }
  });

  test("the access state is unknown until measured, and names a folder whose sandbox cannot be restored", () => {
    const base = { external: false, folder: "/work" };
    expect(readOnlyState({ ...base, inspection: undefined, worldId: "local" })?.kind).toBe("unknown");
    expect(readOnlyState({ ...base, inspection: undefined, worldId: "contained-1" })?.kind).toBe("unknown");
    const ready = { executionPosture: "contained" as const, configured: true, platformSupported: true };
    expect(readOnlyState({ ...base, inspection: ready, worldId: "local" })?.kind).toBe("read-only");
    expect(readOnlyState({ ...base, inspection: ready, worldId: "contained-1" })).toBeUndefined();
    expect(readOnlyState({ ...base, inspection: { ...ready, unavailableWorlds: ["contained-1"] }, worldId: "contained-1" })?.kind).toBe("unavailable");
    expect(readOnlyState({ ...base, inspection: { ...ready, executionPosture: "uncontained-local", configured: false, unavailableWorlds: ["contained-1"] }, worldId: "contained-1" })?.kind).toBe("unavailable");
  });


  test("a refresh that fails drops the earlier answer", async () => {
    let offline = false;
    const invoke = async (capability: string) => {
      if (capability !== "execution.containment.inspect") return new Promise<unknown>(() => {});
      if (!offline) return { executionPosture: "contained", configured: false, platformSupported: true };
      throw new Error("offline");
    };
    const ui = render(<LocalWorkspaceForm invoke={invoke} onClose={() => {}} />);
    await waitFor(() => expect(ui.getByLabelText("Read only for agents")).toBeTruthy());
    // Closing the setup dialog asks again.
    offline = true;
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "Let agents edit safely" })); });
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "Close sandbox setup" })); });
    await waitFor(() => expect(ui.queryByLabelText("Read only for agents") === null).toBe(true));
    expect((ui.getByRole("button", { name: "Open" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a folder opened as read only says so to the server", async () => {
    const calls: Array<[string, unknown]> = [];
    const invoke = async (capability: string, input: unknown) => { calls.push([capability, input]); return {}; };
    await selectWorkspaceForExecution(invoke, "/work/p", "local", { executionPosture: "contained", configured: false, platformSupported: true });
    expect(calls).toEqual([["workspace.select", { path: "/work/p", agents: "read-only" }]]);
  });

});
