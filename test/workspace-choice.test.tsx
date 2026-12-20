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

/** A client whose answers wait, and a page that says which workspace is current while the projection still has `recorded`. */
function page(recorded: string) {
  const answers: { path: string; resolve(): void; reject(e: Error): void }[] = [];
  const client = {
    invoke: (_: string, input: { path: string }) => new Promise((resolve, reject) => answers.push({
      path: input.path,
      resolve: () => resolve({ ok: true, workspaceId: "ws-" + input.path.split("/").pop(), root: input.path, executionWorldId: "local" }),
      reject,
    })),
  } as never;
  function Current({ recordedId }: { readonly recordedId: string }) {
    const chosen = choice.useChosenWorkspace(recordedId);
    return <p>{(chosen?.id ?? recordedId) + " " + (chosen?.title ?? "")}</p>;
  }
  const at = (id: string) => <react.CognateProvider client={client}><Current recordedId={id} /></react.CognateProvider>;
  const ui = rtl.render(at(recorded));
  return { client, answers, text: () => ui.container.textContent, record: (id: string) => ui.rerender(at(id)) };
}

test("an added workspace is the current one as soon as the server answers, before the projection has it", async () => {
  const { client, answers, text, record } = page("ws-old");
  const added = choice.chooseWorkspace(client, { path: "/work/new" });
  expect(text()).toBe("ws-old ");
  await rtl.act(async () => { answers[0]!.resolve(); await added; });
  expect(text()).toBe("ws-new new");
  record("ws-new");
  expect(text()).toBe("ws-new ");
  // Chosen elsewhere, in another window: this page follows.
  record("ws-other");
  expect(text()).toBe("ws-other ");
});

test("a known row is current from the click on, only the last choice counts, and a refused one goes back to the last one taken", async () => {
  const { client, answers, text } = page("ws-old");
  let first!: Promise<void>, second!: Promise<void>;
  rtl.act(() => { first = choice.chooseWorkspace(client, { path: "/work/a" }, { known: row("a") }); });
  expect(text()).toBe("ws-a a");
  rtl.act(() => { second = choice.chooseWorkspace(client, { path: "/work/b" }, { known: row("b") }); });
  await rtl.act(async () => { answers[0]!.resolve(); await first; });
  expect(text()).toBe("ws-b b");
  await rtl.act(async () => { answers[1]!.reject(new Error("refused")); await second.catch(() => {}); });
  expect(text()).toBe("ws-a a");
});
