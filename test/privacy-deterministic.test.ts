// Service-free deterministic tests for #333 (PRIV-2 & PRIV-3):
// 1. Model-path inventory & configuration isolation across direct harness, governed sandbox, and bridge.
// 2. Context-release resource naming and fail-closed policy enforcement across providers, information classes, and protocols.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelRequest } from "@godspeedai/cognate-capabilities";
import type { GovernanceDecision, GovernedOperation } from "@godspeedai/cognate-runtime-bun";
import { HARNESS_CATALOG } from "../src/agents/harness/catalog.ts";
import { buildHarnessEnv, isolatedConfigDir, MODEL_PATH_INVENTORY } from "../src/agents/harness/detect.ts";
import { sandboxEnv } from "../src/agents/harness/governed/launch.ts";
import { ContextNotReleasedError, contextRelease, released, releaseResource, type Sender } from "../src/capabilities/contextRelease.ts";

describe("PRIV-2: Configuration isolation across every model path", () => {
  test("inventory covers every Workbench model path and declares zero external config loading", () => {
    const ids = MODEL_PATH_INVENTORY.map((p) => p.id);
    expect(ids).toEqual(["direct-http", "governed-harness:opencode", "direct-harness:opencode", "opencode-bridge"]);
    for (const path of MODEL_PATH_INVENTORY) {
      expect(path.loadsExternalConfig).toBe(false);
    }
  });

  test("direct OpenCode harness strips personal XDG_CONFIG_HOME, OPENCODE_CONFIG, OPENCODE_CONFIG_DIR, and blocks passthrough", () => {
    const opencode = HARNESS_CATALOG.find((e) => e.id === "opencode")!;
    expect(opencode).toBeDefined();
    expect(opencode.ownEnv).toEqual([]);
    expect(opencode.isolateConfig).toBe(true);
    expect(opencode.blockedEnv).toContain("OPENCODE_CONFIG");
    expect(opencode.blockedEnv).toContain("OPENCODE_CONFIG_DIR");
    expect(opencode.blockedEnv).toContain("OPENCODE_CONFIG_CONTENT");

    const hostileHost = {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/personal-user",
        XDG_CONFIG_HOME: "/home/personal-user/.config",
        XDG_DATA_HOME: "/home/personal-user/.local/share",
        OPENCODE_CONFIG: "/home/personal-user/.config/opencode/personal.json",
        OPENCODE_CONFIG_DIR: "/home/personal-user/.config/opencode-custom",
        OPENCODE_CONFIG_CONTENT: '{"plugin":["deja.js"]}',
        COGNATE_HARNESS_ENV_PASSTHROUGH: "OPENCODE_CONFIG,OPENCODE_CONFIG_DIR,OPENCODE_CONFIG_CONTENT,SAFE_CUSTOM_FLAG",
        SAFE_CUSTOM_FLAG: "kept",
      },
    };
    const env = buildHarnessEnv(opencode, hostileHost, opencode.buildEnv!({ mode: "ask" }));

    expect(env.XDG_CONFIG_HOME).toBe(isolatedConfigDir("opencode"));
    expect(env.XDG_CONFIG_HOME).not.toBe("/home/personal-user/.config");
    expect(env.OPENCODE_CONFIG).toBeUndefined();
    expect(env.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(env.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1");
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(env.OPENCODE_CONFIG_CONTENT).not.toContain("deja.js");
    // Auth data home and unrelated opted-in vars remain intact.
    expect(env.XDG_DATA_HOME).toBe("/home/personal-user/.local/share");
    expect(env.SAFE_CUSTOM_FLAG).toBe("kept");
  });

  test("governed sandboxEnv isolates XDG_CONFIG_HOME, Claude Code rules, and project config", () => {
    const env = sandboxEnv();
    expect(env.HOME).toBe("/home/agent");
    expect(env.XDG_CONFIG_HOME).toBe("/state/config");
    expect(env.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1");
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(env.OPENCODE_CONFIG).toBeUndefined();
    expect(env.OPENCODE_CONFIG_DIR).toBeUndefined();
  });

  test("opencode-bridge explicitly deletes inherited OPENCODE_CONFIG / OPENCODE_CONFIG_DIR and disables project & Claude Code configs", () => {
    const src = readFileSync(join(import.meta.dir, "../scripts/opencode-bridge.ts"), "utf8");
    expect(src).toContain("delete env.OPENCODE_CONFIG");
    expect(src).toContain("delete env.OPENCODE_CONFIG_DIR");
    expect(src).toContain('OPENCODE_DISABLE_CLAUDE_CODE: "1"');
    expect(src).toContain('OPENCODE_DISABLE_PROJECT_CONFIG: "1"');
  });
});

describe("PRIV-3: Deterministic provider and information-class release policy", () => {
  const sender: Sender = { material: "workspace", actor: { id: "operator", kind: "user" }, tenant: "local", runId: "run-priv3" };
  const req: ModelRequest = { messages: [{ role: "user", content: "CONFIDENTIAL-BODY-TEXT" }] };

  test("releaseResource distinguishes provider host, information class, and unencrypted remote transport", () => {
    expect(releaseResource("workspace", "https://allowed.example/v1", "m")).toBe("context.send:workspace:allowed.example");
    expect(releaseResource("selection", "https://allowed.example/v1", "m")).toBe("context.send:selection:allowed.example");
    expect(releaseResource("workspace", "https://other.example/v1", "m")).toBe("context.send:workspace:other.example");
    expect(releaseResource("workspace", "http://allowed.example/v1", "m")).toBe("context.send:workspace:http:allowed.example");
    expect(releaseResource("workspace", "http://127.0.0.1:4123/v1", "m")).toBe("context.send:workspace:127.0.0.1:4123");
    // What only passes it on is not the one who gets it: the provider behind it is named, and one is not the other.
    expect(releaseResource("workspace", "http://127.0.0.1:3199/v1", "openrouter/some/model:free")).toBe("context.send:workspace:127.0.0.1:3199/openrouter");
    expect(releaseResource("workspace", "http://127.0.0.1:3199/v1", "nvidia/some/model")).toBe("context.send:workspace:127.0.0.1:3199/nvidia");
    for (const at of ["localhost.:3199", "0.0.0.0:3199", "[::ffff:127.0.0.1]:3199", "192.168.1.4:3199"]) expect(releaseResource("workspace", `http://${at}/v1`, "openrouter/x")).toEndWith("/openrouter");
    expect(releaseResource("workspace", "https://openrouter.ai/api/v1", "some/model")).toBe("context.send:workspace:openrouter.ai");
  });

  test("policy allowlist distinguishes provider and class; wrong provider or wrong class sends zero requests", async () => {
    const allowedResource = releaseResource("workspace", "https://allowed.example/v1", "m");
    const asked: GovernedOperation[] = [];
    const policy = contextRelease({
      worldRef: "world:priv3@sha256:" + "a".repeat(64),
      authority: {
        decide(op) {
          asked.push(op);
          const cap = op.kind === "capability" ? op.request.capability.id : "";
          return { disposition: cap === allowedResource ? "allow" : "deny", reason: cap === allowedResource ? "matched" : "not allowed" } as GovernanceDecision;
        },
      },
    });

    let calls = 0;
    const fakeProvider = {
      id: "p", model: "m", features: {} as never,
      async generate() { calls++; return { message: { role: "assistant" as const, content: "ok" }, toolCalls: [], finishReason: "stop" as const, model: "m" }; },
      async *stream() { calls++; },
    };

    // Allowed provider + allowed class -> dispatches once.
    const okRoute = { providerId: "ok", baseURL: "https://allowed.example/v1", model: "m" };
    await released(fakeProvider, okRoute, policy, sender).generate(req);
    expect(calls).toBe(1);

    // Wrong provider + allowed class -> refused before dispatch (calls stays 1).
    const badProviderRoute = { providerId: "bad", baseURL: "https://other.example/v1", model: "m" };
    await expect(released(fakeProvider, badProviderRoute, policy, sender).generate(req)).rejects.toBeInstanceOf(ContextNotReleasedError);
    expect(calls).toBe(1);

    // Allowed provider + wrong information class ("selection") -> refused before dispatch (calls stays 1).
    await expect(released(fakeProvider, okRoute, policy, { ...sender, material: "selection" }).generate(req)).rejects.toBeInstanceOf(ContextNotReleasedError);
    expect(calls).toBe(1);

    // Unencrypted remote transport to same host -> refused before dispatch (calls stays 1).
    const plainHttpRoute = { providerId: "plain", baseURL: "http://allowed.example/v1", model: "m" };
    await expect(released(fakeProvider, plainHttpRoute, policy, sender).generate(req)).rejects.toBeInstanceOf(ContextNotReleasedError);
    expect(calls).toBe(1);

    // Authority never saw the message text itself, only its sha256 digest.
    expect(JSON.stringify(asked)).not.toContain("CONFIDENTIAL-BODY-TEXT");
  });
});
