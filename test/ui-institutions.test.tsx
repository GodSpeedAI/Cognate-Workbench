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
    const show = async (key: string) => act(async () => { root.render(<CognateProvider key={key} client={client as never}><InstitutionsView state={undefined} workspaceId="w" onObserve={() => {}} onOpenExpert={() => {}} /></CognateProvider>); await Bun.sleep(20); });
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

/** The view over a fake service: what it sends is recorded, and nothing else is pretended. */
async function mounted(view: unknown, run: (at: { host: HTMLElement; calls: [string, unknown][]; press: (label: string) => Promise<void>; type: (label: string, value: string) => Promise<void> }) => Promise<void>, props: Record<string, unknown> = {}) {
  GlobalRegistrator.register();
  try {
    const { act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { CognateProvider } = await import("@godspeedai/cognate-react");
    const { InstitutionsView } = await import("../src/ui/experts/InstitutionsView.tsx");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const calls: [string, unknown][] = [];
    const client = { invoke: async (capability: string, input: unknown) => { calls.push([capability, input]); return capability === "institution.list" ? { institutions: [{ institutionId: "inst-1", title: "Plant", status: "active" }] } : view; } };
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    await act(async () => { root.render(<CognateProvider client={client as never}><InstitutionsView state={undefined} workspaceId="w" onObserve={() => {}} onOpenExpert={() => {}} {...props} /></CognateProvider>); await Bun.sleep(20); });
    const press = async (label: string) => act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!.click(); await Bun.sleep(20); });
    const type = async (label: string, value: string) => act(async () => {
      const field = [...host.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input, textarea") as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new (window as any).Event("input", { bubbles: true }));
      await Bun.sleep(20);
    });
    await press("Plant");
    await run({ host, calls, press, type });
    await act(async () => root.unmount());
  } finally {
    await GlobalRegistrator.unregister();
  }
}
const active = (more: object = {}) => ({
  institution: { institutionId: "inst-1", title: "Plant", status: "active", revision: 2, digest: "d", revisions: [
    { revision: 1, bindings: [{ role: "Gate", substrate: "program", participant: "facts.present", instructions: "old", reason: "" }] },
    { revision: 2, bindings: [{ role: "Gate", substrate: "program", participant: "facts.present", instructions: "lot", reason: "Counted" }] },
  ] },
  plan: { roles: [{ role: "Gate", substrate: "program", participant: "facts.present", why: "Counted", steps: ["receive"] }], stages: [], blockers: [] },
  cases: [], ...more,
});

test("changing a holder starts from who holds the role now", () => mounted(active(), async ({ calls, press }) => {
  await press("Change");
  await press("Save");
  expect(calls).toContainEqual(["institution.rebind", { institutionId: "inst-1", role: "Gate", expectedRevision: 2, binding: { role: "Gate", substrate: "program", participant: "facts.present", instructions: "lot", reason: "Counted" } }]);
}));

test("a missing fact can be given before trying again, and text stays as it was typed", () => mounted(
  active({ cases: [{ caseId: "case-1", status: "stopped", reason: "receive did not pass: Missing facts: lot", text: "Lot", revision: 2, ready: false, steps: [] }] }),
  async ({ calls, press, type }) => {
    await type("Facts to add", "lot = 0x10\nurgent = true");
    await press("Try again");
    expect(calls).toContainEqual(["institution.advance", { institutionId: "inst-1", caseId: "case-1", facts: { lot: "0x10", urgent: true } }]);
  }));

test.each([["working", false, "Check for results"], ["done", true, "Continue"]] as const)("a stage that is %s can be moved on while another step waits for you", (status, ready, button) => mounted(
  active({ cases: [{ caseId: "case-1", status: "waiting", reason: "Waiting for you: Ana to do receive", text: "Lot", revision: 2, ready, steps: [{ interaction: "make", role: "Worker", participant: "M", substrate: "expert", status, output: "", verdict: null, note: "", assignmentId: null, tokens: null, answers: [] }] }] }),
  async ({ calls, press }) => {
    await press(button);
    expect(calls).toContainEqual(["institution.advance", { institutionId: "inst-1", caseId: "case-1" }]);
  }));

test("Open the Expert opens that Expert", () => {
  const opened: string[] = [];
  const state = {
    experts: { e1: { id: "e1", name: "Ines", definition: { tools: [], specialization: "" } } }, assignments: {}, conversations: {},
    teams: { t1: { id: "t1", name: "Stage", tools: [], limits: { maxConcurrentRuns: 1 }, lifecycle: "active", members: [{ expertId: "e1", role: "specialist", tools: [] }], arrangement: { id: "work", pattern: "sequence", parts: [{ id: "s1", expertId: "e1" }] } } },
  };
  return mounted(active({ plan: { roles: [], stages: [{ kind: "team", interactions: ["inspect"], when: null, teamId: "t1" }], blockers: [] } }), async ({ press }) => {
    await press("Ines");
    await press("Open the Expert");
    expect(opened).toEqual(["e1"]);
  }, { state, onOpenExpert: (id: string) => opened.push(id) });
});

