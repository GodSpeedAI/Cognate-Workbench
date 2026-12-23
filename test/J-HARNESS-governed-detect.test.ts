// With SEA-Forge governance on, listing agent CLIs must not run any of them on this computer: they are
// untrusted programs until a sandbox SEA-Forge approved holds them.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessDetector } from "../src/agents/harness/detect.ts";

describe("harness detection under governance", () => {
  test("runs nothing, reads the version a package declares and says nothing when there is none", async () => {
    const top = await mkdtemp(join(tmpdir(), "gov-detect-"));
    try {
      const bin = join(top, "bin");
      const pkg = join(top, "lib/node_modules/@anthropic-ai/claude-code");
      await mkdir(bin, { recursive: true });
      await mkdir(pkg, { recursive: true });
      const script = (name: string) => `#!/bin/sh\necho run >> ${join(top, `ran-${name}`)}\necho 9.9.9 acp --acp\n`;
      await writeFile(join(bin, "opencode"), script("opencode"));
      await writeFile(join(pkg, "cli.js"), script("claude"));
      await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "1.2.3" }));
      await symlink(join(pkg, "cli.js"), join(bin, "claude"));
      // Every other program the catalog knows, so an unverified one would be probed too.
      for (const name of ["codex", "gemini", "cursor-agent", "goose", "qwen", "kimi", "pi", "amp", "aider", "crush", "copilot", "droid", "auggie", "kiro-cli"]) {
        await writeFile(join(bin, name), script(name));
      }
      for (const file of await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: top, absolute: true }))) await chmod(file, 0o755);
      const detector = new HarnessDetector({ env: { PATH: bin }, homeDir: top, execute: false });
      const { harnesses } = await detector.list({ refresh: true });
      await detector.launchFor("opencode");
      await detector.models("opencode", true);
      const ran = [...new Bun.Glob("ran-*").scanSync(top)];
      expect(ran).toEqual([]);
      expect(existsSync(join(top, "ran-opencode"))).toBe(false);
      expect(harnesses.find((h) => h.id === "claude")).toMatchObject({ installed: true, version: "1.2.3" });
      const opencode = harnesses.find((h) => h.id === "opencode")!;
      expect(opencode.installed).toBe(true);
      expect(opencode.version).toBeUndefined();
    } finally {
      await rm(top, { recursive: true, force: true });
    }
  });
});
