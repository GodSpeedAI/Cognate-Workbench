// #147 slice 2: the WB outer safe-mode shell, audit journal, replay, and file crash counter.
// Rulings (notes/cge-147-safemode.md, coordinator 2026-12-12): R1 cli.ts shell, R3 queue-only
// (the shell executes NOTHING — journal append + diagnostics reads only), R4 auto-replay on the
// next successful boot through normal invokes (idempotencyKey = journal entry id), R5 the file
// counter is outer/diagnostic truth when the store is unreadable.
import { expect, test } from "bun:test";
import { connect } from "node:net";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OUTER_REPAIR_KINDS,
  OUTER_SAFEMODE_REFUSAL_CODE,
  OuterSafeModeRefusalError,
  appendSafeModeIntent,
  assertOuterRepairKindAdmitted,
  outerSafeModeRefusalShape,
  readOuterSafeModeStatus,
  readSafeModeCounter,
  readSafeModeJournal,
  recordSafeModeBootFailure,
  replaySafeModeIntents,
  safeModeAuditPath,
  safeModeCounterPath,
  startOuterSafeModeShell,
  summarizeSafeModeJournal,
  withOuterSafeModeAdmissionGate,
} from "../src/workbench/outerSafeMode.ts";
import { start } from "../src/cli.ts";
import { bootApp, withTempHome } from "./wb-helpers.ts";

const SECRET = "sk-outer-test-value-must-never-journal";

/** A raw HTTP request with caller-controlled headers (fetch forbids overriding Host). */
async function rawHttp(port: number, request: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => socket.end(request));
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", reject);
    socket.on("close", () => {
      const [head, ...rest] = data.split("\r\n\r\n");
      resolve({ status: Number((head ?? "").split(" ")[1] ?? 0), body: rest.join("\r\n\r\n") });
    });
    socket.setTimeout(10_000, () => { socket.destroy(new Error("rawHttp timeout")); });
  });
}

