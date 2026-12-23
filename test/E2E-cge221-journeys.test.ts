// SEA-Forge#221 Lane C: BOTH live journeys through normal product (UI) entry points against
// real SEA-Forge + RealityTrace on the verified bubblewrap backend — qualified config-migration
// (AC1) settles visibly, and the missing-showing journey (AC2, a launcher that leaves the host network
// shared) shows unsettled with the missing-showing reason. Journey steps are UI-only (Add-workspace contained dialog,
// New Session, Workbench New task, Authority + Acceptance editors, criterion approval form,
// composer run, Conversation criterion surface, Why? inspector panel, page reload); harness
// provisioning (live cell, signer env, model configure, onboarding dismiss) stays test-side,
// and assertions may read folds/evidence through service seams. Reload persistence is checked
// by page reload (not server restart). Fixtures/instruments/cells are the shared S1/B2 ones.
//
// LIVE (gated): skip=failure under COGNATE_REQUIRE_BWRAP=1 + COGNATE_REQUIRE_SEA_STACK=1 via
// liveSettlementTest; a missing/unlaunchable chromium fails the test body with the exact error
// (never a silent skip). Screenshots land in screenshots/workbench/ per house convention.
import { mkdir, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { gitWorkspace, liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { bootAimock } from "./helpers.ts";
import { LOCAL_OPERATOR, type AppServer } from "../src/server.ts";
import { writeJourneyManifest } from "./support/cge221Manifest.ts";

// Captures go to a fresh run-specific directory under .tmp (never the tracked
// screenshots/workbench tree), and a failed capture fails the journey: manifest-listed
// screenshot paths are only ever paths returned by successful captures in this run.
const SHOT_ROOT = join(import.meta.dir, "..", ".tmp", "cge221-screenshots");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const REV1_BYTES = '{"schemaVersion":1,"name":"sample"}\n';
const REV2_SHA = "15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254";

interface JourneySpec {
  readonly title: string;
  readonly files: Readonly<Record<string, string>>;
  readonly scenarioMessage: string;
  readonly scenarioToken: string;
  readonly finalText: RegExp;
  readonly instrument: {
    readonly identity: string;
    readonly executable: string;
    readonly controlledInputsText: string;
    readonly materialIdentity: string;
    readonly materialRevision: string;
  };
  readonly acceptanceDescription: string;
  readonly settled: boolean;
  readonly shotPrefix: string;
}

async function driveJourney(spec: JourneySpec): Promise<void> {
  const aimock = await bootAimock();
  let cell: LiveCell | undefined;
  let app: AppServer | undefined;
  let client: ReturnType<typeof createClient> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const pageErrors: string[] = [];
  const shotDir = join(SHOT_ROOT, `${spec.shotPrefix}-${randomUUID().slice(0, 8)}`);
  const screenshots: string[] = [];
  const shot = async (page: Page, name: string): Promise<void> => {
    const path = join(shotDir, `${name}.png`);
    await page.screenshot({ path, fullPage: true }); // propagates: a failed capture fails the journey
    screenshots.push(path.slice(join(import.meta.dir, "..").length + 1));
  };
  try {
    await mkdir(shotDir, { recursive: true });
    cell = await startLiveCell(spec.settled ? "wb-cge221-ui-ok" : "wb-cge221-ui-ac2", { provisionSigner: true, launcherSharesHostNetwork: !spec.settled });
    const home = join(cell.root, "home");
    const { startServer } = await import("../src/server.ts");
    app = await startServer({
      devAuth: true, port: 0, home,
      containmentConfig: cell.containmentConfig,
      externalAuthority: cell.externalAuthority,
      realitytrace: cell.realitytrace,
    });
    client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    // Harness provisioning only (not journey steps): onboarding dismiss + mock model (E2E-contained precedent).
    await client.invoke("onboarding.dismiss", { step: "notice" }).catch(() => {});
    await client.invoke("onboarding.dismiss", { step: "apikey" }).catch(() => {});
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });

    const dir = join(cell.root, "ws-ui");
    await gitWorkspace(dir, spec.files);

    // Chromium availability is part of the required run: launch failure is a test failure.
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.goto(app.url);

    // --- UI: Add workspace (contained) ---
    await page.getByRole("button", { name: "Add workspace", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add workspace" });
    await dialog.waitFor();
    const contained = dialog.getByLabel("Run commands and edit files, inside a sandbox");
    for (let i = 0; i < 100 && !(await contained.isChecked().catch(() => false)); i++) await page.waitForTimeout(50);
    expect(await contained.isChecked()).toBe(true);
    await dialog.getByLabel("Workspace directory path").fill(dir);
    await dialog.getByRole("button", { name: "Open" }).click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
    const workspaceRow = page.locator(".workspace-row", { hasText: "ws-ui" });
    await workspaceRow.waitFor();
    // "Unknown" until the page has the list of worlds (E2E-contained-workspace): wait for the
    // badge instead of reading it the moment the row appears, which raced to "UNKNOWN" on main.
    await workspaceRow.locator(".workspace-world-badge", { hasText: /^CONTAINED$/i }).waitFor({ timeout: 30_000 });

    // --- UI: New Session (so the task can be created in-session and bound) ---
    await page.locator("button", { hasText: "New Session" }).first().click();
    await page.getByRole("textbox", { name: /Message or run a task/ }).waitFor({ timeout: 15_000 });
    // The hero composer exists before the durable session lands; wait for its fold so the
    // cockpit's session-scoped task creation binds against a real active session.
    await until(
      () => app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" }).then((r) => r.rows.length > 0),
      Boolean, "session row folded", 30_000,
    );

    // --- UI: Workbench -> New task (this session) ---
    await page.getByRole("button", { name: "Workbench", exact: true }).click();
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await page.getByLabel("What is the task called").fill(spec.title);
    await page.getByRole("button", { name: "Create task" }).click();
    const article = page.getByRole("article", { name: new RegExp(`Task ${spec.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
    await article.waitFor({ timeout: 20_000 });
    await page.locator(".wb-cockpit-notice").getByText(/Task created/).waitFor({ timeout: 10_000 }).catch(() => {});
    // Durable session-task binding fold before proceeding: the resolver reads admitted state at
    // startRun, and a standalone start does not poll — the composer send must not race the fold.
    const createdTaskId = /task-[0-9a-f-]{8,}/.exec(await article.innerText())?.[0];
    expect(createdTaskId, "created task id visible in article").toBeTruthy();
    await until(
      () => app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { taskId?: string }).taskId === createdTaskId)),
      Boolean, "session-task binding folded", 30_000,
    );

    // --- UI: Authority editor (allow workspace writes; default is read-only) ---
    await page.locator(".wb-contract-chips button", { hasText: /^authority/i }).first().click();
    await page.locator(".wb-contract-editor").waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Workspace write: no" }).click();
    await page.getByRole("menuitemradio", { name: "yes" }).click();
    await page.locator(".wb-contract-editor").getByRole("button", { name: "Save" }).click();
    await page.locator(".wb-cockpit-notice").getByText(/Contract saved/).waitFor({ timeout: 15_000 });

    // --- UI: Acceptance editor (add the required criterion) ---
    await page.locator(".wb-contract-chips button", { hasText: /^acceptance/i }).first().click();
    await page.locator(".wb-contract-editor").waitFor({ timeout: 15_000 });
    await page.locator(".wb-contract-editor").getByRole("button", { name: "Add criterion" }).click();
    await page.locator(".wb-contract-editor").getByLabel("Description").fill(spec.acceptanceDescription);
    await page.locator(".wb-contract-editor").getByRole("button", { name: "Save" }).click();
    await page.locator(".wb-cockpit-notice").getByText(/Contract saved/).waitFor({ timeout: 15_000 });

    // --- UI: Approve criterion (the Lane C affordance; operator-only server act behind it) ---
    await page.getByLabel("Instrument identity").fill(spec.instrument.identity);
    await page.getByLabel("Instrument executable").fill(spec.instrument.executable);
    await page.getByLabel("Controlled inputs (one per line)").fill(spec.instrument.controlledInputsText);
    await page.getByLabel("Material identity").fill(spec.instrument.materialIdentity);
    await page.getByLabel("Material revision").fill(spec.instrument.materialRevision);
    await page.getByLabel("Requirement source").fill("issue:test#221-ui");
    await page.getByRole("button", { name: "Approve criterion", exact: true }).click();
    await page.locator(".wb-cockpit-notice").getByText(/Criterion approved/).waitFor({ timeout: 20_000 });
    await until(() => article.innerText().then((t) => t.includes("crit:ac-1@rev-1")), Boolean, "approved criterion chip in task detail", 30_000);
    await shot(page, `${spec.shotPrefix}-approved`);

    // Task id from the article (assertion seam inputs below read folds by it).
    const articleText = await article.innerText();
    const taskId = /task-[0-9a-f-]{8,}/.exec(articleText)?.[0];
    expect(taskId, `task id visible in article: ${articleText.slice(0, 200)}`).toBeTruthy();

    // --- UI: Conversation -> composer run ---
    await page.getByRole("button", { name: "Conversation", exact: true }).first().click();
    const composer = page.getByRole("textbox", { name: /Message or run a task/ });
    await composer.waitFor({ timeout: 15_000 });
    await composer.fill(spec.scenarioMessage);
    await composer.press("Enter");
    // Wait for the agent's final text; resolve a parked approval in the UI if one appears
    // (bound runs present pre-resolved via the bridge and normally never park).
    const runDeadline = Date.now() + 240_000;
    for (;;) {
      if (await page.getByText(spec.finalText).first().isVisible().catch(() => false)) break;
      const approveBtn = page.getByRole("button", { name: "Approve", exact: true }).first();
      if (await approveBtn.isVisible().catch(() => false)) await approveBtn.click().catch(() => {});
      if (Date.now() > runDeadline) throw new Error(`run final text ${spec.finalText} never appeared; errors=${pageErrors.join("; ")}`);
      await page.waitForTimeout(500);
    }

    // Settlement final via the assertion seam (fold/evidence reads are not journey steps).
    const run = (await app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" }))
      .find((r) => String((r.input as { message?: string }).message).includes(spec.scenarioToken));
    expect(run, "run carrying the scenario message").toBeTruthy();
    const runId = run!.runId;
    const statusOf = async () => client!.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, any>[]; evidence: Record<string, any>[] }>;
    const settled = await until(statusOf, (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true), "settlement recorded", 180_000);
    const op = settled.operations[0]!;
    expect(op.settlementScope).toBe("governed");
    expect(op.criterionBasis).toBe("sea-decision");

    if (spec.settled) {
      const measured = settled.evidence.at(-1);
      const why = JSON.stringify({ reasons: op.criterionDecision?.reasons, showingEligible: measured?.showingEligible, sxr: { status: measured?.sxr?.status, qualified: measured?.sxr?.qualified, limitations: measured?.sxr?.limitations, reason: measured?.sxr?.reason } });
      expect(op.criterionDecision?.outcome, why).toBe("accepted");
      expect(sha256(await readFile(join(dir, "config.json"), "utf8"))).toBe(REV2_SHA);
      await expectCriterionSurface(page, spec);
    } else {
      // Deterministic by construction, not by timing (#89): this cell's launcher shares the host
      // network (launcherSharesHostNetwork), so the instrument's showing is refuted on the network
      // property and never evidence-eligible, however quickly the instrument exits. A change that
      // makes this showing eligible again fails here, not intermittently.
      const measured = settled.evidence.filter((e) => e.path === "criterion").at(-1);
      const why = JSON.stringify({
        reasons: op.criterionDecision?.reasons,
        showingEligible: measured?.showingEligible,
        facts: (measured?.showing?.facts as Array<{ property: string; result: string }> | undefined)?.map((f) => `${f.property}:${f.result}`),
      });
      expect(op.criterionDecision?.outcome, why).toBe("inconclusive");
      expect(op.criterionDecision?.reasons).toContain("missing_containment_showing");
      expect(measured?.showingEligible, why).toBe(false);
      expect((measured?.showing?.facts as Array<{ property: string; result: string }> | undefined)?.filter((f) => f.result !== "shown").map((f) => `${f.property}:${f.result}`), why).toEqual(["network:refuted"]);
      expect(await readFile(join(dir, "marker.txt"), "utf8")).toBe("Hello\n");
      await expectCriterionSurface(page, spec);
    }
    await shot(page, `${spec.shotPrefix}-conversation`);

    // --- UI: inspector settlement state (Workbench task detail ladder) ---
    await page.getByRole("button", { name: "Workbench", exact: true }).click();
    // Reopening the cockpit drops the task selection; reselect it from the list.
    for (let i = 0; i < 40 && !(await article.isVisible().catch(() => false)); i++) {
      await page.locator(".wb-tasks-list").getByText(spec.title).first().click().catch(() => {});
      await page.waitForTimeout(500);
    }
    await article.waitFor({ timeout: 20_000 });
    const detailText = await article.innerText();
    if (spec.settled) {
      expect(detailText).toContain("Settled");
      expect(detailText).not.toContain("○ Settled");
    } else {
      expect(detailText).not.toContain("✓ Settled");
      expect(detailText).toContain("Inconclusive");
    }
    await shot(page, `${spec.shotPrefix}-inspector`);

    // --- UI: back to Conversation -> Why? -> inspector Why detail panel ---
    await page.getByRole("button", { name: "Conversation", exact: true }).first().click();
    await page.getByRole("button", { name: "Why?" }).first().click();
    const panel = page.locator('[aria-label="Why evidence detail"]');
    await panel.waitFor({ state: "visible", timeout: 30_000 }).catch(async () => {
      await page.getByRole("tab", { name: /Details/ }).click().catch(() => {});
      await panel.waitFor({ state: "visible", timeout: 30_000 });
    });
    // The panel renders pinned-id fallback rows before the lookup record folds; poll its text.
    const panelText = await until(
      () => panel.innerText().catch(() => ""),
      (t) => t.includes(op.observationId) && (spec.settled ? t.includes("accepted") : t.includes("missing_containment_showing")),
      "why panel shows the recorded outcome", 30_000,
    );
    if (spec.settled) {
      expect(panelText).toContain("settled");
    } else {
      expect(panelText).toContain("inconclusive");
    }
    await shot(page, `${spec.shotPrefix}-why`);

    // --- UI: page reload persistence (same settled/unsettled surfacing + Why still resolves) ---
    await page.reload();
    await expectCriterionSurface(page, spec);
    await page.getByRole("button", { name: "Why?" }).first().click();
    const panelAfterReload = page.locator('[aria-label="Why evidence detail"]');
    await panelAfterReload.waitFor({ state: "visible", timeout: 30_000 }).catch(async () => {
      await page.getByRole("tab", { name: /Details/ }).click().catch(() => {});
      await panelAfterReload.waitFor({ state: "visible", timeout: 30_000 });
    });
    const panelTextAfterReload = await until(
      () => panelAfterReload.innerText().catch(() => ""),
      (t) => t.includes(op.observationId) && (spec.settled ? t.includes("accepted") : t.includes("missing_containment_showing")),
      "why panel after reload shows the recorded outcome", 30_000,
    );
    expect(panelTextAfterReload).toContain(op.observationId);
    await shot(page, `${spec.shotPrefix}-after-reload`);
    // AC5: browser-leg runtime manifest (identities from the settled records; screenshots recorded).
    const finalEvidenceRow = settled.evidence.filter((e) => e.path === "criterion").at(-1)!;
    const { manifest } = writeJourneyManifest({
      journey: spec.settled ? "qualified" : "missing-showing", leg: "browser",
      fixtureId: spec.settled ? "config-migrate" : "marker",
      materialIdentity: spec.instrument.materialIdentity, materialRevision: spec.instrument.materialRevision,
      runId, attemptId: op.attemptId, invocationId: runId,
      operationIds: op.criterionDecision.operation_receipts,
      observationId: op.observationId, showingId: op.showingId,
      decisionId: op.criterionDecision.decision_id, receiptRef: op.receiptRef ?? null,
      outcome: spec.settled ? "accepted" : "inconclusive", reasons: op.criterionDecision.reasons ?? [],
      criterionBasis: op.criterionBasis,
      evidence: { attemptId: finalEvidenceRow.attemptId, invocationId: finalEvidenceRow.invocationId, observationId: finalEvidenceRow.observationId, qualified: finalEvidenceRow.sxr.qualified, signatureStatus: finalEvidenceRow.sxr.signatureStatus, anchorStatus: finalEvidenceRow.sxr.anchor?.status ?? null },
      repoId: finalEvidenceRow.sxr.repoId, showingEligible: spec.settled,
      screenshots,
    });
    expect(manifest.journey.identities.decisionId).toBe(op.criterionDecision.decision_id);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser?.close().catch(() => {});
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    await aimock.stop();
    await cell?.stop();
  }
}

/**
 * Assert the criterion state on its OWN Conversation surface element (the /2 envelope root
 * `workbench:criterion:<task>:ac-1`), never by searching the whole page: a settled label
 * elsewhere must not mask an unsettled callout (or vice versa), and the reason must appear
 * inside the same surface that carries the state.
 */
async function expectCriterionSurface(page: Page, spec: JourneySpec): Promise<void> {
  const surface = page.locator('[data-surface-id^="workbench:criterion:"]').filter({ hasText: "Criterion ac-1" }).first();
  await surface.waitFor({ timeout: 30_000 });
  const text = await until(
    () => surface.innerText().catch(() => ""),
    (t) => spec.settled ? t.includes("Criterion ac-1 settled") : t.includes("missing_containment_showing"),
    spec.settled ? "settled criterion callout" : "unsettled criterion callout naming the missing showing",
    30_000,
  );
  if (spec.settled) {
    expect(text).toContain("Criterion ac-1 settled");
    expect(text).not.toContain("Criterion ac-1 unsettled");
    expect(text).not.toContain("missing_containment_showing");
  } else {
    expect(text).toContain("missing_containment_showing");
    expect(text).not.toContain("Criterion ac-1 settled");
    expect(text).toMatch(/settled:\s*false/);
  }
  await surface.getByRole("button", { name: "Why?" }).waitFor({ timeout: 30_000 });
}

liveSettlementTest("#221 Lane C (live, browser): qualified config-migration settles in UI with inspectable why?", async () => {
  const script = (await readFile(join(import.meta.dir, "fixtures/cge221/config-migrate-verify.py"), "utf8")).trim();
  await driveJourney({
    title: "Migrate config to schemaVersion 2",
    files: { "config.json": REV1_BYTES },
    scenarioMessage: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2",
    scenarioToken: "[[scenario:config-migrate]]",
    finalText: /Migrated config\.json: schemaVersion 1 -> 2\./,
    instrument: {
      identity: "instrument:config-migrate-check",
      executable: "python3",
      controlledInputsText: `-c\n${script}`,
      materialIdentity: "material:config.json",
      materialRevision: "rev-2-edited",
    },
    acceptanceDescription: "config.json parses with schemaVersion integer 2 and name sample",
    settled: true,
    shotPrefix: "cge221-qualified",
  });
}, 600_000);

liveSettlementTest("#221 Lane C (live, browser): missing-showing journey shows unsettled with reason in UI + why?", async () => {
  await driveJourney({
    title: "Marker greeting task",
    files: { "src/greet.ts": "export const greet = () => \"Hello\";\n", "marker.txt": "Hello\n" },
    scenarioMessage: "[[scenario:edit]] change the greeting",
    scenarioToken: "[[scenario:edit]]",
    finalText: /Updated the greeting in src\/greet\.ts/,
    instrument: {
      identity: "instrument:marker-check",
      executable: "grep",
      controlledInputsText: "-q\nHello\nmarker.txt",
      materialIdentity: "material:marker.txt",
      materialRevision: "rev-1",
    },
    acceptanceDescription: "marker says Hello",
    settled: false,
    shotPrefix: "cge221-missing-showing",
  });
}, 600_000);
