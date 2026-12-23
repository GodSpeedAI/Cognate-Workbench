import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { resolvePg0Url } from "@godspeedai/cognate-store-postgres";
import { startServer, LOCAL_OPERATOR, type AppServer, type ServerOptions } from "../src/server.ts";
import { isPg0OptIn, postgresUrl, schemaFor, storeConfigFor } from "../src/store.ts";
import { utils as sshUtils } from "ssh2";

/** Every app name a store is opened under for a temp home (`src/server.ts` uses "harness"; the
 *  migration tests use "migration"). Keep in sync with the `storeConfigFor`/`schemaFor` call sites. */
const STORE_APPS = ["harness", "migration"] as const;

type StoreTargets = readonly (readonly [app: (typeof STORE_APPS)[number], config: ReturnType<typeof storeConfigFor>])[];

/** The store configs a temp home will use, resolved when the home is created — the same moment the
 *  store resolves its own config at boot. A test may change `COGNATE_POSTGRES_URL` afterwards (to
 *  exercise redaction, say); teardown must still reach the database the store really used. */
function storeTargetsFor(home: string): StoreTargets {
  return STORE_APPS.map((app) => [app, storeConfigFor(home, app)] as const);
}

/** Drops the Postgres schema(s) a temp home's store created. Each home maps to its own schema
 *  (see `schemaFor`), so without this every test leaves one behind. Idempotent (`IF EXISTS`); a
 *  pg0 instance that is not running holds nothing to drop, so it is skipped rather than started. */
async function dropHomeSchemas(home: string, targets: StoreTargets): Promise<void> {
  for (const [app, config] of targets) {
    let url: string | undefined;
    if (typeof config === "object" && "postgres" in config) url = config.postgres.url;
    else if (typeof config === "object" && "postgresPg0" in config) {
      url = await resolvePg0Url({ ...config.postgresPg0, noStart: true }).catch(() => undefined);
    }
    if (!url) continue;
    const schema = schemaFor(home, app);
    if (!/^[a-z0-9_]+$/.test(schema)) throw new Error(`refusing to drop unexpected schema name: ${schema}`);
    const sql = new Bun.SQL(url, { max: 1 });
    try {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await sql.close();
    }
  }
}


/** The store URL for tests that open the store directly (schema scans, cleaners): the same
 *  resolution `storeConfigFor` uses — env URL, else the shared development pg0 instance —
 *  with the hardcoded default as the last resort. Tests that dial `postgresUrl()` raw used
 *  to connect to whatever PostgreSQL happened to be listening on the default port, which
 *  silently passed (or failed) with the wrong database. */
export async function storeUrlForTest(): Promise<string> {
  if (process.env.COGNATE_POSTGRES_URL) return process.env.COGNATE_POSTGRES_URL;
  if (isPg0OptIn(process.env)) {
    return resolvePg0Url({ name: process.env.COGNATE_PG0_NAME ?? "cognate-dev" }).catch(() => postgresUrl());
  }
  return postgresUrl();
}