test("journal: non-secret intents journal full payload 0600; secret.put and credential keys journal declarations only", async () => {
  await withTempHome(async (home) => {
    const restore = await appendSafeModeIntent(home, { kind: "experts.restore", payload: { includeArchived: true }, operator: "op-1" });
    expect(restore.record).toBe("intent");
    expect(restore.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(restore.recorded_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(restore.kind).toBe("experts.restore");
    expect(restore.payload).toEqual({ includeArchived: true });
    expect(restore.operator).toBe("op-1");

    const secret = await appendSafeModeIntent(home, { kind: "secret.put", payload: { key: "model-provider:p", value: SECRET }, operator: "op-1" });
    expect(secret.payload).toEqual({ redacted: true, fields: ["key", "value"] });

    const credential = await appendSafeModeIntent(home, { kind: "provider.activate", payload: { providerId: "p", apiKey: SECRET }, operator: "op-1" });
    expect(credential.payload).toEqual({ redacted: true, fields: ["apiKey"] });

    const file = safeModeAuditPath(home);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(SECRET);
    const journal = await readSafeModeJournal(home);
    expect(journal.malformed).toEqual([]);
    expect(journal.intents.map((i) => i.id)).toEqual([restore.id, secret.id, credential.id]);
    expect(summarizeSafeModeJournal(journal).map((s) => s.outcome)).toEqual(["queued", "queued", "queued"]);
  });
}, 30000);

test("journal: unknown kinds are refused and never appended; allowlist is exactly the repair set", async () => {
  expect([...OUTER_REPAIR_KINDS]).toEqual([
    "experts.restore",
    "capability.bundle.suspend",
    "capability.bundle.deactivate",
    "secret.put",
    "provider.delete",
    "provider.list",
    "provider.activate",
    "provider.test",
    "config.file.apply",
  ]);
  await withTempHome(async (home) => {
    await expect(appendSafeModeIntent(home, { kind: "workspace.delete", payload: {}, operator: "op" })).rejects.toThrow(/workspace\.delete/);
    await expect(appendSafeModeIntent(home, { kind: "tool.bash", payload: {}, operator: "op" })).rejects.toThrow(/tool\.bash/);
    await expect(readFile(safeModeAuditPath(home), "utf8")).rejects.toThrow();
  });
}, 30000);

test("journal: a torn/malformed line is surfaced and skipped, never fatal", async () => {
  await withTempHome(async (home) => {
    const first = await appendSafeModeIntent(home, { kind: "experts.restore", payload: {}, operator: "op" });
    await appendFile(safeModeAuditPath(home), "{torn json line\n");
    const second = await appendSafeModeIntent(home, { kind: "capability.bundle.suspend", payload: { capabilityId: "capability.bundle.x" }, operator: "op" });
    await appendFile(safeModeAuditPath(home), '{"record":"intent"}\n'); // parses, wrong shape
    const journal = await readSafeModeJournal(home);
    expect(journal.intents.map((i) => i.id)).toEqual([first.id, second.id]);
    expect(journal.malformed.map((m) => m.line)).toEqual([2, 4]);
  });
}, 30000);

test("counter: increments per failed boot, 0600, emitted in the exact shared contract shape, and a malformed counter resets instead of crashing", async () => {
  await withTempHome(async (home) => {
    expect(await readSafeModeCounter(home)).toBeNull();
    const one = await recordSafeModeBootFailure(home, "store unreadable: boom");
    expect(one.count).toBe(1);
    expect(one.last_attempt_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(one.last_failure).toBe("store unreadable: boom");
    const two = await recordSafeModeBootFailure(home, "store unreadable: boom again");
    expect(two.count).toBe(2);
    expect(two.last_failure).toBe("store unreadable: boom again");
    expect(await readSafeModeCounter(home)).toEqual(two);
    expect((await stat(safeModeCounterPath(home))).mode & 0o777).toBe(0o600);

    // The on-disk bytes are the shared contract with sea-rs PR #245
    // (`crates/sea-forge-godspeed/src/config.rs` SafeModeCounter): exactly these three keys,
    // count number, last_attempt_at RFC3339 string, last_failure string ("" when none).
    const onDisk = JSON.parse(await readFile(safeModeCounterPath(home), "utf8")) as Record<string, unknown>;
    expect(Object.keys(onDisk).sort()).toEqual(["count", "last_attempt_at", "last_failure"]);
    expect(typeof onDisk.count).toBe("number");
    expect(typeof onDisk.last_attempt_at).toBe("string");
    expect(typeof onDisk.last_failure).toBe("string");

    // "" is the no-failure value: a contract counter carrying it reads back verbatim, and the
    // next failed boot overwrites it with the failure string.
    await writeFile(safeModeCounterPath(home), JSON.stringify({ count: 0, last_attempt_at: "2026-01-01T00:00:00Z", last_failure: "" }), { mode: 0o600 });
    expect(await readSafeModeCounter(home)).toEqual({ count: 0, last_attempt_at: "2026-01-01T00:00:00Z", last_failure: "" });
    const afterEmpty = await recordSafeModeBootFailure(home, "store unreadable: later boom");
    expect(afterEmpty).toMatchObject({ count: 1, last_failure: "store unreadable: later boom" });

    // Legacy WB shape ({at,message} object / null) is tolerated on READ only; the next write is
    // the contract string shape again.
    await writeFile(safeModeCounterPath(home), JSON.stringify({ count: 5, last_attempt_at: "2026-01-01T00:00:00Z", last_failure: { at: "2026-01-01T00:00:00Z", message: "legacy boom" } }), { mode: 0o600 });
    expect(await readSafeModeCounter(home)).toEqual({ count: 5, last_attempt_at: "2026-01-01T00:00:00Z", last_failure: "legacy boom" });
    const rewritten = await recordSafeModeBootFailure(home, "store unreadable: sixth");
    expect(rewritten).toMatchObject({ count: 6, last_failure: "store unreadable: sixth" });

    await writeFile(safeModeCounterPath(home), "{not json", { mode: 0o600 });
    const reset = await recordSafeModeBootFailure(home, "store unreadable: third");
    expect(reset.count).toBe(1);
    expect(reset.last_failure).toBe("store unreadable: third");
  });
}, 30000);

test("replay: non-secret intents invoke once with idempotencyKey = entry id; secrets need the operator; failures refuse without blocking; a second drain is a no-op", async () => {
  await withTempHome(async (home) => {
    const restore = await appendSafeModeIntent(home, { kind: "experts.restore", payload: { includeArchived: true }, operator: "op" });
    const suspend = await appendSafeModeIntent(home, { kind: "capability.bundle.suspend", payload: { capabilityId: "capability.bundle.x" }, operator: "op" });
    await appendSafeModeIntent(home, { kind: "secret.put", payload: { key: "k", value: SECRET }, operator: "op" });
    const greet = await appendSafeModeIntent(home, { kind: "config.file.apply", payload: { text: "{}", expectedVersion: "v1" }, operator: "op" });
    await appendFile(safeModeAuditPath(home), "torn-tail\n");

    const calls: { kind: string; payload: unknown; key: string }[] = [];
    const invoke = async (kind: string, payload: Record<string, unknown>, idempotencyKey: string) => {
      calls.push({ kind, payload, key: idempotencyKey });
      if (kind === "config.file.apply") throw new Error("conflict: settings changed");
      return { ok: true };
    };
    const first = await replaySafeModeIntents(home, invoke);
    expect(first).toMatchObject({ replayed: 2, refused: 1, needsOperator: 1, skipped: 0, malformed: 1 });
    expect(calls.map((c) => [c.kind, c.key])).toEqual([
      ["experts.restore", restore.id],
      ["capability.bundle.suspend", suspend.id],
      ["config.file.apply", greet.id],
    ]);
    expect(calls[0]?.payload).toEqual({ includeArchived: true });

    const journal = await readSafeModeJournal(home);
    expect(journal.outcomes.map((o) => [o.refId, o.outcome])).toEqual([
      [restore.id, "replayed"],
      [suspend.id, "replayed"],
      [journal.intents[2]!.id, "needs-operator"],
      [greet.id, "refused"],
    ]);
    expect(journal.outcomes[3]?.detail).toContain("conflict");
    expect(await readFile(safeModeAuditPath(home), "utf8")).not.toContain(SECRET);
    // Original intent lines are immutable: outcome lines are separate records referencing them.
    expect(journal.intents).toHaveLength(4);

    const second = await replaySafeModeIntents(home, invoke);
    expect(second).toMatchObject({ replayed: 0, refused: 0, needsOperator: 0, skipped: 4 });
    expect(calls).toHaveLength(3);
    expect((await readSafeModeJournal(home)).outcomes).toHaveLength(4);
  });
}, 30000);

test("shell: diagnostics page 200 with doctor results, queue-only intents, unknown refused, loopback Host/Origin guards", async () => {
  await withTempHome(async (home) => {
    const shell = await startOuterSafeModeShell({
      home,
      port: 0,
      failure: "store unreadable: simulated",
      collectChecks: async () => [
        { label: "version", value: "0.0.0 (development checkout)", ok: true },
        { label: "database health", value: "unreadable: simulated", ok: false },
      ],
    });
    try {
      const port = shell.port;
      const page = await fetch(`${shell.url}/`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("outer safe mode");
      expect(html).toContain("database health");
      expect(html).toContain("unreadable: simulated");
      expect(html).toContain("store unreadable: simulated");

      const queued = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "experts.restore", payload: { includeArchived: true }, operator: "op-9" }),
      });
      expect(queued.status).toBe(202);
      const queuedBody = (await queued.json()) as { id: string; kind: string };
      expect(queuedBody.kind).toBe("experts.restore");

      const secret = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "secret.put", payload: { key: "model-provider:p", value: SECRET }, operator: "op-9" }),
      });
      expect(secret.status).toBe(202);
      expect(await ((await readSafeModeJournal(home)).intents.map((i) => i.id)).includes(queuedBody.id)).toBe(true);
      const journalText = await readFile(safeModeAuditPath(home), "utf8");
      expect(journalText).not.toContain(SECRET);
      const pageAfter = await (await fetch(`${shell.url}/`)).text();
      expect(pageAfter).not.toContain(SECRET);
      expect(pageAfter).toContain(queuedBody.id);
      expect(pageAfter).toContain("experts.restore");

      const unknown = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "workspace.delete", payload: {} }),
      });
      expect(unknown.status).toBe(400);
      expect((await readSafeModeJournal(home)).intents).toHaveLength(2);

      const garbage = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{nope",
      });
      expect(garbage.status).toBe(400);

      // Form-encoded operator submission (the page's own form) redirects back to the page.
      const form = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ kind: "capability.bundle.deactivate", payload: JSON.stringify({ capabilityId: "capability.bundle.y" }), operator: "op-9" }).toString(),
        redirect: "manual",
      });
      expect(form.status).toBe(303);
      expect(form.headers.get("location")).toBe("/");

      // Foreign Host / Origin are refused exactly like the main server (loopbackRefusal).
      const badHost = await rawHttp(port, "GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n");
      expect(badHost.status).toBe(421);
      const badOrigin = await rawHttp(port, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n");
      expect(badOrigin.status).toBe(403);
      // A page on ANOTHER loopback service passes the generic guard (loopback hostname) but must
      // not queue intents: POST requires no Origin or this shell's exact origin.
      const foreignLoopbackBody = JSON.stringify({ kind: "experts.restore", payload: {} });
      const foreignLoopback = await rawHttp(port, `POST /intents HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://localhost:9999\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(foreignLoopbackBody)}\r\nConnection: close\r\n\r\n${foreignLoopbackBody}`);
      expect(foreignLoopback.status).toBe(403);
      expect((await readSafeModeJournal(home)).intents).toHaveLength(3);
    } finally {
      await shell.stop();
    }
  });
}, 60000);

