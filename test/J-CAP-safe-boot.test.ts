import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LifecycleRecorder } from "../src/workbench/lifecycleRecorder.ts";
import { startServer } from "../src/server.ts";
import { extensionSetHash } from "../src/workbench/safeMode.ts";
import { bootApp, enableCapabilityRuntime, registerBundle, withTempHome } from "./wb-helpers.ts";

test("durable safe-mode exclusion blocks bundle activation before mount after restart", async () => {
  await withTempHome(async (home) => {
    const first = await bootApp(home);
    try {
      await enableCapabilityRuntime(first.app, first.client);
      const source = join(home, "bundle-src", "safe-mode-test");
      await mkdir(source, { recursive: true });
      await writeFile(join(source, "SKILL.md"), "# Safe mode test\n");
      await first.client.invoke("capability.bundle.register", {
        capabilityId: "capability.bundle.safe-mode-test", sourceDir: source,
        manifest: { name: "Safe mode test", purpose: "test", skills: [{ name: "test", entry: "SKILL.md" }], requirements: ["capability.invoke", "skill.load"] },
      });
      await new LifecycleRecorder(first.app.runtime.store, "local").commitBatch("safemode", [{ type: "capability.presentation.faulted", payload: { fragmentKey: "test", capabilityId: "test", faultClass: "core-violation" } }]);
    } finally { await first.app.runtime.idle().catch(() => {}); await first.app.stop(); }
    let mounts = 0;
    const second = await bootApp(home, { capabilityRuntimeHooks: { beforeMount: () => { mounts++; } } });
    try {
      // The grant list waits for authority-index readiness without attempting a mount.
      await second.client.invoke("authority.grant.list", {});
      await new LifecycleRecorder(second.app.runtime.store, "local").commitBatch("test-root-grant", [{ type: "authority.grant.issued", payload: { grantId: "test-root-grant", principalId: "wb-operator:root", permissions: ["*"] } }]);
      expect(await second.client.invoke("authority.grant.list", {})).toMatchObject({ grants: expect.arrayContaining([expect.objectContaining({ grantId: "test-root-grant" })]) });
      await expect(second.client.invoke("capability.bundle.activate", { capabilityId: "capability.bundle.safe-mode-test" })).rejects.toThrow(/safe.mode/i);
      expect(mounts).toBe(0);
      expect(await second.client.invoke("workbench.safemode.status", {})).toMatchObject({ safe: true, reason: "core-violation" });
      const agent = { actor: { id: "wb-agent:probe", kind: "agent" as const }, tenant: "local" };
      await expect(second.app.runtime.service.invoke(agent, { capability: "workbench.safemode.clear", input: {} })).rejects.toMatchObject({ code: "permission_denied" });
      const refusalEvents = await second.app.runtime.store.readStream("wb-lifecycle:safemode");
      expect(refusalEvents.some((event) => event.eventType === "workbench.safemode.cleared")).toBe(false);
      expect(refusalEvents.find((event) => event.eventType === "capability.presentation.faulted" && (event.payload as { faultClass?: string }).faultClass === "unauthorized-clear")?.payload).toMatchObject({ fragmentKey: "clear:wb-agent:probe" });
      await second.client.invoke("workbench.safemode.clear", {});
      expect(await second.client.invoke("workbench.safemode.status", {})).toMatchObject({ safe: false, reason: "none" });
      expect((await second.app.runtime.store.readStream("wb-lifecycle:safemode")).filter((e) => e.eventType === "workbench.safemode.cleared")).toHaveLength(1);
      await second.client.invoke("capability.bundle.activate", { capabilityId: "capability.bundle.safe-mode-test" });
      expect(mounts).toBe(1);
    } finally { await second.app.runtime.idle().catch(() => {}); await second.app.stop(); }
  });
}, 60000);

test("two failed production boots quarantine the registered extension set until the operator clears", async () => {
  await withTempHome(async (home) => {
    const capabilityId = "capability.bundle.safe-mode-crash";
    const bundleHash = extensionSetHash([capabilityId]);
    const first = await bootApp(home);
    try {
      await enableCapabilityRuntime(first.app, first.client);
      const source = join(home, "bundle-src", "safe-mode-crash");
      await mkdir(source, { recursive: true });
      await writeFile(join(source, "SKILL.md"), "# Safe mode crash test\n");
      await registerBundle(first.app, first.client, {
        capabilityId, sourceDir: source,
        manifest: { name: "Safe mode crash test", purpose: "test", skills: [{ name: "test", entry: "SKILL.md" }], requirements: ["capability.invoke", "skill.load"] },
      });
    } finally { await first.app.runtime.idle().catch(() => {}); await first.app.stop(); }

    // Two crashed production boots: each reaches the listen step on an occupied port, so the
    // boot path records the attempt (SafeModeController.boot) but readiness is never reached.
    const blocker = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      for (let i = 0; i < 2; i++) {
        await expect(startServer({ executionPosture: "uncontained-local", devAuth: true, port: blocker.port, home })).rejects.toThrow(/in use/);
      }
    } finally { blocker.stop(true); }

    // The next successful boot folds two failed attempts with the same registered extension
    // set: quarantine holds, activation is refused before mount, until the operator clears.
    let mounts = 0;
    const quarantined = await bootApp(home, { capabilityRuntimeHooks: { beforeMount: () => { mounts++; } } });
    try {
      expect(await quarantined.client.invoke("workbench.safemode.status", {})).toMatchObject({ safe: true, reason: "failed-boots" });
      // The grant list waits for authority-index readiness; the committed root grant makes the
      // activation reach the safe-mode mount refusal instead of the earlier grant check.
      await quarantined.client.invoke("authority.grant.list", {});
      await new LifecycleRecorder(quarantined.app.runtime.store, "local").commitBatch("test-root-grant", [{ type: "authority.grant.issued", payload: { grantId: "test-root-grant", principalId: "wb-operator:root", permissions: ["*"] } }]);
      await expect(quarantined.client.invoke("capability.bundle.activate", { capabilityId })).rejects.toThrow(/safe.mode/i);
      expect(mounts).toBe(0);
      const events = await quarantined.app.runtime.store.readStream("wb-lifecycle:safemode");
      const attempted = events.filter((e) => e.eventType === "workbench.safemode.boot_attempted" && (e.payload as { setHash?: string }).setHash === bundleHash);
      const ready = events.filter((e) => e.eventType === "workbench.safemode.boot_ready" && (e.payload as { setHash?: string }).setHash === bundleHash);
      expect(attempted.length).toBeGreaterThanOrEqual(3); // the two crashed boots + this boot
      expect(ready).toHaveLength(0);
      await quarantined.client.invoke("workbench.safemode.clear", {});
      expect(await quarantined.client.invoke("workbench.safemode.status", {})).toMatchObject({ safe: false, reason: "none" });
      await quarantined.client.invoke("capability.bundle.activate", { capabilityId });
      expect(mounts).toBe(1);
    } finally { await quarantined.app.runtime.idle().catch(() => {}); await quarantined.app.stop(); }
  });
}, 120000);