export async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "deepseek-harness-t5-"));
  const targets = storeTargetsFor(home);
  try {
    return await fn(home);
  } finally {
    try {
      await dropHomeSchemas(home, targets);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}

/**
 * T2 sidecar mode (desktop-native-completion B2): when `COGNATE_TEST_SIDECAR` names a compiled
 * Workbench binary, `bootApp` spawns THAT binary (`start`) against the given home instead of
 * starting the server in-process — so a journey suite exercises the shipped backend and UI, not
 * the dev server. Optional `COGNATE_TEST_SIDECAR_RESOURCES` points it at a staged resource tree
 * (a deb's share/cognate-workbench); unset, the binary resolves its own resources.
 *
 * The returned `app` is a facade, not the in-process `AppServer`: `url`, `stop()`,
 * `operatorSessionToken` (the boot's browser session, extracted from the served `/app.js` — the
 * packaged server runs the production posture, so no dev token exists to mint) and
 * `runtime.service` (the Connect RPC surface) are real; anything deeper (settlement, in-process
 * store handles) is unavailable by construction. Suites also relying on the in-process dev
 * posture (`uncontained-local`, `devAuth`) are out of T2 scope by design: the packaged app runs
 * its default posture.
 */
export async function bootApp(home: string, extra: Partial<Pick<ServerOptions, "capabilityRuntimeHooks" | "containmentConfig" | "executionPosture" | "executionPostureRecords" | "mcpSupervisorTimings" | "writerActiveForTest" | "publicBasePath">> = {}): Promise<{ readonly app: AppServer; readonly client: ReturnType<typeof createClient> }> {
  const { app, client } = await bootAppOnce(home, 0, extra);
  return {
    app: {
      ...app,
      async stop() {
        try {
          await client.close();
        } finally {
          await app.stop();
        }
      },
    },
    client,
  };
}

/** Shared pg0 instance start races are transient: under full-run parallelism, concurrent boots
 *  race the same instance start and the losers get "Instance already running" from the pg0
 *  binary — the instance is up moments later. Retry the boot; per-attempt failures surface
 *  after the retries are spent. */
async function bootAppOnce(home: string, attempt: number, extra: Partial<Pick<ServerOptions, "capabilityRuntimeHooks" | "containmentConfig" | "executionPosture" | "executionPostureRecords" | "mcpSupervisorTimings" | "writerActiveForTest" | "publicBasePath">> = {}): Promise<{ readonly app: AppServer; readonly client: ReturnType<typeof createClient> }> {
  const sidecar = process.env.COGNATE_TEST_SIDECAR;
  // A sidecar child takes only port and resource settings: fail fast rather than run against a silent default.
  if (sidecar && ("executionPostureRecords" in extra || "mcpSupervisorTimings" in extra)) throw new Error("bootApp: executionPostureRecords and mcpSupervisorTimings cannot be forwarded to a sidecar boot");
  if (!sidecar) {
    let app: AppServer;
    try {
      app = await startServer({ executionPosture: "uncontained-local", devAuth: true, port: 0, home, ...extra });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt < 8 && /pg0 could not start|Instance already running|ECONNREFUSED|too many clients/.test(message)) {
        await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
        return bootAppOnce(home, attempt + 1, extra);
      }
      throw error;
    }
    const transport = connectTransport(app.url);
    const service = createRemoteRuntimeService(transport, () => devToken(LOCAL_OPERATOR));
    const client = createClient({ service, caller: LOCAL_OPERATOR });
    return { app, client };
  }

  // Reserve a port the same way the Tauri shell does: bind, read, release, pass explicitly.
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);

  const child = Bun.spawn({
    cmd: [sidecar, "start"],
    env: {
      ...process.env,
      PORT: String(port),
      COGNATE_NO_WINDOW: "1",
      ...(extra.publicBasePath ? { COGNATE_PUBLIC_BASE_PATH: extra.publicBasePath } : {}),
      ...(process.env.COGNATE_TEST_SIDECAR_RESOURCES
        ? { COGNATE_RESOURCE_DIR: process.env.COGNATE_TEST_SIDECAR_RESOURCES }
        : {}),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  // Readiness: poll /health; if the process dies first, surface its output.
  const url = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      const response = await fetch(`${url}/health`);
      if ((await response.text()).includes('"ok":true')) {
        healthy = true;
        break;
      }
    } catch {
      // not up yet
    }
    await Bun.sleep(1000);
  }
  if (!healthy) {
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    child.kill();
    throw new Error(`sidecar ${sidecar} did not become healthy on ${url}\n--- stdout ---\n${out.slice(-4000)}\n--- stderr ---\n${err.slice(-4000)}`);
  }

  // The boot's browser session bearer, substituted into the served bundle at boot.
  const appJs = await (await fetch(`${url}/app.js`)).text();
  const tokenMatch = appJs.match(/"wbs1\.[^"]+"/);
  if (!tokenMatch) throw new Error(`sidecar /app.js carries no boot token`);
  const token = tokenMatch[0].replaceAll('"', "");

  const transport = connectTransport(url);
  const service = createRemoteRuntimeService(transport, () => token);
  const client = createClient({ service, caller: LOCAL_OPERATOR });
  const app = {
    url,
    operatorSessionToken: token,
    runtime: { service },
    stop: async () => {
      child.kill();
      await child.exited;
    },
  } as unknown as AppServer;
  return { app, client };
}

