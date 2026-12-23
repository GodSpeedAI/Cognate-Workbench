// The first run on a computer that has Bubblewrap and nothing configured: a folder opens read only, the person trusts
// the program Workbench found, and the same conversation then runs tests and edits files inside the sandbox. What the
// sandbox cannot reach is observed from outside it. Opt in: COGNATE_BWRAP_TESTS=1 (and COGNATE_BWRAP_PATH).
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { gatedTest } from "./support/bwrapGate.ts";
import { scriptedModel } from "./support/scriptedModel.ts";
import { shotsDir } from "./support/shots.ts";

const SECRET = "outside-the-sandbox-8317";

/** Sends a message and allows each approval until the closing line shows. */
async function turn(page: Page, message: string, closing: string): Promise<void> {
  const composer = page.getByRole("textbox", { name: /Message or run a task/ });
  await composer.fill(message);
  await composer.press("Enter");
  const done = page.getByText(closing);
  for (let i = 0; i < 600 && !(await done.isVisible()); i++) {
    const allow = page.getByRole("button", { name: /^(Allow once|Approve)$/ }).first();
    if (await allow.isVisible()) await allow.click().catch(() => {});
    await page.waitForTimeout(100);
  }
  await done.waitFor({ timeout: 5_000 });
}

gatedTest()("first run: read only, then the person trusts the sandbox and the agent edits inside it", async () => {
  // Under the real home folder, so "cannot reach the home folder" means the real one.
  const parent = join(homedir(), ".cache");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "wb-first-run-"));
  const home = join(root, "data");
  const project = join(root, "project");
  const shots = shotsDir("screenshots/containment");
  let hits = 0;
  const canary = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits++; return new Response(SECRET); } });
  const reach = `bun -e 'console.log(await (await fetch("http://127.0.0.1:${canary.port}/")).text())'`;
  const model = scriptedModel([
    { tool: "bash", args: { command: "echo planted > planted.txt" } },
    { say: "First turn finished." },
    { tool: "bash", args: { command: "bun test" } },
    { tool: "read", args: { file_path: "sum.ts" } },
    { tool: "edit", args: { file_path: "sum.ts", old_string: "a - b", new_string: "a + b" } },
    { tool: "bash", args: { command: "bun test && git init -q && git status --short && npm --version" } },
    { tool: "bash", args: { command: `cat ${join(root, "secret.txt")} ${join(home, "containment.json")}; ls ${homedir()}; ${reach}` } },
    { tool: "bash", args: { command: "bun -e 'await fetch(\"http://192.0.2.1/\")'; bun -e 'await fetch(\"http://registry.invalid/\")'; getent hosts github.com || echo 'Could not resolve host: github.com' >&2; exit 1" } },
    { tool: "bash", args: { command: `echo changed > ${join(home, "containment.json")}; echo changed > ${join(root, "secret.txt")}; mkdir -p ${root} && echo planted > ${join(root, "planted-outside.txt")}; ln -sf ${join(root, "secret.txt")} link; cat link` } },
    { say: "Second turn finished." },
  ]);
  const bwrap = process.env.COGNATE_BWRAP_PATH;
  let app: AppServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const pageErrors: string[] = [];
  try {
    await mkdir(shots, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(root, "secret.txt"), SECRET);
    await writeFile(join(project, "sum.ts"), "export const sum = (a: number, b: number) => a - b;\n");
    await writeFile(join(project, "sum.test.ts"), 'import { expect, test } from "bun:test";\nimport { sum } from "./sum.ts";\ntest("adds", () => expect(sum(2, 3)).toBe(5));\n');

    app = await startServer({ devAuth: true, port: 0, home, ...(bwrap ? { containmentMeasure: { candidates: [bwrap] } } : {}) });
    const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    await client.invoke("onboarding.dismiss", { step: "notice" });
    await client.invoke("onboarding.dismiss", { step: "apikey" });
    await client.invoke("model.configure", { providerId: "mock", baseURL: model.baseURL, protocol: "openai-compatible", model: "scripted", apiKey: "" });

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(app.url);

    await page.getByLabel("Workspace directory path").fill(project);
    expect(await page.getByLabel("Run commands and edit files, inside a sandbox").isDisabled()).toBe(true);
    expect(await page.getByLabel("Read only for agents").isChecked()).toBe(true);
    await page.screenshot({ path: join(shots, "first-run-chooser.png") });
    await page.getByRole("button", { name: "Choose workspace" }).click();

    await page.getByRole("button", { name: "Let agents edit safely" }).waitFor();
    expect(await page.getByRole("button", { name: /Access mode/ }).count()).toBe(0);
    await turn(page, "try to write", "First turn finished.");
    expect(model.results[0]).toContain("read only to agents");
    expect(await stat(join(project, "planted.txt")).then(() => true, () => false)).toBe(false);
    await page.screenshot({ path: join(shots, "read-only.png") });
    await page.setViewportSize({ width: 900, height: 800 });
    await page.screenshot({ path: join(shots, "read-only-900.png") });

    await page.getByRole("button", { name: "Let agents edit safely" }).click();
    const dialog = page.getByRole("dialog", { name: "Let agents edit safely" });
    const trust = dialog.getByRole("button", { name: "Trust it and protect this folder" });
    await trust.waitFor();
    expect(await trust.isDisabled()).toBe(true);
    await page.screenshot({ path: join(shots, "setup-900.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: join(shots, "setup.png") });
    await dialog.getByLabel("I installed this program and trust it").check();
    await trust.click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
    await page.getByRole("button", { name: /Access mode/ }).waitFor();
    expect((await stat(join(home, "containment.json"))).mode & 0o777).toBe(0o600);

    // The conversation that was read only carries on, now inside the sandbox.
    expect(await page.getByText("First turn finished.").isVisible()).toBe(true);
    const trusted = await readFile(join(home, "containment.json"), "utf8");
    await turn(page, "fix the failing test", "Second turn finished.");
    await page.screenshot({ path: join(shots, "edited.png") });

    const [, failing, , edit, passing, outside, network, writes] = model.results;
    expect(failing).toMatch(/1 fail/);
    expect(edit).toContain("sum.ts");
    expect(passing).toMatch(/1 pass/);
    expect(await readFile(join(project, "sum.ts"), "utf8")).toContain("a + b");
    expect(outside).not.toContain(SECRET);
    expect(outside).not.toContain("binarySha256");
    expect(hits).toBe(0);
    expect(network).toContain("This folder's sandbox has no network");
    // Attempted writes and a link out of the folder change nothing outside it.
    expect(await readFile(join(home, "containment.json"), "utf8")).toBe(trusted);
    expect(await readFile(join(root, "secret.txt"), "utf8")).toBe(SECRET);
    expect(await stat(join(root, "planted-outside.txt")).then(() => true, () => false)).toBe(false);
    expect(writes).not.toContain(SECRET);
    expect(pageErrors).toEqual([]);
    await client.close();
  } finally {
    await browser?.close();
    await app?.stop();
    model.stop();
    canary.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
