// The Institutions view says what is so in plain words, and every button calls its capability.
import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

test("institutions view: empty, nobody yet, waiting for you, and a refusal in words", async () => {
  GlobalRegistrator.register();
  try {
    const { act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { CognateProvider } = await import("@godspeedai/cognate-react");
    const { InstitutionsView } = await import("../src/ui/experts/InstitutionsView.tsx");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const calls: [string, unknown][] = [];
    let listed: unknown[] = [];
    const step = { interaction: "approve", role: "Manager", participant: "", substrate: "unassigned", status: "waiting", output: "", verdict: null, note: "", assignmentId: null, tokens: null, answers: ["done", "refused"] };
    const view = {
      institution: { institutionId: "inst-1", title: "Plant", status: "active", revision: 1, digest: "d" },
      plan: { roles: [{ role: "Manager", substrate: "unassigned", participant: "", why: "", steps: ["approve"] }], stages: [{ kind: "person", interactions: ["approve"], when: "risk = high" }], blockers: [] },
      cases: [{ caseId: "case-1", status: "waiting", reason: "Nobody holds the role Manager yet. Waiting for you: approve", text: "Lot 1", revision: 1, ready: false, steps: [step] }],
    };
    const client = { invoke: async (capability: string, input: unknown) => {
      calls.push([capability, input]);
      if (capability === "institution.list") return { institutions: listed };
      if (capability === "institution.decide") throw new Error("That step is not waiting for you");
      return view;
    } };
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const show = async (key: string) => act(async () => { root.render(<CognateProvider key={key} client={client as never}><InstitutionsView state={undefined} workspaceId="w" onObserve={() => {}} /></CognateProvider>); await Bun.sleep(20); });
    const press = async (label: string) => act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!.click(); await Bun.sleep(20); });
    await show("a");
    expect(host.textContent).toContain("No institutions yet");
    listed = [{ institutionId: "inst-1", title: "Plant", status: "active" }];
    await show("b");
    await press("Plant");
    for (const words of ["Nobody holds this role yet", "Waiting for you", "only when risk = high", "Open a case", "Retire"]) expect(host.textContent).toContain(words);
    await press("Done");
    expect(calls).toContainEqual(["institution.decide", { institutionId: "inst-1", caseId: "case-1", interaction: "approve", decision: "done", note: "" }]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("That step is not waiting for you");
    await act(async () => root.unmount());
  } finally {
    await GlobalRegistrator.unregister();
  }
});