const AIMOCK_FIXTURES = fileURLToPath(new URL("../fixtures/aimock/fixtures.json", import.meta.url));

/** The `llmock` bin (`@copilotkit/aimock`): the app package's own node_modules first, then the
 *  workspace root's, then whatever resolves on PATH. */
function resolveLlmockBin(): string {
  const candidates = [
    fileURLToPath(new URL("../node_modules/.bin/llmock", import.meta.url)),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return "llmock";
}

export interface MockModel {
  readonly port: number;
  stop(): Promise<void>;
}

/**
 * Runs CopilotKit's aimock server (`llmock`, `@copilotkit/aimock`) as a real, separate process —
 * the simulated OpenAI endpoint for these journey tests — serving the scenario fixtures from
 * `fixtures/aimock/fixtures.json`. `-p 0` makes it pick a free port, which it reports on stdout as
 * `[aimock] aimock server listening on http://127.0.0.1:<port>` (the readiness signal); fixture
 * schema problems abort the boot via `--validate-on-load`. No `--strict`: an unmatched message is
 * an honest HTTP 404 `No fixture matched` (surfaced as a failed run — proven by J-AIM), and a fresh
 * process per test keeps `sequenceIndex` counters (the `retry` scenario) at zero.
 */
export async function bootAimock(): Promise<MockModel> {
  // The llmock bin's shebang is `#!/usr/bin/env node`; on a bun-only worker (the remote-build
  // Oracle host has no node) that spawn dies instantly with empty stdout. Fall back to running
  // aimock's cli with this bun binary — identical when node exists, as on a dev host.
  const llmockBin = resolveLlmockBin();
  const aimockCommand = Bun.which("node")
    ? [llmockBin, "-f", AIMOCK_FIXTURES, "-p", "0", "--validate-on-load", "--log-level", "info"]
    : [process.execPath, fileURLToPath(new URL("../node_modules/@copilotkit/aimock/dist/cli.js", import.meta.url)), "-f", AIMOCK_FIXTURES, "-p", "0", "--validate-on-load", "--log-level", "info"];
  const proc = Bun.spawn(aimockCommand, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let port: number | undefined;
  const deadline = Date.now() + 10_000;
  while (port === undefined && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const match = /aimock server listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buffer);
    if (match) port = Number(match[1]);
  }
  if (port === undefined) {
    proc.kill();
    await proc.exited;
    throw new Error(`aimock (llmock) did not report a port in time (stdout so far: ${buffer.trim()})`);
  }
  return {
    port,
    async stop() {
      proc.kill();
      await proc.exited;
    },
  };
}

/**
 * Reads llmock's request journal (`GET /__aimock/journal`) filtered to chat-completions requests —
 * out-of-process evidence of which requests actually reached the mock endpoint and with what
 * status (200 fixture-served, 404 no-match, 500 scripted error).
 */
export async function aimockChatRequests(port: number): Promise<readonly {
  readonly method: string;
  readonly path: string;
  readonly body: { readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[] };
  readonly response: { readonly status: number };
}[]> {
  const res = await fetch(`http://127.0.0.1:${port}/__aimock/journal?path=/v1/chat/completions`);
  if (!res.ok) throw new Error(`aimock journal fetch failed: HTTP ${res.status}`);
  return (await res.json()) as never;
}

/** An ed25519 SSH host key that ssh2 can parse. Under Bun, ssh2's own ed25519 generation yields a
 *  private key its parser rejects ("Malformed OpenSSH private key") about once in 300 draws (7 of
 *  2000 measured), which made every SSH journey flake. Draw until one parses; never hand a fixture
 *  an unvalidated key. */
export function sshHostKeyPem(): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const pem = sshUtils.generateKeyPairSync("ed25519").private;
    if (!(sshUtils.parseKey(pem) instanceof Error)) return pem;
  }
  throw new Error("sshHostKeyPem: ssh2 produced no parseable ed25519 host key in 32 draws");
}
