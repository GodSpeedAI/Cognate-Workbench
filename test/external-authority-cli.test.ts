// ARCH-3: the ordinary command line cannot put another decision authority in SEA-Forge's place. `externalAuthority` is an
// option for code that composes the server; the shipped command takes it from the environment, which names SEA-Forge or nothing.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { externalAuthorityFromEnv } from "../src/capabilities/governance.ts";

test("ARCH-3: the command line starts the server with no authority of its own", async () => {
  const cli = await Bun.file(join(import.meta.dir, "../src/cli.ts")).text();
  const calls = [...cli.matchAll(/startServer\(([^;]*)\);/g)].map((m) => m[1]);
  expect(calls).toEqual(["{ port, home, ...(cellPort === undefined ? {} : { cellPort }) }"]);
});

test("ARCH-3: the environment selects SEA-Forge or no authority, and refuses every other provider", () => {
  expect(externalAuthorityFromEnv({})).toBeUndefined();
  expect(externalAuthorityFromEnv({ COGNATE_GOVERNANCE: "off" })).toBeUndefined();
  for (const other of ["local", "workbench", "opa", "allow-all", "SEA-FORGE"]) {
    expect(() => externalAuthorityFromEnv({ COGNATE_GOVERNANCE: other })).toThrow("must be 'sea-forge' or 'off'");
  }
});