test("opening a conversation leaves Institutions", async () => {
  GlobalRegistrator.register();
  try {
    const { act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { CognateProvider } = await import("@godspeedai/cognate-react");
    const { ExpertsTeamsPanel } = await import("../src/ui/experts/ExpertsTeamsPanel.tsx");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const state = { experts: {}, teams: {}, assignments: {}, messages: {}, revision: 1, conversations: { c1: { id: "c1", workspaceId: "w", expertId: "e1", assignmentIds: [], messageIds: [] } } };
    const rows: Record<string, unknown[]> = { experts: [{ key: "current", value: state }] };
    const stores = new Map<string, unknown>();
    const client = {
      projection: (name: string) => { if (!stores.has(name)) { const value = rows[name] ?? []; stores.set(name, { subscribe: () => () => {}, get: () => value }); } return stores.get(name); },
      // Nothing else the panel asks for matters here, so it is never answered.
      invoke: (capability: string) => (capability === "institution.list" ? Promise.resolve({ institutions: [] }) : new Promise(() => {})),
      subscribe: () => () => {},
    };
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const show = async (openConversationId?: string) => act(async () => { root.render(<CognateProvider client={client as never}><ExpertsTeamsPanel workspaceId="w" onObserve={() => {}} onCheck={() => {}} onOpenSettings={() => {}} openConversationId={openConversationId} /></CognateProvider>); await Bun.sleep(20); });
    await show();
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent === "Institutions")!.click(); await Bun.sleep(20); });
    expect(host.textContent).toContain("No institutions yet");
    await show("c1");
    expect(host.textContent).not.toContain("No institutions yet");
    await act(async () => root.unmount());
  } finally {
    await GlobalRegistrator.unregister();
  }
});

test("coming from a Team an institution made, the page opens on that institution by itself, and on none when two could be meant", async () => {
  const { madeFor } = await import("../src/ui/experts/ExpertsTeamsPanel.tsx");
  expect(madeFor("inst-0123abcd-team-99")).toBe("inst-0123abcd"); expect(madeFor("team-1")).toBeUndefined();
  GlobalRegistrator.register();
  try {
    const { act } = await import("react"), { createRoot } = await import("react-dom/client"), { CognateProvider } = await import("@godspeedai/cognate-react"), { InstitutionsView } = await import("../src/ui/experts/InstitutionsView.tsx");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const reads = async (ids: readonly string[]): Promise<readonly string[]> => {
      const read: string[] = [], root = createRoot(document.body.appendChild(document.createElement("div")));
      const client = { invoke: async (capability: string, input: { institutionId: string }) => { if (capability === "institution.list") return { institutions: ids.map((institutionId) => ({ institutionId, title: institutionId, status: "active" })) }; read.push(input.institutionId); return new Promise(() => {}); } };
      await act(async () => { root.render(<CognateProvider client={client as never}><InstitutionsView ofTeam="inst-0123abcd-team-99" state={undefined} workspaceId="w" onObserve={() => {}} onOpenExpert={() => {}} /></CognateProvider>); await Bun.sleep(20); });
      await act(async () => root.unmount());
      return read;
    };
    expect(await reads(["inst-ffffffff00", "inst-0123abcd11"])).toEqual(["inst-0123abcd11"]);
    expect(await reads(["inst-0123abcd22", "inst-0123abcd11"])).toEqual([]);
  } finally { await GlobalRegistrator.unregister(); }
});

test("reselecting a failed institution retries institution.read and recovers instead of sticking on Loading", async () => {
  GlobalRegistrator.register();
  try {
    const { act } = await import("react"), { createRoot } = await import("react-dom/client"), { CognateProvider } = await import("@godspeedai/cognate-react"), { InstitutionsView } = await import("../src/ui/experts/InstitutionsView.tsx");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let reads = 0;
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const client = {
      invoke: async (capability: string) => {
        if (capability === "institution.list") return { institutions: [{ institutionId: "inst-1", title: "Ops", status: "active" }] };
        reads++;
        if (reads === 1) throw new Error("Failed to fetch");
        return { institution: { institutionId: "inst-1", title: "Ops", status: "active", revision: 1, digest: "d1", revisions: [] }, plan: { roles: [], stages: [], blockers: [] }, cases: [] };
      },
    };
    await act(async () => { root.render(<CognateProvider client={client as never}><InstitutionsView state={undefined} workspaceId="w" onObserve={() => {}} onOpenExpert={() => {}} /></CognateProvider>); await Bun.sleep(20); });
    const row = () => [...host.querySelectorAll("button.experts-row")].find((b) => b.textContent?.includes("Ops")) as HTMLButtonElement;
    await act(async () => { row().click(); await Bun.sleep(20); });
    expect(reads).toBe(1);
    expect(host.textContent).toContain("Could not load this institution.");
    expect(host.textContent).toContain("Try again");
    await act(async () => { row().click(); await Bun.sleep(20); });
    expect(reads).toBe(2);
    expect(host.textContent).not.toContain("Loading this institution…");
    expect(host.textContent).not.toContain("Could not load this institution.");
    await act(async () => root.unmount());
  } finally { await GlobalRegistrator.unregister(); }
});
