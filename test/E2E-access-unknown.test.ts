// When the server the page was told about is replaced and the new one has not answered, the old answer is not shown.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { scriptedModel } from "./support/scriptedModel.ts";

test("after a restart whose answer cannot be had, the folder is unknown and nothing can be sent", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-unknown-"));
  const project = join(root, "project");
  const home = join(root, "data");
  const model = scriptedModel([{ say: "unused" }]);
  let app: AppServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await mkdir(project);
    app = await startServer({ devAuth: true, port: 0, home });
    const port = Number(new URL(app.url).port);
    const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    await client.invoke("onboarding.dismiss", { step: "notice" });
    await client.invoke("onboarding.dismiss", { step: "apikey" });
    await client.invoke("model.configure", { providerId: "mock", baseURL: model.baseURL, protocol: "openai-compatible", model: "scripted", apiKey: "" });
    await client.invoke("workspace.select", { path: project });
    await client.close();
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(app.url);
    const composer = page.getByRole("textbox", { name: /Message or run a task/ });
    const claim = page.locator(".access-readonly strong", { hasText: "Read only" });
    await claim.first().waitFor();
    expect(await composer.isEditable()).toBe(true);

    await page.route("**/cognate.v1.RuntimeService/**", (route) =>
      route.request().postData()?.includes("execution.containment.inspect") ? route.abort() : route.continue());
    await app.stop();
    app = await startServer({ devAuth: true, port, home, executionPosture: "uncontained-local" });

    await page.getByText("Couldn't check what agents may do here.").waitFor({ timeout: 45_000 });
    expect(await composer.isEditable()).toBe(false);
    expect(await claim.count()).toBe(0);
  } finally {
    await browser?.close();
    await app?.stop();
    model.stop?.();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
