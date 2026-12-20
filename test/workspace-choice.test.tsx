import { afterAll, beforeAll, expect, test } from "bun:test";
import { registerDom, releaseDom } from "./dom-env.ts";

let rtl: typeof import("@testing-library/react/pure");
let react: typeof import("@godspeedai/cognate-react");
let choice: typeof import("../src/ui/workspaceChoice.ts");
beforeAll(async () => {
  registerDom();
  rtl = await import("@testing-library/react/pure");
  react = await import("@godspeedai/cognate-react");
  choice = await import("../src/ui/workspaceChoice.ts");
});
afterAll(async () => {
  rtl.cleanup();
  await releaseDom();
});

const row = (name: string) => ({ id: "ws-" + name, root: "/work/" + name, title: name, executionWorldId: "local" });

type Select = { name: string; answer(): void; refuse(): void };

/** A page over a server whose answers and whose list (`record`: the current workspace and the choices it has recorded) come when a test says so. */
function page(recorded: string) {
  const selects: Select[] = [];
  let rows: { key: string; value: unknown }[] = [{ key: "current", value: recorded }];
  const listeners = new Set<() => void>();
  const client = {
    invoke: (_: string, input: { path: string }) => new Promise((resolve, reject) => {
      const name = input.path.split("/").pop()!;
      selects.push({
        name,
        answer: () => resolve({ ok: true, workspaceId: "ws-" + name, root: input.path, executionWorldId: "local", choiceId: "choice-" + name }),
        refuse: () => reject(new Error("refused")),
      });
    }),
    projection: () => ({ get: () => rows, subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); } }),
  } as never;
  function Current() {
    const current = react.useProjection("workspaces")?.find((r) => r.key === "current")?.value as string;
    return <p>{choice.useChosenWorkspace()?.id ?? current}</p>;
  }
  const ui = rtl.render(<react.CognateProvider client={client}><Current /></react.CognateProvider>);
  return {
    current: () => ui.container.textContent,
    click: (name: string) => { rtl.act(() => { void choice.chooseWorkspace(client, { path: "/work/" + name }, { known: row(name) }).catch(() => {}); }); },
    add: (name: string) => { rtl.act(() => { void choice.chooseWorkspace(client, { path: "/work/" + name }).catch(() => {}); }); },
    answer: (name: string) => rtl.act(async () => { selects.find((s) => s.name === name)!.answer(); }),
    refuse: (name: string) => rtl.act(async () => { selects.find((s) => s.name === name)!.refuse(); }),
    record: (current: string, ...choices: string[]) => {
      rtl.act(() => {
        rows = [{ key: "current", value: current }, { key: "choices", value: choices.map((c) => "choice-" + c) }];
        for (const l of listeners) l();
      });
    },
  };
}

test("an added workspace is the current one as soon as the server answers, before the list has it", async () => {
  const p = page("ws-old");
  p.add("new");
  expect(p.current()).toBe("ws-old");
  await p.answer("new");
  expect(p.current()).toBe("ws-new");
  p.record("ws-new", "new");
  expect(p.current()).toBe("ws-new");
  p.record("ws-other", "new", "other"); // chosen in another window
  expect(p.current()).toBe("ws-other");
});

test("a listed workspace is current from the click on, only the last click counts, and a refusal goes back to the last one taken", async () => {
  const p = page("ws-old");
  p.click("a");
  expect(p.current()).toBe("ws-a");
  p.click("b");
  await p.answer("a");
  expect(p.current()).toBe("ws-b");
  await p.refuse("b");
  expect(p.current()).toBe("ws-a");
});

test("the list moving to the first of two quick choices does not take the page off the second", async () => {
  const p = page("ws-old");
  p.click("a");
  p.click("b");
  p.record("ws-a", "a");
  await p.answer("a");
  await p.answer("b");
  expect(p.current()).toBe("ws-b");
  p.record("ws-b", "a", "b");
  expect(p.current()).toBe("ws-b");
});

test("a late answer never overrules what the list has already recorded after that choice", async () => {
  const moved = page("ws-old");
  moved.click("a");
  moved.click("b");
  await moved.refuse("b");
  moved.record("ws-c", "a", "c"); // another window chose after a
  await moved.answer("a");
  expect(moved.current()).toBe("ws-c");
  const deleted = page("ws-old");
  deleted.add("a");
  deleted.record("ws-old", "a"); // recorded, and then deleted in another window
  await deleted.answer("a");
  expect(deleted.current()).toBe("ws-old");
});