test("cli start: a store-open failure serves the outer shell instead of exiting, and counts each failed boot", async () => {
  await withTempHome(async (home) => {
    // A directory where the SQLite file belongs makes store-open fail deterministically.
    await mkdir(join(home, "workbench.sqlite"), { recursive: true });
    const saved = {
      home: process.env.COGNATE_WORKBENCH_HOME,
      port: process.env.PORT,
      url: process.env.COGNATE_POSTGRES_URL,
      pg0: process.env.COGNATE_PG0_OPT_IN,
    };
    process.env.COGNATE_WORKBENCH_HOME = home;
    process.env.PORT = "0";
    delete process.env.COGNATE_POSTGRES_URL;
    delete process.env.COGNATE_PG0_OPT_IN;
    try {
      const first = await start();
      try {
        const page = await fetch(`${first.url}/`);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain("outer safe mode");
        expect(html).toContain("database health");
        expect(await readSafeModeCounter(home)).toMatchObject({ count: 1 });
        const post = await fetch(`${first.url}/intents`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "experts.restore", payload: {}, operator: "op-cli" }),
        });
        expect(post.status).toBe(202);
      } finally {
        await first.shutdown("test");
      }

      const second = await start();
      try {
        expect(await readSafeModeCounter(home)).toMatchObject({ count: 2 });
      } finally {
        await second.shutdown("test");
      }
    } finally {
      for (const [key, value] of [["COGNATE_WORKBENCH_HOME", saved.home], ["PORT", saved.port], ["COGNATE_POSTGRES_URL", saved.url], ["COGNATE_PG0_OPT_IN", saved.pg0]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}, 120000);

test("next good boot: queued intents replay through normal invokes exactly once; secrets surface as needs-operator; torn lines tolerated", async () => {
  await withTempHome(async (home) => {
    const restore = await appendSafeModeIntent(home, { kind: "experts.restore", payload: { includeArchived: true }, operator: "op-boot" });
    const secret = await appendSafeModeIntent(home, { kind: "secret.put", payload: { key: "model-provider:p", value: SECRET }, operator: "op-boot" });
    await appendFile(safeModeAuditPath(home), "{torn at crash\n");

    const booted = await bootApp(home);
    try {
      // Replay is awaited inside startServer after the service publishes; the outcome lines are
      // the durable evidence the normal invoke ran (this boot's seed alone appends none).
      const journal = await readSafeModeJournal(home);
      expect(journal.malformed).toHaveLength(1);
      expect(journal.outcomes).toContainEqual(expect.objectContaining({ refId: restore.id, kind: "experts.restore", outcome: "replayed" }));
      expect(journal.outcomes).toContainEqual(expect.objectContaining({ refId: secret.id, kind: "secret.put", outcome: "needs-operator" }));
      expect(await readFile(safeModeAuditPath(home), "utf8")).not.toContain(SECRET);
      const again = await booted.client.invoke("experts.restore", { includeArchived: true });
      expect((again as { kept?: string[] }).kept).toContain("product-manager");
    } finally {
      await booted.app.runtime.idle().catch(() => {});
      await booted.app.stop();
    }

    const rebooted = await bootApp(home);
    try {
      const journal = await readSafeModeJournal(home);
      expect(journal.outcomes.filter((o) => o.refId === restore.id)).toHaveLength(1);
      expect(journal.outcomes.filter((o) => o.refId === secret.id)).toHaveLength(1);
    } finally {
      await rebooted.app.runtime.idle().catch(() => {});
      await rebooted.app.stop();
    }
  });
}, 180000);

// ---- slice 3 (#147): admission-side gate + inspectable governance status ----

test("admission gate: non-allowlisted kinds are refused with a typed refusal at the seam — programmatically, bypassing shell POST — and nothing is journaled or invoked", async () => {
  // The pure admission assertion: allowlisted passes, others throw the typed refusal.
  expect(() => assertOuterRepairKindAdmitted("experts.restore")).not.toThrow();
  let thrown: unknown;
  try {
    assertOuterRepairKindAdmitted("workspace.delete");
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(OuterSafeModeRefusalError);
  expect((thrown as OuterSafeModeRefusalError).code).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
  expect((thrown as OuterSafeModeRefusalError).kind).toBe("workspace.delete");
  expect((thrown as OuterSafeModeRefusalError).allowlist).toEqual([...OUTER_REPAIR_KINDS]);
  expect((thrown as Error).message).toContain("workspace.delete");
  // The inspectable refusal shape (code/message/allowlist only — never a payload).
  expect(outerSafeModeRefusalShape()).toEqual({
    code: OUTER_SAFEMODE_REFUSAL_CODE,
    message: expect.any(String),
    allowlist: [...OUTER_REPAIR_KINDS],
  });

  await withTempHome(async (home) => {
    // Programmatic intent acceptance (the seam behind shell POST): typed refusal, nothing journaled.
    const refusal = await appendSafeModeIntent(home, { kind: "tool.bash", payload: {}, operator: "op" }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(OuterSafeModeRefusalError);
    expect((refusal as OuterSafeModeRefusalError).code).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
    expect((await readSafeModeJournal(home)).intents).toEqual([]);
    await expect(readFile(safeModeAuditPath(home), "utf8")).rejects.toThrow();

    // The wrapped replay invoke (the capability-admission seam for the boot-replay context):
    // a non-allowlisted kind never reaches the underlying invoke; an allowlisted one passes
    // through exactly once with its idempotencyKey preserved.
    const calls: { kind: string; key: string }[] = [];
    const gated = withOuterSafeModeAdmissionGate(async (kind: string, _payload: Record<string, unknown>, key: string) => {
      calls.push({ kind, key });
      return { ok: true };
    });
    const gatedRefusal = await gated("workspace.delete", {}, "key-1").catch((error: unknown) => error);
    expect(gatedRefusal).toBeInstanceOf(OuterSafeModeRefusalError);
    expect((gatedRefusal as OuterSafeModeRefusalError).code).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
    expect(calls).toEqual([]);
    await expect(gated("experts.restore", { includeArchived: true }, "key-2")).resolves.toEqual({ ok: true });
    expect(calls).toEqual([{ kind: "experts.restore", key: "key-2" }]);
  });
}, 30000);

test("replay (slice 3): a hand-edited non-allowlisted line refuses even when redacted-shaped — never invoked, never needs-operator", async () => {
  await withTempHome(async (home) => {
    const handEdited = JSON.stringify({
      record: "intent",
      id: "hand-edited-1",
      recorded_at: new Date().toISOString(),
      kind: "workspace.delete",
      payload: { redacted: true, fields: ["value"] },
      operator: "op",
    });
    await writeFile(safeModeAuditPath(home), `${handEdited}\n`, { mode: 0o600 });

    const calls: string[] = [];
    const gated = withOuterSafeModeAdmissionGate(async (kind: string) => {
      calls.push(kind);
      return { ok: true };
    });
    const summary = await replaySafeModeIntents(home, gated);
    expect(summary).toMatchObject({ replayed: 0, refused: 1, needsOperator: 0, skipped: 0 });
    expect(calls).toEqual([]);
    const journal = await readSafeModeJournal(home);
    expect(journal.outcomes).toHaveLength(1);
    expect(journal.outcomes[0]).toMatchObject({ refId: "hand-edited-1", kind: "workspace.delete", outcome: "refused" });
    expect(journal.outcomes[0]?.detail).toContain(OUTER_SAFEMODE_REFUSAL_CODE);

    // The refusal outcome settles the entry: a second drain neither re-invokes nor re-journals.
    const again = await replaySafeModeIntents(home, gated);
    expect(again).toMatchObject({ replayed: 0, refused: 0, needsOperator: 0, skipped: 1 });
    expect(calls).toEqual([]);
    expect((await readSafeModeJournal(home)).outcomes).toHaveLength(1);
  });
}, 30000);

test("status reader (slice 3): governance mode, shell state, queued/outcome counts, crash counter and refusal shape — no payloads or secrets", async () => {
  await withTempHome(async (home) => {
    await appendSafeModeIntent(home, { kind: "experts.restore", payload: { includeArchived: true }, operator: "op" });
    await appendSafeModeIntent(home, { kind: "secret.put", payload: { key: "k", value: SECRET }, operator: "op" });
    await replaySafeModeIntents(home, async () => ({ ok: true }));
    await appendSafeModeIntent(home, { kind: "capability.bundle.suspend", payload: { capabilityId: "capability.bundle.z" }, operator: "op" });
    await recordSafeModeBootFailure(home, "store unreadable: status leg");

    const status = await readOuterSafeModeStatus(home, { governanceMode: "off", outerShell: "inactive" });
    expect(status).toMatchObject({
      governanceMode: "off",
      outerShell: "inactive",
      queuedIntents: 1,
      outcomes: { queued: 1, replayed: 1, refused: 0, needsOperator: 1 },
      malformedLines: 0,
    });
    expect(status.crashCounter).toMatchObject({ count: 1, last_failure: "store unreadable: status leg" });
    expect(status.refusal).toEqual({
      code: OUTER_SAFEMODE_REFUSAL_CODE,
      message: expect.any(String),
      allowlist: [...OUTER_REPAIR_KINDS],
    });
    const rendered = JSON.stringify(status);
    expect(rendered).not.toContain(SECRET);
    expect(rendered).not.toContain("includeArchived");
    expect(rendered).not.toContain("capability.bundle.z");
  });
}, 30000);

test("status reader (review): a present-but-unreadable counter surfaces unavailable, an absent counter does not", async () => {
  await withTempHome(async (home) => {
    // Absent counter: normal status, no unavailable flag.
    const absent = await readOuterSafeModeStatus(home, { governanceMode: "off", outerShell: "inactive" });
    expect(absent.crashCounter).toBeNull();
    expect(absent.unavailable).toBeUndefined();
    // Present but unreadable (a directory where the file belongs): status must not
    // silently report "no counter" — it routes to the unavailable response.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(home, "safe-mode-counter.json"));
    const broken = await readOuterSafeModeStatus(home, { governanceMode: "off", outerShell: "inactive" });
    expect(broken.unavailable).toBe(true);
    expect(broken.crashCounter).toBeNull();
  });
}, 30000);

test("shell (slice 3): /status and the diagnostics page report governance mode, counts and the typed refusal shape without secrets; unknown POST refuses typed and journals nothing", async () => {
  await withTempHome(async (home) => {
    const shell = await startOuterSafeModeShell({
      home,
      port: 0,
      failure: "store unreadable: simulated",
      governanceMode: "sea-forge",
      collectChecks: async () => [{ label: "version", value: "0.0.0", ok: true }],
    });
    try {
      const secretPost = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "secret.put", payload: { key: "model-provider:p", value: SECRET }, operator: "op-9" }),
      });
      expect(secretPost.status).toBe(202);

      const unknown = await fetch(`${shell.url}/intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "workspace.delete", payload: {} }),
      });
      expect(unknown.status).toBe(400);
      const unknownBody = (await unknown.json()) as { error: string; code: string; kind: string; allowlist: string[] };
      expect(unknownBody.code).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
      expect(unknownBody.error).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
      expect(unknownBody.kind).toBe("workspace.delete");
      expect(unknownBody.allowlist).toEqual([...OUTER_REPAIR_KINDS]);
      expect((await readSafeModeJournal(home)).intents).toHaveLength(1);

      const statusRes = await fetch(`${shell.url}/status`);
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as {
        governanceMode: string;
        outerShell: string;
        queuedIntents: number;
        outcomes: { queued: number; replayed: number; refused: number; needsOperator: number };
        refusal: { code: string; allowlist: string[] };
      };
      expect(status).toMatchObject({
        governanceMode: "sea-forge",
        outerShell: "active",
        queuedIntents: 1,
        outcomes: { queued: 1, replayed: 0, refused: 0, needsOperator: 0 },
      });
      expect(status.refusal.code).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
      expect(status.refusal.allowlist).toEqual([...OUTER_REPAIR_KINDS]);
      expect(JSON.stringify(status)).not.toContain(SECRET);

      const page = await (await fetch(`${shell.url}/`)).text();
      expect(page).toContain("sea-forge");
      expect(page).toContain(OUTER_SAFEMODE_REFUSAL_CODE);
      expect(page).toContain("1 queued");
      expect(page).not.toContain(SECRET);
    } finally {
      await shell.stop();
    }
  });
}, 60000);

test("online (slice 3): normal non-repair invokes are unaffected by the offline gate; workbench.safemode.status reports governance mode and outer counts after replay", async () => {
  await withTempHome(async (home) => {
    const restore = await appendSafeModeIntent(home, { kind: "experts.restore", payload: { includeArchived: true }, operator: "op-boot" });
    await appendSafeModeIntent(home, { kind: "secret.put", payload: { key: "model-provider:p", value: SECRET }, operator: "op-boot" });

    const booted = await bootApp(home);
    try {
      // Boot replay drained the queued intents exactly once (slice-2 behavior, unchanged).
      expect((await readSafeModeJournal(home)).outcomes.filter((o) => o.refId === restore.id)).toHaveLength(1);

      // Regression leg: the offline gate is NOT a global online refusal. Non-repair
      // capabilities outside OUTER_REPAIR_KINDS invoke normally on the online path.
      expect(await booted.client.invoke("governance.status", {})).toEqual({ mode: "off" });

      const status = (await booted.client.invoke("workbench.safemode.status", {})) as {
        safe: boolean;
        reason: string;
        canClear: boolean;
        governanceMode: string;
        outerSafeMode: {
          outerShell: string;
          queuedIntents: number;
          outcomes: { queued: number; replayed: number; refused: number; needsOperator: number };
          refusal: { code: string; allowlist: string[] };
        };
      };
      expect(status).toMatchObject({
        safe: false,
        reason: "none",
        governanceMode: "off",
        outerSafeMode: {
          outerShell: "inactive",
          queuedIntents: 0,
          outcomes: { queued: 0, replayed: 1, refused: 0, needsOperator: 1 },
        },
      });
      expect(status.outerSafeMode.refusal.code).toBe(OUTER_SAFEMODE_REFUSAL_CODE);
      expect(status.outerSafeMode.refusal.allowlist).toEqual([...OUTER_REPAIR_KINDS]);
      expect(JSON.stringify(status)).not.toContain(SECRET);
    } finally {
      await booted.app.runtime.idle().catch(() => {});
      await booted.app.stop();
    }
  });
}, 180000);
