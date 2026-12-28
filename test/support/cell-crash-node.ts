// Real standalone Workbench child process for FED-8 abrupt SIGKILL crash testing.
// Controlled over HTTP (Connect RPC) and killed via SIGKILL from the test harness.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { externalAuthorityFromEnv } from "../../src/capabilities/governance.ts";
import type { ContainmentConfig } from "../../src/capabilities/containedWorkspace.ts";
import { startServer } from "../../src/server.ts";

const home = process.env.CRASH_HOME!;
const port = Number(process.env.CRASH_HTTP_PORT!);
const cellPort = Number(process.env.CRASH_CELL_PORT!);
const socket = process.env.CRASH_SF_SOCKET!;
const worldRef = process.env.CRASH_WORLD_REF!;
const rtBin = process.env.CRASH_RT_BIN!;
const rtData = process.env.CRASH_RT_DATA!;
const rtState = process.env.CRASH_RT_STATE!;
const attestationPath = process.env.CRASH_BWRAP_ATTESTATION!;

const externalAuthority = externalAuthorityFromEnv({
  COGNATE_GOVERNANCE: "sea-forge",
  COGNATE_SEA_FORGE_SOCKET: socket,
  COGNATE_WORLD_REF: worldRef,
  COGNATE_SEA_FORGE_OPERATOR: "operator",
})!;
const containmentConfig = JSON.parse(readFileSync(attestationPath, "utf8")) as ContainmentConfig;

const app = await startServer({
  executionPosture: "contained",
  devAuth: true,
  port,
  cellPort,
  home,
  enableScheduleEvaluation: false,
  externalAuthority,
  realitytrace: { bin: rtBin, dataHome: rtData, stateHome: rtState },
  containmentConfig,
  runCapacity: 1,
});

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (line.trim() !== "tick") return;
  try {
    await app.runtime.service.invoke(
      { actor: { id: "system", kind: "system" }, tenant: "local" },
      { capability: "schedule.dispatch", input: {} },
    );
    process.stdout.write("TICK_OK\n");
  } catch (err) {
    process.stdout.write(`TICK_ERR:${err instanceof Error ? err.message : String(err)}\n`);
  }
});

process.stdout.write("READY\n");
// Stay alive until SIGKILL or SIGTERM.
await new Promise(() => {});
